"""Full-text search across meetings (SQLite FTS5) and the cross-meeting action item list."""

from __future__ import annotations

import datetime as dt
import sqlite3
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from app.config import Settings
from app.db import Database, Meeting, MeetingRepository
from app.main import create_app
from app.schemas import ActionItem, ActionItemStatus, MeetingNotes, Priority, Segment, Transcript
from app.services import search as fts
from app.services.transcription import DEMO_TRANSCRIPT, FakeTranscriber

from .conftest import MEETING_DATE, StubExtractor, sample_notes, short_transcript, wait_done

# --- query building -------------------------------------------------------------------


@pytest.mark.parametrize(
    ("query", "expected"),
    [
        ("payments", '"payments"*'),
        ("Payments SDK", '"Payments"* "SDK"*'),
        ('"launch brief" Lee', '"launch brief" "Lee"*'),
        ("  ", None),
        ("!!! ???", None),
        # FTS5 operators and syntax are plain words, never syntax errors
        ("sdk AND NOT launch", '"sdk"* "AND"* "NOT"* "launch"*'),
        ("NEAR(a b) col:x ^start", '"NEAR"* "a"* "b"* "col"* "x"* "start"*'),
        ('"unterminated', '"unterminated"*'),
        ('a"b', '"a"* "b"*'),
        ("café", '"café"*'),
    ],
)
def test_build_match(query: str, expected: str | None) -> None:
    assert fts.build_match(query) == expected


def test_build_match_caps_terms_and_length() -> None:
    match = fts.build_match(" ".join(f"w{i}" for i in range(50)) + " " + "x" * 500)
    assert match is not None
    assert match.count("*") == fts.MAX_QUERY_TERMS
    long_match = fts.build_match("y" * 500)
    assert long_match == '"' + "y" * fts.MAX_TERM_CHARS + '"*'


def test_split_snippet() -> None:
    assert fts.split_snippet("a \x02b\x03 c \x02d\x03") == [
        ("a ", False),
        ("b", True),
        (" c ", False),
        ("d", True),
    ]
    assert fts.split_snippet("plain") == [("plain", False)]


# --- repository -----------------------------------------------------------------------


def _completed(repo: MeetingRepository, notes: MeetingNotes | None = None, **kw: Any) -> str:
    m = repo.create(filename="m.txt", meeting_date=kw.pop("meeting_date", MEETING_DATE), **kw)
    repo.save_notes(m.id, notes or sample_notes())
    return m.id


def _kinds(results: Any) -> list[tuple[str, str]]:
    return [(h.kind, h.meeting_id) for h in results.items]


def test_finds_notes_and_transcript_with_highlights(repo: MeetingRepository) -> None:
    mid = _completed(repo, transcript=short_transcript())
    r = repo.search("report")
    assert r.total == 1
    hit = r.items[0]
    assert (hit.meeting_id, hit.kind, hit.ref, hit.timestamp_s) == (mid, "transcript", "0", 0.0)
    assert hit.meeting_title == "Mobile launch weekly sync"
    assert [(p.text, p.match) for p in hit.snippet] == [
        ("Ana: Ben, please send the ", False),
        ("report", True),
        (" by Friday.", False),
    ]

    r = repo.search("payments")
    kinds = {h.kind for h in r.items}
    assert kinds == {"key_point", "action_item"}
    item = next(h for h in r.items if h.kind == "action_item")
    assert item.timestamp_s == 15.0
    assert item.ref == repo.get(mid).notes.action_items[0].id  # type: ignore[union-attr]


def test_stemming_prefix_and_phrase(repo: MeetingRepository) -> None:
    _completed(repo)
    assert repo.search("launches").total > 0  # porter: launches -> launch
    assert repo.search("paym").total > 0  # prefix
    assert repo.search('"launch brief"').total == 1
    assert repo.search('"brief launch"').total == 0
    assert repo.search("payments agency").total == 0  # every word must match one document
    assert repo.search("PAYMENTS").total > 0


def test_search_operator_injection_is_harmless(repo: MeetingRepository) -> None:
    _completed(repo)
    for q in ['"', "AND", "*", "NEAR(", "body:sdk", "sdk OR", ")(", "-x", "^"]:
        repo.search(q)  # must not raise sqlite3.OperationalError


def test_ranking_prefers_dense_matches(repo: MeetingRepository) -> None:
    sparse = sample_notes().model_copy(
        update={"title": "Budget review", "summary": "We talked about many things."}
    )
    dense = sample_notes().model_copy(
        update={"title": "Budget budget budget", "summary": "Budget planning for the budget."}
    )
    a = _completed(repo, sparse)
    b = _completed(repo, dense)
    hits = repo.search("budget").items
    assert hits[0].meeting_id == b
    assert {h.meeting_id for h in hits} == {a, b}


def test_kind_filter_limit_and_offset(repo: MeetingRepository) -> None:
    for _ in range(3):
        _completed(repo, transcript=short_transcript())
    assert repo.search("report").total == 3
    assert repo.search("friday", kinds=frozenset({fts.DocKind.transcript})).total == 3
    assert repo.search("friday", kinds=frozenset({fts.DocKind.summary})).total == 0
    page1 = repo.search("report", limit=2)
    page2 = repo.search("report", limit=2, offset=2)
    assert (len(page1.items), len(page2.items), page2.total) == (2, 1, 3)
    assert not {h.meeting_id for h in page1.items} & {h.meeting_id for h in page2.items}


def test_index_follows_edits_and_deletes(repo: MeetingRepository) -> None:
    mid = _completed(repo)
    assert repo.search("pizza").total == 0

    def add(n: Any) -> None:
        n.action_items.append(n.action_items[0].model_copy(update={"id": "new1", "task": "Order pizza"}))

    repo.update_notes(mid, add)
    hits = repo.search("pizza").items
    assert [(h.kind, h.ref) for h in hits] == [("action_item", "new1")]

    def rename(n: Any) -> None:
        n.action_items[-1] = n.action_items[-1].model_copy(update={"task": "Order tacos"})

    repo.update_notes(mid, rename)
    assert repo.search("pizza").total == 0
    assert repo.search("tacos").total == 1

    repo.save_transcript(mid, Transcript(segments=[Segment(start=3, end=4, text="Zebra crossing")]))
    assert repo.search("zebra").total == 1
    assert repo.search("tacos").total == 1  # notes untouched by a transcript update

    assert repo.delete(mid)
    for q in ("tacos", "zebra", "payments"):
        assert repo.search(q).total == 0
    with repo.db.engine.connect() as c:
        assert c.execute(text("SELECT count(*) FROM search_docs")).scalar() == 0


def test_queued_meeting_transcript_is_searchable_before_notes(repo: MeetingRepository) -> None:
    m = repo.create(filename="t.txt", meeting_date=MEETING_DATE, transcript=short_transcript())
    hits = repo.search("report").items
    assert [h.meeting_title for h in hits] == ["t.txt"]
    assert hits[0].meeting_id == m.id


def test_control_characters_cannot_fake_highlights(repo: MeetingRepository) -> None:
    notes = sample_notes().model_copy(update={"summary": "Sneaky \x02fake\x03 marker near payments."})
    _completed(repo, notes)
    hit = next(h for h in repo.search("payments").items if h.kind == "summary")
    assert [p.text for p in hit.snippet if p.match] == ["payments"]
    assert all("\x02" not in p.text and "\x03" not in p.text for p in hit.snippet)


def test_existing_database_is_indexed_on_startup(tmp_path: Path) -> None:
    url = f"sqlite:///{tmp_path / 'old.db'}"
    db = Database(url)
    db.create_all()
    repo = MeetingRepository(db)
    mid = _completed(repo, transcript=short_transcript())
    # Simulate a database from before search existed.
    with db.engine.begin() as c:
        for stmt in [*fts.DROP, "DROP TABLE search_meta"]:
            c.execute(text(stmt))
    db.engine.dispose()

    db2 = Database(url)
    db2.create_all()
    repo2 = MeetingRepository(db2)
    assert [h.meeting_id for h in repo2.search("report").items] == [mid]
    assert repo2.search("payments").total == 2
    # A second start does not rebuild or duplicate anything.
    db2.create_all()
    assert repo2.search("payments").total == 2


def test_outdated_index_version_is_rebuilt(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    url = f"sqlite:///{tmp_path / 'v.db'}"
    db = Database(url)
    db.create_all()
    _completed(MeetingRepository(db))
    with db.engine.begin() as c:
        c.execute(text("DELETE FROM search_docs"))  # stale/corrupt contents
    monkeypatch.setattr(fts, "INDEX_VERSION", fts.INDEX_VERSION + 1)
    db.create_all()
    assert MeetingRepository(db).search("payments").total == 2


def test_fts_integrity_after_churn(repo: MeetingRepository) -> None:
    ids = [_completed(repo, transcript=short_transcript()) for _ in range(5)]
    for mid in ids[:3]:
        repo.update_notes(mid, lambda n: n.action_items.pop())
    repo.delete(ids[0])
    with repo.db.engine.connect() as c:
        # Raises if the FTS index disagrees with its content table.
        c.execute(text("INSERT INTO search_fts(search_fts, rank) VALUES ('integrity-check', 1)"))
        assert c.execute(text("SELECT count(DISTINCT meeting_id) FROM search_docs")).scalar() == 4


def test_search_disabled_without_sqlite(repo: MeetingRepository) -> None:
    _completed(repo)
    repo.db.search_enabled = False
    assert repo.search("payments").total == 0


def test_fts5_is_available() -> None:
    con = sqlite3.connect(":memory:")
    con.execute("CREATE VIRTUAL TABLE t USING fts5(x)")


# --- cross-meeting action items -------------------------------------------------------

TODAY = dt.date(2026, 11, 30)


def _items_notes(*items: ActionItem) -> MeetingNotes:
    return sample_notes().model_copy(update={"action_items": list(items)})


def test_action_items_across_meetings_sorted(repo: MeetingRepository) -> None:
    a = _completed(
        repo,
        _items_notes(
            ActionItem(task="Undated low", owner="Sam", priority=Priority.low),
            ActionItem(task="Overdue", owner="sam", due_date=dt.date(2026, 11, 27)),
        ),
        title="Alpha",
    )
    b = _completed(
        repo,
        _items_notes(
            ActionItem(task="Next week", owner="Lee", due_date=dt.date(2026, 12, 7)),
            ActionItem(task="Undated high", priority=Priority.high),
        ),
        title="Beta",
        meeting_date=dt.date(2026, 11, 20),
    )
    repo.create(filename="queued.mp3", meeting_date=MEETING_DATE)  # no notes yet: ignored

    inbox = repo.action_items(today=TODAY)
    assert [i.task for i in inbox.items] == ["Overdue", "Next week", "Undated high", "Undated low"]
    assert [i.overdue for i in inbox.items] == [True, False, False, False]
    assert [i.meeting_id for i in inbox.items] == [a, b, b, a]
    assert inbox.items[1].meeting_title == "Beta"
    assert inbox.items[1].meeting_date == dt.date(2026, 11, 20)
    assert inbox.total == 4
    assert inbox.owners == ["Lee", "Sam"]  # case-insensitive dedupe

    sams = repo.action_items(today=TODAY, owner=" SAM ")
    assert [i.task for i in sams.items] == ["Overdue", "Undated low"]
    assert sams.owners == ["Lee", "Sam"]  # facet is not narrowed by the filter

    page = repo.action_items(today=TODAY, limit=2, offset=1)
    assert ([i.task for i in page.items], page.total) == (["Next week", "Undated high"], 4)


def test_action_items_status_filter(repo: MeetingRepository) -> None:
    mid = _completed(repo)
    first = repo.get(mid).notes.action_items[0].id  # type: ignore[union-attr]

    def check_off(n: Any) -> None:
        n.action_items[0] = n.action_items[0].model_copy(update={"done": True})

    repo.update_notes(mid, check_off)
    open_ = repo.action_items(today=TODAY)
    done = repo.action_items(today=TODAY, status=ActionItemStatus.done)
    every = repo.action_items(today=TODAY, status=ActionItemStatus.all)
    assert [i.task for i in open_.items] == ["Update the launch brief"]
    assert open_.items[0].overdue is True  # due 2026-11-25
    assert [(i.id, i.overdue) for i in done.items] == [(first, False)]  # done is never overdue
    assert [i.done for i in every.items] == [False, True]


# --- HTTP -----------------------------------------------------------------------------


def test_search_api(client: TestClient) -> None:
    r = client.post("/api/meetings", files={"file": ("standup.mp3", b"ID3fake", "audio/mpeg")})
    mid = r.json()["id"]
    wait_done(client)
    body = client.get("/api/search", params={"q": "payments"}).json()
    assert body["query"] == "payments"
    assert body["total"] >= 2
    hit = body["items"][0]
    assert set(hit) == {
        "meeting_id",
        "meeting_title",
        "meeting_date",
        "kind",
        "ref",
        "timestamp_s",
        "snippet",
    }
    assert hit["meeting_id"] == mid
    assert any(p["match"] for p in hit["snippet"])

    only = client.get("/api/search", params=[("q", "payments"), ("kind", "action_item")]).json()
    assert {h["kind"] for h in only["items"]} == {"action_item"}

    assert client.get("/api/search", params={"q": '"('}).json() == {"query": '"(', "items": [], "total": 0}
    assert client.get("/api/search").status_code == 422
    assert client.get("/api/search", params={"q": "x", "kind": "nope"}).status_code == 422
    assert client.get("/api/search", params={"q": "x", "limit": 101}).status_code == 422


def test_search_api_after_delete(client: TestClient) -> None:
    mid = client.post("/api/meetings/transcript", json={"text": "Ana: The walrus plan is approved."}).json()[
        "id"
    ]
    wait_done(client)
    assert client.get("/api/search", params={"q": "walrus"}).json()["total"] == 1
    assert client.delete(f"/api/meetings/{mid}").status_code == 204
    assert client.get("/api/search", params={"q": "walrus"}).json()["total"] == 0


def test_action_items_api(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    import app.api.routes as routes

    monkeypatch.setattr(routes, "_today", lambda: TODAY)
    mid = client.post(
        "/api/meetings/transcript", json={"text": "Ana: hi", "meeting_date": "2026-11-25"}
    ).json()["id"]
    wait_done(client)
    body = client.get("/api/action-items").json()
    assert body["total"] == 2
    assert body["owners"] == ["Lee", "Sam"]
    first = body["items"][0]
    assert first["meeting_id"] == mid
    assert first["meeting_title"] == "Mobile launch weekly sync"
    assert (first["task"], first["overdue"]) == ("Update the launch brief", True)

    client.patch(f"/api/meetings/{mid}/action-items/{first['id']}", json={"done": True})
    assert client.get("/api/action-items").json()["total"] == 1
    assert client.get("/api/action-items", params={"status": "done"}).json()["items"][0]["id"] == first["id"]
    assert client.get("/api/action-items", params={"owner": "sam"}).json()["total"] == 1
    assert client.get("/api/action-items", params={"status": "later"}).status_code == 422


def test_cors_allows_patch(settings: Settings) -> None:
    app = create_app(settings, transcriber=FakeTranscriber(DEMO_TRANSCRIPT), extractor=StubExtractor())
    with TestClient(app) as c:
        r = c.options(
            "/api/meetings/x/action-items/y",
            headers={"Origin": "http://localhost:5173", "Access-Control-Request-Method": "PATCH"},
        )
    assert r.status_code == 200
    assert "PATCH" in r.headers["access-control-allow-methods"]


def test_meeting_row_has_search_docs_fk(repo: MeetingRepository) -> None:
    mid = _completed(repo)
    with repo.db.session() as s:
        s.delete(s.get(Meeting, mid))
    with repo.db.engine.connect() as c:
        assert c.execute(text("SELECT count(*) FROM search_docs")).scalar() == 0

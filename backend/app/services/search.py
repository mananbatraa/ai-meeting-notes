"""Full-text search across every meeting, on SQLite FTS5.

Each meeting is split into small documents (its title, summary, each key point, decision,
action item, open question and transcript line) stored in ``search_docs``. An FTS5 index
over that table (external content, kept in sync by triggers) ranks matches with BM25 and
cuts highlighted snippets. Documents know where they came from, so a hit on a transcript
line or a decision can open the meeting at that moment.

``search_docs`` is a plain table with an index on ``meeting_id`` and an ``ON DELETE CASCADE``
foreign key, so re-indexing one meeting or deleting it touches only that meeting's rows
instead of scanning the whole FTS index.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterator
from dataclasses import dataclass
from enum import StrEnum

from sqlalchemy import Connection, text

from ..schemas import StoredNotes, Transcript

log = logging.getLogger(__name__)

# Bump when the document layout or tokenizer changes: the index is rebuilt on startup.
INDEX_VERSION = 1

MAX_QUERY_TERMS = 16
MAX_TERM_CHARS = 64
# Highlight markers handed to snippet(). Control characters never survive indexing (see
# _clean), so a marker in the output is always one FTS5 put there.
HL_START, HL_END = "\x02", "\x03"
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_TERM = re.compile(r'"([^"]*)"|(\S+)')
_WORD = re.compile(r"\w+", re.UNICODE)


class DocKind(StrEnum):
    # Not `title`: that would shadow str.title.
    meeting_title = "title"
    summary = "summary"
    key_point = "key_point"
    decision = "decision"
    action_item = "action_item"
    open_question = "open_question"
    transcript = "transcript"


NOTE_KINDS = frozenset(DocKind) - {DocKind.transcript}

DDL = [
    """
    CREATE TABLE IF NOT EXISTS search_docs (
        id INTEGER PRIMARY KEY,
        meeting_id VARCHAR(36) NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        kind VARCHAR(20) NOT NULL,
        ref VARCHAR(64),
        start REAL,
        body TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS ix_search_docs_meeting ON search_docs (meeting_id, kind)",
    # porter stemming: "shipping" finds "ship", "ships", "shipped".
    """
    CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
        body, content='search_docs', content_rowid='id',
        tokenize='porter unicode61 remove_diacritics 2'
    )
    """,
    """
    CREATE TRIGGER IF NOT EXISTS search_docs_ai AFTER INSERT ON search_docs BEGIN
        INSERT INTO search_fts(rowid, body) VALUES (new.id, new.body);
    END
    """,
    """
    CREATE TRIGGER IF NOT EXISTS search_docs_ad AFTER DELETE ON search_docs BEGIN
        INSERT INTO search_fts(search_fts, rowid, body) VALUES ('delete', old.id, old.body);
    END
    """,
    "CREATE TABLE IF NOT EXISTS search_meta (key VARCHAR(32) PRIMARY KEY, value INTEGER NOT NULL)",
]
DROP = [
    "DROP TRIGGER IF EXISTS search_docs_ai",
    "DROP TRIGGER IF EXISTS search_docs_ad",
    "DROP TABLE IF EXISTS search_fts",
    "DROP TABLE IF EXISTS search_docs",
]


@dataclass(frozen=True)
class Doc:
    kind: DocKind
    body: str
    ref: str | None = None
    start: float | None = None


@dataclass(frozen=True)
class Hit:
    meeting_id: str
    kind: DocKind
    ref: str | None
    start: float | None
    snippet: str
    rank: float


def _clean(value: str) -> str:
    return _CONTROL.sub(" ", value).strip()


def note_docs(title: str | None, notes: StoredNotes | None) -> Iterator[Doc]:
    if title:
        yield Doc(DocKind.meeting_title, title)
    if notes is None:
        return
    if notes.title and notes.title != title:
        yield Doc(DocKind.meeting_title, notes.title)
    yield Doc(DocKind.summary, notes.summary)
    for i, point in enumerate(notes.key_points):
        yield Doc(DocKind.key_point, point, ref=str(i))
    for i, d in enumerate(notes.decisions):
        body = f"{d.decision} {d.context}" if d.context else d.decision
        yield Doc(DocKind.decision, body, ref=str(i), start=d.timestamp_s)
    for item in notes.action_items:
        body = f"{item.task} ({item.owner})" if item.owner else item.task
        yield Doc(DocKind.action_item, body, ref=item.id, start=item.timestamp_s)
    for i, q in enumerate(notes.open_questions):
        yield Doc(DocKind.open_question, q, ref=str(i))


def transcript_docs(transcript: Transcript | None) -> Iterator[Doc]:
    if transcript is None:
        return
    for i, seg in enumerate(transcript.segments):
        body = f"{seg.speaker}: {seg.text}" if seg.speaker else seg.text
        yield Doc(DocKind.transcript, body, ref=str(i), start=seg.start)


def create_schema(conn: Connection) -> bool:
    """Create the index if needed. Returns True when it is new or was rebuilt (needs filling)."""
    conn.execute(text(DDL[-1]))
    version = conn.execute(text("SELECT value FROM search_meta WHERE key = 'version'")).scalar()
    if version != INDEX_VERSION:
        for stmt in DROP:
            conn.execute(text(stmt))
    for stmt in DDL:
        conn.execute(text(stmt))
    if version == INDEX_VERSION:
        return False
    conn.execute(
        text("INSERT OR REPLACE INTO search_meta (key, value) VALUES ('version', :v)"), {"v": INDEX_VERSION}
    )
    return True


def replace_docs(conn: Connection, meeting_id: str, kinds: frozenset[DocKind], docs: Iterator[Doc]) -> None:
    """Swap one meeting's documents of the given kinds for ``docs``."""
    placeholders = ", ".join(f":k{i}" for i in range(len(kinds)))
    conn.execute(
        text(f"DELETE FROM search_docs WHERE meeting_id = :m AND kind IN ({placeholders})"),  # noqa: S608
        {"m": meeting_id, **{f"k{i}": k.value for i, k in enumerate(sorted(kinds))}},
    )
    rows = [
        {"m": meeting_id, "kind": d.kind.value, "ref": d.ref, "start": d.start, "body": body}
        for d in docs
        if (body := _clean(d.body))
    ]
    if rows:
        conn.execute(
            text(
                "INSERT INTO search_docs (meeting_id, kind, ref, start, body) "
                "VALUES (:m, :kind, :ref, :start, :body)"
            ),
            rows,
        )


def build_match(query: str) -> str | None:
    """Turn what a person typed into a safe FTS5 MATCH expression.

    Every word is a quoted prefix term and all of them must match; ``"quoted words"`` must
    appear as a phrase. FTS5 operators typed by the user (AND, NEAR, ``*``, ``:``, ...)
    are treated as plain words, so no input can raise a syntax error. Returns None when
    nothing searchable is left.
    """
    terms: list[str] = []
    for phrase, word in _TERM.findall(query):
        words = [w[:MAX_TERM_CHARS] for w in _WORD.findall(phrase if phrase else word)]
        if not words:
            continue
        if phrase:
            terms.append('"' + " ".join(words) + '"')
        else:
            terms.extend(f'"{w}"*' for w in words)
        if len(terms) >= MAX_QUERY_TERMS:
            break
    return " ".join(terms[:MAX_QUERY_TERMS]) or None


def search(
    conn: Connection, match: str, *, kinds: frozenset[DocKind] | None = None, limit: int, offset: int
) -> tuple[list[Hit], int]:
    """Ranked hits (best first) and the total number of matching documents."""
    where = "search_fts MATCH :q"
    params: dict[str, object] = {"q": match, "limit": limit, "offset": offset}
    if kinds:
        where += " AND d.kind IN (" + ", ".join(f":k{i}" for i in range(len(kinds))) + ")"
        params.update({f"k{i}": k.value for i, k in enumerate(sorted(kinds))})
    join = "FROM search_fts JOIN search_docs d ON d.id = search_fts.rowid"
    # Without a kind filter the count needs no join (5x faster on a large index).
    count_from = join if kinds else "FROM search_fts"
    total = conn.execute(text(f"SELECT count(*) {count_from} WHERE {where}"), params).scalar() or 0
    rows = conn.execute(
        text(
            f"SELECT d.meeting_id, d.kind, d.ref, d.start, "
            f"snippet(search_fts, 0, '{HL_START}', '{HL_END}', '…', 16) AS snip, "
            f"bm25(search_fts) AS rank "
            f"{join} WHERE {where} ORDER BY rank, d.id LIMIT :limit OFFSET :offset"
        ),
        params,
    ).all()
    hits = [
        Hit(
            meeting_id=r.meeting_id,
            kind=DocKind(r.kind),
            ref=r.ref,
            start=r.start,
            snippet=r.snip,
            rank=r.rank,
        )
        for r in rows
    ]
    return hits, int(total)


def split_snippet(snippet: str) -> list[tuple[str, bool]]:
    """``"a \\x02b\\x03 c"`` -> ``[("a ", False), ("b", True), (" c", False)]``."""
    parts: list[tuple[str, bool]] = []
    for i, chunk in enumerate(re.split(f"[{HL_START}{HL_END}]", snippet)):
        if chunk:
            parts.append((chunk, i % 2 == 1))
    return parts

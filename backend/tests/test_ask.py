"""Ask your meetings: retrieval, Claude call, citation grounding and the /api/ask endpoint."""

from __future__ import annotations

import datetime as dt
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import anthropic
import httpx2
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.db import MeetingRepository
from app.main import create_app
from app.schemas import ActionItem, Decision, MeetingNotes, Segment, Transcript
from app.services import ask as qa
from app.services.extraction import FALLBACK_BETA, ExtractionError
from app.services.search import DocKind
from app.services.transcription import DEMO_TRANSCRIPT, FakeTranscriber

from .conftest import MEETING_DATE, StubExtractor, sample_notes

# --- question -> FTS5 query -------------------------------------------------------------


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("Who owns the payments SDK upgrade?", '"owns"* OR "payments"* OR "sdk" OR "upgrade"*'),
        ("When is the launch?", '"launch"*'),
        # Repeats and case collapse; short words match exactly, long ones as prefixes.
        ("Launch LAUNCH launch QA", '"launch"* OR "qa"'),
        ("What was decided in Q3 2027?", '"decided"* OR "q3" OR "2027"*'),
        ("who what when where why?", None),
        ("", None),
        # FTS5 syntax is inert: words only, always quoted.
        ('budget" OR NEAR(x y) col:z *', '"budget"* OR "near"* OR "col"'),
    ],
)
def test_build_question_match(question: str, expected: str | None) -> None:
    assert qa.build_question_match(question) == expected


def test_build_question_match_caps_terms() -> None:
    match = qa.build_question_match(" ".join(f"topic{i}" for i in range(40)))
    assert match is not None
    assert match.count(" OR ") == qa.MAX_QUESTION_TERMS - 1


# --- retrieval --------------------------------------------------------------------------


def _transcript(lines: list[tuple[str, str]], step: float = 10.0) -> Transcript:
    return Transcript(
        duration_s=step * len(lines),
        segments=[
            Segment(start=i * step, end=(i + 1) * step, speaker=who, text=text)
            for i, (who, text) in enumerate(lines)
        ],
    )


def _meeting(
    repo: MeetingRepository,
    title: str,
    lines: list[tuple[str, str]],
    notes: MeetingNotes | None = None,
    date: dt.date = MEETING_DATE,
) -> str:
    m = repo.create(filename=f"{title}.txt", meeting_date=date, title=title, transcript=_transcript(lines))
    if notes is not None:
        repo.save_notes(m.id, notes)
    return m.id


FILLER = [("Ana", f"Unrelated filler line number {i} about the weather.") for i in range(10)]


def test_transcript_hit_is_widened_to_neighbouring_lines(repo: MeetingRepository) -> None:
    lines = [*FILLER[:4], ("Ben", "Who will own the vendor contract?"), ("Cy", "I will."), *FILLER[4:]]
    mid = _meeting(repo, "Ops sync", lines)
    passages = repo.retrieve_passages("vendor contract owner")
    assert len(passages) == 1
    p = passages[0]
    assert (p.meeting_id, p.kind, p.ref, p.timestamp_s) == (mid, DocKind.transcript, "4", 40.0)
    assert p.text.splitlines() == [
        "[0:30] Ana: Unrelated filler line number 3 about the weather.",
        "[0:40] Ben: Who will own the vendor contract?",
        "[0:50] Cy: I will.",
    ]
    assert (p.meeting_title, p.meeting_date) == ("Ops sync", MEETING_DATE.isoformat())


def test_adjacent_hits_merge_into_one_passage(repo: MeetingRepository) -> None:
    lines = [
        *FILLER[:3],
        ("Ben", "The vendor contract renews in March."),
        ("Cy", "The vendor wants a price increase."),
        ("Ben", "Then we renegotiate the vendor terms."),
        *FILLER[3:],
    ]
    _meeting(repo, "Ops sync", lines)
    passages = repo.retrieve_passages("vendor")
    assert len(passages) == 1
    assert passages[0].lines == (2, 6)
    assert len(passages[0].text.splitlines()) == 5


def test_merged_windows_stay_short(repo: MeetingRepository) -> None:
    _meeting(repo, "Vendor day", [("Ana", f"Vendor topic {i}.") for i in range(30)])
    passages = repo.retrieve_passages("vendor", k=40)
    assert all(p.lines is not None and p.lines[1] - p.lines[0] < qa.MAX_WINDOW_LINES for p in passages)
    assert len(passages) > 1


def test_per_meeting_cap_keeps_other_meetings_in_view(repo: MeetingRepository) -> None:
    # One meeting talks about the budget all the time; another mentions it once.
    chatty = [
        ("Ana", f"Budget line {i}: the budget is tight.") if i % 3 == 0 else FILLER[i % 10] for i in range(60)
    ]
    _meeting(repo, "Budget marathon", chatty)
    other = _meeting(
        repo, "Board call", [*FILLER[:5], ("Dee", "The board approved the budget."), *FILLER[5:]]
    )

    passages = repo.retrieve_passages("budget", k=12)
    per: dict[str, int] = {}
    for p in passages:
        per[p.meeting_title] = per.get(p.meeting_title, 0) + 1
    assert per["Budget marathon"] == 4
    assert any(p.meeting_id == other for p in passages)

    # Scoped to one meeting, the cap is k.
    scoped = repo.retrieve_passages("budget", meeting_id=passages[0].meeting_id, k=6)
    assert len(scoped) == 6
    assert {p.meeting_id for p in scoped} == {passages[0].meeting_id}


def test_notes_are_retrieved_and_titles_are_not(repo: MeetingRepository) -> None:
    notes = sample_notes().model_copy(
        update={
            "title": "Payments review",
            "decisions": [Decision(decision="Ship the payments SDK upgrade first", timestamp_s=12.0)],
            "action_items": [ActionItem(task="Write the payments rollout plan", owner="Sam")],
        }
    )
    _meeting(repo, "Payments review", [("Sam", "Hello.")], notes)
    passages = repo.retrieve_passages("payments")
    kinds = {p.kind for p in passages}
    assert DocKind.meeting_title not in kinds
    assert {DocKind.decision, DocKind.action_item} <= kinds
    decision = next(p for p in passages if p.kind is DocKind.decision)
    assert decision.timestamp_s == 12.0
    assert decision.text == "Ship the payments SDK upgrade first"


def test_long_passages_are_clipped(repo: MeetingRepository) -> None:
    _meeting(repo, "Monologue", [("Ana", "roadmap " * 600)])
    (p,) = repo.retrieve_passages("roadmap")
    assert len(p.text) <= qa.MAX_PASSAGE_CHARS
    assert p.text.endswith("…")


def test_nothing_to_search_for_returns_nothing(repo: MeetingRepository) -> None:
    _meeting(repo, "Ops sync", FILLER)
    assert repo.retrieve_passages("what was it?") == []
    assert repo.retrieve_passages("kubernetes") == []


# --- grounding --------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("answer", "answerable", "expected_text", "expected_cites", "expected_ok"),
    [
        ("Sam owns it [2].", True, "Sam owns it [2].", [2], True),
        ("Sam [2, 1] and Lee [1][3].", True, "Sam [2][1] and Lee [1][3].", [2, 1, 3], True),
        # Unknown sources are dropped (and the space before the full stop with them).
        ("Sam owns it [2] [9].", True, "Sam owns it [2].", [2], True),
        ("Sam owns it [0].", True, qa.NOT_FOUND, [], False),
        # A "supported" answer with no citation at all is withheld.
        ("Sam owns it.", True, qa.NOT_FOUND, [], False),
        # Not answerable: the model's explanation is kept, citations optional.
        ("The meetings never mention Q3.", False, "The meetings never mention Q3.", [], False),
        ("", False, qa.NOT_FOUND, [], False),
    ],
)
def test_ground_answer(
    answer: str, answerable: bool, expected_text: str, expected_cites: list[int], expected_ok: bool
) -> None:
    result = qa.ground_answer(qa.AnswerDraft(answer=answer, answerable=answerable), n_sources=3)
    assert (result.answer, result.citations, result.answerable) == (
        expected_text,
        expected_cites,
        expected_ok,
    )


def test_ground_answer_reports_why() -> None:
    result = qa.ground_answer(qa.AnswerDraft(answer="Yes [7].", answerable=True), n_sources=2)
    assert result.warnings == ["citation [7] does not match any source", "answer cites no source; withheld"]


# --- Claude call ------------------------------------------------------------------------


def _passages() -> list[qa.Passage]:
    return [
        qa.Passage(
            "m1",
            DocKind.decision,
            "0",
            40.0,
            "Move the launch to the 10th",
            -3.0,
            meeting_title='Launch "sync" <b>',
            meeting_date="2026-11-25",
        ),
        qa.Passage(
            "m1",
            DocKind.transcript,
            "2",
            15.0,
            "[0:15] Priya: Sam, can you finish it by Friday?",
            -2.0,
            lines=(1, 3),
            meeting_title="Launch sync",
            meeting_date="2026-11-25",
        ),
    ]


class FakeMessages:
    def __init__(self, result: Any) -> None:
        self.result = result
        self.kwargs: dict[str, Any] = {}

    def parse(self, **kwargs: Any) -> Any:
        self.kwargs = kwargs
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


def _client(result: Any) -> tuple[Any, FakeMessages]:
    messages = FakeMessages(result)
    return SimpleNamespace(beta=SimpleNamespace(messages=messages)), messages


def _response(draft: qa.AnswerDraft | None, stop_reason: str = "end_turn") -> SimpleNamespace:
    return SimpleNamespace(
        parsed_output=draft,
        stop_reason=stop_reason,
        model="claude-opus-5-5",
        usage=SimpleNamespace(input_tokens=900, output_tokens=60),
    )


def test_claude_answerer_sends_numbered_sources_with_structured_output() -> None:
    draft = qa.AnswerDraft(answer="The launch moved to the 10th [1].", answerable=True)
    client, messages = _client(_response(draft))
    out = qa.ClaudeAnswerer(client, effort="low").answer("When is the launch?", _passages())

    assert out == draft
    kw = messages.kwargs
    assert kw["output_format"] is qa.AnswerDraft
    assert kw["output_config"] == {"effort": "low"}
    assert kw["system"] == qa.ASK_SYSTEM_PROMPT
    assert kw["betas"] == [FALLBACK_BETA]
    content = kw["messages"][0]["content"]
    # Attribute values can't break out of the tag.
    assert '<source id="1" meeting="Launch  sync   b" date="2026-11-25" kind="decision" at="0:40">' in content
    assert '<source id="2" meeting="Launch sync" date="2026-11-25" kind="transcript" at="0:15">' in content
    assert content.endswith("</sources>\n\nQuestion: When is the launch?")


@pytest.mark.parametrize(
    ("stop_reason", "parsed", "match"),
    [
        ("refusal", None, "declined"),
        ("max_tokens", None, "cut off"),
        ("end_turn", None, "no structured answer"),
    ],
)
def test_claude_answerer_bad_stops(stop_reason: str, parsed: Any, match: str) -> None:
    client, _ = _client(_response(parsed, stop_reason))
    with pytest.raises(ExtractionError, match=match):
        qa.ClaudeAnswerer(client).answer("q", _passages())


def test_claude_answerer_maps_api_errors() -> None:
    req = httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
    err = anthropic.RateLimitError("slow down", response=httpx2.Response(429, request=req), body=None)
    client, _ = _client(err)
    with pytest.raises(ExtractionError, match="rate limit") as info:
        qa.ClaudeAnswerer(client).answer("q", _passages())
    assert info.value.retryable


def test_ask_without_passages_does_not_call_the_model() -> None:
    answerer = qa.FakeAnswerer()
    result = qa.ask(answerer, "anything", [])
    assert (result.answer, result.answerable, answerer.calls) == (qa.NOT_FOUND, False, 0)


def test_fake_answerer_quotes_the_matched_line() -> None:
    draft = qa.FakeAnswerer().answer("q", _passages())
    assert draft.answerable
    assert draft.answer.endswith(
        "Move the launch to the 10th [1]. Priya: Sam, can you finish it by Friday? [2]."
    )


def test_build_answerer_uses_fake_in_demo_mode(tmp_path: Path) -> None:
    fake = qa.build_answerer(Settings(extractor="fake", database_url=f"sqlite:///{tmp_path}/x.db"))
    assert isinstance(fake, qa.FakeAnswerer)
    real = qa.build_answerer(
        Settings(extractor="claude", ask_effort="medium", database_url=f"sqlite:///{tmp_path}/x.db")
    )
    assert isinstance(real, qa.ClaudeAnswerer)
    assert real.effort == "medium"


# --- API --------------------------------------------------------------------------------


class ScriptedAnswerer:
    def __init__(self, draft: qa.AnswerDraft | Exception) -> None:
        self.draft = draft
        self.seen: list[tuple[str, list[qa.Passage]]] = []

    def answer(self, question: str, passages: list[qa.Passage]) -> qa.AnswerDraft:
        self.seen.append((question, passages))
        if isinstance(self.draft, Exception):
            raise self.draft
        return self.draft


def _api(settings: Settings, answerer: Any) -> TestClient:
    app = create_app(
        settings,
        transcriber=FakeTranscriber(DEMO_TRANSCRIPT),
        extractor=StubExtractor(),
        answerer=answerer,
    )
    return TestClient(app)


def _seed(client: TestClient) -> str:
    repo: MeetingRepository = client.app.state.container.repo  # type: ignore[attr-defined]
    return _meeting(
        repo,
        "Launch sync",
        [
            ("Priya", "Sam, can you finish the payments SDK upgrade by Friday?"),
            ("Sam", "Yes, I'll have it done by Friday."),
            *FILLER,
        ],
        sample_notes(),
    )


def test_ask_endpoint_returns_answer_with_cited_sources(settings: Settings) -> None:
    answerer = ScriptedAnswerer(qa.AnswerDraft(answer="Sam, by Friday [2] [5].", answerable=True))
    with _api(settings, answerer) as client:
        mid = _seed(client)
        r = client.post("/api/ask", json={"question": "Who is doing the payments SDK upgrade?"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["answer"] == "Sam, by Friday [2]."
    assert body["answerable"] is True
    assert body["citations"] == [2]
    sources = body["sources"]
    assert [s["n"] for s in sources] == list(range(1, len(sources) + 1))
    assert [s["cited"] for s in sources] == [s["n"] == 2 for s in sources]
    assert {s["meeting_id"] for s in sources} == {mid}
    assert all(s["meeting_title"] == "Launch sync" and s["meeting_date"] == "2026-11-25" for s in sources)
    transcript = next(s for s in sources if s["kind"] == "transcript")
    assert transcript["timestamp_s"] == 0.0
    assert transcript["text"].startswith("[0:00] Priya: Sam, can you finish")
    # The model saw exactly the returned sources, in order.
    ((question, passages),) = answerer.seen
    assert question == "Who is doing the payments SDK upgrade?"
    assert [p.text for p in passages] == [s["text"] for s in sources]


def test_ask_endpoint_scoped_to_one_meeting(settings: Settings) -> None:
    answerer = ScriptedAnswerer(qa.AnswerDraft(answer="x [1].", answerable=True))
    with _api(settings, answerer) as client:
        mid = _seed(client)
        repo: MeetingRepository = client.app.state.container.repo  # type: ignore[attr-defined]
        _meeting(repo, "Other", [("Zed", "The payments vendor called again.")])
        r = client.post("/api/ask", json={"question": "payments", "meeting_id": mid})
        missing = client.post("/api/ask", json={"question": "payments", "meeting_id": "nope"})
    assert r.status_code == 200
    assert {s["meeting_id"] for s in r.json()["sources"]} == {mid}
    assert missing.status_code == 404


def test_ask_endpoint_unanswerable_skips_model(settings: Settings) -> None:
    answerer = ScriptedAnswerer(qa.AnswerDraft(answer="unused [1]", answerable=True))
    with _api(settings, answerer) as client:
        _seed(client)
        r = client.post("/api/ask", json={"question": "kubernetes migration timeline"})
    assert r.json() == {
        "question": "kubernetes migration timeline",
        "answer": qa.NOT_FOUND,
        "answerable": False,
        "citations": [],
        "sources": [],
    }
    assert answerer.seen == []


@pytest.mark.parametrize(
    ("error", "code"),
    [
        (ExtractionError("Claude API rate limit reached", retryable=True), 503),
        (ExtractionError("Claude API key is missing or invalid"), 502),
    ],
)
def test_ask_endpoint_maps_model_errors(settings: Settings, error: ExtractionError, code: int) -> None:
    with _api(settings, ScriptedAnswerer(error)) as client:
        _seed(client)
        r = client.post("/api/ask", json={"question": "payments SDK"})
    assert r.status_code == code
    assert r.json()["detail"] == str(error)


@pytest.mark.parametrize(
    "body", [{"question": ""}, {"question": "x" * 501}, {"question": "ok", "extra": 1}, {}]
)
def test_ask_endpoint_validates_input(settings: Settings, body: dict[str, Any]) -> None:
    with _api(settings, ScriptedAnswerer(ExtractionError("unused"))) as client:
        assert client.post("/api/ask", json=body).status_code == 422


def test_ask_endpoint_in_demo_mode_end_to_end(settings: Settings) -> None:
    """Offline demo: upload, wait for notes, ask; the answer cites real passages."""
    app = create_app(settings, transcriber=FakeTranscriber(DEMO_TRANSCRIPT))
    with TestClient(app) as client:
        r = client.post("/api/meetings", files={"file": ("sync.mp3", b"audio")})
        assert r.status_code == 202
        client.app.state.container.queue.join(timeout=10)  # type: ignore[attr-defined]
        body = client.post("/api/ask", json={"question": "Who is doing the payments SDK upgrade?"}).json()
    assert body["answerable"] is True
    assert body["citations"] == [1, 2]
    assert "(Sam) [1]" in body["answer"]

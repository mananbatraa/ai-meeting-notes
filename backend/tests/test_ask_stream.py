"""Streaming answers: the partial-JSON decoder, Claude streaming, SSE endpoint, disconnects."""

from __future__ import annotations

import asyncio
import json
import random
import threading
from collections.abc import Generator, Iterator
from types import SimpleNamespace
from typing import Any

import anthropic
import httpx2
import pytest
from fastapi.testclient import TestClient

from app.api.sse import iterate_closing, sse_event
from app.config import Settings
from app.main import create_app
from app.services import ask as qa
from app.services.extraction import FALLBACK_BETA, ExtractionError
from app.services.transcription import DEMO_TRANSCRIPT, FakeTranscriber

from .test_ask import ScriptedAnswerer, _api, _passages, _response, _seed

# --- AnswerTextStream -------------------------------------------------------------------

_ALPHABET = [*'abc xyz.,[]{}:"\\/\n\t\r\b\f', "é", "—", "日本", "😀", "\u2028", "\x00", "\x1f", "[1]"]


def _feed_in_pieces(raw: str, rng: random.Random) -> tuple[str, list[str]]:
    stream = qa.AnswerTextStream()
    out: list[str] = []
    i = 0
    while i < len(raw):
        step = rng.choice([1, 1, 2, 3, 5, 8, 40])
        out.append(stream.feed(raw[i : i + step]))
        i += step
    return "".join(out), out


@pytest.mark.parametrize("ensure_ascii", [True, False])
@pytest.mark.parametrize("answer_first", [True, False])
def test_decoder_recovers_any_string_from_any_chunking(ensure_ascii: bool, answer_first: bool) -> None:
    rng = random.Random(f"{ensure_ascii}-{answer_first}")
    for _ in range(300):
        text = "".join(rng.choice(_ALPHABET) for _ in range(rng.randint(0, 40)))
        obj = {"answer": text, "answerable": True} if answer_first else {"answerable": True, "answer": text}
        raw = json.dumps(obj, ensure_ascii=ensure_ascii, indent=rng.choice([None, 2]))
        decoded, _ = _feed_in_pieces(raw, rng)
        assert decoded == text, raw


def test_decoder_emits_text_as_it_arrives() -> None:
    stream = qa.AnswerTextStream()
    assert stream.feed('{"answerable": true, "ans') == ""
    assert stream.feed('wer": "Sam owns') == "Sam owns"
    assert stream.feed(" it [1]") == " it [1]"
    # An escape split across chunks waits for its second half.
    assert stream.feed("\\") == ""
    assert stream.feed("n\\u00") == "\n"
    assert stream.feed("e9") == "é"
    assert not stream.done
    assert stream.feed('", "answer": "again"}') == ""
    assert stream.done


def test_decoder_joins_surrogate_pairs_split_across_chunks() -> None:
    raw = json.dumps({"answer": "ok 😀!"})  # "\ud83d\ude00"
    for cut in range(len(raw)):
        stream = qa.AnswerTextStream()
        assert stream.feed(raw[:cut]) + stream.feed(raw[cut:]) == "ok 😀!"


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        # Only the top-level key counts.
        ('{"meta": {"answer": "nested"}, "answer": "top"}', "top"),
        ('{"note": "the \\"answer\\": \\"fake\\"", "answer": "real"}', "real"),
        ('{"list": ["answer", "x"], "answer" : "spaced"}', "spaced"),
        # Lone surrogates can't be represented; they become U+FFFD instead of raising.
        ('{"answer": "a\\ud83d b \\ude00 c"}', "a\ufffd b \ufffd c"),
        ('{"answer": "\\ud83d"}', "\ufffd"),
        ('{"answer": "bad \\uzzzz"}', "bad \ufffd"),
        # Not a string value: nothing to stream.
        ('{"answer": null}', ""),
        ('{"answerable": false}', ""),
    ],
)
def test_decoder_edge_cases(raw: str, expected: str) -> None:
    assert qa.AnswerTextStream().feed(raw) == expected


# --- ClaudeAnswerer.stream_answer ---------------------------------------------------------


class FakeStream:
    def __init__(self, chunks: list[str], final: Any, fail_after: int | None = None) -> None:
        self.chunks = chunks
        self.final = final
        self.fail_after = fail_after
        self.closed = False

    def __enter__(self) -> FakeStream:
        return self

    def __exit__(self, *exc: object) -> None:
        self.closed = True

    def __iter__(self) -> Iterator[SimpleNamespace]:
        yield SimpleNamespace(type="message_start")
        for i, chunk in enumerate(self.chunks):
            if self.fail_after is not None and i == self.fail_after:
                req = httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
                raise anthropic.APIConnectionError(request=req)
            yield SimpleNamespace(type="content_block_delta")
            yield SimpleNamespace(type="text", text=chunk)
        yield SimpleNamespace(type="message_stop")

    def get_final_message(self) -> Any:
        return self.final


class StreamingMessages:
    def __init__(self, stream: FakeStream | Exception) -> None:
        self.stream_ = stream
        self.kwargs: dict[str, Any] = {}

    def stream(self, **kwargs: Any) -> FakeStream:
        self.kwargs = kwargs
        if isinstance(self.stream_, Exception):
            raise self.stream_
        return self.stream_


def _streaming_client(stream: FakeStream | Exception) -> tuple[Any, StreamingMessages]:
    messages = StreamingMessages(stream)
    return SimpleNamespace(beta=SimpleNamespace(messages=messages)), messages


def _json_chunks(draft: qa.AnswerDraft, size: int = 7) -> list[str]:
    raw = draft.model_dump_json()
    return [raw[i : i + size] for i in range(0, len(raw), size)]


def test_claude_stream_yields_answer_text_then_the_draft() -> None:
    draft = qa.AnswerDraft(answerable=True, answer='Sam said "Friday" [2].\nLee agreed [1].')
    stream = FakeStream(_json_chunks(draft), _response(draft))
    client, messages = _streaming_client(stream)

    items = list(qa.ClaudeAnswerer(client, effort="low").stream_answer("When?", _passages()))

    *deltas, last = items
    assert last == draft
    assert all(isinstance(d, str) and d for d in deltas)
    assert len(deltas) > 3
    assert "".join(str(d) for d in deltas) == draft.answer
    assert stream.closed
    # Same request as the non-streaming call.
    kw = messages.kwargs
    assert kw["output_format"] is qa.AnswerDraft
    assert kw["output_config"] == {"effort": "low"}
    assert kw["betas"] == [FALLBACK_BETA]
    assert kw["fallbacks"] == "default"
    assert kw["messages"][0]["content"].endswith("Question: When?")


@pytest.mark.parametrize(
    ("stop_reason", "parsed", "match"),
    [("refusal", None, "declined"), ("max_tokens", None, "cut off"), ("end_turn", None, "no structured")],
)
def test_claude_stream_bad_stops(stop_reason: str, parsed: Any, match: str) -> None:
    client, _ = _streaming_client(FakeStream([], _response(parsed, stop_reason)))
    with pytest.raises(ExtractionError, match=match):
        list(qa.ClaudeAnswerer(client).stream_answer("q", _passages()))


def test_claude_stream_maps_errors_before_and_during_the_stream() -> None:
    req = httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
    err = anthropic.RateLimitError("slow down", response=httpx2.Response(429, request=req), body=None)
    client, _ = _streaming_client(err)
    with pytest.raises(ExtractionError, match="rate limit") as info:
        list(qa.ClaudeAnswerer(client).stream_answer("q", _passages()))
    assert info.value.retryable

    draft = qa.AnswerDraft(answerable=True, answer="Half an answer that never finishes [1].")
    stream = FakeStream(_json_chunks(draft), _response(draft), fail_after=6)
    client, _ = _streaming_client(stream)
    gen = qa.ClaudeAnswerer(client).stream_answer("q", _passages())
    assert next(gen) == "Half a"  # some text streams before the connection drops
    with pytest.raises(ExtractionError, match="could not reach") as info:
        list(gen)
    assert info.value.retryable
    assert stream.closed


def test_closing_the_stream_early_closes_the_api_stream() -> None:
    draft = qa.AnswerDraft(answerable=True, answer="A long answer, word after word after word [1].")
    stream = FakeStream(_json_chunks(draft, size=3), _response(draft))
    client, _ = _streaming_client(stream)
    gen = qa.ClaudeAnswerer(client).stream_answer("q", _passages())
    assert isinstance(next(gen), str)
    assert not stream.closed
    gen.close()
    assert stream.closed


# --- stream_ask ---------------------------------------------------------------------------


def test_stream_ask_grounds_the_finished_answer() -> None:
    answerer = ScriptedAnswerer(qa.AnswerDraft(answerable=True, answer="Sam [2][9]."))
    *deltas, result = qa.stream_ask(answerer, "q", _passages())
    # An answerer without stream_answer sends its whole answer as one delta.
    assert deltas == ["Sam [2][9]."]
    assert isinstance(result, qa.Answer)
    assert (result.answer, result.citations) == ("Sam [2].", [2])


def test_stream_ask_withholds_an_answer_that_cites_nothing() -> None:
    class Unsourced(qa.FakeAnswerer):
        def answer(self, question: str, passages: list[qa.Passage]) -> qa.AnswerDraft:
            return qa.AnswerDraft(answerable=True, answer="Trust me.")

    *deltas, result = qa.stream_ask(Unsourced(), "q", _passages())
    assert deltas == ["Trust ", "me."]
    assert isinstance(result, qa.Answer)
    assert (result.answer, result.answerable) == (qa.NOT_FOUND, False)


def test_stream_ask_without_passages_does_not_call_the_model() -> None:
    answerer = qa.FakeAnswerer()
    assert list(qa.stream_ask(answerer, "q", [])) == [qa.Answer(qa.NOT_FOUND, False)]
    assert answerer.calls == 0


def test_fake_answerer_streams_word_by_word() -> None:
    *deltas, draft = qa.FakeAnswerer().stream_answer("q", _passages())
    assert isinstance(draft, qa.AnswerDraft)
    assert len(deltas) > 5
    assert "".join(str(d) for d in deltas) == draft.answer


# --- SSE endpoint -------------------------------------------------------------------------


def _parse_sse(body: str) -> list[tuple[str, Any]]:
    events = []
    for block in body.strip().split("\n\n"):
        fields = dict(line.split(": ", 1) for line in block.splitlines())
        events.append((fields["event"], json.loads(fields["data"])))
    return events


def test_stream_endpoint_sends_sources_then_text_then_the_grounded_answer(settings: Settings) -> None:
    draft = qa.AnswerDraft(answer="Sam, by Friday [2] [5].", answerable=True)
    with _api(settings, ScriptedAnswerer(draft)) as client:
        _seed(client)
        q = {"question": "Who is doing the payments SDK upgrade?"}
        plain = client.post("/api/ask", json=q).json()
        r = client.post("/api/ask/stream", json=q)

    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/event-stream")
    assert r.headers["cache-control"] == "no-cache"
    assert r.headers["x-accel-buffering"] == "no"
    events = _parse_sse(r.text)
    names = [name for name, _ in events]
    assert names[0] == "sources"
    assert names[-1] == "answer"
    assert set(names[1:-1]) == {"delta"}
    # Sources arrive first, before anything is cited.
    sources = events[0][1]["sources"]
    assert [s["n"] for s in sources] == [s["n"] for s in plain["sources"]]
    assert not any(s["cited"] for s in sources)
    # Raw text streams; the final event is exactly what /api/ask returns.
    assert "".join(data["text"] for name, data in events if name == "delta") == draft.answer
    assert events[-1][1] == plain


def test_stream_endpoint_reports_model_errors_as_an_event(settings: Settings) -> None:
    error = ExtractionError("Claude API rate limit reached", retryable=True)
    with _api(settings, ScriptedAnswerer(error)) as client:
        _seed(client)
        r = client.post("/api/ask/stream", json={"question": "payments SDK"})
    assert r.status_code == 200
    events = _parse_sse(r.text)
    assert [name for name, _ in events] == ["sources", "error"]
    assert events[1][1] == {"status": 503, "detail": "Claude API rate limit reached"}


def test_stream_endpoint_unanswerable_and_bad_requests(settings: Settings) -> None:
    answerer = ScriptedAnswerer(qa.AnswerDraft(answer="unused [1]", answerable=True))
    with _api(settings, answerer) as client:
        _seed(client)
        r = client.post("/api/ask/stream", json={"question": "kubernetes migration timeline"})
        missing = client.post("/api/ask/stream", json={"question": "x", "meeting_id": "nope"})
        invalid = client.post("/api/ask/stream", json={"question": ""})
    assert _parse_sse(r.text) == [
        ("sources", {"sources": []}),
        (
            "answer",
            {
                "question": "kubernetes migration timeline",
                "answer": qa.NOT_FOUND,
                "answerable": False,
                "citations": [],
                "sources": [],
            },
        ),
    ]
    assert answerer.seen == []
    assert missing.status_code == 404
    assert invalid.status_code == 422


def test_stream_endpoint_in_demo_mode_end_to_end(settings: Settings) -> None:
    app = create_app(settings, transcriber=FakeTranscriber(DEMO_TRANSCRIPT))
    with TestClient(app) as client:
        client.app.state.container.answerer.delay_s = 0  # type: ignore[attr-defined]
        assert client.post("/api/meetings", files={"file": ("sync.mp3", b"audio")}).status_code == 202
        client.app.state.container.queue.join(timeout=10)  # type: ignore[attr-defined]
        r = client.post("/api/ask/stream", json={"question": "Who is doing the payments SDK upgrade?"})
    events = _parse_sse(r.text)
    deltas = [data["text"] for name, data in events if name == "delta"]
    assert len(deltas) > 5
    final = events[-1][1]
    assert final["answerable"] is True
    assert final["citations"] == [1, 2]
    assert "".join(deltas) == final["answer"]


def test_sse_event_is_one_json_line() -> None:
    assert sse_event("delta", {"text": "a\nb é"}) == 'event: delta\ndata: {"text":"a\\nb é"}\n\n'


# --- client disconnects -------------------------------------------------------------------


def test_iterate_closing_closes_the_generator_when_the_consumer_stops() -> None:
    closed = threading.Event()

    def events() -> Generator[str, None, None]:
        try:
            yield from ("a", "b", "c")
        finally:
            closed.set()

    async def main() -> list[str]:
        it = iterate_closing(events())
        got = [await it.__anext__()]
        await it.aclose()
        return got

    assert asyncio.run(main()) == ["a"]
    assert closed.is_set()


def test_iterate_closing_closes_after_the_step_in_flight_when_cancelled() -> None:
    """Disconnect while a worker thread waits for the next token: close once it returns."""
    release = threading.Event()
    waiting = threading.Event()
    closed = threading.Event()

    def events() -> Generator[str, None, None]:
        try:
            yield "first"
            waiting.set()
            release.wait(5)
            yield "second"
            yield "never read"
        finally:
            closed.set()

    async def main() -> list[str]:
        got: list[str] = []

        async def consume() -> None:
            async for item in iterate_closing(events()):
                got.append(item)

        task = asyncio.create_task(consume())
        await asyncio.to_thread(waiting.wait, 5)
        task.cancel()
        await asyncio.sleep(0.05)
        assert not closed.is_set()  # the blocked step still holds the generator
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        return got

    assert asyncio.run(main()) == ["first"]
    assert closed.is_set()


# --- the real SDK, over a mocked HTTP transport -------------------------------------------


def _sse_body(answer_json: str, stop_reason: str = "end_turn") -> bytes:
    def ev(name: str, data: dict[str, Any]) -> str:
        return f"event: {name}\ndata: {json.dumps(data)}\n\n"

    message: dict[str, Any] = {
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "model": "claude-opus-5-5",
        "content": [],
        "stop_reason": None,
        "stop_sequence": None,
        "usage": {"input_tokens": 900, "output_tokens": 1},
    }
    parts = [
        ev("message_start", {"type": "message_start", "message": message}),
        ev(
            "content_block_start",
            {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        ),
    ]
    for i in range(0, len(answer_json), 5):
        delta = {"type": "text_delta", "text": answer_json[i : i + 5]}
        parts.append(ev("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": delta}))
    parts += [
        ev("content_block_stop", {"type": "content_block_stop", "index": 0}),
        ev(
            "message_delta",
            {
                "type": "message_delta",
                "delta": {"stop_reason": stop_reason, "stop_sequence": None},
                "usage": {"output_tokens": 40},
            },
        ),
        ev("message_stop", {"type": "message_stop"}),
    ]
    return "".join(parts).encode()


def test_claude_stream_with_the_real_sdk() -> None:
    draft = qa.AnswerDraft(answerable=True, answer="Moved to the 10th [1], Sam owns it [2] — ok 😀.")
    requests: list[dict[str, Any]] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        requests.append(json.loads(request.content))
        return httpx2.Response(
            200, headers={"content-type": "text/event-stream"}, content=_sse_body(draft.model_dump_json())
        )

    client = anthropic.Anthropic(
        api_key="test", http_client=httpx2.Client(transport=httpx2.MockTransport(handler)), max_retries=0
    )
    *deltas, final = qa.ClaudeAnswerer(client).stream_answer("When?", _passages())

    assert final == draft
    assert "".join(str(d) for d in deltas) == draft.answer
    (body,) = requests
    assert body["stream"] is True
    assert body["output_config"]["format"]["type"] == "json_schema"

"""HTTP API. Processing is asynchronous: create a meeting, then poll its status."""

from __future__ import annotations

import datetime as dt
import uuid
from collections.abc import Callable, Generator
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile, status
from fastapi.responses import PlainTextResponse, StreamingResponse

from ..db import NotesNotReadyError
from ..schemas import (
    ActionItemCreate,
    ActionItemInbox,
    ActionItemPatch,
    ActionItemStatus,
    AskAnswer,
    AskIn,
    AskSource,
    JobStatus,
    MeetingDetail,
    MeetingList,
    MeetingSummary,
    SearchResults,
    StoredNotes,
    TrackedActionItem,
    TranscriptIn,
)
from ..services.ask import Answer, Passage, ask, stream_ask
from ..services.export import to_markdown
from ..services.extraction import ExtractionError
from ..services.pipeline import IN_FLIGHT
from ..services.search import DocKind
from ..services.transcript_parser import parse_transcript
from .deps import AppContainer, get_container
from .sse import SSE_HEADERS, iterate_closing, sse_event

router = APIRouter(prefix="/api")

AUDIO_EXTENSIONS = frozenset(
    {".mp3", ".wav", ".m4a", ".mp4", ".webm", ".ogg", ".oga", ".opus", ".flac", ".aac", ".mov", ".mkv"}
)
TRANSCRIPT_EXTENSIONS = frozenset({".txt", ".vtt", ".srt"})
MAX_TRANSCRIPT_BYTES = 5 * 1024 * 1024
CHUNK = 1024 * 1024

Container = Annotated[AppContainer, Depends(get_container)]


def _safe_filename(name: str | None) -> str:
    base = Path(name or "upload").name.strip() or "upload"
    return base[:255]


def _today() -> dt.date:
    return dt.date.today()


@router.post("/meetings", status_code=status.HTTP_202_ACCEPTED, response_model=MeetingSummary)
async def upload_meeting(
    c: Container,
    file: Annotated[UploadFile, File(description="Meeting audio/video, or a .txt/.vtt/.srt transcript")],
    meeting_date: Annotated[dt.date | None, Form()] = None,
    title: Annotated[str | None, Form(max_length=200)] = None,
) -> MeetingSummary:
    filename = _safe_filename(file.filename)
    ext = Path(filename).suffix.lower()
    date = meeting_date or _today()
    title = (title or "").strip() or None

    if ext in TRANSCRIPT_EXTENSIONS:
        raw = await file.read(MAX_TRANSCRIPT_BYTES + 1)
        if len(raw) > MAX_TRANSCRIPT_BYTES:
            raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "transcript file is too large")
        try:
            transcript = parse_transcript(raw.decode("utf-8-sig"))
        except UnicodeDecodeError as e:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "transcript must be UTF-8 text") from e
        except ValueError as e:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(e)) from e
        meeting = c.repo.create(filename=filename, meeting_date=date, title=title, transcript=transcript)
        c.queue.submit(meeting.id)
        return meeting

    if ext not in AUDIO_EXTENSIONS:
        allowed = ", ".join(sorted(AUDIO_EXTENSIONS | TRANSCRIPT_EXTENSIONS))
        raise HTTPException(
            status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            f"unsupported file type {ext or '(none)'}; allowed: {allowed}",
        )

    limit = c.settings.max_upload_mb * 1024 * 1024
    c.settings.upload_dir.mkdir(parents=True, exist_ok=True)
    dest = c.settings.upload_dir / f"{uuid.uuid4()}{ext}"
    size = 0
    try:
        with dest.open("wb") as out:
            while chunk := await file.read(CHUNK):
                size += len(chunk)
                if size > limit:
                    raise HTTPException(
                        status.HTTP_413_CONTENT_TOO_LARGE, f"file exceeds {c.settings.max_upload_mb} MB"
                    )
                out.write(chunk)
        if size == 0:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "uploaded file is empty")
    except BaseException:
        dest.unlink(missing_ok=True)
        raise

    meeting = c.repo.create(filename=filename, meeting_date=date, title=title, audio_path=str(dest))
    c.queue.submit(meeting.id)
    return meeting


@router.post("/meetings/transcript", status_code=status.HTTP_202_ACCEPTED, response_model=MeetingSummary)
def submit_transcript(c: Container, body: TranscriptIn) -> MeetingSummary:
    try:
        transcript = parse_transcript(body.text)
    except ValueError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(e)) from e
    meeting = c.repo.create(
        filename="pasted-transcript.txt",
        meeting_date=body.meeting_date or _today(),
        title=(body.title or "").strip() or None,
        transcript=transcript,
    )
    c.queue.submit(meeting.id)
    return meeting


@router.get("/meetings", response_model=MeetingList)
def list_meetings(
    c: Container,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> MeetingList:
    items, total = c.repo.list_meetings(limit=limit, offset=offset)
    return MeetingList(items=items, total=total)


def _get_or_404(c: AppContainer, meeting_id: str) -> MeetingDetail:
    meeting = c.repo.get(meeting_id)
    if meeting is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "meeting not found")
    return meeting


@router.get("/meetings/{meeting_id}", response_model=MeetingDetail)
def get_meeting(c: Container, meeting_id: str) -> MeetingDetail:
    return _get_or_404(c, meeting_id)


@router.get("/meetings/{meeting_id}/markdown", response_class=PlainTextResponse)
def export_markdown(c: Container, meeting_id: str) -> PlainTextResponse:
    meeting = _get_or_404(c, meeting_id)
    if meeting.notes is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "notes are not ready yet")
    return PlainTextResponse(
        to_markdown(meeting),
        media_type="text/markdown; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="meeting-{meeting.id[:8]}.md"'},
    )


@router.post(
    "/meetings/{meeting_id}/retry", status_code=status.HTTP_202_ACCEPTED, response_model=MeetingSummary
)
def retry_meeting(c: Container, meeting_id: str) -> MeetingDetail:
    meeting = _get_or_404(c, meeting_id)
    if meeting.status != JobStatus.failed:
        raise HTTPException(
            status.HTTP_409_CONFLICT, f"only failed meetings can be retried (status: {meeting.status})"
        )
    if meeting.transcript is None and not c.repo.get_audio_path(meeting_id):
        raise HTTPException(status.HTTP_409_CONFLICT, "the audio for this meeting is gone; upload it again")
    c.repo.set_status(meeting_id, JobStatus.queued)
    c.queue.submit(meeting_id)
    return _get_or_404(c, meeting_id)


@router.delete("/meetings/{meeting_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_meeting(c: Container, meeting_id: str) -> None:
    meeting = _get_or_404(c, meeting_id)
    if meeting.status in IN_FLIGHT and c.queue.is_active(meeting_id):
        raise HTTPException(status.HTTP_409_CONFLICT, "meeting is still processing")
    audio = c.repo.get_audio_path(meeting_id)
    c.repo.delete(meeting_id)
    if audio:
        Path(audio).unlink(missing_ok=True)


def _edit_notes[T](c: AppContainer, meeting_id: str, mutate: Callable[[StoredNotes], T]) -> T:
    try:
        return c.repo.update_notes(meeting_id, mutate)
    except KeyError as e:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "meeting not found") from e
    except NotesNotReadyError as e:
        raise HTTPException(status.HTTP_409_CONFLICT, "notes are not ready yet") from e


def _find(notes: StoredNotes, item_id: str) -> int:
    for i, item in enumerate(notes.action_items):
        if item.id == item_id:
            return i
    raise HTTPException(status.HTTP_404_NOT_FOUND, "action item not found")


@router.post(
    "/meetings/{meeting_id}/action-items",
    status_code=status.HTTP_201_CREATED,
    response_model=TrackedActionItem,
)
def add_action_item(c: Container, meeting_id: str, body: ActionItemCreate) -> TrackedActionItem:
    """Add an action item the extraction missed."""

    def add(notes: StoredNotes) -> TrackedActionItem:
        item = TrackedActionItem(**body.model_dump(), edited=True)
        notes.action_items.append(item)
        return item

    return _edit_notes(c, meeting_id, add)


@router.patch("/meetings/{meeting_id}/action-items/{item_id}", response_model=TrackedActionItem)
def update_action_item(
    c: Container, meeting_id: str, item_id: str, body: ActionItemPatch
) -> TrackedActionItem:
    """Check an item off, or correct what the extraction got wrong (owner, due date, ...)."""
    changes = body.model_dump(exclude_unset=True)
    if isinstance(changes.get("owner"), str):
        changes["owner"] = changes["owner"].strip() or None

    def patch(notes: StoredNotes) -> TrackedActionItem:
        i = _find(notes, item_id)
        current = notes.action_items[i]
        content_changed = any(k != "done" and getattr(current, k) != v for k, v in changes.items())
        updated = TrackedActionItem.model_validate(
            {**current.model_dump(), **changes, "edited": current.edited or content_changed}
        )
        notes.action_items[i] = updated
        return updated

    return _edit_notes(c, meeting_id, patch)


@router.delete("/meetings/{meeting_id}/action-items/{item_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_action_item(c: Container, meeting_id: str, item_id: str) -> None:
    def remove(notes: StoredNotes) -> None:
        del notes.action_items[_find(notes, item_id)]

    _edit_notes(c, meeting_id, remove)


@router.get("/search", response_model=SearchResults)
def search_meetings(
    c: Container,
    q: Annotated[
        str, Query(min_length=1, max_length=500, description='Words to find; "quotes" for a phrase')
    ],
    kind: Annotated[list[DocKind] | None, Query(description="Only these parts of a meeting")] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> SearchResults:
    """Search every meeting's notes and transcript, best match first, with highlighted snippets."""
    return c.repo.search(q, kinds=frozenset(kind) if kind else None, limit=limit, offset=offset)


def _ask_sources(passages: list[Passage], cited: set[int]) -> list[AskSource]:
    return [
        AskSource(
            n=n,
            meeting_id=p.meeting_id,
            meeting_title=p.meeting_title,
            meeting_date=dt.date.fromisoformat(p.meeting_date),
            kind=p.kind.value,
            ref=p.ref,
            timestamp_s=p.timestamp_s,
            text=p.text,
            cited=n in cited,
        )
        for n, p in enumerate(passages, start=1)
    ]


def _ask_answer(question: str, result: Answer, passages: list[Passage]) -> AskAnswer:
    return AskAnswer(
        question=question,
        answer=result.answer,
        answerable=result.answerable,
        citations=result.citations,
        sources=_ask_sources(passages, set(result.citations)),
    )


def _model_error_status(e: ExtractionError) -> int:
    return status.HTTP_503_SERVICE_UNAVAILABLE if e.retryable else status.HTTP_502_BAD_GATEWAY


def _ask_passages(c: AppContainer, body: AskIn) -> list[Passage]:
    if body.meeting_id is not None and not c.repo.exists(body.meeting_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "meeting not found")
    return c.repo.retrieve_passages(body.question, meeting_id=body.meeting_id, k=c.settings.ask_max_sources)


@router.post("/ask", response_model=AskAnswer)
def ask_meetings(c: Container, body: AskIn) -> AskAnswer:
    """Answer a question from your meetings, citing the notes and transcript lines it used.

    Retrieves the best passages (BM25), asks Claude to answer only from them with ``[n]``
    citations, then drops citations to passages it was not given. ``answerable`` is false
    when the meetings don't say.
    """
    passages = _ask_passages(c, body)
    try:
        result = ask(c.answerer, body.question, passages)
    except ExtractionError as e:
        raise HTTPException(_model_error_status(e), str(e)) from e
    return _ask_answer(body.question, result, passages)


@router.post(
    "/ask/stream",
    response_class=StreamingResponse,
    responses={200: {"content": {"text/event-stream": {}}, "description": "Server-sent events"}},
)
def ask_meetings_stream(c: Container, body: AskIn) -> StreamingResponse:
    """``/api/ask`` as server-sent events, so the answer appears while it is written.

    Events, in order: ``sources`` (every passage the model will read, right after
    retrieval and before the model is called), ``delta`` (``{"text"}``, answer text as it
    is written, citations not yet checked), then exactly one of ``answer`` (the grounded
    answer, same body as ``/api/ask``, which replaces the streamed text) or ``error``
    (``{"status", "detail"}``, the status ``/api/ask`` would have returned). Unknown
    meetings and invalid input still fail with a normal 404/422 before the stream starts.
    """
    passages = _ask_passages(c, body)
    question = body.question

    def events() -> Generator[str, None, None]:
        sources = _ask_sources(passages, set())
        yield sse_event("sources", {"sources": [s.model_dump(mode="json") for s in sources]})
        try:
            for item in stream_ask(c.answerer, question, passages):
                if isinstance(item, str):
                    yield sse_event("delta", {"text": item})
                else:
                    answer = _ask_answer(question, item, passages)
                    yield sse_event("answer", answer.model_dump(mode="json"))
        except ExtractionError as e:
            yield sse_event("error", {"status": _model_error_status(e), "detail": str(e)})

    return StreamingResponse(iterate_closing(events()), media_type="text/event-stream", headers=SSE_HEADERS)


@router.get("/action-items", response_model=ActionItemInbox)
def list_action_items(
    c: Container,
    status_: Annotated[ActionItemStatus, Query(alias="status")] = ActionItemStatus.open,
    owner: Annotated[str | None, Query(max_length=100, description="Case-insensitive owner name")] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> ActionItemInbox:
    """Action items from every meeting, overdue and soonest first, for a follow-up view."""
    return c.repo.action_items(today=_today(), status=status_, owner=owner, limit=limit, offset=offset)


@router.get("/config")
def public_config(c: Container) -> dict[str, object]:
    """What the frontend needs to know: limits and whether we're in offline demo mode."""
    return {
        "max_upload_mb": c.settings.max_upload_mb,
        "audio_extensions": sorted(AUDIO_EXTENSIONS),
        "transcript_extensions": sorted(TRANSCRIPT_EXTENSIONS),
        "demo_mode": c.settings.extractor == "fake" or c.settings.transcriber == "fake",
    }

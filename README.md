# AI Meeting Notes

Upload a meeting recording and get notes people can act on: a summary, the decisions
that were actually made, and action items with owners and real due dates. Audio is
transcribed locally with [faster-whisper](https://github.com/SYSTRAN/faster-whisper);
the notes come from the Claude API using **structured outputs**, so the response is
constrained to a JSON schema and parsed straight into a validated Pydantic model.

![Notes for a meeting: summary, action items with owners and due dates, decisions, and a transcript with the cited line highlighted](docs/notes.png)

**Features**

- Upload audio/video (mp3, m4a, wav, webm, mp4, …) or a transcript (`.vtt`, `.srt`, `.txt`), or paste text.
- Background processing with live progress (queued → transcribing → writing notes → done).
- Action items with owner, ISO due date, and priority. "By Friday" becomes `2026-11-27`
  because the meeting date is part of the prompt.
- Every decision and action item links back to the moment in the transcript it came from.
- **Grounding check:** owners nobody mentioned, due dates before the meeting, and
  timestamps past the end of the recording are cleared instead of trusted.
- Check action items off, fix an owner or date the model got wrong, add ones it missed;
  filter by owner or hide done items; copy or download the notes as Markdown.
- **Search every meeting** at once: notes, decisions, action items and transcript lines,
  ranked by relevance with the matching words highlighted. A hit opens the meeting at
  that moment in the transcript.
- **Ask your meetings** a question ("What did we decide about the launch date?") and get
  a short answer where every claim cites the note or transcript lines it came from; a
  citation opens that meeting at that moment. If the meetings don't say, it says so.
  The answer streams in as Claude writes it, with citation chips appearing as each
  `[n]` completes.
- **One action item list across all meetings**: overdue first, filter by owner, check
  items off without opening each meeting.
- Long meetings (workshops, offsites) are summarised in overlapping parts and merged,
  instead of being truncated or refused.
- Failed jobs keep their audio and transcript and can be retried; work in flight when the
  server stops is picked up again on restart.
- Offline demo mode (no API key, no model download) for trying the UI.

| Search across meetings | Action items from every meeting |
|---|---|
| ![Search results for "payments sdk": hits grouped by meeting, with the matched words highlighted and a timestamp for transcript lines](docs/search.png) | ![Open action items from three meetings, overdue ones flagged, with an owner filter](docs/action-items.png) |

![Ask your meetings: a question, an answer with numbered citation chips, and the cited key point and transcript lines below it (offline demo answerer shown)](docs/ask.png)

## Architecture

```mermaid
flowchart LR
    UI["React + TS SPA<br/>(Vite, nginx)"] -- "POST /api/meetings<br/>multipart upload" --> API
    UI -- "GET /api/meetings/{id}<br/>poll every 1.5s" --> API
    subgraph Backend["FastAPI backend"]
        API["API routes<br/>validation, size limits"] -- "submit(id)" --> Q["JobQueue<br/>thread pool"]
        Q --> P["MeetingProcessor"]
        P -- "1. transcribe" --> W["faster-whisper<br/>(CTranslate2, int8)"]
        P -- "2. extract" --> C["ClaudeExtractor<br/>messages.parse(output_format=MeetingNotes)"]
        C --> G["ground_notes()<br/>drop unsupported owners/dates"]
        API & P <--> DB[("SQLite<br/>status, transcript, notes<br/>+ FTS5 search index")]
    end
    C -- "HTTPS" --> Claude["Claude API"]
```

```mermaid
stateDiagram-v2
    [*] --> queued: upload
    queued --> transcribing: audio
    queued --> extracting: transcript file / pasted text
    transcribing --> extracting
    extracting --> completed
    transcribing --> failed
    extracting --> failed
    failed --> queued: POST /retry
```

| Path | What it does |
|---|---|
| `backend/app/api/routes.py` | Upload (streamed to disk with a size cap), paste, list, detail, retry, delete, Markdown export, action item editing, ask (JSON and server-sent events) |
| `backend/app/api/sse.py` | Server-sent event framing; runs a blocking answer stream in the thread pool and closes it (and the upstream Claude stream) when the browser disconnects |
| `backend/app/services/transcription.py` | `Transcriber` protocol; faster-whisper implementation, loaded lazily and shared across threads |
| `backend/app/services/transcript_parser.py` | WebVTT / SRT / `Speaker: text` parsing, and the `[m:ss] Speaker: text` rendering sent to Claude |
| `backend/app/services/extraction.py` | Prompts, Claude call, map-reduce for long meetings, error mapping, grounding check, offline demo extractor |
| `backend/app/services/search.py` | FTS5 search index: one document per note item and transcript line, safe query building, BM25 ranking, snippets |
| `backend/app/services/ask.py` | Ask your meetings: question -> BM25 passage retrieval (per-meeting cap, transcript windows), Claude answer with `[n]` citations, citation grounding, offline demo answerer |
| `backend/app/services/chunking.py` | Splits long transcripts into overlapping, segment-aligned windows |
| `backend/app/services/pipeline.py` | Per-meeting state machine and the bounded worker pool |
| `backend/app/schemas.py` | `MeetingNotes` and friends: the API contract *and* the JSON schema sent to Claude |
| `frontend/src` | Upload panel, polling hook, notes view, action-item table, transcript view |

## Running it

### Docker (everything)

```bash
cp backend/.env.example .env        # then set ANTHROPIC_API_KEY
docker compose up --build
open http://localhost:8080
```

The first transcription downloads the Whisper model (`base`, ~150 MB) into the
`whisper-models` volume. Set `AMN_WHISPER_MODEL=small` or `large-v3` for better accuracy
at the cost of speed.

No API key? `AMN_EXTRACTOR=fake AMN_TRANSCRIBER=fake docker compose up` runs the full UI
offline with a built-in demo meeting.

### Local development

```bash
# backend (Python 3.12+, uv)
cd backend
uv sync --extra whisper
ANTHROPIC_API_KEY=sk-ant-... uv run uvicorn app.main:create_app --factory --reload

# frontend (Node 22) - proxies /api to :8000
cd frontend
npm install
npm run dev                          # http://localhost:5173
```

### API

```bash
curl -F file=@standup.m4a -F meeting_date=2026-11-25 localhost:8000/api/meetings
# {"id":"55ca…","status":"queued",…}
curl localhost:8000/api/meetings/55ca…            # poll until "completed"
curl localhost:8000/api/meetings/55ca…/markdown   # notes as Markdown
```

Action items can be corrected after extraction:

```bash
curl -X PATCH -H 'content-type: application/json' -d '{"done": true}' \
  localhost:8000/api/meetings/55ca…/action-items/3f9a…      # check off
curl -X PATCH -H 'content-type: application/json' -d '{"owner": "Priya", "due_date": null}' \
  localhost:8000/api/meetings/55ca…/action-items/3f9a…      # fix owner, clear date
curl -X POST -H 'content-type: application/json' -d '{"task": "Book the retro"}' \
  localhost:8000/api/meetings/55ca…/action-items            # add one the model missed
```

Search and the cross-meeting action item list:

```bash
curl 'localhost:8000/api/search?q=payments+sdk'              # words: all must match, prefixes ok
curl 'localhost:8000/api/search?q="launch+brief"&kind=action_item&kind=decision'   # phrase, filtered
# {"query":"payments sdk","total":12,"items":[{"meeting_id":"55ca…","kind":"transcript",
#   "timestamp_s":15.0,"snippet":[{"text":"Sam, can you finish the ","match":false},
#   {"text":"payments","match":true}, …]}, …]}
curl 'localhost:8000/api/action-items?status=open&owner=sam'  # overdue first; also returns all owners
```

Ask a question (optionally `"meeting_id"` to ask about one meeting):

```bash
curl -X POST -H 'content-type: application/json' \
  -d '{"question": "Who is doing the payments SDK upgrade?"}' localhost:8000/api/ask
# {"answer":"Sam, by Friday; it blocks the Android release [1][2].","answerable":true,
#  "citations":[1,2],"sources":[{"n":1,"meeting_title":"Mobile launch weekly sync",
#  "kind":"action_item","timestamp_s":15.0,"text":"Finish the payments SDK upgrade (Sam)",
#  "cited":true}, …]}
```

Or stream it as [server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html),
which is what the web app uses:

```bash
curl -N -X POST -H 'content-type: application/json' \
  -d '{"question": "Who is doing the payments SDK upgrade?"}' localhost:8000/api/ask/stream
# event: sources   data: {"sources":[…]}          every passage, before the model starts
# event: delta     data: {"text":"Sam, by Fri"}   answer text as it is written (many)
# event: answer    data: {…same body as /api/ask} grounded answer; replaces the streamed text
# (or event: error data: {"status":503,"detail":"Claude API rate limit reached"})
```

Interactive docs at `http://localhost:8000/docs`.

### Configuration

All settings are environment variables (see [`backend/.env.example`](backend/.env.example)).

| Variable | Default | |
|---|---|---|
| `ANTHROPIC_API_KEY` | | Required when `AMN_EXTRACTOR=claude` |
| `AMN_CLAUDE_MODEL` | `claude-opus-5-5` | |
| `AMN_CLAUDE_EFFORT` | `medium` | `low` … `max`; higher is slower and more careful |
| `AMN_ASK_EFFORT` / `AMN_ASK_MAX_SOURCES` | `low` / `12` | Effort for "Ask your meetings" answers; passages sent per question |
| `AMN_WHISPER_MODEL` | `base` | Any faster-whisper model name |
| `AMN_WHISPER_DEVICE` / `AMN_WHISPER_COMPUTE_TYPE` | `auto` / `int8` | `cuda` + `float16` on a GPU |
| `AMN_MAX_UPLOAD_MB` | `200` | |
| `AMN_CHUNK_CHARS` | `200000` | Longer transcripts are summarised in parts and merged |
| `AMN_CHUNK_OVERLAP_SEGMENTS` / `AMN_CHUNK_CONCURRENCY` | `3` / `4` | Overlap between parts; parts sent in parallel |
| `AMN_MAX_TRANSCRIPT_CHARS` | `2000000` | Hard cap; longer transcripts are refused, never truncated |
| `AMN_WORKER_CONCURRENCY` | `2` | Meetings processed in parallel |
| `AMN_DELETE_AUDIO_AFTER_PROCESSING` | `true` | Audio is kept only until notes succeed |
| `AMN_EXTRACTOR` / `AMN_TRANSCRIBER` | `claude` / `whisper` | `fake` for offline demo mode |

## Design decisions

- **Structured outputs over "please reply in JSON".** `MeetingNotes` is a Pydantic model
  with `extra="forbid"` and field descriptions; the SDK turns it into the JSON schema the
  API decodes against, and returns a parsed instance. There is no regex extraction or
  JSON repair step, and the same model is the HTTP response schema, so the contract is
  defined once.
- **Validate, then ground.** A schema guarantees shape, not truth. After parsing,
  `ground_notes()` checks the content against the transcript: an owner must appear as a
  whole word in the meeting, a due date can't precede it, a timestamp can't be past the
  end. Unsupported values are cleared (and logged), because a blank owner is less harmful
  than a wrong one.
- **Relative dates are resolved by the model, with the anchor in the prompt.** The prompt
  states the meeting date and weekday, and defines "next week" as the following Monday.
  The user sets the meeting date on upload; it defaults to today.
- **Timestamps in the transcript.** The model sees `[m:ss] Speaker: text`, so it can cite
  where each decision happened; the UI uses that to jump to and highlight the line.
- **Long meetings: map-reduce, never truncate.** A transcript over `AMN_CHUNK_CHARS`
  (~50k tokens) is split on segment boundaries into windows that overlap by a few
  lines, so an item assigned across a boundary is seen whole by one window. Each window
  is summarised concurrently with the same schema, grounded against *its own* text (so a
  part cannot invent an owner that the merge then "confirms"), and a second call merges
  the parts: de-duplicating overlap, keeping only the final version of a reversed
  decision, and dropping questions answered later. The merged notes are grounded again
  against the whole meeting. Only past a hard cap (`AMN_MAX_TRANSCRIPT_CHARS`, ~40 hours
  of speech) is a transcript refused, with a clear error instead of silently dropping
  its end, which is usually where the action items are.

```mermaid
flowchart LR
    T["Long transcript"] --> S["chunk_transcript()<br/>segment-aligned windows<br/>with overlap"]
    S --> P1["part 1 -> notes"] & P2["part 2 -> notes"] & P3["part N -> notes"]
    P1 & P2 & P3 --> G1["ground each part<br/>against its window"]
    G1 --> M["merge call<br/>MERGE_PROMPT"]
    M --> G2["ground against<br/>whole transcript"]
```
- **Failure handling.** API errors are mapped to user-facing messages and a `retryable`
  flag (rate limits, 5xx, network); the SDK also retries transient errors itself. Refusals
  and `max_tokens` cut-offs are surfaced, never parsed. Server-side refusal fallbacks are
  enabled (`fallbacks="default"`). Unexpected exceptions are logged with a stack trace but
  shown to users as a generic message.
- **Simple, restart-safe jobs.** Whisper and the Claude call are blocking, so a bounded
  `ThreadPoolExecutor` is enough at this scale and needs no broker. All state is in the
  database, not the queue: on startup anything left `queued`/`transcribing`/`extracting`
  is re-queued. Swapping in Celery/RQ later only touches `JobQueue`.
- **People get the last word on action items.** The schema sent to Claude (`ActionItem`)
  has no `id`/`done` fields, so the model can't fill them in; stored notes use a subclass
  (`TrackedActionItem`) that adds a stable id, `done`, and an `edited` flag set when a
  person changes extracted content (checking an item off doesn't count). Edits are an
  atomic read-modify-write of the notes JSON under a lock, so concurrent clicks can't
  lose updates (there's a test that fails without the lock). In the UI, checking off is
  optimistic and rolls back if the server refuses.
- **Search is SQLite FTS5, not a second service.** Each meeting is split into small
  documents (title, summary, each key point, decision, action item, open question and
  transcript line) in a plain `search_docs` table, with an external-content FTS5 index
  kept in sync by triggers. Small documents make BM25 rank a precise line over a long
  summary that mentions the word once, and each one remembers its timestamp, so a hit can
  open the transcript at that line. Re-indexing happens in the same transaction as the
  write, per meeting and per part (an action item edit re-indexes the notes, not a
  two-hour transcript), and `ON DELETE CASCADE` removes a deleted meeting's documents
  through an index instead of a scan of the FTS table. Typed queries are rebuilt as
  quoted prefix terms and phrases, so FTS5 syntax (`NEAR(`, `col:`, a stray `"`) can't
  raise; highlights come back as `{text, match}` parts that the UI renders as text, never
  HTML. Existing databases are indexed on startup, and bumping `INDEX_VERSION` rebuilds
  the index. Porter stemming means "launches" finds "launch".
  `scripts/bench_search.py` (200 meetings, ~100k documents, one CI-class vCPU):

  | Operation | p50 | p95 |
  |---|---|---|
  | Search, rare phrase (1.3k matches) | 15 ms | 22 ms |
  | Search, common word (39k matches, 40% of documents) | 54 ms | 60 ms |
  | Edit an action item + re-index that meeting's notes | 2.4 ms | 3.3 ms |
  | Action item list across all 200 meetings | 8.8 ms | 9.7 ms |

- **Ask your meetings is RAG on the search index, with citations that are checked.**
  No embeddings service: the question's content words (stop words dropped) become an
  FTS5 `OR` query ranked by BM25 over the same per-line documents search uses. At most 4
  passages per meeting (so one long meeting can't crowd out the rest), and a transcript
  hit is widened to the line before and after, because "I will." means nothing without
  the question it answers; overlapping windows merge, up to 7 lines. Claude gets the
  numbered passages (meeting, date, kind and timestamp as tag attributes, which can't
  break out of the tag) and returns `{answerable, answer}` through structured outputs,
  with `[n]` after each claim. Then the answer is grounded like the notes: citations of
  passages that weren't sent are removed, and an answer that says it is supported but
  cites nothing valid is withheld and replaced by "couldn't find it". A question with no
  matching passage never reaches the model. Retrieval over the 100k-document benchmark
  index takes ~57 ms p50, small next to the model call.
- **Answers stream, and grounding still has the last word.** `POST /api/ask/stream`
  sends the retrieved sources first (so the page can say "Reading 9 passages…" before
  the model starts), then the answer text as it is generated, then the grounded answer.
  Because the answer is a structured-output JSON object, the stream is JSON text;
  `AnswerTextStream` is a small incremental decoder that pulls the `answer` string out of
  the partial JSON as it arrives: only the top-level key counts, and escapes and UTF-16
  surrogate pairs split across chunks wait for their second half (tested against every
  cut point and 1,200 random strings in random chunkings). The streamed text is a
  preview with citations unchecked; the final `answer` event is the same grounded body
  `/api/ask` returns and replaces it, so a withheld answer is still withheld. The browser
  reads the stream with `fetch` (EventSource can't POST) and an incremental SSE parser,
  and hides a citation still being written (`due Friday [1`) until it completes. Asking
  something else or leaving the page aborts the request; the server notices the
  disconnect and closes the answer generator once the token in flight returns, which
  closes the HTTP stream to the Claude API, so abandoned answers stop costing tokens.
  `X-Accel-Buffering: no` keeps nginx from holding the stream back.
- **Uploads are streamed** to disk in 1 MB chunks with the size limit enforced while
  reading; filenames are reduced to their basename and stored under a random UUID.
- **Everything external sits behind a protocol** (`Transcriber`, `NotesExtractor`), so
  tests use in-process fakes and never load a model or call the API.

## Tests

| Suite | Count | What it covers |
|---|---|---|
| Backend `pytest` | 235 (+2 opt-in) | API end to end through the real queue and SQLite, ask your meetings (streaming: partial-JSON decoder against every cut point, surrogate pairs and nested keys, SSE event order and final answer == `/api/ask`, error events, the real Anthropic SDK streaming over a mocked transport, closing the stream on disconnect; question -> FTS5 query incl. syntax injection, transcript windows and merging, per-meeting cap, notes vs titles, clipping, citation grounding table, Claude request shape and stop reasons, error mapping to 502/503, scoping to one meeting, no model call without passages, demo mode end to end), search (query building incl. FTS5 syntax injection, stemming/prefix/phrase, ranking, kind filter and paging, index kept in sync through edits/transcript updates/deletes, startup backfill and version rebuild, FTS integrity check after churn), cross-meeting action items (sort, overdue, owner/status filters), pipeline failure paths, restart recovery, concurrency, Claude request shape and error mapping (mocked client), long-meeting chunking and map-reduce (part grounding, merge order, failure of one part), action item editing (validation, 404/409, lost-update race), grounding rules, transcript parsing, Markdown export, config |
| Real Whisper (CI) | 2 | faster-whisper can decode audio with the pinned PyAV; `tiny.en` transcribes speech synthesised by `espeak-ng`. Run with `uv sync --extra whisper && AMN_RUN_WHISPER=1 uv run pytest -m whisper` |
| Frontend `vitest` | 116 | Ask page (answer written as it streams then replaced by the checked answer, half-written citations held back, abort on a new question or unmount, error mid-stream; SSE parser under every chunking incl. split `\r\n` and split UTF-8; citation chips open the cited moment, cited vs other sources, scope select only lists finished meetings, unanswerable and error states, `#/ask?q=&meeting=` routes), search results (grouping by meeting, highlights rendered as text, stale answers dropped), cross-meeting action items (filters, check-off with rollback), hash routes incl. `?t=` deep links, debounced search-as-you-type, API client, upload validation and submission, polling with fake timers, retry/delete, owner filter, transcript jump, routing, action item check-off (optimistic + rollback), edit/add/remove |
| Playwright e2e | 6 | Ask a question and watch the answer stream in through the dev proxy, the question survives a reload, a transcript source opens the meeting at that line, an unrelated question gets "couldn't find it"; search as you type, open a hit at its transcript line, back button restores the results, phrase search; check off an item from the cross-meeting list and see it under Done after a reload; Real backend (demo mode, real queue and SQLite) behind the Vite dev server in Chromium: upload a recording, check off/edit/add/remove action items, reload to prove they persisted, Markdown download reflects the edits; paste and delete; deep links and the back button |

```bash
cd backend && uv run pytest && uv run ruff check . && uv run mypy
cd frontend && npm test && npm run lint && npm run typecheck
cd frontend && npx playwright install chromium && npm run e2e   # starts both servers itself
```

CI runs all of the above plus a `docker compose build` on every push.

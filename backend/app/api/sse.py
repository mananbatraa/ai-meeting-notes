"""Server-sent events over a plain streaming response.

``EventSource`` only does GET, so the browser reads these with ``fetch`` and a stream
reader; the wire format is still standard SSE (``event:``/``data:`` lines, blank line
between events), so ``curl -N`` and any SSE client can read it too.
"""

from __future__ import annotations

import json
import threading
from collections.abc import AsyncGenerator, Generator
from typing import Any, cast

import anyio
from starlette.concurrency import run_in_threadpool

SSE_HEADERS = {
    "Cache-Control": "no-cache",
    # Tells nginx (the frontend container's proxy) not to buffer the stream.
    "X-Accel-Buffering": "no",
}


def sse_event(event: str, data: Any) -> str:
    """One SSE event. ``data`` is JSON on a single line, so no ``data:`` splitting is needed."""
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'), ensure_ascii=False)}\n\n"


_END = object()


async def iterate_closing(events: Generator[str, None, None]) -> AsyncGenerator[str, None]:
    """Run a blocking generator in the thread pool, and close it if the client goes away.

    Starlette cancels the response when the client disconnects. A worker thread can't be
    interrupted, so the generator is closed under a lock once the step in flight returns:
    for an answer stream that is the next token, and closing it closes the upstream API
    stream instead of letting the model write an answer nobody will read.
    """
    lock = threading.Lock()

    def step() -> object:
        with lock:
            return next(events, _END)

    def close() -> None:
        with lock:
            events.close()

    try:
        while (item := await run_in_threadpool(step)) is not _END:
            yield cast(str, item)
    finally:
        with anyio.CancelScope(shield=True):
            await run_in_threadpool(close)

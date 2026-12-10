"""Search benchmark: 200 meetings x 500 transcript lines (~100k indexed documents).

Run from backend/:  PYTHONPATH=. uv run python scripts/bench_search.py
"""

from __future__ import annotations

import datetime as dt
import random
import statistics
import tempfile
import time
from collections.abc import Callable

from app.db import Database, MeetingRepository
from app.schemas import Segment, StoredNotes, Transcript
from tests.conftest import sample_notes

MEETINGS, LINES = 200, 500
TOPICS = [
    "launch",
    "budget",
    "payments",
    "review",
    "design",
    "hiring",
    "roadmap",
    "customer",
    "churn",
    "pricing",
    "deploy",
    "incident",
    "retro",
    "vendor",
    "contract",
    "security",
    "audit",
    "migration",
    "latency",
    "onboarding",
]
FILLER = [
    "the",
    "we",
    "to",
    "and",
    "a",
    "of",
    "it",
    "is",
    "that",
    "this",
    "for",
    "on",
    "with",
    "so",
    "yeah",
    "okay",
    "right",
]


def timed(fn: Callable[[], object], runs: int = 50) -> str:
    samples = []
    for _ in range(runs):
        start = time.perf_counter()
        fn()
        samples.append((time.perf_counter() - start) * 1000)
    samples.sort()
    return f"p50 {statistics.median(samples):6.2f} ms   p95 {samples[int(runs * 0.95) - 1]:6.2f} ms"


def main() -> None:
    rng = random.Random(1)  # noqa: S311 - synthetic test data
    db = Database(f"sqlite:///{tempfile.mkdtemp()}/bench.db")
    db.create_all()
    repo = MeetingRepository(db)

    start = time.perf_counter()
    mid = ""
    for i in range(MEETINGS):
        segments = [
            Segment(
                start=j * 6,
                end=j * 6 + 6,
                speaker=rng.choice(["Ana", "Ben", "Chen", "Dee"]),
                text=" ".join(rng.choice(FILLER + TOPICS) for _ in range(18)),
            )
            for j in range(LINES)
        ]
        m = repo.create(
            filename=f"m{i}.txt", meeting_date=dt.date(2026, 11, 1), transcript=Transcript(segments=segments)
        )
        repo.save_notes(m.id, sample_notes())
        mid = m.id
    build = time.perf_counter() - start
    print(f"indexed {MEETINGS} meetings in {build:.1f}s ({build / MEETINGS * 1000:.0f} ms per meeting)")

    for q in ["payments", "budget review", '"security audit"', "lat"]:
        print(f"search {q!r:20} {timed(lambda q=q: repo.search(q))}   {repo.search(q).total} matches")

    for q in ["Who owns the payments migration?", "What did we decide about the vendor contract?"]:
        n = len(repo.retrieve_passages(q))
        print(f"ask retrieval {q[:34]!r:36} {timed(lambda q=q: repo.retrieve_passages(q))}   {n} passages")

    def toggle(n: StoredNotes) -> None:
        n.action_items[0] = n.action_items[0].model_copy(update={"done": not n.action_items[0].done})

    print(f"edit + re-index notes        {timed(lambda: repo.update_notes(mid, toggle))}")
    print(f"action items, all meetings   {timed(lambda: repo.action_items(today=dt.date(2026, 12, 1)), 20)}")


if __name__ == "__main__":
    main()

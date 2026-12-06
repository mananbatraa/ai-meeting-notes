import { useEffect, useState } from "react";

import { api } from "../lib/api";
import { formatDate, formatTimestamp } from "../lib/format";
import type { SearchHit, SearchKind, SearchResults as Results } from "../lib/types";

export const KIND_LABEL: Record<SearchKind, string> = {
  title: "Title",
  summary: "Summary",
  key_point: "Key point",
  decision: "Decision",
  action_item: "Action item",
  open_question: "Open question",
  transcript: "Transcript",
};

interface Props {
  query: string;
  onOpen: (meetingId: string, seconds: number | null) => void;
}

interface Group {
  meetingId: string;
  title: string;
  date: string;
  hits: SearchHit[];
}

/** Hits come best-first; keep that order for meetings and for hits within one. */
export function groupByMeeting(hits: readonly SearchHit[]): Group[] {
  const groups = new Map<string, Group>();
  for (const h of hits) {
    let g = groups.get(h.meeting_id);
    if (!g) {
      g = { meetingId: h.meeting_id, title: h.meeting_title, date: h.meeting_date, hits: [] };
      groups.set(h.meeting_id, g);
    }
    g.hits.push(h);
  }
  return [...groups.values()];
}

function Snippet({ hit }: { hit: SearchHit }) {
  return (
    <span className="snippet">
      {hit.snippet.map((p, i) => (p.match ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
    </span>
  );
}

type State = { query: string; results: Results | null; error: string | null };

export function SearchResults({ query, onOpen }: Props) {
  const q = query.trim();
  const [state, setState] = useState<State>({ query: "", results: null, error: null });

  useEffect(() => {
    if (!q) return;
    let current = true; // drop answers to queries the person has already typed past
    api.search(q).then(
      (results) => current && setState({ query: q, results, error: null }),
      (e: unknown) => current && setState({ query: q, results: null, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      current = false;
    };
  }, [q]);

  if (!q) return <p className="muted">Type in the search box to search every meeting's notes and transcript.</p>;
  const fresh = state.query === q;
  if (fresh && state.error) return <p role="alert" className="error">{state.error}</p>;
  if (!fresh || !state.results) return <p className="muted">Searching…</p>;

  const { results } = state;
  const groups = groupByMeeting(results.items);
  return (
    <section aria-label="Search results">
      <h2>
        {results.total === 0
          ? `No matches for “${q}”`
          : `${results.total} ${results.total === 1 ? "match" : "matches"} for “${q}”`}
      </h2>
      {results.total > results.items.length && (
        <p className="muted small">Showing the best {results.items.length}. Add words to narrow it down.</p>
      )}
      {groups.map((g) => (
        <article key={g.meetingId} className="card search-group">
          <h3>
            <button type="button" className="link-title" onClick={() => onOpen(g.meetingId, null)}>
              {g.title}
            </button>
          </h3>
          <p className="muted small">{formatDate(g.date)}</p>
          <ul className="hits">
            {g.hits.map((h) => (
              <li key={`${h.kind}-${h.ref ?? ""}`}>
                <button type="button" className="hit" onClick={() => onOpen(h.meeting_id, h.timestamp_s)}>
                  <span className="hit-kind">
                    {KIND_LABEL[h.kind]}
                    {h.timestamp_s !== null && ` · ${formatTimestamp(h.timestamp_s)}`}
                  </span>
                  <Snippet hit={h} />
                </button>
              </li>
            ))}
          </ul>
        </article>
      ))}
    </section>
  );
}

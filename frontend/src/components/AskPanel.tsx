import { useEffect, useState, type ReactNode } from "react";

import { api } from "../lib/api";
import { formatDate, formatTimestamp } from "../lib/format";
import type { AskAnswer, AskSource, MeetingSummary } from "../lib/types";
import { KIND_LABEL } from "./SearchResults";

interface Props {
  question: string;
  meetingId: string | null;
  meetings: readonly MeetingSummary[];
  /** Record the question in the URL (so it survives reload and can be shared). */
  onAsk: (question: string, meetingId: string | null) => void;
  onOpen: (meetingId: string, seconds: number | null) => void;
}

const EXAMPLES = ["What did we decide about the launch date?", "Who owns the payments work?", "What is still open?"];

/** "Sam [2] and Lee [1][3]." -> text and citation parts, in order. */
export function splitCitations(answer: string): (string | number)[] {
  const parts: (string | number)[] = [];
  let last = 0;
  for (const m of answer.matchAll(/\[(\d+)\]/g)) {
    if (m.index > last) parts.push(answer.slice(last, m.index));
    parts.push(Number(m[1]));
    last = m.index + m[0].length;
  }
  if (last < answer.length) parts.push(answer.slice(last));
  return parts;
}

function where(s: AskSource): string {
  const at = s.timestamp_s !== null ? ` at ${formatTimestamp(s.timestamp_s)}` : "";
  return `${s.meeting_title}, ${formatDate(s.meeting_date)}${at}`;
}

function Citation({ source, onOpen }: { source: AskSource; onOpen: Props["onOpen"] }) {
  return (
    <button
      type="button"
      className="cite"
      title={where(source)}
      aria-label={`Source ${source.n}: ${where(source)}`}
      onClick={() => onOpen(source.meeting_id, source.timestamp_s)}
    >
      {source.n}
    </button>
  );
}

function SourceCard({ source, onOpen }: { source: AskSource; onOpen: Props["onOpen"] }) {
  return (
    <li className="source" id={`source-${source.n}`}>
      <button type="button" className="hit" onClick={() => onOpen(source.meeting_id, source.timestamp_s)}>
        <span className="hit-kind">
          [{source.n}] {KIND_LABEL[source.kind]} · {source.meeting_title} · {formatDate(source.meeting_date)}
          {source.timestamp_s !== null && ` · ${formatTimestamp(source.timestamp_s)}`}
        </span>
        <span className="source-text">{source.text}</span>
      </button>
    </li>
  );
}

function AnswerText({ result, onOpen }: { result: AskAnswer; onOpen: Props["onOpen"] }) {
  const byN = new Map(result.sources.map((s) => [s.n, s]));
  const nodes: ReactNode[] = splitCitations(result.answer).map((part, i) => {
    if (typeof part === "string") return <span key={i}>{part}</span>;
    const source = byN.get(part);
    return source ? <Citation key={i} source={source} onOpen={onOpen} /> : null;
  });
  return <p className="answer-text">{nodes}</p>;
}

type State = { key: string; result: AskAnswer | null; error: string | null };

export function AskPanel({ question, meetingId, meetings, onAsk, onOpen }: Props) {
  const [draft, setDraft] = useState(question);
  const [scope, setScope] = useState<string>(meetingId ?? "");
  const [state, setState] = useState<State>({ key: "", result: null, error: null });
  const q = question.trim();
  const key = `${meetingId ?? ""}\n${q}`;

  // The URL is the source of truth: asking writes it, and this runs the question in it.
  useEffect(() => {
    if (!q) return;
    let current = true;
    api.ask(q, meetingId).then(
      (result) => current && setState({ key, result, error: null }),
      (e: unknown) => current && setState({ key, result: null, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      current = false;
    };
  }, [q, meetingId, key]);

  const submit = (text: string) => {
    const next = text.trim();
    if (next) onAsk(next, scope || null);
  };

  const fresh = state.key === key;
  const result = fresh ? state.result : null;
  const cited = result ? result.citations.map((n) => result.sources.find((s) => s.n === n)).filter((s) => s !== undefined) : [];
  const others = result ? result.sources.filter((s) => !s.cited) : [];
  const ready = meetings.filter((m) => m.status === "completed");

  return (
    <section aria-label="Ask your meetings">
      <h2>Ask your meetings</h2>
      <form
        className="card ask-form"
        onSubmit={(e) => {
          e.preventDefault();
          submit(draft);
        }}
      >
        <label htmlFor="ask-question" className="sr-only">
          Question
        </label>
        <input
          id="ask-question"
          type="text"
          placeholder="e.g. What did we decide about the launch date?"
          value={draft}
          maxLength={500}
          onChange={(e) => setDraft(e.target.value)}
        />
        <label htmlFor="ask-scope" className="sr-only">
          Meetings to search
        </label>
        <select id="ask-scope" value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="">All meetings</option>
          {ready.map((m) => (
            <option key={m.id} value={m.id}>
              {m.title ?? m.filename}
            </option>
          ))}
        </select>
        <button type="submit" className="primary" disabled={!draft.trim()}>
          Ask
        </button>
      </form>

      {!q && (
        <div className="muted">
          <p>Answers come only from your meetings' notes and transcripts, and every claim links to where it was said.</p>
          <ul className="examples">
            {EXAMPLES.map((ex) => (
              <li key={ex}>
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    setDraft(ex);
                    submit(ex);
                  }}
                >
                  {ex}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {q && !fresh && <p className="muted">Reading your meetings…</p>}
      {fresh && state.error && (
        <p role="alert" className="error">
          {state.error}
        </p>
      )}
      {result && (
        <>
          <article className={`card answer${result.answerable ? "" : " unanswered"}`} aria-label="Answer">
            <AnswerText result={result} onOpen={onOpen} />
            {!result.answerable && result.sources.length === 0 && (
              <p className="muted small">No meeting mentions those words. Try other words, or search instead.</p>
            )}
          </article>
          {cited.length > 0 && (
            <section aria-label="Sources">
              <h3>Sources</h3>
              <ol className="sources">
                {cited.map((s) => (
                  <SourceCard key={s.n} source={s} onOpen={onOpen} />
                ))}
              </ol>
            </section>
          )}
          {others.length > 0 && (
            <details className="other-sources">
              <summary className="muted small">
                {others.length} other {others.length === 1 ? "passage was" : "passages were"} read but not cited
              </summary>
              <ol className="sources">
                {others.map((s) => (
                  <SourceCard key={s.n} source={s} onOpen={onOpen} />
                ))}
              </ol>
            </details>
          )}
        </>
      )}
    </section>
  );
}

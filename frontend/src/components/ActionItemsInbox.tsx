import { useCallback, useEffect, useState } from "react";

import { api } from "../lib/api";
import { formatDate, todayIso } from "../lib/format";
import type { ActionItemInbox, ActionItemStatus, InboxActionItem } from "../lib/types";

interface Props {
  onOpen: (meetingId: string, seconds: number | null) => void;
}

const STATUSES: { value: ActionItemStatus; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "done", label: "Done" },
  { value: "all", label: "All" },
];

/** Every meeting's action items in one list: what's overdue, what's next, who owns it. */
export function ActionItemsInbox({ onOpen }: Props) {
  const [status, setStatus] = useState<ActionItemStatus>("open");
  const [owner, setOwner] = useState("");
  const [inbox, setInbox] = useState<ActionItemInbox | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    api.actionItems(status, owner || undefined).then(
      (data) => {
        if (!current) return;
        setInbox(data);
        setError(null);
      },
      (e: unknown) => current && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      current = false;
    };
  }, [status, owner]);

  const replace = useCallback((item: InboxActionItem) => {
    setInbox((prev) =>
      prev && {
        ...prev,
        items: prev.items.map((i) => (i.id === item.id && i.meeting_id === item.meeting_id ? item : i)),
      },
    );
  }, []);

  // Checked-off items stay in the list (struck through) until the filter changes,
  // so a mis-click can be undone in place.
  const toggle = async (item: InboxActionItem) => {
    const done = !item.done;
    const today = todayIso();
    replace({ ...item, done, overdue: !done && !!item.due_date && item.due_date < today });
    setError(null);
    try {
      await api.updateActionItem(item.meeting_id, item.id, { done });
    } catch (e) {
      replace(item);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const overdue = inbox?.items.filter((i) => i.overdue).length ?? 0;
  return (
    <section aria-labelledby="inbox-heading">
      <h2 id="inbox-heading">Action items</h2>
      <p className="muted">
        Every meeting's action items in one place.
        {inbox && status !== "done" && overdue > 0 && (
          <strong className="overdue-count"> {overdue} overdue.</strong>
        )}
      </p>
      <div className="table-tools">
        <div className="tabs" role="tablist" aria-label="Status">
          {STATUSES.map((s) => (
            <button
              key={s.value}
              type="button"
              role="tab"
              aria-selected={status === s.value}
              onClick={() => setStatus(s.value)}
            >
              {s.label}
            </button>
          ))}
        </div>
        <label className="inline">
          Owner
          <select value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">Everyone</option>
            {inbox?.owners.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!inbox ? (
        !error && <p className="muted">Loading…</p>
      ) : inbox.items.length === 0 ? (
        <p className="muted">{status === "open" ? "Nothing open. Nice." : "No action items here."}</p>
      ) : (
        <table className="actions">
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">Done</span>
              </th>
              <th scope="col">Task</th>
              <th scope="col">Owner</th>
              <th scope="col">Due</th>
              <th scope="col">Meeting</th>
            </tr>
          </thead>
          <tbody>
            {inbox.items.map((i) => (
              <tr key={`${i.meeting_id}:${i.id}`} className={i.done ? "done" : undefined}>
                <td>
                  <input
                    type="checkbox"
                    checked={i.done}
                    aria-label={`Done: ${i.task}`}
                    onChange={() => void toggle(i)}
                  />
                </td>
                <td className="task">
                  {i.task}
                  {i.priority === "high" && <span className="priority priority-high"> high</span>}
                </td>
                <td>{i.owner ?? <span className="muted">Unassigned</span>}</td>
                <td className="date">
                  {i.due_date ? formatDate(i.due_date) : <span className="muted">-</span>}
                  {i.overdue && <span className="tag overdue">overdue</span>}
                </td>
                <td>
                  <button
                    type="button"
                    className="link"
                    onClick={() => onOpen(i.meeting_id, i.timestamp_s)}
                    title={formatDate(i.meeting_date)}
                  >
                    {i.meeting_title}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {inbox && inbox.total > inbox.items.length && (
        <p className="muted small">
          Showing {inbox.items.length} of {inbox.total}.
        </p>
      )}
    </section>
  );
}

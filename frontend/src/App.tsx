import { useCallback, useEffect, useRef, useState } from "react";

import { ActionItemsInbox } from "./components/ActionItemsInbox";
import { AskPanel } from "./components/AskPanel";
import { MeetingList } from "./components/MeetingList";
import { MeetingView } from "./components/MeetingView";
import { SearchResults } from "./components/SearchResults";
import { UploadPanel } from "./components/UploadPanel";
import { useMeetings } from "./hooks/useMeetings";
import { api } from "./lib/api";
import { parseHash, toHash, type Route } from "./lib/route";
import type { PublicConfig } from "./lib/types";

const SEARCH_DEBOUNCE_MS = 250;

export default function App() {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [searchText, setSearchText] = useState(() => (route.page === "search" ? route.q : ""));
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const meetings = useMeetings();

  useEffect(() => {
    api.config().then(setConfig, () => setConfig(null));
    const onHash = () => {
      const next = parseHash(window.location.hash);
      setRoute(next);
      if (next.page === "search") setSearchText(next.q);
    };
    window.addEventListener("hashchange", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
      clearTimeout(debounce.current);
    };
  }, []);

  /** `replace` keeps typing in the search box from filling the back button's history. */
  const go = useCallback((next: Route, { replace = false } = {}) => {
    const hash = toHash(next);
    if (replace) window.history.replaceState(null, "", `#${hash}`);
    else window.location.hash = hash;
    setRoute(next);
  }, []);

  const select = useCallback(
    (id: string | null, t: number | null = null) => go(id ? { page: "meeting", id, t } : { page: "home" }),
    [go],
  );

  const search = (q: string, now = false) => {
    setSearchText(q);
    clearTimeout(debounce.current);
    const run = () => {
      if (!q.trim()) return;
      go({ page: "search", q }, { replace: parseHash(window.location.hash).page === "search" });
    };
    if (now) run();
    else debounce.current = setTimeout(run, SEARCH_DEBOUNCE_MS);
  };

  const { reload } = meetings;
  const selected = route.page === "meeting" ? route.id : null;
  return (
    <div className="layout">
      <aside className="sidebar">
        <h1>
          <button type="button" className="home" onClick={() => select(null)}>
            Meeting Notes
          </button>
        </h1>
        <form
          role="search"
          className="search-box"
          onSubmit={(e) => {
            e.preventDefault();
            search(searchText, true);
          }}
        >
          <label htmlFor="search" className="sr-only">
            Search meetings
          </label>
          <input
            id="search"
            type="search"
            placeholder="Search notes and transcripts"
            value={searchText}
            maxLength={500}
            onChange={(e) => search(e.target.value)}
          />
        </form>
        <nav className="nav" aria-label="Views">
          <button type="button" className="primary" onClick={() => select(null)}>
            + New meeting
          </button>
          <button
            type="button"
            aria-current={route.page === "ask" ? "page" : undefined}
            onClick={() => go({ page: "ask", q: "", meeting: null })}
          >
            Ask
          </button>
          <button
            type="button"
            aria-current={route.page === "action-items" ? "page" : undefined}
            onClick={() => go({ page: "action-items" })}
          >
            Action items
          </button>
        </nav>
        <MeetingList
          items={meetings.items}
          selectedId={selected}
          loading={meetings.loading}
          error={meetings.error}
          onSelect={select}
        />
      </aside>
      <main className="content">
        {config?.demo_mode && (
          <p className="banner" role="status">
            Demo mode: transcription and/or notes are generated offline, not by Whisper and Claude.
          </p>
        )}
        {route.page === "meeting" ? (
          <MeetingView
            key={`${route.id}@${route.t ?? ""}`}
            id={route.id}
            seekTo={route.t}
            onChanged={reload}
            onDeleted={() => {
              select(null);
              reload();
            }}
          />
        ) : route.page === "search" ? (
          <SearchResults query={route.q} onOpen={select} />
        ) : route.page === "ask" ? (
          <AskPanel
            key={`${route.meeting ?? ""}|${route.q}`}
            question={route.q}
            meetingId={route.meeting}
            meetings={meetings.items}
            onAsk={(q, meeting) => go({ page: "ask", q, meeting })}
            onOpen={select}
          />
        ) : route.page === "action-items" ? (
          <ActionItemsInbox onOpen={select} />
        ) : (
          <UploadPanel
            config={config}
            onCreated={(m) => {
              reload();
              select(m.id);
            }}
          />
        )}
      </main>
    </div>
  );
}

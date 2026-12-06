import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { SearchHit } from "../lib/types";
import { mockFetch } from "../test/fixtures";
import { groupByMeeting, SearchResults } from "./SearchResults";

function hit(overrides: Partial<SearchHit> & Pick<SearchHit, "meeting_id" | "kind">): SearchHit {
  return {
    meeting_title: overrides.meeting_id === "m-1" ? "Launch sync" : "Budget review",
    meeting_date: "2026-11-25",
    ref: null,
    timestamp_s: null,
    snippet: [
      { text: "Finish the ", match: false },
      { text: "SDK", match: true },
      { text: " upgrade", match: false },
    ],
    ...overrides,
  };
}

const hits = [
  hit({ meeting_id: "m-1", kind: "action_item", ref: "a2", timestamp_s: 15 }),
  hit({ meeting_id: "m-2", kind: "summary" }),
  hit({ meeting_id: "m-1", kind: "transcript", ref: "1", timestamp_s: 75 }),
];

describe("groupByMeeting", () => {
  it("keeps rank order of meetings and hits", () => {
    const groups = groupByMeeting(hits);
    expect(groups.map((g) => g.meetingId)).toEqual(["m-1", "m-2"]);
    expect(groups[0]?.hits.map((h) => h.kind)).toEqual(["action_item", "transcript"]);
  });
});

describe("SearchResults", () => {
  it("shows grouped hits with highlighted words and opens the moment", async () => {
    const user = userEvent.setup();
    const { calls } = mockFetch({
      "GET /api/search": () => ({ body: { query: "sdk", items: hits, total: 3 } }),
    });
    const onOpen = vi.fn();
    render(<SearchResults query="sdk" onOpen={onOpen} />);

    expect(await screen.findByRole("heading", { name: "3 matches for “sdk”" })).toBeInTheDocument();
    expect(calls[0]?.url).toBe("/api/search?q=sdk&limit=50");
    const groups = screen.getAllByRole("article");
    expect(groups).toHaveLength(2);
    expect(within(groups[0] as HTMLElement).getByRole("button", { name: "Launch sync" })).toBeInTheDocument();
    const marks = (groups[0] as HTMLElement).querySelectorAll("mark");
    expect([...marks].map((m) => m.textContent)).toEqual(["SDK", "SDK"]);

    await user.click(screen.getByRole("button", { name: /Transcript · 1:15/ }));
    expect(onOpen).toHaveBeenLastCalledWith("m-1", 75);
    await user.click(screen.getByRole("button", { name: /Summary/ }));
    expect(onOpen).toHaveBeenLastCalledWith("m-2", null);
    await user.click(screen.getByRole("button", { name: "Budget review" }));
    expect(onOpen).toHaveBeenLastCalledWith("m-2", null);
  });

  it("renders snippet text as text, never as HTML", async () => {
    mockFetch({
      "GET /api/search": () => ({
        body: {
          query: "x",
          total: 1,
          items: [
            hit({
              meeting_id: "m-1",
              kind: "summary",
              snippet: [{ text: "<img src=x onerror=alert(1)>", match: true }],
            }),
          ],
        },
      }),
    });
    const { container } = render(<SearchResults query="x" onOpen={vi.fn()} />);
    expect(await screen.findByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
  });

  it("says when nothing matched, and when results are cut", async () => {
    mockFetch({ "GET /api/search": () => ({ body: { query: "zzz", items: [], total: 0 } }) });
    const { unmount } = render(<SearchResults query="zzz" onOpen={vi.fn()} />);
    expect(await screen.findByRole("heading", { name: "No matches for “zzz”" })).toBeInTheDocument();
    unmount();

    mockFetch({ "GET /api/search": () => ({ body: { query: "sdk", items: hits.slice(0, 1), total: 120 } }) });
    render(<SearchResults query="sdk" onOpen={vi.fn()} />);
    expect(await screen.findByText(/Showing the best 1/)).toBeInTheDocument();
  });

  it("shows server errors", async () => {
    mockFetch({ "GET /api/search": () => ({ status: 500, body: { detail: "boom" } }) });
    render(<SearchResults query="sdk" onOpen={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
  });

  it("does not search for blank input", () => {
    const { fn } = mockFetch({});
    render(<SearchResults query="   " onOpen={vi.fn()} />);
    expect(screen.getByText(/search every meeting/)).toBeInTheDocument();
    expect(fn).not.toHaveBeenCalled();
  });

  it("ignores a slow answer to an older query", async () => {
    let release: (v: { body: unknown }) => void = () => {};
    mockFetch({
      "GET /api/search?q=old&limit=50": () => new Promise((r) => (release = r)),
      "GET /api/search?q=new&limit=50": () => ({ body: { query: "new", items: [], total: 0 } }),
    });
    const { rerender } = render(<SearchResults query="old" onOpen={vi.fn()} />);
    rerender(<SearchResults query="new" onOpen={vi.fn()} />);
    expect(await screen.findByRole("heading", { name: "No matches for “new”" })).toBeInTheDocument();
    release({ body: { query: "old", items: hits, total: 3 } });
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.getByRole("heading", { name: "No matches for “new”" })).toBeInTheDocument();
  });
});

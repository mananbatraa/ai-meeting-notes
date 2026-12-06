import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import App from "./App";
import { config, meeting, mockFetch } from "./test/fixtures";

describe("App", () => {
  beforeEach(() => {
    window.location.hash = "";
  });

  it("lists meetings and opens one", async () => {
    const user = userEvent.setup();
    mockFetch({
      "GET /api/config": () => ({ body: config }),
      "GET /api/meetings": () => ({ body: { items: [meeting({ title: "Launch sync" })], total: 1 } }),
      "GET /api/meetings/m-1": () => ({ body: meeting() }),
    });
    render(<App />);
    expect(screen.getByRole("form", { name: "New meeting" })).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: /Launch sync/ }));
    expect(window.location.hash).toBe("#/meetings/m-1");
    expect(await screen.findByText("The team moved the launch to the 10th.")).toBeInTheDocument();
  });

  it("opens the meeting from the URL hash", async () => {
    window.location.hash = "#/meetings/m-1";
    mockFetch({
      "GET /api/config": () => ({ body: config }),
      "GET /api/meetings": () => ({ body: { items: [], total: 0 } }),
      "GET /api/meetings/m-1": () => ({ body: meeting() }),
    });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Launch sync" })).toBeInTheDocument();
  });

  it("shows the empty state and demo banner", async () => {
    mockFetch({
      "GET /api/config": () => ({ body: { ...config, demo_mode: true } }),
      "GET /api/meetings": () => ({ body: { items: [], total: 0 } }),
    });
    render(<App />);
    expect(await screen.findByText(/No meetings yet/)).toBeInTheDocument();
    expect(await screen.findByRole("status")).toHaveTextContent("Demo mode");
  });

  it("navigates to a new meeting after upload", async () => {
    const user = userEvent.setup();
    mockFetch({
      "GET /api/config": () => ({ body: config }),
      "GET /api/meetings": () => ({ body: { items: [], total: 0 } }),
      "POST /api/meetings/transcript": () => ({ status: 202, body: meeting({ id: "m-2", status: "queued" }) }),
      "GET /api/meetings/m-2": () => ({ body: meeting({ id: "m-2" }) }),
    });
    render(<App />);
    await user.click(screen.getByRole("tab", { name: "Paste transcript" }));
    await user.type(screen.getByLabelText("Transcript"), "Ana: hi");
    await user.click(screen.getByRole("button", { name: "Generate notes" }));
    expect(window.location.hash).toBe("#/meetings/m-2");
    expect(await screen.findByRole("heading", { name: "Launch sync" })).toBeInTheDocument();
  });

  it("shows a list error when the backend is down", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    render(<App />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/reach the server/);
  });

  it("searches as you type and opens a hit at its moment", async () => {
    const user = userEvent.setup();
    const { calls } = mockFetch({
      "GET /api/config": () => ({ body: config }),
      "GET /api/meetings": () => ({ body: { items: [], total: 0 } }),
      "GET /api/search": () => ({
        body: {
          query: "agreed",
          total: 1,
          items: [
            {
              meeting_id: "m-1",
              meeting_title: "Launch sync",
              meeting_date: "2026-11-25",
              kind: "transcript",
              ref: "2",
              timestamp_s: 40,
              snippet: [
                { text: "Lee: We ", match: false },
                { text: "agreed", match: true },
              ],
            },
          ],
        },
      }),
      "GET /api/meetings/m-1": () => ({ body: meeting() }),
    });
    render(<App />);
    await user.type(screen.getByRole("searchbox", { name: "Search meetings" }), "agreed");
    expect(await screen.findByRole("heading", { name: "1 match for “agreed”" })).toBeInTheDocument();
    expect(window.location.hash).toBe("#/search?q=agreed");
    // debounced: one request for the whole word, not one per keystroke
    expect(calls.filter((c) => c.url.startsWith("/api/search"))).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: /Transcript · 0:40/ }));
    expect(window.location.hash).toBe("#/meetings/m-1?t=40");
    const active = await screen.findByText("We agreed to launch on the 10th.");
    expect(active.closest("li")).toHaveAttribute("aria-current", "true");
  });

  it("restores a search from the URL", async () => {
    window.location.hash = "#/search?q=launch%20brief";
    mockFetch({
      "GET /api/config": () => ({ body: config }),
      "GET /api/meetings": () => ({ body: { items: [], total: 0 } }),
      "GET /api/search": () => ({ body: { query: "launch brief", items: [], total: 0 } }),
    });
    render(<App />);
    expect(screen.getByRole("searchbox", { name: "Search meetings" })).toHaveValue("launch brief");
    expect(await screen.findByRole("heading", { name: "No matches for “launch brief”" })).toBeInTheDocument();
  });

  it("opens the cross-meeting action items", async () => {
    const user = userEvent.setup();
    mockFetch({
      "GET /api/config": () => ({ body: config }),
      "GET /api/meetings": () => ({ body: { items: [], total: 0 } }),
      "GET /api/action-items": () => ({ body: { items: [], total: 0, owners: [] } }),
    });
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Action items" }));
    expect(window.location.hash).toBe("#/action-items");
    expect(await screen.findByText("Nothing open. Nice.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Action items" })).toHaveAttribute("aria-current", "page");
  });
});

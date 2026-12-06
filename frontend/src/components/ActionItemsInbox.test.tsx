import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { ActionItemInbox, InboxActionItem } from "../lib/types";
import { item, mockFetch } from "../test/fixtures";
import { ActionItemsInbox } from "./ActionItemsInbox";

function row(overrides: Partial<InboxActionItem> & { id: string; task: string }): InboxActionItem {
  return {
    ...item(overrides),
    meeting_id: "m-1",
    meeting_title: "Launch sync",
    meeting_date: "2026-11-25",
    overdue: false,
    ...overrides,
  };
}

const inbox: ActionItemInbox = {
  items: [
    row({ id: "a2", task: "Finish SDK upgrade", owner: "Sam", due_date: "2026-11-27", overdue: true, timestamp_s: 15 }),
    row({ id: "b1", task: "Book the retro", meeting_id: "m-2", meeting_title: "Retro planning", priority: "high" }),
  ],
  total: 2,
  owners: ["Lee", "Sam"],
};

describe("ActionItemsInbox", () => {
  it("lists items from every meeting with overdue flags and owner filter", async () => {
    const user = userEvent.setup();
    const { calls } = mockFetch({
      "GET /api/action-items": () => ({ body: inbox }),
      "GET /api/action-items?status=open&owner=Sam": () => ({ body: { ...inbox, items: inbox.items.slice(0, 1), total: 1 } }),
    });
    const onOpen = vi.fn();
    render(<ActionItemsInbox onOpen={onOpen} />);

    const rows = await screen.findAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(within(rows[1] as HTMLElement).getByText("overdue")).toBeInTheDocument();
    expect(screen.getByText("1 overdue.")).toBeInTheDocument();
    expect(within(rows[2] as HTMLElement).getByText("Unassigned")).toBeInTheDocument();
    expect(calls[0]?.url).toBe("/api/action-items?status=open");

    await user.click(screen.getByRole("button", { name: "Launch sync" }));
    expect(onOpen).toHaveBeenCalledWith("m-1", 15);

    await user.selectOptions(screen.getByLabelText("Owner"), "Sam");
    expect(await screen.findAllByRole("row")).toHaveLength(2);
    expect(calls.at(-1)?.url).toBe("/api/action-items?status=open&owner=Sam");
  });

  it("switches status", async () => {
    const user = userEvent.setup();
    const { calls } = mockFetch({
      "GET /api/action-items": () => ({ body: inbox }),
      "GET /api/action-items?status=done": () => ({ body: { items: [], total: 0, owners: ["Sam"] } }),
    });
    render(<ActionItemsInbox onOpen={vi.fn()} />);
    await screen.findAllByRole("row");
    await user.click(screen.getByRole("tab", { name: "Done" }));
    expect(await screen.findByText("No action items here.")).toBeInTheDocument();
    expect(calls.at(-1)?.url).toBe("/api/action-items?status=done");
  });

  it("checks an item off in its own meeting and keeps it visible", async () => {
    const user = userEvent.setup();
    const { calls } = mockFetch({
      "GET /api/action-items": () => ({ body: inbox }),
      "PATCH /api/meetings/m-2/action-items/b1": () => ({ body: { ...inbox.items[1], done: true } }),
    });
    render(<ActionItemsInbox onOpen={vi.fn()} />);
    const box = await screen.findByRole("checkbox", { name: "Done: Book the retro" });
    await user.click(box);
    expect(box).toBeChecked();
    expect(box.closest("tr")).toHaveClass("done");
    const patch = calls.find((c) => c.method === "PATCH");
    expect(JSON.parse(String(patch?.init?.body))).toEqual({ done: true });
  });

  it("rolls back a failed check-off", async () => {
    const user = userEvent.setup();
    mockFetch({
      "GET /api/action-items": () => ({ body: inbox }),
      "PATCH /api/meetings/m-1/action-items/a2": () => ({ status: 404, body: { detail: "action item not found" } }),
    });
    render(<ActionItemsInbox onOpen={vi.fn()} />);
    const box = await screen.findByRole("checkbox", { name: "Done: Finish SDK upgrade" });
    await user.click(box);
    expect(await screen.findByRole("alert")).toHaveTextContent("action item not found");
    expect(box).not.toBeChecked();
    expect(within(box.closest("tr") as HTMLElement).getByText("overdue")).toBeInTheDocument();
  });

  it("shows an empty state", async () => {
    mockFetch({ "GET /api/action-items": () => ({ body: { items: [], total: 0, owners: [] } }) });
    render(<ActionItemsInbox onOpen={vi.fn()} />);
    expect(await screen.findByText("Nothing open. Nice.")).toBeInTheDocument();
  });
});

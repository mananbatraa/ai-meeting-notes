import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { AskAnswer, AskSource, MeetingSummary } from "../lib/types";
import { meeting, mockFetch } from "../test/fixtures";
import { AskPanel, splitCitations } from "./AskPanel";

function source(n: number, overrides: Partial<AskSource> = {}): AskSource {
  return {
    n,
    meeting_id: "m-1",
    meeting_title: "Launch sync",
    meeting_date: "2026-11-25",
    kind: "transcript",
    ref: String(n),
    timestamp_s: 15 * n,
    text: `[0:${15 * n}] Sam: line ${n}`,
    cited: false,
    ...overrides,
  };
}

const answer: AskAnswer = {
  question: "Who owns the SDK upgrade?",
  answer: "Sam owns it [2], due Friday [2][1].",
  answerable: true,
  citations: [2, 1],
  sources: [
    source(1, { cited: true, kind: "action_item", meeting_id: "m-2", meeting_title: "Budget review", timestamp_s: null, text: "Finish SDK upgrade (Sam)" }),
    source(2, { cited: true }),
    source(3),
  ],
};

const meetings: MeetingSummary[] = [
  meeting(),
  meeting({ id: "m-2", title: "Budget review" }),
  meeting({ id: "m-3", title: "Still running", status: "extracting" }),
];

describe("splitCitations", () => {
  it("splits text and citation markers in order", () => {
    expect(splitCitations("Sam [2] and Lee [1][3].")).toEqual(["Sam ", 2, " and Lee ", 1, 3, "."]);
    expect(splitCitations("[4] first")).toEqual([4, " first"]);
    expect(splitCitations("No sources.")).toEqual(["No sources."]);
    expect(splitCitations("[x] and [ 2 ]")).toEqual(["[x] and [ 2 ]"]);
  });
});

describe("AskPanel", () => {
  it("shows the answer with citations that open the meeting at that moment", async () => {
    const user = userEvent.setup();
    const { calls } = mockFetch({ "POST /api/ask": () => ({ body: answer }) });
    const onOpen = vi.fn();
    render(<AskPanel question="Who owns the SDK upgrade?" meetingId={null} meetings={meetings} onAsk={vi.fn()} onOpen={onOpen} />);

    const card = await screen.findByRole("article", { name: "Answer" });
    expect(card).toHaveTextContent("Sam owns it 2, due Friday 21.");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ question: "Who owns the SDK upgrade?", meeting_id: null });

    const cites = within(card).getAllByRole("button");
    expect(cites.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Source 2: Launch sync, Wed, Nov 25 at 0:30",
      "Source 2: Launch sync, Wed, Nov 25 at 0:30",
      "Source 1: Budget review, Wed, Nov 25",
    ]);
    await user.click(cites[0] as HTMLElement);
    expect(onOpen).toHaveBeenLastCalledWith("m-1", 30);
    await user.click(cites[2] as HTMLElement);
    expect(onOpen).toHaveBeenLastCalledWith("m-2", null);

    // Cited sources in citation order; the rest tucked away.
    const sources = within(screen.getByRole("region", { name: "Sources" })).getAllByRole("listitem");
    expect(sources.map((li) => li.textContent)).toEqual([
      expect.stringContaining("[2] Transcript · Launch sync"),
      expect.stringContaining("[1] Action item · Budget review"),
    ]);
    expect(screen.getByText("1 other passage was read but not cited")).toBeInTheDocument();
  });

  it("asks through the URL, scoped to a finished meeting", async () => {
    const user = userEvent.setup();
    mockFetch({});
    const onAsk = vi.fn();
    render(<AskPanel question="" meetingId={null} meetings={meetings} onAsk={onAsk} onOpen={vi.fn()} />);

    const scope = screen.getByLabelText("Meetings to search");
    // Meetings still processing can't be asked about yet.
    expect(within(scope).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "All meetings",
      "sync.mp3",
      "Budget review",
    ]);
    expect(screen.getByRole("button", { name: "Ask" })).toBeDisabled();
    await user.selectOptions(scope, "m-2");
    await user.type(screen.getByLabelText("Question"), "  what is left?  ");
    await user.click(screen.getByRole("button", { name: "Ask" }));
    expect(onAsk).toHaveBeenLastCalledWith("what is left?", "m-2");

    await user.click(screen.getByRole("button", { name: "Who owns the payments work?" }));
    expect(onAsk).toHaveBeenLastCalledWith("Who owns the payments work?", "m-2");
  });

  it("sends the meeting scope from the URL", async () => {
    const { calls } = mockFetch({ "POST /api/ask": () => ({ body: { ...answer, sources: [], citations: [], answer: "x" } }) });
    render(<AskPanel question="what?" meetingId="m-2" meetings={meetings} onAsk={vi.fn()} onOpen={vi.fn()} />);
    await screen.findByRole("article", { name: "Answer" });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ question: "what?", meeting_id: "m-2" });
    expect(screen.getByLabelText("Meetings to search")).toHaveValue("m-2");
  });

  it("says when the meetings don't have the answer", async () => {
    mockFetch({
      "POST /api/ask": () => ({
        body: { question: "q", answer: "I couldn't find an answer to that in your meetings.", answerable: false, citations: [], sources: [] },
      }),
    });
    render(<AskPanel question="kubernetes?" meetingId={null} meetings={meetings} onAsk={vi.fn()} onOpen={vi.fn()} />);
    const card = await screen.findByRole("article", { name: "Answer" });
    expect(card).toHaveClass("unanswered");
    expect(card).toHaveTextContent("No meeting mentions those words.");
    expect(screen.queryByRole("region", { name: "Sources" })).not.toBeInTheDocument();
  });

  it("shows server errors", async () => {
    mockFetch({ "POST /api/ask": () => ({ status: 503, body: { detail: "Claude API rate limit reached" } }) });
    render(<AskPanel question="q" meetingId={null} meetings={meetings} onAsk={vi.fn()} onOpen={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Claude API rate limit reached");
  });
});

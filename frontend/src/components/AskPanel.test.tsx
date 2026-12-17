import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { AskAnswer, AskSource, MeetingSummary } from "../lib/types";
import { meeting, mockFetch, sse } from "../test/fixtures";
import { AskPanel, splitCitations, withoutPartialCitation } from "./AskPanel";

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

/** The SSE stream /api/ask/stream sends for `result`, with its text in `pieces`. */
function streamed(result: AskAnswer, pieces: string[] = [result.answer]) {
  return {
    stream: [
      sse("sources", { sources: result.sources.map((s) => ({ ...s, cited: false })) }),
      ...pieces.map((text) => sse("delta", { text })),
      sse("answer", result),
    ],
  };
}

/** A fetch whose SSE response is written by the test, one `push` at a time. */
function manualStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  let signal: AbortSignal | undefined;
  const fn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  vi.stubGlobal("fetch", fn);
  return {
    fn,
    signal: () => signal,
    push: async (event: string, data: unknown) => {
      await act(async () => {
        controller.enqueue(new TextEncoder().encode(sse(event, data)));
        await new Promise((r) => setTimeout(r, 0));
      });
    },
    end: () => controller.close(),
  };
}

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

describe("withoutPartialCitation", () => {
  it("holds back a citation that is still being written", () => {
    expect(withoutPartialCitation("due Friday [1")).toBe("due Friday ");
    expect(withoutPartialCitation("due Friday [")).toBe("due Friday ");
    expect(withoutPartialCitation("due Friday [1]")).toBe("due Friday [1]");
    expect(withoutPartialCitation("[2] then [x")).toBe("[2] then [x");
  });
});

describe("AskPanel", () => {
  it("shows the answer with citations that open the meeting at that moment", async () => {
    const user = userEvent.setup();
    const { calls } = mockFetch({ "POST /api/ask/stream": () => streamed(answer, ["Sam owns it [", "2], due Friday", " [2][1]."]) });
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
    const { calls } = mockFetch({ "POST /api/ask/stream": () => streamed({ ...answer, sources: [], citations: [], answer: "x" }) });
    render(<AskPanel question="what?" meetingId="m-2" meetings={meetings} onAsk={vi.fn()} onOpen={vi.fn()} />);
    await screen.findByRole("article", { name: "Answer" });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ question: "what?", meeting_id: "m-2" });
    expect(screen.getByLabelText("Meetings to search")).toHaveValue("m-2");
  });

  it("says when the meetings don't have the answer", async () => {
    mockFetch({
      "POST /api/ask/stream": () =>
        streamed(
          { question: "q", answer: "I couldn't find an answer to that in your meetings.", answerable: false, citations: [], sources: [] },
          [],
        ),
    });
    render(<AskPanel question="kubernetes?" meetingId={null} meetings={meetings} onAsk={vi.fn()} onOpen={vi.fn()} />);
    const card = await screen.findByRole("article", { name: "Answer" });
    expect(card).toHaveClass("unanswered");
    expect(card).toHaveTextContent("No meeting mentions those words.");
    expect(screen.queryByRole("region", { name: "Sources" })).not.toBeInTheDocument();
  });

  it("shows server errors", async () => {
    mockFetch({ "POST /api/ask/stream": () => ({ status: 422, body: { detail: "question: too long" } }) });
    render(<AskPanel question="q" meetingId={null} meetings={meetings} onAsk={vi.fn()} onOpen={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("question: too long");
  });

  it("shows a model error sent mid-stream instead of the half-written answer", async () => {
    mockFetch({
      "POST /api/ask/stream": () => ({
        stream: [
          sse("sources", { sources: answer.sources }),
          sse("delta", { text: "Sam owns" }),
          sse("error", { status: 503, detail: "Claude API rate limit reached" }),
        ],
      }),
    });
    render(<AskPanel question="q" meetingId={null} meetings={meetings} onAsk={vi.fn()} onOpen={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Claude API rate limit reached");
    expect(screen.queryByText("Sam owns")).not.toBeInTheDocument();
  });

  it("writes the answer as it streams, then shows the checked answer", async () => {
    const s = manualStream();
    render(<AskPanel question="Who owns the SDK upgrade?" meetingId={null} meetings={meetings} onAsk={vi.fn()} onOpen={vi.fn()} />);
    expect(screen.getByText("Reading your meetings…")).toBeInTheDocument();

    await s.push("sources", { sources: answer.sources.map((x) => ({ ...x, cited: false })) });
    const card = screen.getByRole("article", { name: "Answer" });
    expect(card).toHaveAttribute("aria-busy", "true");
    expect(card).toHaveTextContent("Reading 3 passages…");

    await s.push("delta", { text: "Sam owns it [2], due Friday [" });
    // Citations become chips as they complete; a half-written one is held back.
    expect(card).toHaveTextContent(/^Sam owns it 2, due Friday$/);
    expect(within(card).getAllByRole("button")).toHaveLength(1);
    expect(card.querySelector(".caret")).not.toBeNull();
    // Sources are only listed once the answer is checked.
    expect(screen.queryByRole("region", { name: "Sources" })).not.toBeInTheDocument();

    await s.push("delta", { text: "2][9]." });
    expect(card).toHaveTextContent("Sam owns it 2, due Friday 2.");

    // The grounded answer replaces the streamed text.
    await s.push("answer", { ...answer, answer: "Sam owns it [2], due Friday [2][1]." });
    s.end();
    expect(await screen.findByRole("region", { name: "Sources" })).toBeInTheDocument();
    const done = screen.getByRole("article", { name: "Answer" });
    expect(done).not.toHaveAttribute("aria-busy");
    expect(done).toHaveTextContent("Sam owns it 2, due Friday 21.");
    expect(done.querySelector(".caret")).toBeNull();
  });

  it("stops the answer being written when the question changes or the page closes", async () => {
    const s = manualStream();
    const props = { meetingId: null, meetings, onAsk: vi.fn(), onOpen: vi.fn() };
    const { rerender, unmount } = render(<AskPanel question="first?" {...props} />);
    await s.push("sources", { sources: [] });
    const first = s.signal();
    expect(first?.aborted).toBe(false);

    rerender(<AskPanel question="second?" {...props} />);
    expect(first?.aborted).toBe(true);
    expect(s.fn).toHaveBeenCalledTimes(2);
    unmount();
    expect(s.signal()?.aborted).toBe(true);
  });
});

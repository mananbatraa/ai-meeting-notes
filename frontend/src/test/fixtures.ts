import type { ActionItem, MeetingDetail, MeetingNotes, PublicConfig, Transcript } from "../lib/types";

export const config: PublicConfig = {
  max_upload_mb: 1,
  audio_extensions: [".m4a", ".mp3", ".wav"],
  transcript_extensions: [".srt", ".txt", ".vtt"],
  demo_mode: false,
};

export const transcript: Transcript = {
  language: "en",
  duration_s: 60,
  segments: [
    { start: 0, end: 15, speaker: "Priya", text: "Let's start the launch sync." },
    { start: 15, end: 40, speaker: "Sam", text: "I'll finish the SDK upgrade by Friday." },
    { start: 40, end: 60, speaker: "Lee", text: "We agreed to launch on the 10th." },
  ],
};

export function item(overrides: Partial<ActionItem> & { id: string; task: string }): ActionItem {
  return {
    owner: null,
    due_date: null,
    priority: "medium",
    timestamp_s: null,
    done: false,
    edited: false,
    ...overrides,
  };
}

export const notes: MeetingNotes = {
  title: "Launch sync",
  summary: "The team moved the launch to the 10th.",
  key_points: ["Android blocked on SDK"],
  decisions: [{ decision: "Launch on the 10th", context: "Need beta feedback", timestamp_s: 40 }],
  action_items: [
    item({ id: "a1", task: "Write launch brief", owner: "Lee", priority: "low" }),
    item({ id: "a2", task: "Finish SDK upgrade", owner: "Sam", due_date: "2026-11-27", priority: "high", timestamp_s: 15 }),
    item({ id: "a3", task: "Set up crash alerts", due_date: "2026-11-30", timestamp_s: 50 }),
  ],
  open_questions: ["Do we need the press kit?"],
  participants: ["Priya", "Sam", "Lee"],
};

export function meeting(overrides: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: "m-1",
    filename: "sync.mp3",
    status: "completed",
    title: null,
    meeting_date: "2026-11-25",
    created_at: "2026-11-25T18:00:00Z",
    updated_at: "2026-11-25T18:01:00Z",
    error: null,
    transcript,
    notes,
    ...overrides,
  };
}

type Reply = { status?: number; body?: unknown; /** Server-sent event text, delivered in these pieces. */ stream?: string[] };
type Handler = (init?: RequestInit) => Reply | Promise<Reply>;

/** SSE wire text for one event, as the backend writes it. */
export function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A response body that hands out `pieces` one read at a time, like a network stream. */
function streamBody(pieces: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < pieces.length) controller.enqueue(encoder.encode(pieces[i++]));
      else controller.close();
    },
  });
}

/** Install a fetch mock keyed by "METHOD path" (query string ignored unless included in the key). */
export function mockFetch(routes: Record<string, Handler>) {
  const calls: { method: string; url: string; init?: RequestInit }[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, init });
    const path = url.split("?")[0];
    const handler = routes[`${method} ${url}`] ?? routes[`${method} ${path}`];
    if (!handler) return new Response(JSON.stringify({ detail: "not found" }), { status: 404 });
    const { status = 200, body, stream } = await handler(init);
    if (stream) return new Response(streamBody(stream), { status, headers: { "content-type": "text/event-stream" } });
    if (status === 204) return new Response(null, { status });
    const isText = typeof body === "string";
    return new Response(isText ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": isText ? "text/markdown" : "application/json" },
    });
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls };
}

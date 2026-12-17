import type {
  ActionItem,
  ActionItemCreate,
  ActionItemInbox,
  ActionItemStatus,
  ActionItemPatch,
  AskAnswer,
  AskSource,
  MeetingDetail,
  MeetingList,
  MeetingSummary,
  PublicConfig,
  SearchResults,
} from "./types";
import { SseParser } from "./sse";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

const BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? "";

/** FastAPI errors are `{detail: string}` or `{detail: [{msg, loc}]}` for validation. */
function errorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail) && detail.length > 0) {
      return detail
        .map((d: { msg?: string; loc?: unknown[] }) => {
          const field = Array.isArray(d.loc) ? d.loc[d.loc.length - 1] : undefined;
          return field ? `${String(field)}: ${d.msg ?? "invalid"}` : (d.msg ?? "invalid");
        })
        .join("; ");
    }
  }
  return fallback;
}

async function send(path: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, init);
  } catch (e) {
    if (init?.signal?.aborted) throw e;
    throw new ApiError(0, "Could not reach the server. Is the backend running?");
  }
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, errorMessage(body, `Request failed (HTTP ${res.status})`));
  }
  return res;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await send(path, init);
  if (res.status === 204) return undefined as T;
  const type = res.headers.get("content-type") ?? "";
  return (type.includes("application/json") ? res.json() : res.text()) as Promise<T>;
}

export interface AskStreamHandlers {
  /** Every passage the model will read, before it starts writing. */
  onSources?: (sources: AskSource[]) => void;
  /** The next piece of answer text (citations not yet checked). */
  onDelta?: (text: string) => void;
  signal?: AbortSignal;
}

/**
 * POST /api/ask/stream and read its server-sent events as they arrive. Resolves with the
 * grounded answer (which replaces the streamed text); rejects with an ApiError for an
 * `error` event, an HTTP error, or a stream that ends without an answer. Aborting the
 * signal cancels the request, which stops the model on the server too.
 */
async function askStream(
  question: string,
  meetingId: string | null,
  { onSources, onDelta, signal }: AskStreamHandlers = {},
): Promise<AskAnswer> {
  const res = await send("/api/ask/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ question, meeting_id: meetingId }),
    signal,
  });
  const parser = new SseParser();
  const result: { answer?: AskAnswer } = {};
  const handle = (text: string) => {
    for (const { event, data } of parser.feed(text)) {
      const body: unknown = JSON.parse(data);
      if (event === "sources") onSources?.((body as { sources: AskSource[] }).sources);
      else if (event === "delta") onDelta?.((body as { text: string }).text);
      else if (event === "answer") result.answer = body as AskAnswer;
      else if (event === "error") {
        const { status, detail } = body as { status: number; detail: string };
        throw new ApiError(status, detail);
      }
    }
  };
  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          finished = true;
          break;
        }
        handle(decoder.decode(value, { stream: true }));
      }
      handle(decoder.decode());
    } finally {
      // Stopped early (an error event): tell the server we are not reading any more.
      if (!finished) reader.cancel().catch(() => {});
    }
  } else {
    handle(await res.text());
  }
  if (!result.answer) throw new ApiError(0, "The answer stopped before it finished. Try asking again.");
  return result.answer;
}

export interface UploadOptions {
  meetingDate?: string;
  title?: string;
}

export const api = {
  config: () => request<PublicConfig>("/api/config"),

  listMeetings: (limit = 20, offset = 0) =>
    request<MeetingList>(`/api/meetings?limit=${limit}&offset=${offset}`),

  getMeeting: (id: string) => request<MeetingDetail>(`/api/meetings/${encodeURIComponent(id)}`),

  uploadMeeting: (file: File, opts: UploadOptions = {}) => {
    const form = new FormData();
    form.append("file", file);
    if (opts.meetingDate) form.append("meeting_date", opts.meetingDate);
    if (opts.title?.trim()) form.append("title", opts.title.trim());
    return request<MeetingSummary>("/api/meetings", { method: "POST", body: form });
  },

  submitTranscript: (text: string, opts: UploadOptions = {}) =>
    request<MeetingSummary>("/api/meetings/transcript", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        title: opts.title?.trim() || null,
        meeting_date: opts.meetingDate || null,
      }),
    }),

  retryMeeting: (id: string) =>
    request<MeetingSummary>(`/api/meetings/${encodeURIComponent(id)}/retry`, { method: "POST" }),

  deleteMeeting: (id: string) =>
    request<void>(`/api/meetings/${encodeURIComponent(id)}`, { method: "DELETE" }),

  addActionItem: (meetingId: string, item: ActionItemCreate) =>
    request<ActionItem>(`/api/meetings/${encodeURIComponent(meetingId)}/action-items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(item),
    }),

  updateActionItem: (meetingId: string, itemId: string, patch: ActionItemPatch) =>
    request<ActionItem>(
      `/api/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      },
    ),

  deleteActionItem: (meetingId: string, itemId: string) =>
    request<void>(
      `/api/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
      { method: "DELETE" },
    ),

  search: (q: string, limit = 50) =>
    request<SearchResults>(`/api/search?${new URLSearchParams({ q, limit: String(limit) })}`),

  ask: (question: string, meetingId: string | null = null) =>
    request<AskAnswer>("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, meeting_id: meetingId }),
    }),

  askStream,

  actionItems: (status: ActionItemStatus = "open", owner?: string) => {
    const params = new URLSearchParams({ status });
    if (owner) params.set("owner", owner);
    return request<ActionItemInbox>(`/api/action-items?${params}`);
  },

  markdown: (id: string) => request<string>(`/api/meetings/${encodeURIComponent(id)}/markdown`),
};

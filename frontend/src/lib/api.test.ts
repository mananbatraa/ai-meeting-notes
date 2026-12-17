import { mockFetch, sse } from "../test/fixtures";
import { api, ApiError } from "./api";

describe("api client", () => {
  it("uploads a file as multipart with date and trimmed title", async () => {
    const { calls } = mockFetch({ "POST /api/meetings": () => ({ status: 202, body: { id: "x" } }) });
    const file = new File(["audio"], "a.mp3");
    await api.uploadMeeting(file, { meetingDate: "2026-11-25", title: "  Sync " });
    const form = calls[0]!.init!.body as FormData;
    expect(form.get("file")).toBeInstanceOf(File);
    expect(form.get("meeting_date")).toBe("2026-11-25");
    expect(form.get("title")).toBe("Sync");
  });

  it("omits a blank title", async () => {
    const { calls } = mockFetch({ "POST /api/meetings": () => ({ status: 202, body: {} }) });
    await api.uploadMeeting(new File(["a"], "a.mp3"), { title: "  " });
    expect((calls[0]!.init!.body as FormData).has("title")).toBe(false);
  });

  it("posts pasted transcripts as JSON with nulls for empty fields", async () => {
    const { calls } = mockFetch({ "POST /api/meetings/transcript": () => ({ status: 202, body: {} }) });
    await api.submitTranscript("Ana: hi", {});
    expect(JSON.parse(calls[0]!.init!.body as string)).toEqual({ text: "Ana: hi", title: null, meeting_date: null });
  });

  it("passes pagination params", async () => {
    const { calls } = mockFetch({ "GET /api/meetings": () => ({ body: { items: [], total: 0 } }) });
    await api.listMeetings(5, 10);
    expect(calls[0]!.url).toBe("/api/meetings?limit=5&offset=10");
  });

  it("encodes ids in paths", async () => {
    const { calls } = mockFetch({});
    await expect(api.getMeeting("a/b")).rejects.toBeInstanceOf(ApiError);
    expect(calls[0]!.url).toBe("/api/meetings/a%2Fb");
  });

  it("surfaces FastAPI string details", async () => {
    mockFetch({ "POST /api/meetings": () => ({ status: 413, body: { detail: "file exceeds 1 MB" } }) });
    await expect(api.uploadMeeting(new File(["a"], "a.mp3"))).rejects.toMatchObject({
      status: 413,
      message: "file exceeds 1 MB",
    });
  });

  it("flattens validation errors", async () => {
    mockFetch({
      "POST /api/meetings/transcript": () => ({
        status: 422,
        body: { detail: [{ loc: ["body", "text"], msg: "String should have at least 1 character" }] },
      }),
    });
    await expect(api.submitTranscript("")).rejects.toThrow("text: String should have at least 1 character");
  });

  it("falls back to the HTTP status for non-JSON errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 502 })));
    await expect(api.config()).rejects.toThrow("Request failed (HTTP 502)");
  });

  it("reports network failures clearly", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    await expect(api.config()).rejects.toMatchObject({ status: 0, message: expect.stringMatching(/reach the server/) });
  });

  it("returns undefined for 204 and text for markdown", async () => {
    mockFetch({
      "DELETE /api/meetings/m": () => ({ status: 204 }),
      "GET /api/meetings/m/markdown": () => ({ body: "# Notes" }),
    });
    await expect(api.deleteMeeting("m")).resolves.toBeUndefined();
    await expect(api.markdown("m")).resolves.toBe("# Notes");
  });

  it("adds, patches and deletes action items", async () => {
    const { calls } = mockFetch({
      "POST /api/meetings/m%2F1/action-items": () => ({ status: 201, body: { id: "n" } }),
      "PATCH /api/meetings/m%2F1/action-items/a%201": () => ({ body: { id: "a 1", done: true } }),
      "DELETE /api/meetings/m%2F1/action-items/a%201": () => ({ status: 204 }),
    });
    await api.addActionItem("m/1", { task: "x", owner: null, due_date: null, priority: "low" });
    expect(await api.updateActionItem("m/1", "a 1", { done: true })).toEqual({ id: "a 1", done: true });
    await api.deleteActionItem("m/1", "a 1");
    expect(calls.map((c) => c.method)).toEqual(["POST", "PATCH", "DELETE"]);
    expect(JSON.parse(calls[0]!.init!.body as string)).toEqual({ task: "x", owner: null, due_date: null, priority: "low" });
    expect(JSON.parse(calls[1]!.init!.body as string)).toEqual({ done: true });
    expect(new Headers(calls[1]!.init!.headers).get("content-type")).toBe("application/json");
  });

  describe("askStream", () => {
    const final = { question: "q", answer: "Sam [1].", answerable: true, citations: [1], sources: [] };

    it("reports sources and text as they arrive, then resolves with the checked answer", async () => {
      const wire = sse("sources", { sources: [] }) + sse("delta", { text: "Sam é " }) + sse("delta", { text: "[1]." }) + sse("answer", final);
      // Cut the bytes anywhere, even inside a multi-byte character.
      const bytes = new TextEncoder().encode(wire);
      const cut = bytes.indexOf(0xc3) + 1; // between the two bytes of "é"
      const pieces = [bytes.slice(0, 20), bytes.slice(20, cut), bytes.slice(cut)];
      const { calls } = mockFetch({});
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
          calls.push({ method: init?.method ?? "GET", url: String(url), init });
          const body = new ReadableStream<Uint8Array>({
            start(c) {
              for (const p of pieces) c.enqueue(p);
              c.close();
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }),
      );
      const onSources = vi.fn();
      const deltas: string[] = [];
      const result = await api.askStream("q", "m-1", { onSources, onDelta: (t) => deltas.push(t) });
      expect(result).toEqual(final);
      expect(onSources).toHaveBeenCalledWith([]);
      expect(deltas.join("")).toBe("Sam é [1].");
      expect(calls[0]!.url).toBe("/api/ask/stream");
      expect(JSON.parse(calls[0]!.init!.body as string)).toEqual({ question: "q", meeting_id: "m-1" });
    });

    it("turns an error event into an ApiError with its status", async () => {
      mockFetch({
        "POST /api/ask/stream": () => ({
          stream: [sse("sources", { sources: [] }), sse("error", { status: 502, detail: "Claude API key is missing or invalid" })],
        }),
      });
      const err = await api.askStream("q", null).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 502, message: "Claude API key is missing or invalid" });
    });

    it("fails when the stream ends without an answer", async () => {
      mockFetch({ "POST /api/ask/stream": () => ({ stream: [sse("sources", { sources: [] }), sse("delta", { text: "Sam" })] }) });
      await expect(api.askStream("q", null)).rejects.toThrow("stopped before it finished");
    });

    it("passes HTTP errors and aborts through", async () => {
      mockFetch({ "POST /api/ask/stream": () => ({ status: 404, body: { detail: "meeting not found" } }) });
      await expect(api.askStream("q", "nope")).rejects.toMatchObject({ status: 404, message: "meeting not found" });

      const controller = new AbortController();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        }),
      );
      await expect(api.askStream("q", null, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    });
  });
});

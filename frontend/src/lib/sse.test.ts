import { SseParser } from "./sse";

describe("SseParser", () => {
  it("parses named events with JSON data", () => {
    const p = new SseParser();
    expect(p.feed('event: delta\ndata: {"text":"hi"}\n\nevent: answer\ndata: {}\n\n')).toEqual([
      { event: "delta", data: '{"text":"hi"}' },
      { event: "answer", data: "{}" },
    ]);
  });

  it("gives the same events however the stream is cut", () => {
    const stream = 'event: sources\r\ndata: {"a":1}\r\n\r\n: keep-alive\n\ndata: line 1\ndata: line 2\n\nevent: x\rdata:no space\r\rdata: end\n\n';
    const expected = [
      { event: "sources", data: '{"a":1}' },
      { event: "message", data: "line 1\nline 2" },
      { event: "x", data: "no space" },
      { event: "message", data: "end" },
    ];
    for (let size = 1; size <= stream.length; size++) {
      const p = new SseParser();
      const got = [];
      for (let i = 0; i < stream.length; i += size) got.push(...p.feed(stream.slice(i, i + size)));
      expect(got).toEqual(expected);
    }
  });

  it("holds an event until its blank line arrives", () => {
    const p = new SseParser();
    expect(p.feed("event: delta\ndata: {}\n")).toEqual([]);
    expect(p.feed("\n")).toEqual([{ event: "delta", data: "{}" }]);
    // An event name without data is dropped, and does not leak into the next event.
    expect(p.feed("event: ping\n\ndata: x\n\n")).toEqual([{ event: "message", data: "x" }]);
  });
});

/** A server-sent event: its `event:` name (default "message") and its `data:` text. */
export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Incremental parser for the `text/event-stream` format, for streams read with `fetch`
 * (EventSource can't POST). Feed it text as it arrives, in pieces of any size; it returns
 * the events completed so far. Handles `\n`, `\r\n` and `\r` line ends, multi-line
 * `data:`, comments, and a line end split across two pieces.
 */
export class SseParser {
  private buffer = "";
  private event = "";
  private data: string[] = [];

  feed(text: string): SseEvent[] {
    this.buffer += text;
    const events: SseEvent[] = [];
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      // A trailing "\r" may be the first half of "\r\n": wait for the next piece.
      if (!match || (match[0] === "\r" && match.index === this.buffer.length - 1)) break;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const event = this.line(line);
      if (event) events.push(event);
    }
    return events;
  }

  private line(line: string): SseEvent | null {
    if (line === "") {
      if (this.data.length === 0) {
        this.event = "";
        return null;
      }
      const done = { event: this.event || "message", data: this.data.join("\n") };
      this.event = "";
      this.data = [];
      return done;
    }
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.event = value;
    else if (field === "data") this.data.push(value);
    return null;
  }
}

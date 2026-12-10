import { parseHash, toHash, type Route } from "./route";

describe("routes", () => {
  it.each<[string, Route]>([
    ["", { page: "home" }],
    ["#/", { page: "home" }],
    ["#/nope", { page: "home" }],
    ["#/meetings/m-1", { page: "meeting", id: "m-1", t: null }],
    ["#/meetings/m-1?t=42.5", { page: "meeting", id: "m-1", t: 42.5 }],
    ["#/meetings/m-1?t=abc", { page: "meeting", id: "m-1", t: null }],
    ["#/meetings/m-1?t=-3", { page: "meeting", id: "m-1", t: null }],
    ["#/meetings/../x", { page: "home" }],
    ["#/search?q=launch%20brief", { page: "search", q: "launch brief" }],
    ["#/search", { page: "search", q: "" }],
    ["#/action-items", { page: "action-items" }],
    ["#/ask", { page: "ask", q: "", meeting: null }],
    ["#/ask?q=who%20owns%20it%3F&meeting=m-1", { page: "ask", q: "who owns it?", meeting: "m-1" }],
    ["#/ask?q=x&meeting=", { page: "ask", q: "x", meeting: null }],
  ])("parses %s", (hash, route) => {
    expect(parseHash(hash)).toEqual(route);
  });

  it.each<Route>([
    { page: "home" },
    { page: "meeting", id: "m-1", t: null },
    { page: "meeting", id: "m-1", t: 0 },
    { page: "search", q: 'a "b" & c?' },
    { page: "action-items" },
    { page: "ask", q: "", meeting: null },
    { page: "ask", q: 'when is the "launch" & why?', meeting: "m-2" },
  ])("round-trips %o", (route) => {
    expect(parseHash(`#${toHash(route)}`)).toEqual(route);
  });
});

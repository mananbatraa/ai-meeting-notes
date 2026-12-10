/** Hash routes, so deep links work behind any static file server. */
export type Route =
  | { page: "home" }
  | { page: "meeting"; id: string; t: number | null }
  | { page: "search"; q: string }
  | { page: "ask"; q: string; meeting: string | null }
  | { page: "action-items" };

export function parseHash(hash: string): Route {
  const [path = "", query = ""] = hash.replace(/^#/, "").split("?", 2);
  const params = new URLSearchParams(query);
  const meeting = /^\/meetings\/([\w-]+)$/.exec(path);
  if (meeting) {
    const t = Number(params.get("t"));
    return { page: "meeting", id: meeting[1] ?? "", t: params.has("t") && Number.isFinite(t) && t >= 0 ? t : null };
  }
  if (path === "/search") return { page: "search", q: params.get("q") ?? "" };
  if (path === "/ask") return { page: "ask", q: params.get("q") ?? "", meeting: params.get("meeting") || null };
  if (path === "/action-items") return { page: "action-items" };
  return { page: "home" };
}

export function toHash(route: Route): string {
  switch (route.page) {
    case "meeting":
      return `/meetings/${route.id}${route.t !== null ? `?t=${route.t}` : ""}`;
    case "search":
      return `/search?${new URLSearchParams({ q: route.q })}`;
    case "ask": {
      const params = new URLSearchParams();
      if (route.q) params.set("q", route.q);
      if (route.meeting) params.set("meeting", route.meeting);
      const query = params.toString();
      return `/ask${query ? `?${query}` : ""}`;
    }
    case "action-items":
      return "/action-items";
    default:
      return "";
  }
}

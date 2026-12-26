/**
 * Who may use the Document Host's /api: its own pages, and programs on this machine. Never another website.
 * A page server passes a posted batch on to the agent and can send approved replies, and a browser sends a text or form POST to
 * 127.0.0.1 from any website without asking first. Returns why a request is refused, or undefined.
 */
export function refuseApiRequest(method: string, headers: Headers): string | undefined {
  const reads = method === "GET" || method === "HEAD";
  const site = headers.get("sec-fetch-site");
  const origin = headers.get("origin");
  if (site !== null) {
    if (site !== "same-origin" && !(reads && site === "none")) return "another website";
  } else if (origin !== null && hostOf(origin) !== headers.get("host")?.toLowerCase()) {
    // The host only: behind a proxy the page is https while this server sees http.
    return "another website";
  }
  if (!reads && !/^application\/json\s*(;|$)/i.test(headers.get("content-type") ?? "")) return "application/json only";
  return undefined;
}

function hostOf(origin: string) {
  try {
    return new URL(origin).host;
  } catch {
    return undefined;
  }
}

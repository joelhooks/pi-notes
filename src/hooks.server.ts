import { json, type Handle } from "@sveltejs/kit";
import { refuseApiRequest } from "$lib/server/api-guard";

export const handle: Handle = ({ event, resolve }) => {
  if (event.url.pathname === "/api" || event.url.pathname.startsWith("/api/")) {
    const refused = refuseApiRequest(event.request.method, event.request.headers);
    if (refused) return json({ ok: false, error: refused }, { status: 403 });
  }
  return resolve(event);
};

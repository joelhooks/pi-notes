import { json, type Handle } from "@sveltejs/kit";
import { refuseApiRequest } from "$lib/server/api-guard";

export const handle: Handle = ({ event, resolve }) => {
  // The chosen route, not the address as sent: SvelteKit decodes /%61pi/… to /api/… only after this could have looked at it.
  if (event.route.id === "/api" || event.route.id?.startsWith("/api/")) {
    const refused = refuseApiRequest(event.request.method, event.request.headers);
    if (refused) return json({ ok: false, error: refused }, { status: 403 });
  }
  return resolve(event);
};

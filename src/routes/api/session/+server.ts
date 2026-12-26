import { json, type RequestHandler } from "@sveltejs/kit";
import { join } from "node:path";
import { readPublicBridgeFile } from "$lib/server/bridge-files";

function workspaceRoot() {
  return process.env.PI_NOTES_WORKSPACE_ROOT || process.cwd();
}

export const GET: RequestHandler = () => {
  const root = workspaceRoot();
  const bridgeDir = join(root, ".pi", "notes-bridge");
  const session = readPublicBridgeFile(join(bridgeDir, "session.json"));
  const bridge = readPublicBridgeFile(join(bridgeDir, "status.json"));
  if (!session) return json({ connected: false, cwd: root, bridge });
  return json({ connected: true, cwd: root, session, bridge });
};

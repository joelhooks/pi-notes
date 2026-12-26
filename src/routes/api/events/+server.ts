import type { RequestHandler } from "@sveltejs/kit";
import { existsSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { isBrainPage } from "$lib/brain-page";
import { readPublicBridgeFile } from "$lib/server/bridge-files";
import { workspaceRoot } from "$lib/server/brain-pipeline";

function sse(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export const GET: RequestHandler = () => {
  const encoder = new TextEncoder();
  const root = workspaceRoot();
  const brainDir = join(root, ".brain");
  const bridgeDir = join(root, ".pi", "notes-bridge");
  const bridgeStatusPath = join(bridgeDir, "status.json");
  const bridgeEventsPath = join(bridgeDir, "events.jsonl");
  const supportEventsPath = join(root, ".brain", "data", "support-review-events.jsonl");

  const readBridge = () => {
    try { return readPublicBridgeFile(bridgeStatusPath) ?? null; } catch { return null; }
  };

  const readLastLineJson = (path: string) => {
    try {
      const lines = readFileSync(path, "utf8").trim().split("\n").filter(Boolean);
      return lines.length ? JSON.parse(lines[lines.length - 1] ?? "{}") : null;
    } catch { return null; }
  };

  const readLastBridgeEvent = () => {
    return readLastLineJson(bridgeEventsPath);
  };

  let cleanup: (() => void) | undefined;

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(sse(event, data)));
        } catch {
          closed = true;
          cleanup?.();
        }
      };

      send("ready", { path: ".brain", bridge: readBridge(), ts: Date.now() });

      const heartbeat = setInterval(() => send("ping", { bridge: readBridge(), ts: Date.now() }), 15_000);

      const brainWatcher = existsSync(brainDir)
        ? watch(brainDir, { recursive: true }, (_event, filename) => {
            if (!filename) return;
            const file = String(filename);
            if (!isBrainPage(file) && !file.endsWith(".json") && !file.endsWith(".jsonl") && !file.endsWith(".db")) return;
            const path = join(".brain", file);
            send("changed", { path, ts: Date.now() });
            if (file === join("data", "support-review-events.jsonl")) send("support_review", { event: readLastLineJson(supportEventsPath), ts: Date.now() });
          })
        : undefined;

      const bridgeWatcher = existsSync(bridgeDir)
        ? watch(bridgeDir, (_event, filename) => {
            if (!filename) return;
            const file = String(filename);
            if (file === "status.json") send("bridge", { status: readBridge(), ts: Date.now() });
            if (file === "events.jsonl") send("agent", { event: readLastBridgeEvent(), ts: Date.now() });
          })
        : undefined;

      cleanup = () => {
        closed = true;
        clearInterval(heartbeat);
        brainWatcher?.close();
        bridgeWatcher?.close();
      };
    },
    cancel() {
      cleanup?.();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
};

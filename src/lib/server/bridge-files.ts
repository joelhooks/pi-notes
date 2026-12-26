import { existsSync, readFileSync } from "node:fs";

/** A bridge state file as a page may see it: without the bridge's addresses, whose key lets their holder type into the agent. */
export function readPublicBridgeFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  const { bridgeUrl: _bridge, eventsUrl: _events, reviewBatchesUrl: _batches, ...shown } = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  return shown;
}

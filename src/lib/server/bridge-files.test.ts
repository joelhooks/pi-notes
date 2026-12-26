import { afterAll, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPublicBridgeFile } from "./bridge-files";

const dir = mkdtempSync(join(tmpdir(), "bridge-files-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("shows a page the state without the bridge's addresses", () => {
  const path = join(dir, "session.json");
  const url = "http://127.0.0.1:4688/secretkey";
  writeFileSync(path, JSON.stringify({ connected: true, route: "/notes", bridgeUrl: url, eventsUrl: `${url}/events`, reviewBatchesUrl: `${url}/review-batches` }));
  expect(readPublicBridgeFile(path)).toEqual({ connected: true, route: "/notes" });
  expect(readPublicBridgeFile(join(dir, "none.json"))).toBeUndefined();
});

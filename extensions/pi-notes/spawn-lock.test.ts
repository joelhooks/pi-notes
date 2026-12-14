import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSpawnLock, isPidAlive } from "./spawn-lock";

describe("createSpawnLock", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-notes-lock-"));
    path = join(dir, "nested", "document-host.lock");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("lets exactly one holder in, and only the holder release it", () => {
    const a = createSpawnLock(path);
    const b = createSpawnLock(path);
    expect(a.acquire()).toBe(true);
    expect(a.acquire()).toBe(true);
    expect(b.acquire()).toBe(false);
    expect(b.other()).toMatchObject({ pid: process.pid });
    expect(a.other()).toBeUndefined();
    b.release();
    expect(b.acquire()).toBe(false);
    a.release();
    expect(b.acquire()).toBe(true);
  });

  it("tells waiters the port the holder is spawning on", () => {
    const a = createSpawnLock(path);
    const b = createSpawnLock(path);
    a.acquire();
    a.setPort(4199);
    expect(b.other()).toMatchObject({ pid: process.pid, port: 4199 });
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ pid: process.pid, port: 4199 });
  });

  it("takes over a lock whose pid is dead", () => {
    writeFileSync(join(dir, "dead.lock"), JSON.stringify({ pid: 999_999_999, at: Date.now(), token: "gone" }));
    const lock = createSpawnLock(join(dir, "dead.lock"));
    expect(lock.other()).toBeUndefined();
    expect(lock.acquire()).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "dead.lock"), "utf8")).pid).toBe(process.pid);
  });

  it("takes over a lock older than the stale bound even if its pid lives, but not a fresh one", () => {
    let t = 1_000_000;
    const now = () => t;
    const holder = createSpawnLock(path, { now });
    const waiter = createSpawnLock(path, { now });
    expect(holder.acquire()).toBe(true);
    t += 59_000;
    expect(waiter.acquire()).toBe(false);
    t += 2_000;
    expect(waiter.other()).toBeUndefined();
    expect(waiter.acquire()).toBe(true);
    // The old holder no longer owns it, so its release leaves the new lock alone.
    holder.release();
    expect(createSpawnLock(path, { now }).acquire()).toBe(false);
  });

  it("isPidAlive tells this process from a dead pid", () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(999_999_999)).toBe(false);
  });
});

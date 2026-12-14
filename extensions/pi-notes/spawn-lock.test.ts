import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSpawnLock, isPidAlive } from "./spawn-lock";

const acquired = { status: "acquired" };
const busy = { status: "busy" };
// Root ignores permission bits, so the unwritable-dir test means nothing there.
const isRoot = process.getuid?.() === 0;

describe("createSpawnLock", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-notes-lock-"));
    path = join(dir, "nested", "document-host.lock");
  });
  afterEach(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });

  it("lets exactly one holder in, and only the holder release it", () => {
    const a = createSpawnLock(path);
    const b = createSpawnLock(path);
    expect(a.acquire()).toEqual(acquired);
    expect(a.acquire()).toEqual(acquired);
    expect(b.acquire()).toEqual(busy);
    expect(b.other()).toMatchObject({ pid: process.pid });
    expect(a.other()).toBeUndefined();
    b.release();
    expect(b.acquire()).toEqual(busy);
    a.release();
    expect(b.acquire()).toEqual(acquired);
  });

  it("tells waiters the port the holder is spawning on", () => {
    const a = createSpawnLock(path);
    const b = createSpawnLock(path);
    a.acquire();
    expect(b.other()?.port).toBeUndefined();
    a.setPort(4199);
    expect(b.other()).toMatchObject({ pid: process.pid, port: 4199 });
    a.release();
    expect(b.other()).toBeUndefined();
  });

  it("takes over a lock whose pid is dead", () => {
    writeFileSync(join(dir, "dead.lock"), JSON.stringify({ pid: 999_999_999, at: Date.now(), token: "gone" }));
    const lock = createSpawnLock(join(dir, "dead.lock"));
    expect(lock.other()).toBeUndefined();
    expect(lock.acquire()).toEqual(acquired);
    expect(JSON.parse(readFileSync(join(dir, "dead.lock"), "utf8")).pid).toBe(process.pid);
  });

  it("takes over a lock older than the stale bound even if its pid lives, but not a fresh one", () => {
    let t = 1_000_000;
    const now = () => t;
    const holder = createSpawnLock(path, { now });
    const waiter = createSpawnLock(path, { now });
    expect(holder.acquire()).toEqual(acquired);
    t += 59_000;
    expect(waiter.acquire()).toEqual(busy);
    t += 2_000;
    expect(waiter.other()).toBeUndefined();
    expect(waiter.acquire()).toEqual(acquired);
    // The old holder no longer owns it, so its release leaves the new lock alone.
    holder.release();
    expect(createSpawnLock(path, { now }).acquire()).toEqual(busy);
  });

  it.skipIf(isRoot)("reports an unwritable lock dir as an error, not as held", () => {
    const bridge = join(dir, "bridge");
    mkdirSync(bridge);
    chmodSync(bridge, 0o500);
    try {
      const result = createSpawnLock(join(bridge, "document-host.lock")).acquire();
      expect(result).toMatchObject({ status: "error", error: expect.stringContaining("EACCES") });
    } finally {
      chmodSync(bridge, 0o700);
    }
  });

  it("reports a lock dir that cannot be created as an error, not as held", () => {
    // A file where .pi/notes-bridge should be: mkdir fails with ENOTDIR (as root too).
    writeFileSync(join(dir, "notes-bridge"), "");
    const result = createSpawnLock(join(dir, "notes-bridge", "document-host.lock")).acquire();
    expect(result).toMatchObject({ status: "error", error: expect.stringMatching(/ENOTDIR|EEXIST/) });
  });

  describe("an old holder delayed between its ownership check and its commit, while another Pi takes over", () => {
    /** The old holder goes stale; `takeover` runs inside its next check-to-commit gap. */
    const staleHolder = () => {
      let t = 1_000_000;
      const now = () => t;
      let duringGap: (() => void) | undefined;
      const old = createSpawnLock(path, { now, beforeCommit: () => duringGap?.() });
      expect(old.acquire()).toEqual(acquired);
      const fresh = createSpawnLock(path, { now });
      const takeover = () => {
        t += 61_000;
        expect(fresh.acquire()).toEqual(acquired);
        fresh.setPort(4300);
        duringGap = undefined;
      };
      return { old, fresh, now, arm: () => (duringGap = takeover) };
    };

    it("release does not remove the new holder's lock", () => {
      const { old, fresh, now, arm } = staleHolder();
      arm();
      old.release();
      expect(createSpawnLock(path, { now }).acquire()).toEqual(busy);
      expect(createSpawnLock(path, { now }).other()).toMatchObject({ pid: process.pid, port: 4300 });
      expect(fresh.acquire()).toEqual(acquired);
    });

    it("setPort does not overwrite the new holder's port or lock", () => {
      const { old, fresh, now, arm } = staleHolder();
      const before = () => readFileSync(path, "utf8");
      arm();
      old.setPort(9999);
      const lockAfter = before();
      expect(createSpawnLock(path, { now }).other()).toMatchObject({ port: 4300 });
      fresh.release();
      // The new holder's own release still works: its lock was never replaced.
      expect(lockAfter).toContain(`"pid":${process.pid}`);
      expect(createSpawnLock(path, { now }).acquire()).toEqual(acquired);
    });
  });

  it("isPidAlive tells this process from a dead pid", () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(999_999_999)).toBe(false);
  });
});

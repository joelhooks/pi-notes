/**
 * Cross-Pi spawn lock for one cwd's Document Host.
 *
 * Two Pis opening the same cwd at once would each probe, find nothing, and spawn a host. The
 * one that takes this lock spawns; the other waits for that host to answer and reuses it.
 *
 * - The lock file holds `{ pid, at, token }` and is never rewritten. It is created with link(2)
 *   from a fully written temp file, so it appears atomically, already holding its content, and
 *   never replaces an existing lock (the guarantee of `open(O_EXCL)`, without an empty-file window).
 * - The port the holder spawns on goes in a sidecar named after the holder's token. Only that
 *   holder ever writes it, so a delayed old holder can never clobber a new holder's port.
 * - A lock is only ever removed by renaming it aside first and reading what was moved: if it is
 *   not the lock this process meant to remove (ours on release, the judged stale one on takeover),
 *   it is linked back. So a holder delayed between its check and its removal cannot delete the
 *   lock another Pi took over in between.
 * - A lock is stale when its pid is dead or it is older than `staleMs`.
 */
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type SpawnLockHolder = { pid: number; port?: number; at: number; token: string };

/** `busy`: another live holder has it. `error`: the lock file could not be written or read at all. */
export type AcquireResult = { status: "acquired" } | { status: "busy" } | { status: "error"; error: string };

export type SpawnLock = {
  /** Take the lock, clearing a stale one first. Never throws. */
  acquire(): AcquireResult;
  /** Advertise the port the holder is spawning on, so waiters probe it. No-op unless held. */
  setPort(port: number): void;
  /** Drop the lock if this lock holds it. Never removes another holder's lock. */
  release(): void;
  /** The live holder when it is someone else; undefined when free, stale or ours. */
  other(): SpawnLockHolder | undefined;
};

export type SpawnLockOptions = {
  /** Older than this, a lock is stale even if its pid lives. Default 60 s. */
  staleMs?: number;
  now?: () => number;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
  /** Test seam: runs after an ownership check passes and before the write or removal it guards. */
  beforeCommit?: (operation: "release" | "setPort" | "breakStale") => void;
};

export function isPidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, it just is not ours.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const unlinkQuietly = (path: string) => {
  try {
    unlinkSync(path);
  } catch {
    // gone
  }
};

export function createSpawnLock(path: string, options: SpawnLockOptions = {}): SpawnLock {
  const staleMs = options.staleMs ?? 60_000;
  const now = options.now ?? Date.now;
  const pid = options.pid ?? process.pid;
  const pidAlive = options.isPidAlive ?? isPidAlive;
  const beforeCommit = options.beforeCommit ?? (() => undefined);
  const token = randomUUID();
  const portPath = (holderToken: string) => `${path}.${holderToken}.port`;
  let held = false;

  const readRaw = () => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  };
  const parse = (raw: string | undefined): SpawnLockHolder | undefined => {
    try {
      const value = JSON.parse(raw ?? "") as Partial<SpawnLockHolder>;
      if (typeof value.pid === "number" && typeof value.at === "number" && typeof value.token === "string") return value as SpawnLockHolder;
    } catch {
      // unparsable: judged by age below
    }
    return undefined;
  };
  const readPort = (holderToken: string) => {
    try {
      const port = Number(readFileSync(portPath(holderToken), "utf8"));
      return Number.isInteger(port) && port > 0 ? port : undefined;
    } catch {
      return undefined;
    }
  };
  const ageMs = () => {
    try {
      return now() - statSync(path).mtimeMs;
    } catch {
      return 0;
    }
  };
  const isStale = (holder: SpawnLockHolder | undefined) => (holder ? !pidAlive(holder.pid) || now() - holder.at > staleMs : ageMs() > staleMs);
  const ours = () => held && parse(readRaw())?.token === token;

  /**
   * Remove the lock only if it is still `expected` (raw content). Renames it aside, then reads what
   * actually moved: anything else is linked back. True when `expected` was removed.
   */
  const removeIf = (expected: string, operation: "release" | "breakStale") => {
    beforeCommit(operation);
    const aside = `${path}.${pid}.${randomUUID()}.aside`;
    try {
      renameSync(path, aside);
    } catch {
      return false; // already gone
    }
    try {
      if (readFileSync(aside, "utf8") === expected) return true;
      try {
        linkSync(aside, path);
      } catch {
        // A third process created a lock in the instant the path was empty; theirs stands.
      }
      return false;
    } finally {
      unlinkQuietly(aside);
    }
  };

  /** Create the lock. `busy` when one exists; `error` for anything else (unwritable dir, no space). */
  const tryCreate = (): AcquireResult => {
    const temp = `${path}.${pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify({ pid, at: now(), token })}\n`, "utf8");
      linkSync(temp, path);
      held = true;
      return { status: "acquired" };
    } catch (error) {
      return errorCode(error) === "EEXIST" ? { status: "busy" } : { status: "error", error: errorMessage(error) };
    } finally {
      unlinkQuietly(temp);
    }
  };

  return {
    acquire() {
      if (ours()) return { status: "acquired" };
      held = false;
      try {
        mkdirSync(dirname(path), { recursive: true });
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
      const first = tryCreate();
      if (first.status !== "busy") return first;
      const raw = readRaw();
      const holder = parse(raw);
      if (raw === undefined || !isStale(holder)) return { status: "busy" };
      if (removeIf(raw, "breakStale") && holder) unlinkQuietly(portPath(holder.token));
      return tryCreate();
    },
    setPort(port) {
      if (!ours()) return;
      beforeCommit("setPort");
      // Our own token's sidecar: nobody else writes it, so a lost lock leaves only an orphan file.
      const temp = `${portPath(token)}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, String(port), "utf8");
        renameSync(temp, portPath(token));
      } catch {
        unlinkQuietly(temp);
        // waiters still find the host through the host record or the default port
      }
    },
    release() {
      const raw = readRaw();
      if (held && parse(raw)?.token === token && raw !== undefined) removeIf(raw, "release");
      unlinkQuietly(portPath(token));
      held = false;
    },
    other() {
      const raw = readRaw();
      if (raw === undefined) return undefined;
      const holder = parse(raw);
      if (holder?.token === token || isStale(holder)) return undefined;
      if (!holder) return { pid: 0, at: now(), token: "" };
      const port = readPort(holder.token);
      return port ? { ...holder, port } : holder;
    },
  };
}

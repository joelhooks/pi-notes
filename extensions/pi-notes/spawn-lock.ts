/**
 * Cross-Pi spawn lock for one cwd's Document Host.
 *
 * Two Pis opening the same cwd at once would each probe, find nothing, and spawn a host. The
 * one that takes this lock spawns; the other waits for that host to answer and reuses it.
 *
 * The lock is a file holding `{ pid, port, at, token }`. It is created with link(2) from a fully
 * written temp file, so it appears atomically, already holding its content, and never replaces
 * an existing lock (the same guarantee as `open(O_EXCL)`, without an empty-file window).
 * A lock is stale when its pid is dead or it is older than `staleMs`; a stale lock is renamed
 * aside before it is taken, and put back if the rename caught a fresh one instead.
 */
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type SpawnLockHolder = { pid: number; port?: number; at: number; token: string };

export type SpawnLock = {
  /** Take the lock, clearing a stale one first. True when this lock holds it (again). Never throws. */
  acquire(): boolean;
  /** Record the port the holder is spawning on, so waiters probe it. No-op unless held. */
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

export function createSpawnLock(path: string, options: SpawnLockOptions = {}): SpawnLock {
  const staleMs = options.staleMs ?? 60_000;
  const now = options.now ?? Date.now;
  const pid = options.pid ?? process.pid;
  const pidAlive = options.isPidAlive ?? isPidAlive;
  const token = randomUUID();
  let mine: SpawnLockHolder | undefined;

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
  const ageMs = () => {
    try {
      return now() - statSync(path).mtimeMs;
    } catch {
      return 0;
    }
  };
  const isStale = (holder: SpawnLockHolder | undefined) => (holder ? !pidAlive(holder.pid) || now() - holder.at > staleMs : ageMs() > staleMs);
  const held = () => Boolean(mine && parse(readRaw())?.token === token);

  /** Write `holder` to a temp file and link (create) or rename (replace) it into place. */
  const put = (holder: SpawnLockHolder, mode: "create" | "replace") => {
    const temp = `${path}.${pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(holder)}\n`, "utf8");
    try {
      if (mode === "create") linkSync(temp, path);
      else renameSync(temp, path);
    } finally {
      try {
        unlinkSync(temp);
      } catch {
        // renamed away
      }
    }
  };

  /** Move a lock judged stale aside; if the file moved is no longer the one judged, put it back. */
  const breakStale = (judged: string | undefined) => {
    const aside = `${path}.${pid}.${randomUUID()}.stale`;
    try {
      renameSync(path, aside);
    } catch {
      return; // already gone
    }
    try {
      if (readFileSync(aside, "utf8") !== judged) linkSync(aside, path);
    } catch {
      // a third process created a lock meanwhile; theirs stands
    } finally {
      try {
        unlinkSync(aside);
      } catch {
        // gone
      }
    }
  };

  const tryCreate = () => {
    const holder: SpawnLockHolder = { pid, at: now(), token };
    try {
      put(holder, "create");
      mine = holder;
      return true;
    } catch {
      return false;
    }
  };

  return {
    acquire() {
      if (held()) return true;
      mine = undefined;
      try {
        mkdirSync(dirname(path), { recursive: true });
      } catch {
        return false;
      }
      if (tryCreate()) return true;
      const raw = readRaw();
      if (!isStale(parse(raw))) return false;
      breakStale(raw);
      return tryCreate();
    },
    setPort(port) {
      if (!mine || !held()) return;
      mine = { ...mine, port };
      try {
        put(mine, "replace");
      } catch {
        // waiters still find the host through the host record or the default port
      }
    },
    release() {
      if (held()) {
        try {
          unlinkSync(path);
        } catch {
          // gone
        }
      }
      mine = undefined;
    },
    other() {
      const raw = readRaw();
      if (raw === undefined) return undefined;
      const holder = parse(raw);
      if (holder?.token === token || isStale(holder)) return undefined;
      return holder ?? { pid: 0, at: now(), token: "" };
    },
  };
}

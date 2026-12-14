/**
 * Document Host lifecycle, started lazily.
 *
 * A Pi that never asks for a page must not pay for a `bun run dev` → `vite dev` child
 * (~350 MiB to over 1 GiB each). The extension builds one of these per session and calls
 * `ensure()` only when the user asks for a page. Nothing here may throw into Pi: spawn
 * failures, child `error` events and early exits all become states.
 */

/** The slice of `ChildProcess` the lifecycle needs; tests pass a fake. */
export type HostChild = {
  readonly pid?: number;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
};

/**
 * - `not-started`: no host asked for yet (or stopped).
 * - `starting`: our child is running but has not answered yet.
 * - `ready`: our child answers.
 * - `reused`: another process's host for this cwd answers.
 * - `exited`: our child died (see `detail` for code or signal).
 * - `failed`: the spawn itself failed (see `detail`).
 */
export type HostState = "not-started" | "starting" | "ready" | "reused" | "exited" | "failed";

export type WaitOptions = {
  /** Upper bound on the wait. Default 20 s. */
  timeoutMs?: number;
  /** Pause between probes. Default 250 ms. */
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type WaitResult = { ready: true; waitedMs: number } | { ready: false; waitedMs: number; reason: "timeout" | "exited" };

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Poll `check` until it is true, `exited` reports the host died, or the bound passes.
 * Never waits past `timeoutMs` plus one probe.
 */
export async function waitUntilReachable(check: () => Promise<boolean>, options: WaitOptions & { exited?: () => boolean } = {}): Promise<WaitResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const intervalMs = options.intervalMs ?? 250;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const startedAt = now();
  for (;;) {
    if (await check()) return { ready: true, waitedMs: now() - startedAt };
    if (options.exited?.()) return { ready: false, waitedMs: now() - startedAt, reason: "exited" };
    const remaining = timeoutMs - (now() - startedAt);
    if (remaining <= 0) return { ready: false, waitedMs: now() - startedAt, reason: "timeout" };
    await sleep(Math.min(intervalMs, remaining));
  }
}

/** The slice of `SpawnLock` (./spawn-lock.ts) the lifecycle needs. */
export type HostSpawnLock = {
  /** `error`: the lock could not be used at all (unwritable dir); the caller spawns without it. */
  acquire(): { status: "acquired" } | { status: "busy" } | { status: "error"; error: string };
  setPort(port: number): void;
  release(): void;
  other(): { pid: number; port?: number } | undefined;
};

/** The host process another Pi (or an earlier run of this one) recorded for this cwd. */
export type RecordedHost = { pid: number; port: number };

export type DocumentHostDeps = {
  /** Preferred port; the first free port from here is used when a host must be spawned. */
  port: number;
  /** True when a Document Host serving this cwd answers on `port`. */
  isReachable: (port: number) => Promise<boolean>;
  findFreePort: (start: number) => Promise<number>;
  /** Spawn `bun run dev` for `port`. May throw; errors are captured, never rethrown. */
  spawnHost: (port: number) => HostChild;
  /**
   * Write the pid and port files for a spawned child. May throw: the child stays tracked (and is
   * stopped by `stop()`), and the error comes back as `recordError`.
   */
  recordHost?: (child: HostChild, port: number) => void;
  /** Port of a host another Pi in this cwd recorded, probed before `port`. */
  knownPort?: () => number | undefined;
  /**
   * The recorded host process for this cwd. Before spawning, a recorded host that is still a live
   * Document Host process (`isHostProcess`) but does not answer is killed, so a Pi that reused a
   * hung host replaces it instead of starting a second host beside it.
   */
  recordedHost?: () => RecordedHost | undefined;
  /** True when `pid` is a live `bun run dev` with a vite dev child, not a recycled pid. */
  isHostProcess?: (pid: number) => boolean;
  /** Signal a process group by leader pid. Default: `process.kill(-pid)`, falling back to `process.kill(pid)`. */
  killPid?: (pid: number, signal: NodeJS.Signals) => void;
  /** Cross-Pi lock: only its holder spawns; everyone else waits for the holder's host. */
  lock?: HostSpawnLock;
  /** The lock could not be used; the host is spawned without it. For logging. */
  onLockError?: (error: string) => void;
  /** Signal the child's process group. Default: `process.kill(-pid)`, falling back to `child.kill`. */
  killHost?: (child: HostChild, signal: NodeJS.Signals) => void;
  /** Called on a child `error` event, for logging. */
  onChildError?: (error: Error) => void;
  wait?: WaitOptions;
  /** How long a host that answered before may go unanswering on `ensure` before it is killed and replaced. Default 3 s. */
  recheckMs?: number;
};

export type EnsureResult = {
  port: number;
  /** True only when this call spawned the host. */
  spawned: boolean;
  /** `not-started` only when `stop()` cancelled this call. */
  state: HostState;
  waitedMs: number;
  /** Why the host is not ready: "timed out after 20000 ms", "exit code 1", "signal SIGKILL", "spawn bun ENOENT". */
  detail?: string;
  /** This call killed a live host that had stopped answering before spawning its replacement. */
  restarted?: true;
  /** The host runs, but its pid/port files could not be written: other Pis here will not find it. */
  recordError?: string;
  /** The spawn lock could not be used, so this host was spawned without it. */
  lockError?: string;
};

export type DocumentHost = {
  readonly port: number;
  readonly state: HostState;
  readonly detail: string | undefined;
  /** Reuse a reachable host for this cwd, else spawn one, then wait for it (bounded). Never throws. */
  ensure(): Promise<EnsureResult>;
  /** Re-read the state without spawning: a slow host may have come up, a live one may have died. */
  refresh(): Promise<HostState>;
  /** Stop the host this session spawned, and cancel an `ensure()` in flight. Never touches a reused host. */
  stop(): void;
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function killProcessGroup(child: HostChild, signal: NodeJS.Signals) {
  try {
    if (!child.pid) throw new Error("no pid");
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

function killPidGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

/** `stop()` ran while an `ensure()` was between awaits. */
class Cancelled extends Error {}

export function createDocumentHost(deps: DocumentHostDeps): DocumentHost {
  const killHost = deps.killHost ?? killProcessGroup;
  const killPid = deps.killPid ?? killPidGroup;
  const recheckMs = deps.recheckMs ?? 3_000;
  let port = deps.port;
  let state: HostState = "not-started";
  let detail: string | undefined;
  let child: HostChild | undefined;
  let childError: Error | undefined;
  /** Our child has answered at least once, so not answering now means it broke, not that it is slow. */
  let answered = false;
  /** Another Pi holds the spawn lock and we are waiting on its host. */
  let waitingOnPeer = false;
  /**
   * Last port a peer's lock advertised. The holder releases the lock as soon as its host answers,
   * so a waiter whose previous probe just missed would otherwise lose the port and spawn a second host.
   */
  let peerPort: number | undefined;
  /** Bumped by `stop()`; a run that sees it change stops before its next step. */
  let generation = 0;
  let inflight: Promise<EnsureResult> | undefined;

  const alive = (owned: HostChild | undefined): owned is HostChild =>
    Boolean(owned && owned === child && !childError && !owned.killed && owned.exitCode === null && owned.signalCode === null);

  /** Why `child` is no longer alive. */
  const deathDetail = (owned: HostChild | undefined) => {
    if (childError) return errorMessage(childError);
    if (owned?.signalCode) return `signal ${owned.signalCode}`;
    if (owned && owned.exitCode !== null) return `exit code ${owned.exitCode}`;
    if (owned?.killed) return "killed";
    return "exited";
  };

  /** Every state change goes through here. The spawn lock is held only while our own child is starting. */
  const settle = (next: HostState, nextDetail?: string) => {
    state = next;
    detail = nextDetail;
    waitingOnPeer = false;
    if (next === "ready") answered = true;
    if (next !== "starting") deps.lock?.release();
  };

  const markDead = () => settle(childError ? "failed" : "exited", deathDetail(child));

  const result = (spawned: boolean, waitedMs: number): EnsureResult => ({
    port,
    spawned,
    state,
    waitedMs,
    ...(detail ? { detail } : {}),
  });

  const candidatePorts = () => {
    peerPort = deps.lock?.other()?.port ?? peerPort;
    return [...new Set([peerPort, deps.knownPort?.(), port].filter((p): p is number => typeof p === "number" && p > 0))];
  };

  const run = async (gen: number): Promise<EnsureResult> => {
    /** Await `step`, then give up if `stop()` ran meanwhile. Every await before the spawn goes through here. */
    const step = async <T>(promise: Promise<T>): Promise<T> => {
      const value = await promise;
      if (gen !== generation) throw new Cancelled();
      return value;
    };

    /** First candidate port where a host for this cwd answers. */
    const findReachable = async () => {
      for (const candidate of candidatePorts()) if (await step(deps.isReachable(candidate))) return candidate;
      return undefined;
    };

    const waitForChild = async (spawned: boolean): Promise<EnsureResult> => {
      const owned = child;
      const waited = await step(waitUntilReachable(() => deps.isReachable(port), { ...deps.wait, exited: () => !alive(owned) }));
      if (waited.ready) settle("ready");
      else if (waited.reason === "exited") markDead();
      else settle("starting", `timed out after ${waited.waitedMs} ms`);
      return result(spawned, waited.waitedMs);
    };

    /**
     * Take the lock, or wait (bounded) for the holder's host, retrying if the lock is released or goes
     * stale. `hold`: this Pi holds it and spawns. `unlocked`: the lock is unusable; spawn without it.
     */
    const lockOrWait = async (lock: HostSpawnLock): Promise<EnsureResult | { hold: true } | { unlocked: string }> => {
      for (let attempt = 1; ; attempt += 1) {
        const taken = lock.acquire();
        if (taken.status === "acquired") return { hold: true };
        if (taken.status === "error") return { unlocked: taken.error };
        const holder = lock.other();
        let found: number | undefined;
        const waited = await step(
          waitUntilReachable(async () => (found = await findReachable()) !== undefined, { ...deps.wait, exited: () => lock.other() === undefined }),
        );
        if (waited.ready && found !== undefined) {
          port = found;
          settle("reused");
          return result(false, waited.waitedMs);
        }
        if (waited.reason === "timeout" || attempt >= 3) {
          if (holder?.port) port = holder.port;
          settle("starting", `another Pi (pid ${holder?.pid || "unknown"}) is starting the host; waited ${waited.waitedMs} ms`);
          waitingOnPeer = true;
          return result(false, waited.waitedMs);
        }
      }
    };

    const reachable = await findReachable();
    if (reachable !== undefined) {
      port = reachable;
      settle(alive(child) ? "ready" : "reused");
      return result(false, 0);
    }

    let restarted = false;
    let killedPid: number | undefined;
    if (alive(child)) {
      if (!answered) return waitForChild(false);
      // It answered before and the process still reads alive, yet nothing answers: vite can die
      // under a live `bun run dev`. Give it a short grace, then replace it.
      const owned = child;
      const recheck = await step(waitUntilReachable(() => deps.isReachable(port), { ...deps.wait, timeoutMs: recheckMs, exited: () => !alive(owned) }));
      if (recheck.ready) {
        settle("ready");
        return result(false, recheck.waitedMs);
      }
      if (alive(owned)) {
        killHost(owned, "SIGKILL");
        killedPid = owned.pid;
        restarted = true;
      }
      child = undefined;
    }
    const finish = (outcome: EnsureResult, extra: Partial<EnsureResult> = {}): EnsureResult => ({ ...outcome, ...(restarted ? { restarted: true as const } : {}), ...extra });

    let lockError: string | undefined;
    if (deps.lock) {
      const locked = await lockOrWait(deps.lock);
      if ("unlocked" in locked) {
        lockError = locked.unlocked;
        deps.onLockError?.(lockError);
      } else if (!("hold" in locked)) {
        return finish(locked);
      } else {
        // The holder may have finished and released between our probe and our acquire.
        const late = await findReachable();
        if (late !== undefined) {
          port = late;
          settle("reused");
          return finish(result(false, 0));
        }
      }
    }
    const withLockError = lockError ? { lockError } : {};

    // A host recorded for this cwd that is still a live Document Host process but does not answer
    // (typically one this Pi reused, now hung): replace it rather than start a second host beside it.
    const recorded = deps.recordedHost?.();
    if (recorded && recorded.pid !== killedPid && deps.isHostProcess?.(recorded.pid)) {
      const recheck = await step(waitUntilReachable(() => deps.isReachable(recorded.port), { ...deps.wait, timeoutMs: recheckMs }));
      if (recheck.ready) {
        port = recorded.port;
        settle("reused");
        return finish(result(false, recheck.waitedMs), withLockError);
      }
      killPid(recorded.pid, "SIGKILL");
      restarted = true;
    }

    childError = undefined;
    answered = false;
    let spawned: HostChild;
    try {
      port = await step(deps.findFreePort(port));
      deps.lock?.setPort(port);
      spawned = deps.spawnHost(port);
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      child = undefined;
      settle("failed", errorMessage(error));
      return finish(result(false, 0), withLockError);
    }
    // Tracked before any bookkeeping, so a failed pid/port write cannot orphan it.
    child = spawned;
    spawned.on("error", (error) => {
      if (child === spawned) childError = error;
      deps.onChildError?.(error);
    });
    let recordError: string | undefined;
    try {
      deps.recordHost?.(spawned, port);
    } catch (error) {
      recordError = errorMessage(error);
    }
    settle("starting");
    return finish(await waitForChild(true), { ...withLockError, ...(recordError ? { recordError } : {}) });
  };

  return {
    get port() {
      return port;
    },
    get state() {
      return state;
    },
    get detail() {
      return detail;
    },
    ensure() {
      const gen = generation;
      inflight ??= run(gen)
        .catch((error: unknown): EnsureResult => {
          // stop() already settled not-started (and released the lock); leave its state alone.
          if (error instanceof Cancelled) return { port, spawned: false, state: "not-started", waitedMs: 0, detail: "stopped" };
          settle("failed", errorMessage(error));
          return result(false, 0);
        })
        .finally(() => {
          inflight = undefined;
        });
      return inflight;
    },
    async refresh() {
      if (inflight) return state;
      if (waitingOnPeer) {
        let found: number | undefined;
        for (const candidate of candidatePorts()) {
          if (await deps.isReachable(candidate)) {
            found = candidate;
            break;
          }
        }
        if (found !== undefined) {
          port = found;
          settle("reused");
        } else if (!deps.lock?.other()) {
          settle("not-started", "the other Pi's host never answered");
        }
      } else if (state === "starting" || state === "ready") {
        if (!alive(child)) markDead();
        else if (state === "starting" && (await deps.isReachable(port))) settle("ready");
      } else if (state === "reused" && !(await deps.isReachable(port))) {
        settle("not-started", "reused host went away");
      }
      return state;
    },
    stop() {
      generation += 1;
      const owned = child;
      child = undefined;
      answered = false;
      settle("not-started");
      if (!owned || owned.exitCode !== null || owned.signalCode !== null) return;
      killHost(owned, "SIGTERM");
    },
  };
}

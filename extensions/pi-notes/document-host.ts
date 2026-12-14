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
  /** Signal our own child's process group. Default: `process.kill(-pid)`, falling back to `child.kill`. */
  killHost?: (child: HostChild, signal: NodeJS.Signals) => void;
  /** Called on a child `error` event, for logging. */
  onChildError?: (error: Error) => void;
  wait?: WaitOptions;
  /** How long our own child, after answering once, may go unanswering on `ensure` before it is killed and replaced. Default 3 s. */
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
  /** This call killed our own child, alive but no longer answering, before spawning its replacement. */
  restarted?: true;
  /** The host runs, but its pid/port files could not be written: other Pis here will not find it. */
  recordError?: string;
};

export type DocumentHost = {
  readonly port: number;
  readonly state: HostState;
  readonly detail: string | undefined;
  /** Reuse a reachable host for this cwd, else spawn one, then wait for it (bounded). Never throws. */
  ensure(): Promise<EnsureResult>;
  /** Re-read the state without spawning: a slow host may have come up, a live one may have died. */
  refresh(): Promise<HostState>;
  /** Stop the host this session spawned, and cancel an `ensure()` or `refresh()` in flight. Never touches a reused host. */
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

/** `stop()` ran while an `ensure()` was between awaits. */
class Cancelled extends Error {}

/**
 * The only process this lifecycle ever signals is a child it spawned itself. A reused host that
 * stops answering is left alone: `ensure()` spawns our own host on a free port instead.
 */
export function createDocumentHost(deps: DocumentHostDeps): DocumentHost {
  const killHost = deps.killHost ?? killProcessGroup;
  const recheckMs = deps.recheckMs ?? 3_000;
  let port = deps.port;
  let state: HostState = "not-started";
  let detail: string | undefined;
  let child: HostChild | undefined;
  let childError: Error | undefined;
  /** Our child has answered at least once, so not answering now means it broke, not that it is slow. */
  let answered = false;
  /** Our child sat out one full readiness wait without answering: the next `ensure` replaces it rather than wait forever. */
  let readyTimedOut = false;
  /**
   * Bumped by `stop()` and by each new `ensure()` run. A run or `refresh()` that sees it change
   * publishes nothing more, so a stale probe cannot overwrite a newer result.
   */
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

  const settle = (next: HostState, nextDetail?: string) => {
    state = next;
    detail = nextDetail;
    if (next === "ready") answered = true;
  };

  const markDead = () => settle(childError ? "failed" : "exited", deathDetail(child));

  const result = (spawned: boolean, waitedMs: number): EnsureResult => ({
    port,
    spawned,
    state,
    waitedMs,
    ...(detail ? { detail } : {}),
  });

  const candidatePorts = () => [...new Set([deps.knownPort?.(), port].filter((p): p is number => typeof p === "number" && p > 0))];

  const run = async (gen: number): Promise<EnsureResult> => {
    /** Await `promise`, then give up if `stop()` ran meanwhile. Every await in a run goes through here. */
    const step = async <T>(promise: Promise<T>): Promise<T> => {
      const value = await promise;
      if (gen !== generation) throw new Cancelled();
      return value;
    };

    const waitForChild = async (spawned: boolean): Promise<EnsureResult> => {
      const owned = child;
      const waited = await step(waitUntilReachable(() => deps.isReachable(port), { ...deps.wait, exited: () => !alive(owned) }));
      if (waited.ready) settle("ready");
      else if (waited.reason === "exited") markDead();
      else {
        readyTimedOut = true;
        settle("starting", `timed out after ${waited.waitedMs} ms`);
      }
      return result(spawned, waited.waitedMs);
    };

    let restarted = false;
    // Our own child first, on its own port: a different host answering elsewhere is not our child,
    // and must not hide that our child stopped answering.
    if (alive(child)) {
      if (await step(deps.isReachable(port))) {
        settle("ready");
        return result(false, 0);
      }
      if (!answered && !readyTimedOut) return waitForChild(false);
      // Our child answered before, or never answered through a full readiness wait, and still reads
      // alive: vite can die or wedge under a live `bun run dev`. Give it a short grace, then replace
      // it. It is ours, so we may signal it.
      const owned = child;
      const recheck = await step(waitUntilReachable(() => deps.isReachable(port), { ...deps.wait, timeoutMs: recheckMs, exited: () => !alive(owned) }));
      if (recheck.ready) {
        settle("ready");
        return result(false, recheck.waitedMs);
      }
      if (alive(owned)) {
        killHost(owned, "SIGKILL");
        restarted = true;
      }
      child = undefined;
    }
    const finish = (outcome: EnsureResult, extra: Partial<EnsureResult> = {}): EnsureResult => ({ ...outcome, ...(restarted ? { restarted: true as const } : {}), ...extra });

    for (const candidate of candidatePorts()) {
      if (await step(deps.isReachable(candidate))) {
        port = candidate;
        settle("reused");
        return finish(result(false, 0));
      }
    }

    childError = undefined;
    answered = false;
    readyTimedOut = false;
    let spawned: HostChild;
    try {
      // A reused host that stopped answering may still hold its port; this finds the next free one.
      port = await step(deps.findFreePort(port));
      spawned = deps.spawnHost(port);
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      child = undefined;
      settle("failed", errorMessage(error));
      return finish(result(false, 0));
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
    return finish(await waitForChild(true), recordError ? { recordError } : {});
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
      if (inflight) return inflight;
      // A new run supersedes any refresh() still waiting on a probe. Only stop() cancels a run:
      // concurrent ensure() calls share the one in flight above.
      const gen = ++generation;
      inflight = run(gen)
        .catch((error: unknown): EnsureResult => {
          // stop() already settled not-started; leave its state alone.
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
      const gen = generation;
      /** A probe that resolves after `stop()` or a newer `ensure()` must not publish over their result. */
      const reachable = async (candidate: number) => (await deps.isReachable(candidate)) && gen === generation;
      const unreachable = async (candidate: number) => !(await deps.isReachable(candidate)) && gen === generation;
      if (state === "starting" || state === "ready") {
        if (!alive(child)) markDead();
        else if (state === "starting" && (await reachable(port))) settle("ready");
      } else if (state === "reused" && (await unreachable(port))) {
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

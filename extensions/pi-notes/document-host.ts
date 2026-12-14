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
  acquire(): boolean;
  setPort(port: number): void;
  release(): void;
  other(): { pid: number; port?: number } | undefined;
};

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
  /** Cross-Pi lock: only its holder spawns; everyone else waits for the holder's host. */
  lock?: HostSpawnLock;
  /** Signal the child's process group. Default: `process.kill(-pid)`, falling back to `child.kill`. */
  killHost?: (child: HostChild, signal: NodeJS.Signals) => void;
  /** Called on a child `error` event, for logging. */
  onChildError?: (error: Error) => void;
  wait?: WaitOptions;
  /** How long a child that answered before may go unanswering on `ensure` before it is killed and replaced. Default 3 s. */
  recheckMs?: number;
};

export type EnsureResult = {
  port: number;
  /** True only when this call spawned the host. */
  spawned: boolean;
  state: Exclude<HostState, "not-started">;
  waitedMs: number;
  /** Why the host is not ready: "timed out after 20000 ms", "exit code 1", "signal SIGKILL", "spawn bun ENOENT". */
  detail?: string;
  /** This call killed a live child that had stopped answering before spawning its replacement. */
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
  /** Stop the host this session spawned. Never touches a reused host. */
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

export function createDocumentHost(deps: DocumentHostDeps): DocumentHost {
  const killHost = deps.killHost ?? killProcessGroup;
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
    state: state as EnsureResult["state"],
    waitedMs,
    ...(detail ? { detail } : {}),
  });

  const candidatePorts = () => {
    peerPort = deps.lock?.other()?.port ?? peerPort;
    return [...new Set([peerPort, deps.knownPort?.(), port].filter((p): p is number => typeof p === "number" && p > 0))];
  };

  /** First candidate port where a host for this cwd answers. */
  const findReachable = async () => {
    for (const candidate of candidatePorts()) if (await deps.isReachable(candidate)) return candidate;
    return undefined;
  };

  const waitForChild = async (spawned: boolean): Promise<EnsureResult> => {
    const owned = child;
    const waited = await waitUntilReachable(() => deps.isReachable(port), { ...deps.wait, exited: () => !alive(owned) });
    if (waited.ready) settle("ready");
    else if (waited.reason === "exited") markDead();
    else settle("starting", `timed out after ${waited.waitedMs} ms`);
    return result(spawned, waited.waitedMs);
  };

  /**
   * Another Pi holds the spawn lock. Wait (bounded) for its host to answer, retrying the lock if it
   * is released or goes stale. Returns undefined once this Pi holds the lock and should spawn.
   */
  const waitForPeer = async (lock: HostSpawnLock): Promise<EnsureResult | undefined> => {
    for (let attempt = 1; !lock.acquire(); attempt += 1) {
      const holder = lock.other();
      let found: number | undefined;
      const waited = await waitUntilReachable(async () => (found = await findReachable()) !== undefined, {
        ...deps.wait,
        exited: () => lock.other() === undefined,
      });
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
    return undefined;
  };

  const run = async (): Promise<EnsureResult> => {
    const reachable = await findReachable();
    if (reachable !== undefined) {
      port = reachable;
      settle(alive(child) ? "ready" : "reused");
      return result(false, 0);
    }

    let restarted = false;
    if (alive(child)) {
      if (!answered) return waitForChild(false);
      // It answered before and the process still reads alive, yet nothing answers: vite can die
      // under a live `bun run dev`. Give it a short grace, then replace it.
      const owned = child;
      const recheck = await waitUntilReachable(() => deps.isReachable(port), { ...deps.wait, timeoutMs: deps.recheckMs ?? 3_000, exited: () => !alive(owned) });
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
    const withRestart = (outcome: EnsureResult): EnsureResult => (restarted ? { ...outcome, restarted: true } : outcome);

    if (deps.lock) {
      const peer = await waitForPeer(deps.lock);
      if (peer) return withRestart(peer);
      // The holder may have finished and released between our probe and our acquire.
      const late = await findReachable();
      if (late !== undefined) {
        port = late;
        settle("reused");
        return withRestart(result(false, 0));
      }
    }

    childError = undefined;
    answered = false;
    let spawned: HostChild;
    try {
      port = await deps.findFreePort(port);
      deps.lock?.setPort(port);
      spawned = deps.spawnHost(port);
    } catch (error) {
      child = undefined;
      settle("failed", errorMessage(error));
      return withRestart(result(false, 0));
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
    const outcome = withRestart(await waitForChild(true));
    return recordError ? { ...outcome, recordError } : outcome;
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
      inflight ??= run()
        .catch((error: unknown): EnsureResult => {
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
        const found = await findReachable();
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
      const owned = child;
      child = undefined;
      answered = false;
      settle("not-started");
      if (!owned || owned.exitCode !== null || owned.signalCode !== null) return;
      killHost(owned, "SIGTERM");
    },
  };
}

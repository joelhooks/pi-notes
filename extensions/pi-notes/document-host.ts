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
  /** Port of a host another Pi in this cwd recorded, probed before `port`. */
  knownPort?: () => number | undefined;
  /** Called on a child `error` event, for logging. */
  onChildError?: (error: Error) => void;
  wait?: WaitOptions;
};

export type EnsureResult = {
  port: number;
  /** True only when this call spawned the host. */
  spawned: boolean;
  state: Exclude<HostState, "not-started">;
  waitedMs: number;
  /** Why the host is not ready: "timed out after 20000 ms", "exit code 1", "signal SIGKILL", "spawn bun ENOENT". */
  detail?: string;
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

export function createDocumentHost(deps: DocumentHostDeps): DocumentHost {
  let port = deps.port;
  let state: HostState = "not-started";
  let detail: string | undefined;
  let child: HostChild | undefined;
  let childError: Error | undefined;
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
  };

  const markDead = () => settle(childError ? "failed" : "exited", deathDetail(child));

  const waitForChild = async (spawned: boolean): Promise<EnsureResult> => {
    const owned = child;
    const result = await waitUntilReachable(() => deps.isReachable(port), { ...deps.wait, exited: () => !alive(owned) });
    if (result.ready) settle("ready");
    else if (result.reason === "exited") markDead();
    else settle("starting", `timed out after ${result.waitedMs} ms`);
    return { port, spawned, state: state as EnsureResult["state"], waitedMs: result.waitedMs, ...(detail ? { detail } : {}) };
  };

  const run = async (): Promise<EnsureResult> => {
    const candidates = [...new Set([deps.knownPort?.(), port].filter((p): p is number => typeof p === "number" && p > 0))];
    for (const candidate of candidates) {
      if (!(await deps.isReachable(candidate))) continue;
      port = candidate;
      settle(alive(child) ? "ready" : "reused");
      return { port, spawned: false, state: state as EnsureResult["state"], waitedMs: 0 };
    }
    if (alive(child)) return waitForChild(false);

    childError = undefined;
    try {
      port = await deps.findFreePort(port);
      const spawned = deps.spawnHost(port);
      child = spawned;
      spawned.on("error", (error) => {
        if (child === spawned) childError = error;
        deps.onChildError?.(error);
      });
    } catch (error) {
      child = undefined;
      settle("failed", errorMessage(error));
      return { port, spawned: false, state: "failed", waitedMs: 0, detail: detail };
    }
    settle("starting");
    return waitForChild(true);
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
          return { port, spawned: false, state: "failed", waitedMs: 0, detail };
        })
        .finally(() => {
          inflight = undefined;
        });
      return inflight;
    },
    async refresh() {
      if (inflight) return state;
      if (state === "starting" || state === "ready") {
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
      settle("not-started");
      if (!owned?.pid || owned.exitCode !== null || owned.signalCode !== null) return;
      try {
        process.kill(-owned.pid, "SIGTERM");
      } catch {
        try {
          owned.kill("SIGTERM");
        } catch {
          // already gone
        }
      }
    },
  };
}

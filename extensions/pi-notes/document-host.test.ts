import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDocumentHost, waitUntilReachable, type HostChild } from "./document-host";

/** A fake clock: `sleep` advances time instead of waiting. */
const fakeClock = () => {
  let t = 0;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
  };
};

type FakeChild = HostChild & EventEmitter & { exitCode: number | null; signalCode: NodeJS.Signals | null; killed: boolean };

// No pid: stop() must never signal a real process group from a test.
const fakeChild = (): FakeChild =>
  Object.assign(new EventEmitter(), { killed: false, exitCode: null, signalCode: null, kill: () => true }) as unknown as FakeChild;

describe("waitUntilReachable", () => {
  it("returns as soon as the check passes", async () => {
    const clock = fakeClock();
    let calls = 0;
    const result = await waitUntilReachable(async () => ++calls >= 3, { ...clock, intervalMs: 250, timeoutMs: 20_000 });
    expect(result).toEqual({ ready: true, waitedMs: 500 });
    expect(calls).toBe(3);
  });

  it("gives up at the bound and never sleeps past it", async () => {
    const clock = fakeClock();
    const result = await waitUntilReachable(async () => false, { ...clock, intervalMs: 300, timeoutMs: 1_000 });
    expect(result).toEqual({ ready: false, waitedMs: 1_000, reason: "timeout" });
    expect(clock.sleeps).toEqual([300, 300, 300, 100]);
  });

  it("stops early when the host has exited", async () => {
    const clock = fakeClock();
    let probes = 0;
    const result = await waitUntilReachable(async () => (probes++, false), { ...clock, exited: () => probes >= 2 });
    expect(result).toMatchObject({ ready: false, reason: "exited" });
    expect(probes).toBe(2);
  });

  it("really waits with the default sleep, bounded", async () => {
    const started = Date.now();
    const result = await waitUntilReachable(async () => false, { timeoutMs: 120, intervalMs: 40 });
    expect(result.ready).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("createDocumentHost", () => {
  type SetupOptions = {
    /** Answers once a child exists, unless false. */
    reachableAfterSpawn?: boolean;
    reachableUpfront?: boolean;
    knownPort?: number;
    /** Ports that answer for this cwd regardless of children. */
    answering?: number[];
    spawnThrows?: Error;
    /** Runs on every probe, to make children die or error mid-wait. */
    onProbe?: (child: FakeChild | undefined, probe: number) => void;
  };
  const setup = (opts: SetupOptions = {}) => {
    const clock = fakeClock();
    const spawned: number[] = [];
    const errors: string[] = [];
    let child: FakeChild | undefined;
    let probes = 0;
    let reachable = opts.reachableAfterSpawn ?? true;
    const host = createDocumentHost({
      port: 4188,
      isReachable: async (port) => {
        opts.onProbe?.(child, ++probes);
        if (opts.answering?.includes(port)) return true;
        // A dead child's port stops answering.
        return Boolean(opts.reachableUpfront || (child && reachable && child.exitCode === null && child.signalCode === null));
      },
      findFreePort: async (start) => start + 1,
      spawnHost: (port) => {
        spawned.push(port);
        if (opts.spawnThrows) throw opts.spawnThrows;
        child = fakeChild();
        return child;
      },
      knownPort: () => opts.knownPort,
      onChildError: (error) => errors.push(error.message),
      wait: { ...clock, timeoutMs: 20_000, intervalMs: 250 },
    });
    return { host, spawned, errors, clock, child: () => child, setReachable: (value: boolean) => (reachable = value) };
  };

  it("starts nothing until asked", () => {
    const { host, spawned } = setup();
    expect(host.state).toBe("not-started");
    expect(spawned).toEqual([]);
  });

  it("spawns exactly one host on first ensure and reuses it after", async () => {
    const { host, spawned } = setup();
    expect(await host.ensure()).toEqual({ port: 4189, spawned: true, state: "ready", waitedMs: 0 });
    expect(await host.ensure()).toEqual({ port: 4189, spawned: false, state: "ready", waitedMs: 0 });
    expect(spawned).toEqual([4189]);
    expect(host.port).toBe(4189);
  });

  it("shares one spawn between concurrent callers", async () => {
    const { host, spawned } = setup();
    const [a, b] = await Promise.all([host.ensure(), host.ensure()]);
    expect(a).toBe(b);
    expect(spawned).toHaveLength(1);
  });

  it("reuses a host for this cwd that is already reachable", async () => {
    const { host, spawned } = setup({ reachableUpfront: true });
    expect(await host.ensure()).toEqual({ port: 4188, spawned: false, state: "reused", waitedMs: 0 });
    expect(spawned).toEqual([]);
  });

  it("reuses the host another Pi in this cwd recorded, before probing its own port", async () => {
    const { host, spawned } = setup({ knownPort: 4202, answering: [4202] });
    expect(await host.ensure()).toEqual({ port: 4202, spawned: false, state: "reused", waitedMs: 0 });
    expect(spawned).toEqual([]);
  });

  it("reports starting after the bound, then replaces a child that never answered on the next ensure", async () => {
    const clock = fakeClock();
    const kills: string[] = [];
    const spawned: number[] = [];
    const host = createDocumentHost({
      port: 4188,
      // The first child never answers; its replacement (on 4190) does.
      isReachable: async (port) => port === 4190 && spawned.includes(4190),
      findFreePort: async (start) => start + 1,
      spawnHost: (port) => (spawned.push(port), fakeChild()),
      killHost: (_child, signal) => kills.push(signal),
      wait: { ...clock, timeoutMs: 20_000, intervalMs: 250 },
      recheckMs: 3_000,
    });
    expect(await host.ensure()).toEqual({ port: 4189, spawned: true, state: "starting", waitedMs: 20_000, detail: "timed out after 20000 ms" });
    expect(kills).toEqual([]);
    // The never-ready child gets the short recheck, then is killed and replaced.
    const before = clock.now();
    const result = await host.ensure();
    expect(clock.now() - before).toBe(3_000);
    expect(kills).toEqual(["SIGKILL"]);
    expect(spawned).toEqual([4189, 4190]);
    expect(result).toMatchObject({ spawned: true, state: "ready", port: 4190, restarted: true });
  });

  it("refresh turns a host that answers after the deadline into ready", async () => {
    const { host, spawned, setReachable } = setup({ reachableAfterSpawn: false });
    await host.ensure();
    expect(await host.refresh()).toBe("starting");
    setReachable(true);
    expect(await host.refresh()).toBe("ready");
    expect(host.detail).toBeUndefined();
    expect(spawned).toHaveLength(1);
  });

  it("reports exited, with the code, when the child dies during the wait", async () => {
    const { host } = setup({ reachableAfterSpawn: false, onProbe: (child, probe) => probe === 3 && child && (child.exitCode = 1) });
    const result = await host.ensure();
    expect(result).toMatchObject({ spawned: true, state: "exited", detail: "exit code 1" });
    expect(result.waitedMs).toBeLessThan(20_000);
  });

  it("treats a child killed by a signal from outside as dead and respawns it", async () => {
    const { host, spawned, child } = setup();
    await host.ensure();
    // Killed by someone else: killed stays false, exitCode stays null.
    child()!.signalCode = "SIGKILL";
    expect(await host.refresh()).toBe("exited");
    expect(host.detail).toBe("signal SIGKILL");
    expect(await host.ensure()).toMatchObject({ spawned: true, state: "ready" });
    expect(spawned).toHaveLength(2);
  });

  it("respawns after the child exits", async () => {
    const { host, spawned, child } = setup({ reachableAfterSpawn: false });
    await host.ensure();
    child()!.exitCode = 1;
    await host.ensure();
    expect(spawned).toHaveLength(2);
  });

  it("captures a child 'error' event as failed, without throwing", async () => {
    const { host, errors } = setup({
      reachableAfterSpawn: false,
      onProbe: (child, probe) => probe === 2 && child?.emit("error", Object.assign(new Error("spawn bun ENOENT"), { code: "ENOENT" })),
    });
    const result = await host.ensure();
    expect(result).toMatchObject({ spawned: true, state: "failed", detail: "spawn bun ENOENT" });
    expect(errors).toEqual(["spawn bun ENOENT"]);
  });

  it("captures a spawn that throws as failed, without throwing", async () => {
    const { host } = setup({ spawnThrows: new Error("EACCES") });
    expect(await host.ensure()).toMatchObject({ spawned: false, state: "failed", detail: "EACCES" });
  });

  it("refresh notices a reused host going away", async () => {
    const opts = { answering: [4188] };
    const { host } = setup(opts);
    expect((await host.ensure()).state).toBe("reused");
    opts.answering = [];
    expect(await host.refresh()).toBe("not-started");
  });

  it("stop forgets the child", async () => {
    const { host } = setup();
    await host.ensure();
    host.stop();
    expect(host.state).toBe("not-started");
  });

  it("kills and replaces a child that reads alive but stopped answering", async () => {
    const clock = fakeClock();
    const children: FakeChild[] = [];
    const answering = new Set<FakeChild>();
    const kills: [FakeChild, string][] = [];
    const host = createDocumentHost({
      port: 4188,
      isReachable: async () => children.some((child) => answering.has(child) && child === children.at(-1)),
      findFreePort: async (start) => start,
      spawnHost: () => {
        const child = fakeChild();
        children.push(child);
        answering.add(child);
        return child;
      },
      killHost: (child, signal) => kills.push([child as FakeChild, signal]),
      wait: { ...clock, timeoutMs: 20_000, intervalMs: 250 },
      recheckMs: 3_000,
    });
    expect(await host.ensure()).toMatchObject({ spawned: true, state: "ready" });
    // vite died under a live `bun run dev`: the process reads alive, nothing answers.
    answering.delete(children[0]!);
    const before = clock.now();
    const result = await host.ensure();
    expect(clock.now() - before).toBe(3_000);
    expect(kills).toEqual([[children[0], "SIGKILL"]]);
    expect(children).toHaveLength(2);
    expect(result).toMatchObject({ spawned: true, state: "ready", restarted: true });
  });

  it("does not kill a child that answers again within the recheck bound", async () => {
    const clock = fakeClock();
    let child: FakeChild | undefined;
    let down = 0;
    const kills: string[] = [];
    const host = createDocumentHost({
      port: 4188,
      // After `down` is set, the next `down` probes fail, then it answers again.
      isReachable: async () => Boolean(child) && (down > 0 ? (down--, false) : true),
      findFreePort: async (start) => start,
      spawnHost: () => (child = fakeChild()),
      killHost: (_child, signal) => kills.push(signal),
      wait: { ...clock, timeoutMs: 20_000, intervalMs: 250 },
      recheckMs: 3_000,
    });
    await host.ensure();
    down = 4;
    expect(await host.ensure()).toEqual({ port: 4188, spawned: false, state: "ready", waitedMs: 750 });
    expect(kills).toEqual([]);
  });

  it("keeps tracking the child when recording its pid/port throws, and reports the error", async () => {
    const kills: string[] = [];
    let child: FakeChild | undefined;
    const host = createDocumentHost({
      port: 4188,
      isReachable: async () => Boolean(child),
      findFreePort: async (start) => start,
      spawnHost: () => (child = fakeChild()),
      recordHost: () => {
        throw new Error("EACCES: permission denied, open 'document-host.pid'");
      },
      killHost: (owned, signal) => owned === child && kills.push(signal),
      wait: { timeoutMs: 1_000, intervalMs: 10 },
    });
    expect(await host.ensure()).toEqual({
      port: 4188,
      spawned: true,
      state: "ready",
      waitedMs: expect.any(Number),
      recordError: "EACCES: permission denied, open 'document-host.pid'",
    });
    expect(await host.ensure()).toMatchObject({ spawned: false, state: "ready" });
    host.stop();
    expect(kills).toEqual(["SIGTERM"]);
  });
});

describe("createDocumentHost reuse and shutdown edges", () => {
  afterEach(() => vi.restoreAllMocks());

  it("never signals a reused host that stopped answering; spawns its own on a free port", async () => {
    const clock = fakeClock();
    const answering = new Set([4202]);
    // The hung host still holds its port.
    const held = new Set([4202]);
    const spawned: number[] = [];
    const killHost = vi.fn();
    const processKill = vi.spyOn(process, "kill");
    const host = createDocumentHost({
      port: 4188,
      isReachable: async (port) => answering.has(port),
      findFreePort: async (start) => {
        let port = start;
        while (held.has(port)) port += 1;
        return port;
      },
      spawnHost: (port) => (spawned.push(port), answering.add(port), held.add(port), fakeChild()),
      knownPort: () => 4202,
      killHost,
      wait: { ...clock, timeoutMs: 20_000, intervalMs: 250 },
    });
    expect(await host.ensure()).toMatchObject({ state: "reused", port: 4202 });
    answering.delete(4202);
    const result = await host.ensure();
    expect(result).toMatchObject({ spawned: true, state: "ready", port: 4203 });
    expect(result.restarted).toBeUndefined();
    expect(spawned).toEqual([4203]);
    expect(killHost).not.toHaveBeenCalled();
    expect(processKill).not.toHaveBeenCalled();
  });

  it("kills its own hung child even when another Pi's host answers, and reuses that host instead of calling it ready", async () => {
    const clock = fakeClock();
    const answering = new Set<number>();
    const kills: string[] = [];
    const host = createDocumentHost({
      port: 4188,
      isReachable: async (port) => answering.has(port),
      findFreePort: async (start) => start,
      spawnHost: (port) => (answering.add(port), fakeChild()),
      // Another Pi's host for this cwd, recorded once it starts.
      knownPort: () => (answering.has(4202) ? 4202 : undefined),
      killHost: (_child, signal) => kills.push(signal),
      wait: { ...clock, timeoutMs: 20_000, intervalMs: 250 },
      recheckMs: 3_000,
    });
    expect(await host.ensure()).toMatchObject({ spawned: true, state: "ready", port: 4188 });
    // Our child hangs (alive, not answering); another Pi's host comes up on 4202.
    answering.delete(4188);
    answering.add(4202);
    const result = await host.ensure();
    expect(kills).toEqual(["SIGKILL"]);
    expect(result).toMatchObject({ spawned: false, state: "reused", port: 4202, restarted: true });
  });

  it("a refresh whose probe resolves after a newer ensure() does not overwrite its result", async () => {
    const clock = fakeClock();
    const answering = new Set([4188]);
    let hang: ((value: boolean) => void) | undefined;
    let armed = false;
    const host = createDocumentHost({
      port: 4188,
      // Once armed, the next probe hangs until the test answers it.
      isReachable: (port) => {
        if (!armed) return Promise.resolve(answering.has(port));
        armed = false;
        return new Promise<boolean>((resolve) => (hang = resolve));
      },
      findFreePort: async (start) => start + 1,
      spawnHost: (port) => (answering.add(port), fakeChild()),
      killHost: () => undefined,
      wait: { ...clock, timeoutMs: 1_000, intervalMs: 250 },
    });
    expect(await host.ensure()).toMatchObject({ state: "reused", port: 4188 });
    armed = true;
    const refreshing = host.refresh(); // probes 4188, which hangs
    answering.delete(4188);
    expect(await host.ensure()).toMatchObject({ spawned: true, state: "ready", port: 4189 });
    hang!(false); // the stale probe says the reused host went away
    await refreshing;
    expect(host.state).toBe("ready");
    expect(host.port).toBe(4189);
  });

  it("stop() during findFreePort cancels the ensure: nothing is spawned", async () => {
    let release!: (port: number) => void;
    let entered!: () => void;
    const inFindFreePort = new Promise<void>((resolve) => (entered = resolve));
    const spawned: number[] = [];
    const host = createDocumentHost({
      port: 4188,
      isReachable: async () => false,
      findFreePort: () => (entered(), new Promise<number>((resolve) => (release = resolve))),
      spawnHost: (port) => (spawned.push(port), fakeChild()),
      wait: { timeoutMs: 1_000, intervalMs: 5 },
    });
    const ensuring = host.ensure();
    await inFindFreePort;
    host.stop();
    release(4188);
    expect(await ensuring).toMatchObject({ spawned: false, state: "not-started", detail: "stopped" });
    expect(spawned).toEqual([]);
    expect(host.state).toBe("not-started");
  });

  it("a refresh whose probe resolves after stop() does not publish over not-started", async () => {
    const clock = fakeClock();
    let answer: ((value: boolean) => void) | undefined;
    let up = false;
    const host = createDocumentHost({
      port: 4188,
      // Once armed, the next probe hangs until the test answers it.
      isReachable: () => (answer ? new Promise<boolean>((resolve) => (answer = resolve)) : Promise.resolve(up)),
      findFreePort: async (start) => start,
      spawnHost: () => fakeChild(),
      killHost: () => undefined,
      wait: { ...clock, timeoutMs: 1_000, intervalMs: 250 },
    });
    expect(await host.ensure()).toMatchObject({ state: "starting" });
    answer = () => undefined;
    const refreshing = host.refresh();
    host.stop();
    up = true;
    answer(true);
    expect(await refreshing).toBe("not-started");
    expect(host.state).toBe("not-started");
  });
});

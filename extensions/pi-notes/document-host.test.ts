import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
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

  it("reports starting after the bound and does not respawn a live child", async () => {
    const { host, spawned } = setup({ reachableAfterSpawn: false });
    expect(await host.ensure()).toEqual({ port: 4189, spawned: true, state: "starting", waitedMs: 20_000, detail: "timed out after 20000 ms" });
    expect(await host.ensure()).toMatchObject({ spawned: false, state: "starting" });
    expect(spawned).toHaveLength(1);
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
});

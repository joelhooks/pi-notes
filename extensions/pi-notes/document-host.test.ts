import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDocumentHost, waitUntilReachable, type HostChild } from "./document-host";
import { createSpawnLock } from "./spawn-lock";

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

describe("createDocumentHost across Pis in one cwd", () => {
  /** Two lifecycles (two Pis) sharing a lock file and the loopback "network". */
  const twoPis = (dir: string) => {
    const spawned: number[] = [];
    const answering = new Set<number>();
    const pi = () =>
      createDocumentHost({
        port: 4188,
        isReachable: async (port) => answering.has(port),
        findFreePort: async (start) => start + 1,
        spawnHost: (port) => {
          spawned.push(port);
          // vite takes a moment to answer.
          setTimeout(() => answering.add(port), 30);
          return fakeChild();
        },
        lock: createSpawnLock(join(dir, "document-host.lock")),
        wait: { timeoutMs: 2_000, intervalMs: 5 },
      });
    return { a: pi(), b: pi(), spawned, answering };
  };

  it("spawns once when two Pis ensure at the same time; the other reuses that host", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-notes-race-"));
    try {
      const { a, b, spawned } = twoPis(dir);
      const results = await Promise.all([a.ensure(), b.ensure()]);
      expect(spawned).toEqual([4189]);
      expect(results.map((r) => r.state).sort()).toEqual(["ready", "reused"]);
      expect(results.every((r) => r.port === 4189)).toBe(true);
      // The holder released the lock once its host answered.
      expect(createSpawnLock(join(dir, "document-host.lock")).acquire()).toEqual({ status: "acquired" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the waiter still finds the peer's host when the peer releases the lock right after a missed probe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-notes-race-"));
    try {
      const peerLock = createSpawnLock(join(dir, "document-host.lock"));
      peerLock.acquire();
      peerLock.setPort(4250);
      const answering = new Set<number>();
      const spawned: number[] = [];
      const host = createDocumentHost({
        port: 4188,
        isReachable: async (port) => {
          if (port === 4250 && !answering.has(4250)) {
            // This probe misses; the peer's host comes up and the peer releases right after.
            answering.add(4250);
            peerLock.release();
            return false;
          }
          return answering.has(port);
        },
        findFreePort: async (start) => start,
        spawnHost: (port) => (spawned.push(port), fakeChild()),
        lock: createSpawnLock(join(dir, "document-host.lock")),
        wait: { timeoutMs: 1_000, intervalMs: 5 },
      });
      expect(await host.ensure()).toMatchObject({ spawned: false, state: "reused", port: 4250 });
      expect(spawned).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the waiter reports another Pi's host as starting when it misses the bound, then picks it up", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-notes-race-"));
    try {
      const peerLock = createSpawnLock(join(dir, "document-host.lock"));
      peerLock.acquire();
      peerLock.setPort(4250);
      const answering = new Set<number>();
      const spawned: number[] = [];
      const host = createDocumentHost({
        port: 4188,
        isReachable: async (port) => answering.has(port),
        findFreePort: async (start) => start,
        spawnHost: (port) => (spawned.push(port), fakeChild()),
        lock: createSpawnLock(join(dir, "document-host.lock")),
        wait: { timeoutMs: 50, intervalMs: 5 },
      });
      expect(await host.ensure()).toMatchObject({ spawned: false, state: "starting", port: 4250, detail: expect.stringContaining(`another Pi (pid ${process.pid})`) });
      expect(spawned).toEqual([]);
      answering.add(4250);
      expect(await host.refresh()).toBe("reused");
      expect(host.port).toBe(4250);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createDocumentHost lock, reuse and shutdown edges", () => {
  it.skipIf(process.getuid?.() === 0)("spawns without the lock, and says so, when the lock dir is unwritable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-notes-lockerr-"));
    const bridge = join(dir, "notes-bridge");
    mkdirSync(bridge);
    chmodSync(bridge, 0o500);
    try {
      const spawned: number[] = [];
      const lockErrors: string[] = [];
      let up = false;
      const host = createDocumentHost({
        port: 4188,
        isReachable: async () => up,
        findFreePort: async (start) => start,
        spawnHost: (port) => (spawned.push(port), (up = true), fakeChild()),
        lock: createSpawnLock(join(bridge, "document-host.lock")),
        onLockError: (error) => lockErrors.push(error),
        // A wait on a holder that does not exist would take the whole bound.
        wait: { timeoutMs: 5_000, intervalMs: 5 },
      });
      const started = Date.now();
      const result = await host.ensure();
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(result).toMatchObject({ spawned: true, state: "ready", lockError: expect.stringContaining("EACCES") });
      expect(spawned).toEqual([4188]);
      expect(lockErrors).toHaveLength(1);
    } finally {
      chmodSync(bridge, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** This Pi reused another Pi's host on 4202 (recorded as pid 4242); that host then hangs. */
  const reusedThenHung = (isHostProcess: boolean) => {
    const clock = fakeClock();
    const answering = new Set([4202]);
    const spawned: number[] = [];
    const killed: [number, string][] = [];
    const host = createDocumentHost({
      port: 4188,
      isReachable: async (port) => answering.has(port),
      findFreePort: async (start) => start,
      spawnHost: (port) => (spawned.push(port), answering.add(port), fakeChild()),
      knownPort: () => 4202,
      recordedHost: () => ({ pid: 4242, port: 4202 }),
      isHostProcess: (pid) => pid === 4242 && isHostProcess,
      killPid: (pid, signal) => killed.push([pid, signal]),
      wait: { ...clock, timeoutMs: 20_000, intervalMs: 250 },
      recheckMs: 3_000,
    });
    return { host, answering, spawned, killed };
  };

  it("kills a reused host that hung, then spawns its replacement", async () => {
    const { host, answering, spawned, killed } = reusedThenHung(true);
    expect(await host.ensure()).toMatchObject({ state: "reused", port: 4202 });
    answering.delete(4202);
    const result = await host.ensure();
    expect(killed).toEqual([[4242, "SIGKILL"]]);
    // One host again: the replacement takes the killed host's port.
    expect(spawned).toEqual([4202]);
    expect(result).toMatchObject({ spawned: true, state: "ready", port: 4202, restarted: true });
  });

  it("leaves a recorded pid alone when it is no longer a Document Host process", async () => {
    const { host, answering, spawned, killed } = reusedThenHung(false);
    await host.ensure();
    answering.delete(4202);
    const result = await host.ensure();
    expect(result).toMatchObject({ spawned: true, state: "ready" });
    expect(result.restarted).toBeUndefined();
    expect(killed).toEqual([]);
    expect(spawned).toEqual([4202]);
  });

  it("stop() during findFreePort cancels the ensure: nothing is spawned and the lock is free", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-notes-stop-"));
    try {
      let release!: (port: number) => void;
      let entered!: () => void;
      const inFindFreePort = new Promise<void>((resolve) => (entered = resolve));
      const spawned: number[] = [];
      const host = createDocumentHost({
        port: 4188,
        isReachable: async () => false,
        findFreePort: () => (entered(), new Promise<number>((resolve) => (release = resolve))),
        spawnHost: (port) => (spawned.push(port), fakeChild()),
        lock: createSpawnLock(join(dir, "document-host.lock")),
        wait: { timeoutMs: 1_000, intervalMs: 5 },
      });
      const ensuring = host.ensure();
      await inFindFreePort;
      host.stop();
      release(4188);
      expect(await ensuring).toMatchObject({ spawned: false, state: "not-started", detail: "stopped" });
      expect(spawned).toEqual([]);
      expect(host.state).toBe("not-started");
      expect(createSpawnLock(join(dir, "document-host.lock")).acquire()).toEqual({ status: "acquired" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


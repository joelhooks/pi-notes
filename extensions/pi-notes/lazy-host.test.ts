import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostChild } from "./document-host";
import piNotes, { spawnDocumentHost, type PiNotesOptions } from "./index";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Just enough of ExtensionAPI and the command/event ctx to drive the extension. */
function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const entries: { type: string; data: Record<string, unknown> }[] = [];
  const notes: { message: string; type?: string }[] = [];
  const statuses: (string | undefined)[] = [];
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, command.handler),
    registerTool: () => undefined,
    appendEntry: (type: string, data: Record<string, unknown>) => entries.push({ type, data }),
    sendUserMessage: () => undefined,
  };
  const ctx = {
    ui: { notify: (message: string, type?: string) => notes.push({ message, type }), setStatus: (_key: string, text: string | undefined) => statuses.push(text) },
    sessionManager: { getSessionFile: () => null, getLeafId: () => null },
  };
  const emit = async (event: string) => {
    for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
  };
  const command = (name: string, args: string) => commands.get(name)!(args, ctx);
  return { pi, emit, command, entries, notes, statuses };
}

type FakeChild = HostChild & EventEmitter & { exitCode: number | null; signalCode: NodeJS.Signals | null };
// No pid: stop() must never signal a real process group from a test.
const fakeChild = () => Object.assign(new EventEmitter(), { killed: false, exitCode: null, signalCode: null, kill: () => true }) as unknown as FakeChild;

describe("pi-notes lazy Document Host", () => {
  const previous = { cwd: process.cwd(), home: process.env.HOME, path: process.env.PATH };
  let dir: string;
  let spawned: number[];
  let children: FakeChild[];
  let live: boolean;
  let harness: ReturnType<typeof fakePi>;

  const bridgeFile = (name: string) => JSON.parse(readFileSync(join(dir, ".pi/notes-bridge", name), "utf8"));
  const load = (documentHost: PiNotesOptions["documentHost"]) => {
    harness = fakePi();
    piNotes(harness.pi as never, { documentHost });
    return harness;
  };
  /** Replace the beforeEach extension with one built from `documentHost`. */
  const reload = async (documentHost: PiNotesOptions["documentHost"]) => {
    await harness.emit("session_shutdown");
    return load(documentHost);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-notes-lazy-"));
    process.chdir(dir);
    process.env.HOME = dir;
    spawned = [];
    children = [];
    live = false;
    load({
      isReachable: async () => live,
      findFreePort: async (start) => start,
      spawnHost: (port) => {
        spawned.push(port);
        live = true;
        const child = fakeChild();
        children.push(child);
        return child;
      },
      wait: { timeoutMs: 1_000, intervalMs: 10 },
    });
  });

  afterEach(async () => {
    await harness.emit("session_shutdown");
    process.chdir(previous.cwd);
    if (previous.home === undefined) delete process.env.HOME;
    else process.env.HOME = previous.home;
    process.env.PATH = previous.path;
    rmSync(dir, { recursive: true, force: true });
  });

  it("session_start connects the session but spawns no host", async () => {
    await harness.emit("session_start");
    expect(spawned).toEqual([]);
    expect(existsSync(join(dir, ".pi/notes-bridge/document-host.pid"))).toBe(false);

    const session = bridgeFile("session.json");
    expect(session).toMatchObject({ connected: true, documentHost: "not-started", route: "/notes" });
    expect(session.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/notes$/);
    expect(harness.entries.find((entry) => entry.type === "pi-notes-connected")?.data.documentHost).toBe("not-started");
    expect(harness.statuses.at(-1)).toBe("brain (open with /notes open)");
    expect(existsSync(join(dir, ".brain/index.svx"))).toBe(true);
  });

  it("first /notes open spawns one host, the second reuses it", async () => {
    await harness.emit("session_start");
    await harness.command("notes", "open");
    expect(spawned).toHaveLength(1);
    const session = bridgeFile("session.json");
    expect(session.documentHost).toBe("ready");
    expect(harness.statuses.at(-1)).toBe(`brain ${session.url}`);

    await harness.command("notes", "open");
    await harness.command("notes", "connect");
    expect(spawned).toHaveLength(1);
  });

  it("/notes brain check validates without starting a host", async () => {
    await harness.emit("session_start");
    await harness.command("notes", "brain check");
    expect(spawned).toEqual([]);
    expect(harness.notes.at(-1)?.message).toContain("brain check passed");
  });

  it("status.json, GET /status and /notes status carry the documentHost state", async () => {
    await harness.emit("session_start");
    const { bridgeUrl } = bridgeFile("session.json");
    expect(bridgeFile("status.json").documentHost).toBe("not-started");
    expect(await (await fetch(`${bridgeUrl}/status`)).json()).toMatchObject({ ok: true, documentHost: "not-started" });
    await harness.command("notes", "status");
    expect(harness.notes.at(-1)?.message).toContain("document host not started (/notes open)");

    await harness.command("notes", "open");
    expect(bridgeFile("status.json").documentHost).toBe("ready");
    expect(await (await fetch(`${bridgeUrl}/status`)).json()).toMatchObject({ documentHost: "ready" });
    await harness.command("notes", "status");
    expect(harness.notes.at(-1)?.message).toMatch(/http:\/\/127\.0\.0\.1:\d+\/notes \(ready\)/);

    // Killed from outside: /notes status, status.json, session.json and GET /status all notice.
    children[0]!.signalCode = "SIGKILL";
    await harness.command("notes", "status");
    expect(harness.notes.at(-1)?.message).toContain("document host exited (signal SIGKILL)");
    expect(bridgeFile("status.json")).toMatchObject({ documentHost: "exited", documentHostDetail: "signal SIGKILL" });
    expect(bridgeFile("session.json").documentHost).toBe("exited");
    expect(await (await fetch(`${bridgeUrl}/status`)).json()).toMatchObject({ documentHost: "exited" });
  });

  it("warns still starting when the host misses the bound, then status picks it up once it answers", async () => {
    let answers = false;
    await reload({
      isReachable: async () => answers,
      findFreePort: async (start) => start,
      spawnHost: (port) => (spawned.push(port), fakeChild()),
      wait: { timeoutMs: 50, intervalMs: 10 },
    });
    await harness.emit("session_start");
    await harness.command("notes", "open");
    expect(spawned).toHaveLength(1);
    expect(harness.notes.at(-1)).toMatchObject({ type: "warning" });
    expect(harness.notes.at(-1)?.message).toMatch(/still starting: http:\/\/127\.0\.0\.1:\d+\/notes \(timed out after \d+ ms; log: .*document-host\.log\)/);
    expect(harness.statuses.at(-1)).toMatch(/^brain starting /);

    answers = true;
    await harness.command("notes", "status");
    expect(harness.notes.at(-1)?.message).toMatch(/\/notes \(ready\)/);
    expect(harness.statuses.at(-1)).toMatch(/^brain http/);
    expect(bridgeFile("session.json").documentHost).toBe("ready");
  });

  it("reports a host that dies during the wait as exited, not still starting", async () => {
    await reload({
      isReachable: async () => false,
      findFreePort: async (start) => start,
      spawnHost: () => {
        const child = fakeChild();
        setTimeout(() => (child.exitCode = 1), 20);
        return child;
      },
      wait: { timeoutMs: 1_000, intervalMs: 10 },
    });
    await harness.emit("session_start");
    await harness.command("notes", "open");
    expect(harness.notes.at(-1)).toMatchObject({ type: "error" });
    expect(harness.notes.at(-1)?.message).toContain("document host exited (exit code 1)");
    expect(harness.notes.at(-1)?.message).not.toContain("still starting");
    expect(harness.statuses.at(-1)).toBe("brain host exited (/notes status)");
  });

  it("a child 'error' event does not throw into Pi", async () => {
    await reload({
      isReachable: async () => false,
      findFreePort: async (start) => start,
      spawnHost: () => {
        const child = fakeChild();
        setTimeout(() => child.emit("error", new Error("spawn bun ENOENT")), 5);
        return child;
      },
      wait: { timeoutMs: 1_000, intervalMs: 10 },
    });
    await harness.emit("session_start");
    await expect(harness.command("notes", "open")).resolves.toBeUndefined();
    expect(harness.notes.at(-1)?.message).toContain("document host failed to start (spawn bun ENOENT)");
    expect(harness.entries.some((entry) => entry.type === "pi-notes-document-host-error")).toBe(true);
  });

  // Pi runs on Node, where a missing `bun` is an async ENOENT "error" event. Bun's own spawn resolves
  // "bun" to itself whatever PATH says, so under `bun test` this would start a real host: skip it there.
  it.skipIf(Boolean(process.versions.bun))("a real spawn with an empty PATH does not throw into Pi", async () => {
    // Real spawnDocumentHost: `bun` cannot be found.
    await reload({ isReachable: async () => false, findFreePort: async (start) => start, wait: { timeoutMs: 1_000, intervalMs: 10 } });
    await harness.emit("session_start");
    process.env.PATH = "";
    await expect(harness.command("notes", "open")).resolves.toBeUndefined();
    process.env.PATH = previous.path;
    expect(bridgeFile("session.json").documentHost).toBe("failed");
    expect(harness.notes.at(-1)).toMatchObject({ type: "error" });
    expect(harness.notes.at(-1)?.message).toMatch(/document host failed to start \(.*ENOENT.*\)/);
    // Give any stray async error a tick to surface as an unhandled exception.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it("a pid/port file that cannot be written leaves the host tracked, warns, and still stops it on shutdown", async () => {
    const kills: (string | undefined)[] = [];
    await reload({
      isReachable: async () => live,
      findFreePort: async (start) => start,
      spawnHost: (port) => {
        spawned.push(port);
        live = true;
        // A pid makes the real recordDocumentHost write; no group kill is attempted (killHost below).
        return Object.assign(fakeChild(), { pid: 1 }) as FakeChild;
      },
      killHost: (_child, signal) => kills.push(signal),
      wait: { timeoutMs: 1_000, intervalMs: 10 },
    });
    await harness.emit("session_start");
    // The real recordDocumentHost: writing a file over a directory throws EISDIR.
    mkdirSync(join(dir, ".pi/notes-bridge/document-host.pid"), { recursive: true });
    await harness.command("notes", "open");
    expect(spawned).toHaveLength(1);
    expect(bridgeFile("session.json")).toMatchObject({ documentHost: "ready", documentHostRecordError: expect.stringContaining("EISDIR") });
    expect(harness.notes.at(-1)).toMatchObject({ type: "warning", message: expect.stringContaining("could not record the document host's pid/port") });
    expect(harness.entries.some((entry) => entry.type === "pi-notes-document-host-record-error")).toBe(true);
    await harness.emit("session_shutdown");
    expect(kills).toEqual(["SIGTERM"]);
  });

  // Bun's spawn resolves "bun" to itself whatever PATH says, so a fake bun only works under Node (as Pi runs).
  it.skipIf(Boolean(process.versions.bun))("a real spawn gives each host its own build-state dir under this cwd", async () => {
    const bin = join(dir, "fake-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "bun"), "#!/bin/sh\nenv\n");
    chmodSync(join(bin, "bun"), 0o755);
    await reload({ isReachable: async () => false, findFreePort: async (start) => start, wait: { timeoutMs: 1_000, intervalMs: 10 } });
    await harness.emit("session_start");
    process.env.PATH = `${bin}:${previous.path}`;
    await harness.command("notes", "open");
    process.env.PATH = previous.path;
    const log = readFileSync(join(dir, ".pi/notes-bridge/document-host.log"), "utf8");
    const stateDir = /^PI_NOTES_HOST_STATE_DIR=(.*)$/m.exec(log)?.[1];
    expect(stateDir).toMatch(new RegExp(`^${join(dir, ".pi/notes-bridge/host-state")}/${process.pid}-\\d+-[0-9a-f]{8}$`));
    expect(existsSync(stateDir!)).toBe(true);
    expect(log).toContain(`PI_NOTES_WORKSPACE_ROOT=${dir}`);
  });

  // Node only, as above: a fake bun stands in for the host.
  it.skipIf(Boolean(process.versions.bun) || process.getuid?.() === 0)("still spawns, with output discarded and state in the temp dir, when the bridge dir is unwritable", async () => {
    const bin = join(dir, "fake-bin");
    mkdirSync(bin);
    const marker = join(dir, "spawned.env");
    writeFileSync(join(bin, "bun"), `#!/bin/sh\nenv > ${JSON.stringify(marker)}\necho "to stdout"\n`);
    chmodSync(join(bin, "bun"), 0o755);
    const bridge = join(dir, ".pi/notes-bridge");
    mkdirSync(bridge, { recursive: true });
    chmodSync(bridge, 0o500);
    process.env.PATH = `${bin}:${previous.path}`;
    try {
      const child = spawnDocumentHost(4999);
      await new Promise<void>((resolve, reject) => {
        child.on("exit", () => resolve());
        child.on("error", reject);
      });
      const env = readFileSync(marker, "utf8");
      expect(env).toMatch(new RegExp(`^PI_NOTES_HOST_STATE_DIR=${join(tmpdir(), "pi-notes-host-state")}/${process.pid}-4999-`, "m"));
      expect(existsSync(join(bridge, "document-host.log"))).toBe(false);
      const stateDir = /^PI_NOTES_HOST_STATE_DIR=(.*)$/m.exec(env)![1]!;
      // Created up front, so vite and SvelteKit can write into it.
      expect(existsSync(stateDir)).toBe(true);
      rmSync(stateDir, { recursive: true, force: true });
    } finally {
      process.env.PATH = previous.path;
      chmodSync(bridge, 0o700);
    }
  });
});


import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, Server, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostChild } from "./document-host";
import piNotes, { bridgeRequestPath, spawnDocumentHost, type PiNotesOptions } from "./index";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Just enough of ExtensionAPI and the command/event ctx to drive the extension. */
function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const entries: { type: string; data: Record<string, unknown> }[] = [];
  const notes: { message: string; type?: string }[] = [];
  const statuses: (string | undefined)[] = [];
  const sent: string[] = [];
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, command.handler),
    registerTool: () => undefined,
    appendEntry: (type: string, data: Record<string, unknown>) => entries.push({ type, data }),
    sendUserMessage: (text: string) => void sent.push(text),
  };
  const ctx = {
    ui: { notify: (message: string, type?: string) => notes.push({ message, type }), setStatus: (_key: string, text: string | undefined) => statuses.push(text) },
    sessionManager: { getSessionFile: () => null, getLeafId: () => null },
  };
  const emit = async (event: string) => {
    for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
  };
  const command = (name: string, args: string) => commands.get(name)!(args, ctx);
  return { pi, emit, command, entries, notes, statuses, sent };
}

type FakeChild = HostChild & EventEmitter & { exitCode: number | null; signalCode: NodeJS.Signals | null };
// No pid: stop() must never signal a real process group from a test.
const fakeChild = () => Object.assign(new EventEmitter(), { killed: false, exitCode: null, signalCode: null, kill: () => true }) as unknown as FakeChild;

/** A plain request: fetch would set headers of its own and refuse to change Host. */
function ask(url: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: unknown }>((resolve, reject) => {
    const { hostname, port, pathname } = new URL(url);
    // The raw path: URL would tidy up a doubled slash.
    const path = url.slice(url.indexOf(port) + port.length) || pathname;
    const req = request({ hostname, port, path, method, headers: { "content-type": "application/json", ...headers }, agent: false }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += String(chunk)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text ? JSON.parse(text) : undefined }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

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

  it("session_start opens no bridge and spawns no host", async () => {
    await harness.emit("session_start");
    expect(spawned).toEqual([]);
    expect(existsSync(join(dir, ".pi/notes-bridge/document-host.pid"))).toBe(false);

    expect(existsSync(join(dir, ".pi/notes-bridge/session.json"))).toBe(false);
    expect(harness.entries.some((entry) => entry.type === "pi-notes-connected")).toBe(false);
    if (existsSync(join(dir, ".pi/notes-bridge/events.jsonl"))) expect(readFileSync(join(dir, ".pi/notes-bridge/events.jsonl"), "utf8")).not.toContain("listen.started");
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
    await harness.command("notes", "status");
    expect(harness.notes.at(-1)?.message).toContain("document host not started (/notes open)");

    await harness.command("notes", "open");
    const { bridgeUrl } = bridgeFile("session.json");
    expect(bridgeFile("status.json").documentHost).toBe("ready");
    expect(await ask(`${bridgeUrl}/status`)).toMatchObject({ status: 200, body: { documentHost: "ready" } });
    await harness.command("notes", "status");
    expect(harness.notes.at(-1)?.message).toMatch(/http:\/\/127\.0\.0\.1:\d+\/notes \(ready\)/);

    // Killed from outside: /notes status, status.json, session.json and GET /status all notice.
    children[0]!.signalCode = "SIGKILL";
    await harness.command("notes", "status");
    expect(harness.notes.at(-1)?.message).toContain("document host exited (signal SIGKILL)");
    expect(bridgeFile("status.json")).toMatchObject({ documentHost: "exited", documentHostDetail: "signal SIGKILL" });
    expect(bridgeFile("session.json").documentHost).toBe("exited");
    expect(await ask(`${bridgeUrl}/status`)).toMatchObject({ status: 200, body: { documentHost: "exited" } });
  });

  it("types into the agent only for a caller with the key, and says where the text came from", async () => {
    await harness.emit("session_start");
    await harness.command("notes", "open");
    const { reviewBatchesUrl } = bridgeFile("session.json") as { reviewBatchesUrl: string };
    const batch = JSON.stringify({ product: "p", documentId: "d", comments: [{ id: "c1", comment: "hello" }] });
    const { origin, pathname } = new URL(reviewBatchesUrl);
    const key = pathname.split("/")[1]!;
    const refused: [string, Record<string, string>, string?][] = [
      [`${origin}/review-batches`, {}],
      // The three that worked before: a website's JSON, its plain text (sent without asking first), and a foreign Host.
      [`${origin}/review-batches`, { origin: "https://example.com" }],
      [`${origin}/review-batches`, { origin: "https://example.com", "content-type": "text/plain" }],
      [`${origin}/review-batches`, { host: "evil.example" }],
      [`${origin}/status`, {}, "GET"],
      [`${origin}/events`, {}, "GET"],
      [`${origin}/${"0".repeat(key.length)}/review-batches`, {}],
      [`${origin}/${key.slice(1)}/review-batches`, {}],
      [`${origin}//${key}/review-batches`, {}],
      [reviewBatchesUrl, { origin: "https://example.com" }],
      [reviewBatchesUrl, { origin: "null" }],
      [reviewBatchesUrl, { origin }],
      [reviewBatchesUrl, { "sec-fetch-site": "cross-site" }],
      [reviewBatchesUrl, { host: "evil.example:4688" }],
      [reviewBatchesUrl, { origin: "https://example.com", "access-control-request-method": "POST" }, "OPTIONS"],
    ];
    for (const [url, headers, method] of refused) {
      const answer = await ask(url, { method: method ?? "POST", headers, body: batch });
      expect([answer.status, answer.headers["access-control-allow-origin"]], JSON.stringify([url, headers])).toEqual([403, undefined]);
    }
    expect((await ask(reviewBatchesUrl, { method: "POST", headers: { "content-type": "text/plain" }, body: batch })).status).toBe(415);
    expect(harness.sent).toEqual([]);
    expect(harness.entries.some((entry) => entry.type === "pi-notes-direct-batch-received")).toBe(false);

    expect(await ask(reviewBatchesUrl, { method: "POST", body: batch })).toMatchObject({ status: 200, body: { ok: true } });
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]).toContain("not from your user's keyboard");
    expect(harness.sent[0]).toContain("hello");
  });

  it("keeps the key in owner-only files, also over files that were readable before", async () => {
    const files = ["session.json", "status.json"].map((name) => join(dir, ".pi/notes-bridge", name));
    mkdirSync(join(dir, ".pi/notes-bridge"), { recursive: true });
    for (const file of files) writeFileSync(file, "{}", { mode: 0o644 });
    await harness.emit("session_start");
    await harness.command("notes", "open");
    const key = new URL(bridgeFile("session.json").reviewBatchesUrl).pathname.split("/")[1]!;
    expect(key).toMatch(/^[0-9a-f]{48}$/);
    for (const file of files) expect([file, statSync(file).mode & 0o777]).toEqual([file, 0o600]);
    await harness.command("notes", "status");
    await harness.command("notes", "watch");
    expect(JSON.stringify([harness.entries, harness.notes, harness.statuses])).not.toContain(key);
    expect(readFileSync(join(dir, ".pi/notes-bridge/events.jsonl"), "utf8")).not.toContain(key);
  });

  it("moves on when another program takes the port between the probe and listening", async () => {
    const taken: Server[] = [];
    // The probe binds the port and lets it go again; whoever binds next stands for the other Pi.
    const listen = Server.prototype.listen;
    let calls = 0;
    Server.prototype.listen = function (this: Server, ...args: unknown[]) {
      calls += 1;
      if (calls === 2 && typeof args[0] === "number") {
        const other = createServer();
        taken.push(other);
        listen.call(other, args[0] as never, "127.0.0.1" as never);
      }
      return listen.apply(this, args as never);
    } as typeof listen;
    try {
      await harness.command("notes", "open");
    } finally {
      Server.prototype.listen = listen;
    }
    expect(taken).toHaveLength(1);
    const { bridgeUrl } = bridgeFile("session.json");
    expect(Number(new URL(bridgeUrl).port)).not.toBe((taken[0]!.address() as AddressInfo).port);
    expect((await ask(`${bridgeUrl}/status`)).status).toBe(200);
    expect(bridgeFile("status.json").bridgeUrl).toBe(bridgeUrl);
    await new Promise((done) => taken[0]!.close(done));
  });

  it("/notes unwatch closes the bridge", async () => {
    await harness.command("notes", "open");
    const { bridgeUrl } = bridgeFile("session.json");
    expect((await ask(`${bridgeUrl}/status`)).status).toBe(200);
    await harness.command("notes", "unwatch");
    await expect(ask(`${bridgeUrl}/status`)).rejects.toThrow(/ECONNREFUSED/);
  });

  it("finds the path only behind the right key", () => {
    const path = (url: string | undefined, headers = {}) => bridgeRequestPath(url, { host: "127.0.0.1:4688", ...headers }, 4688, "abc");
    expect([path("/abc/status"), path("/abc"), path("/abd/status"), path("/ab"), path("/"), path(undefined), path("/abc/status", { host: undefined }), path("/ébc/status")]).toEqual(
      ["/status", "", undefined, undefined, undefined, undefined, undefined, undefined]);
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


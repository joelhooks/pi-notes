import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { documentHostEnv, documentHostStateDir, documentHostStateRoot, documentHostStdio, pruneDocumentHostStateDirs } from "./index";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Load svelte.config.js and vite.config.ts in a fresh process (both read the env once, at import)
 * and print the build-state dirs they chose.
 */
function loadConfigs(dir: string, env: Record<string, string | undefined>) {
  const script = join(dir, "load-configs.mjs");
  writeFileSync(
    script,
    `const svelte = (await import(${JSON.stringify(pathToFileURL(join(packageRoot, "svelte.config.js")).href)})).default;
const { loadConfigFromFile } = await import(${JSON.stringify(pathToFileURL(join(packageRoot, "node_modules/vite/dist/node/index.js")).href)});
const vite = await loadConfigFromFile({ command: "serve", mode: "development" }, ${JSON.stringify(join(packageRoot, "vite.config.ts"))}, ${JSON.stringify(packageRoot)}, "silent");
console.log(JSON.stringify({ outDir: svelte.kit.outDir ?? null, cacheDir: vite?.config.cacheDir ?? null }));
`,
  );
  const childEnv: NodeJS.ProcessEnv = { ...process.env, PI_NOTES_WORKSPACE_ROOT: join(dir, "workspace"), ...env };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete childEnv[key];
  const out = execFileSync(process.execPath, [script], { cwd: packageRoot, env: childEnv, encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").at(-1)!) as { outDir: string | null; cacheDir: string | null };
}

describe("per-host build state", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-notes-host-state-"));
    mkdirSync(join(dir, "workspace"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("the spawned host's env points at its own state dir", () => {
    const env = documentHostEnv(4190, "/work/a/.pi/notes-bridge/host-state/1-4190-x", "/work/a", { PATH: "/bin" });
    expect(env).toMatchObject({ PATH: "/bin", PI_NOTES_PORT: "4190", PI_NOTES_WORKSPACE_ROOT: "/work/a", PI_NOTES_HOST_STATE_DIR: "/work/a/.pi/notes-bridge/host-state/1-4190-x" });
  });

  it("gives every spawn a fresh state dir, even for one cwd and port", () => {
    const root = documentHostStateRoot("/work/a");
    expect(root).toBe("/work/a/.pi/notes-bridge/host-state");
    const first = documentHostStateDir(root, 4190);
    const second = documentHostStateDir(root, 4190);
    expect(first).not.toBe(second);
    expect(dirname(first)).toBe(root);
    expect(first).toMatch(new RegExp(`/${process.pid}-4190-[0-9a-f]{8}$`));
  });

  it("prunes a state dir only after its supervising Pi has been dead for 2 minutes, never by mtime alone", () => {
    const root = join(dir, "prune");
    let t = Date.now();
    const now = () => t;
    const alive = new Set([222]);
    const prune = () => pruneDocumentHostStateDirs(root, { now, isPidAlive: (pid) => alive.has(pid) });
    const make = (name: string, ageMs: number) => {
      mkdirSync(join(root, name, "vite"), { recursive: true });
      const at = (t - ageMs) / 1000;
      utimesSync(join(root, name), at, at);
    };
    const hour = 60 * 60_000;
    make("111-4190-aa", 2 * hour); // supervisor just found dead; mtime is old, but that alone is not enough
    make("333-4191-bb", 25 * hour); // supervisor dead and the dir is over 24 h old: goes at once
    make("222-4192-cc", 48 * hour); // supervisor alive: kept however old
    make(`${process.pid}-4193-dd`, 48 * hour); // this Pi's own: kept
    make("notes", 48 * hour); // not a state dir: kept
    writeFileSync(join(root, "444-4194-ee.dead-since"), String(t)); // marker whose dir is gone
    const list = () => readdirSync(root).sort();

    prune();
    expect(list()).toEqual([`${process.pid}-4193-dd`, "111-4190-aa", "111-4190-aa.dead-since", "222-4192-cc", "notes"].sort());
    t += 60_000;
    prune();
    expect(list()).toContain("111-4190-aa");
    t += 61_000;
    prune();
    expect(list()).toEqual([`${process.pid}-4193-dd`, "222-4192-cc", "notes"].sort());
    expect(() => pruneDocumentHostStateDirs(join(dir, "missing"))).not.toThrow();
  });

  it("forgets a dead-since marker when the supervisor pid is alive again", () => {
    const root = join(dir, "prune-revive");
    let t = Date.now();
    let up = false;
    const prune = () => pruneDocumentHostStateDirs(root, { now: () => t, isPidAlive: () => up });
    mkdirSync(join(root, "555-4195-ff"), { recursive: true });
    prune();
    expect(existsSync(join(root, "555-4195-ff.dead-since"))).toBe(true);
    up = true;
    t += 10 * 60_000;
    prune();
    expect(readdirSync(root)).toEqual(["555-4195-ff"]);
    // Dead again: the clock starts over rather than counting the earlier sighting.
    up = false;
    prune();
    expect(existsSync(join(root, "555-4195-ff"))).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("discards the host's output instead of failing when the log cannot be opened", () => {
    const bridge = join(dir, "readonly-bridge");
    mkdirSync(bridge);
    chmodSync(bridge, 0o500);
    try {
      const output = documentHostStdio(join(bridge, "document-host.log"));
      expect(output).toMatchObject({ stdio: "ignore", error: expect.stringContaining("EACCES") });
      expect(() => output.close()).not.toThrow();
      expect(existsSync(join(bridge, "document-host.log"))).toBe(false);
    } finally {
      chmodSync(bridge, 0o700);
    }
  });

  it("appends the host's output to the log when it can", () => {
    const output = documentHostStdio(join(dir, "logs", "document-host.log"));
    expect(output.stdio).toEqual(["ignore", expect.any(Number), expect.any(Number)]);
    output.close();
    expect(existsSync(join(dir, "logs", "document-host.log"))).toBe(true);
  });

  it("vite and SvelteKit put their cache and output under PI_NOTES_HOST_STATE_DIR", () => {
    const state = join(dir, "state");
    expect(loadConfigs(dir, { PI_NOTES_HOST_STATE_DIR: state })).toEqual({ outDir: join(state, "svelte-kit"), cacheDir: join(state, "vite") });
  }, 60_000);

  it("keeps the defaults when PI_NOTES_HOST_STATE_DIR is unset (system service, bun run dev by hand)", () => {
    expect(loadConfigs(dir, { PI_NOTES_HOST_STATE_DIR: undefined })).toEqual({ outDir: null, cacheDir: null });
  }, 60_000);

  it("an isolated host on a fresh checkout (no .svelte-kit yet) gets the tsconfig Vite needs", () => {
    const fresh = join(dir, "fresh-checkout");
    mkdirSync(fresh);
    copyFileSync(join(packageRoot, "svelte.config.js"), join(fresh, "svelte.config.js"));
    symlinkSync(join(packageRoot, "src"), join(fresh, "src"));
    symlinkSync(join(packageRoot, "node_modules"), join(fresh, "node_modules"));
    const script = join(dir, "load-fresh.mjs");
    writeFileSync(script, `await import(${JSON.stringify(pathToFileURL(join(fresh, "svelte.config.js")).href)});\n`);
    execFileSync(process.execPath, [script], { env: { ...process.env, PI_NOTES_WORKSPACE_ROOT: join(dir, "workspace"), PI_NOTES_HOST_STATE_DIR: join(dir, "fresh-state") } });
    expect(existsSync(join(fresh, ".svelte-kit", "tsconfig.json"))).toBe(true);
  }, 60_000);

  it("writes a stub SvelteKit tsconfig only when none exists", async () => {
    const { ensureDefaultKitTsconfig } = await import("../../svelte.config.js");
    const target = join(dir, "kit", ".svelte-kit", "tsconfig.json");
    ensureDefaultKitTsconfig(target);
    expect(JSON.parse(readFileSync(target, "utf8")).compilerOptions).toMatchObject({ verbatimModuleSyntax: true, moduleResolution: "bundler" });
    writeFileSync(target, '{"generated":"by svelte-kit sync"}\n');
    ensureDefaultKitTsconfig(target);
    expect(readFileSync(target, "utf8")).toBe('{"generated":"by svelte-kit sync"}\n');
  });
});

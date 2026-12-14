import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { documentHostEnv, documentHostStateDir } from "./index";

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

  it("the spawned host's env points at this cwd's own state dir", () => {
    const env = documentHostEnv(4190, "/work/a", { PATH: "/bin" });
    expect(env).toMatchObject({ PATH: "/bin", PI_NOTES_PORT: "4190", PI_NOTES_WORKSPACE_ROOT: "/work/a", PI_NOTES_HOST_STATE_DIR: "/work/a/.pi/notes-bridge/host-state" });
    expect(documentHostStateDir("/work/b")).not.toBe(documentHostStateDir("/work/a"));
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

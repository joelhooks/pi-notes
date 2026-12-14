import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import adapter from "@sveltejs/adapter-node";
import { mdsvex } from "mdsvex";
import remarkFrontmatter from "remark-frontmatter";
import { remarkMermaidTldraw } from "./src/lib/server/mermaid/remark-mermaid-tldraw.js";

function workspaceRoot() {
  return process.env.PI_NOTES_WORKSPACE_ROOT || process.cwd();
}

/**
 * Per-host build state. Every per-Pi Document Host runs `bun run dev` in this one checkout, so
 * with the defaults they all share `.svelte-kit/` and `node_modules/.vite`; killing several at
 * once has crashed a sibling host mid-write. The extension points each host at its own dir.
 * Unset (system service, `bun run dev` by hand): SvelteKit's default `.svelte-kit`.
 */
export function hostStateDir() {
  const dir = process.env.PI_NOTES_HOST_STATE_DIR;
  return dir ? resolve(dir) : undefined;
}

const stateDir = hostStateDir();

/**
 * `tsconfig.json` extends `./.svelte-kit/tsconfig.json`, and Vite's oxc transform refuses every `.ts`
 * file when that is missing ("Tsconfig not found"). SvelteKit only writes it for its own outDir, so a
 * fresh install that only ever runs isolated hosts would never get one. Create a stub with SvelteKit's
 * transform-relevant options if, and only if, none exists: link(2) is atomic and never overwrites.
 * The next default `svelte-kit sync` (`bun run check`, a plain `bun run dev`) replaces it in full.
 */
export function ensureDefaultKitTsconfig(target = join(dirname(fileURLToPath(import.meta.url)), ".svelte-kit", "tsconfig.json")) {
  const stub = {
    compilerOptions: { verbatimModuleSyntax: true, isolatedModules: true, lib: ["esnext", "DOM", "DOM.Iterable"], moduleResolution: "bundler", module: "esnext", noEmit: true, target: "esnext", types: ["node"] },
  };
  const temp = `${target}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temp, `${JSON.stringify(stub, null, 2)}\n`);
    linkSync(temp, target);
  } catch {
    // EEXIST: another process got there first, which is fine.
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // never written
    }
  }
}

if (stateDir) ensureDefaultKitTsconfig();

/** @param {string} source @param {string} key */
function parsePluginList(source, key) {
  const block = source.match(new RegExp(`${key}\\s*:\\s*\\[([\\s\\S]*?)\\]`, "m"))?.[1];
  return block ? [...block.matchAll(/["']([^"']+)["']/g)].map((match) => match[1]) : [];
}

/** @param {string} root @param {string} key */
function loadBrainPipelinePluginSpecifiers(root, key) {
  for (const name of ["pipeline.config.ts", "pipeline.config.js", "components.config.ts", "components.config.js"]) {
    const path = join(root, ".brain", name);
    if (existsSync(path)) return parsePluginList(readFileSync(path, "utf8"), key);
  }
  return [];
}

/** @param {string} specifier */
async function loadPlugin(specifier) {
  const root = workspaceRoot();
  const resolved = specifier.startsWith(".") ? new URL(specifier, `file://${root}/.brain/`).href : specifier;
  const module = await import(resolved);
  return module.default ?? module;
}

function stripFrontmatter() {
  return (/** @type {{children: {type: string}[]}} */ tree) => {
    if (!Array.isArray(tree.children)) return;
    tree.children = tree.children.filter((node) => node.type !== "yaml" && node.type !== "toml");
  };
}

const projectRemarkPlugins = await Promise.all(loadBrainPipelinePluginSpecifiers(workspaceRoot(), "remarkPlugins").map(loadPlugin));
const remarkPlugins = [remarkFrontmatter, stripFrontmatter, remarkMermaidTldraw, ...projectRemarkPlugins];
// Keep Mermaid fences literal in MDFX. The legacy adapter emits raw HTML using fence metadata.
export const mdfxRemarkPlugins = [remarkFrontmatter, stripFrontmatter, ...projectRemarkPlugins];
export const rehypePlugins = await Promise.all(loadBrainPipelinePluginSpecifiers(workspaceRoot(), "rehypePlugins").map(loadPlugin));

/** @type {import('@sveltejs/kit').Config} */
const config = {
  extensions: [".svelte", ".svx", ".mdfx"],
  preprocess: [mdsvex({ extensions: [".svx"], remarkPlugins, rehypePlugins })],
  kit: {
    adapter: adapter(),
    ...(stateDir ? { outDir: join(stateDir, "svelte-kit") } : {}),
  },
};

export default config;

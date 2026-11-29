import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import adapter from "@sveltejs/adapter-node";
import { mdsvex } from "mdsvex";
import remarkFrontmatter from "remark-frontmatter";
import { remarkMermaidTldraw } from "./src/lib/server/mermaid/remark-mermaid-tldraw.js";

function workspaceRoot() {
  return process.env.PI_NOTES_WORKSPACE_ROOT || process.cwd();
}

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
  },
};

export default config;

import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { mdsvex, type MdsvexOptions } from "mdsvex";
import { parse, type AST } from "svelte/compiler";
import { runnerImport, type Plugin, type ViteDevServer } from "vite";
import { defaultBrainComponentImports, loadBrainPipelineConfig, projectComponentImports, projectSvelteComponents } from "./brain-pipeline";

type MdfxModules = {
  mdfx: typeof import("mdfx");
  "mdfx/rat-stack": typeof import("mdfx/rat-stack");
  "mdfx/schema": typeof import("mdfx/schema");
};
type Registry = ReturnType<MdfxModules["mdfx"]["mdfxRegistryFromSvelte"]>;
type ComponentSpec = Parameters<MdfxModules["mdfx"]["mdfxRegistryFromSvelte"]>[0][number];
type Pipeline = Pick<MdsvexOptions, "remarkPlugins" | "rehypePlugins">;
type RemarkPlugin = NonNullable<MdsvexOptions["remarkPlugins"]>[number];

function importMdfx<K extends keyof MdfxModules>(specifier: K): Promise<MdfxModules[K]> {
  // Leave this unresolved in the Vite config bundle so an SVX-only host doesn't need a working MDFX install.
  return import(specifier);
}

export function existingRealpath(path: string) {
  try { return realpathSync(path); } catch { return undefined; }
}

function isWithin(dir: string, path: string) {
  const subpath = relative(dir, path);
  return subpath !== ".." && !subpath.startsWith(`..${sep}`) && !isAbsolute(subpath);
}

class MdfxPageError extends Error {
  constructor(readonly code: "NotBrainPage" | "ConfigError" | "UnsafeProjection", message: string) {
    super(message);
  }
}

// For an unlink (or a file that doesn't exist yet), resolve the closest existing parent.
function watchPath(path: string): string {
  const actual = existingRealpath(path);
  const parent = dirname(path);
  return actual ?? (parent === path ? path : join(watchPath(parent), basename(path)));
}

// Match Vite's asset loader, not URLSearchParams' broader interpretation of a flag.
const rawRE = /(\?|&)raw(?:&|$)/;
const urlRE = /(\?|&)url(?:&|$)/;

function schemaImports(watchFile: (path: string) => void): Plugin {
  return {
    name: "pi-notes-mdfx-schema-imports",
    enforce: "pre",
    load(id) {
      // runnerImport only returns dependencies on success. Collect loaded files before evaluation.
      const file = id.split("?", 1)[0]!;
      if (isAbsolute(file) && existingRealpath(file)) watchFile(file);
    },
    resolveId(source, importer) {
      if (!importer?.endsWith(".schema.ts") || (source !== "mdfx" && !source.startsWith("mdfx/"))) return;
      // Keep the host's package instance (and its Effect copy) even when the workspace has no node_modules.
      return this.resolve(source, fileURLToPath(import.meta.url), { skipSelf: true });
    },
  };
}

function fileStamp(path: string) {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() ? `${stat.mtimeNs}:${stat.ctimeNs}` : undefined;
}

function registrySnapshot(root: string) {
  const { mdfxRegistry, configFile } = loadBrainPipelineConfig(root);
  const components = projectSvelteComponents(root)
    .filter(({ name }) => /^[A-Z][A-Za-z0-9]*$/.test(name))
    .map(({ name, file }) => {
      const schema = file.replace(/\.svelte$/, ".schema.ts");
      const stamp = fileStamp(schema);
      return { name, file, schema: stamp ? schema : undefined, stamp };
    });
  const key = JSON.stringify([mdfxRegistry, configFile, configFile && fileStamp(configFile), components]);
  return { key, mdfxRegistry, configFile, components };
}

async function loadRegistry(root: string, snapshot: ReturnType<typeof registrySnapshot>, compiler: MdfxModules["mdfx"], watchFile: (file: string) => void) {
  const { mdfxRegistry, configFile, components } = snapshot;
  if (mdfxRegistry !== undefined && mdfxRegistry !== "mdfx/rat-stack") {
    throw new MdfxPageError("ConfigError", `Unsupported MDFX registry in ${relative(root, configFile!)}: ${mdfxRegistry}`);
  }
  const packaged: Registry = mdfxRegistry === "mdfx/rat-stack" ? (await importMdfx("mdfx/rat-stack")).ratStackMdfxRegistry : {};
  const local = await Promise.all(components.map(async ({ name, schema }): Promise<ComponentSpec | undefined> => {
    if (!schema) return Object.hasOwn(packaged, name) ? undefined : { name };
    watchFile(schema);
    try {
      const { Schema } = await importMdfx("mdfx/schema");
      const loaded = await runnerImport<{ default: ComponentSpec["props"] }>(schema, {
        root,
        plugins: [schemaImports(watchFile)],
      });
      for (const path of loaded.dependencies) watchFile(path);
      if (!Schema.isSchema(loaded.module.default)) throw new Error("Must default-export a Schema from mdfx/schema");
      return { name, props: loaded.module.default };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new MdfxPageError("ConfigError", `${relative(root, schema)}: ${message}`);
    }
  }));
  return { ...packaged, ...compiler.mdfxRegistryFromSvelte(local.filter((component) => component !== undefined)) };
}

function* objects(node: unknown): Generator<Record<string, unknown>> {
  if (node === null || typeof node !== "object") return;
  if (!Array.isArray(node)) yield node as Record<string, unknown>;
  for (const child of Object.values(node)) yield* objects(child);
}

function preserveEncodedBraceUrls() {
  return (tree: unknown) => {
    // mdsvex 0.12.7 runs its own transform_hast after the user rehype plugins. It decodes uppercase
    // %7B/%7D in href/src into Svelte expressions. Lowercase escapes are equivalent URLs and survive it.
    for (const { type, tagName, properties } of objects(tree)) {
      if (type !== "element" || !properties || typeof properties !== "object") continue;
      const key = tagName === "a" ? "href" : tagName === "img" ? "src" : undefined;
      if (!key) continue;
      const props = properties as Record<string, unknown>;
      const url = props[key];
      if (typeof url === "string") props[key] = url.replace(/%7[BD]/g, (escape) => escape.toLowerCase());
    }
  };
}

function* checkedComponents(code: string): Generator<AST.Component> {
  const parsed = parse(code, { modern: true });
  if (parsed.instance || parsed.module || parsed.css || parsed.options) {
    throw new MdfxPageError("UnsafeProjection", "The Markdown renderer emitted a script, style, or Svelte options. MDFX only allows static markup and registered components.");
  }
  const allowed = new Set(["Fragment", "Text", "RegularElement", "Comment", "Attribute", "Component"]);
  for (const node of objects(parsed.fragment)) {
    if (node.type === "RegularElement" && /^(?:script|style)$/i.test(String(node.name))) {
      throw new MdfxPageError("UnsafeProjection", `The Markdown renderer emitted a ${String(node.name)} element.`);
    }
    if (typeof node.type === "string" && !allowed.has(node.type)) {
      throw new MdfxPageError("UnsafeProjection", `The Markdown renderer emitted ${node.type}. MDFX only allows static markup and registered components.`);
    }
    if (node.type === "Component") yield node as unknown as AST.Component;
  }
}

function bindMdfxComponents(code: string, registry: Registry, root: string) {
  const bindings = {
    ...defaultBrainComponentImports,
    Ref: "$lib/brain-components/BrainRef.svelte",
    ...projectComponentImports(root),
  } as Record<string, string>;
  const imports = new Map<string, string>();
  const unbound: AST.Component[] = [];
  for (const node of checkedComponents(code)) {
    if (!Object.hasOwn(registry, node.name)) throw new MdfxPageError("UnsafeProjection", `The Markdown renderer emitted unregistered component ${node.name}.`);
    if (Object.hasOwn(bindings, node.name)) imports.set(node.name, bindings[node.name]!);
    else {
      imports.set(node.name, "$lib/brain-components/MissingBrainComponent.svelte");
      unbound.push(node);
    }
  }
  for (const { start, name } of unbound.sort((a, b) => b.start - a.start)) {
    const offset = start + name.length + 1;
    code = `${code.slice(0, offset)} componentName="${name}"${code.slice(offset)}`;
  }
  if (!imports.size) return code;
  return `<script>\n${Array.from(imports, ([name, path]) => `import ${name} from ${JSON.stringify(path)};`).join("\n")}\n</script>\n${code}`;
}

function diagnosticPage(source: string, diagnostics: readonly { sourcePath: string; line: number; column: number; code: string; message: string }[]) {
  const literal = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
  return `<script>
    import MdfxDiagnosticsCard from "$lib/brain-components/MdfxDiagnosticsCard.svelte";
    const source = ${literal(source)};
    const diagnostics = ${literal(diagnostics)};
  </script>
  <MdfxDiagnosticsCard {diagnostics} {source} />`;
}

export function brainMdfxPipeline(root: string, pipeline: Pipeline): Plugin {
  const brain = join(root, ".brain");
  let cache: { key: string; registry: Promise<Registry> } | undefined;
  let dependencies = new Set<string>();
  let server: ViteDevServer | undefined;
  let watching = false;
  const loadedFiles = new Set<string>();

  function watchRegistry() {
    if (!server || watching) return;
    watching = true;
    const components = join(brain, "components");
    const configs = ["pipeline", "components"].flatMap((name) => ["ts", "js"].map((ext) => join(brain, `${name}.config.${ext}`)));
    server.watcher.add([components, ...configs].map(watchPath));
    server.watcher.on("all", (event, path) => {
      if (!["add", "change", "unlink", "addDir", "unlinkDir"].includes(event)) return;
      const actual = watchPath(path);
      const affectsRegistry = (isWithin(watchPath(components), actual) && (event !== "change" || actual.endsWith(".schema.ts")))
        || configs.some((config) => watchPath(config) === actual)
        || dependencies.has(actual) || dependencies.has(path);
      if (!affectsRegistry) return;
      cache = undefined;
      const timestamp = Date.now();
      for (const env of Object.values(server!.environments)) {
        for (const file of loadedFiles) {
          for (const module of env.moduleGraph.getModulesByFile(file) ?? []) env.moduleGraph.invalidateModule(module, new Set(), timestamp, true);
        }
      }
      server!.ws.send({ type: "full-reload" });
    });
  }

  return {
    name: "pi-notes-brain-mdfx-pipeline",
    enforce: "pre",
    configureServer(instance) { server = instance; },
    transform: {
      order: "pre",
      async handler(source, id) {
        const queryStart = id.indexOf("?");
        const filename = queryStart < 0 ? id : id.slice(0, queryStart);
        if (!filename.endsWith(".mdfx")) return;
        const query = queryStart < 0 ? "" : id.slice(queryStart);
        const raw = rawRE.test(query);
        if (!raw && new URLSearchParams(query).has("raw")) throw new Error("Use the bare ?raw flag for MDFX text imports.");
        if (urlRE.test(query)) return; // Vite handles URL imports as assets, not Svelte.
        let sourcePath = relative(root, filename);
        let compiler: MdfxModules["mdfx"] | undefined;
        try {
          const realBrain = existingRealpath(brain);
          const realFile = existingRealpath(filename);
          if (!realBrain || !realFile?.endsWith(".mdfx") || !isWithin(realBrain, realFile) || !statSync(realFile).isFile()) {
            throw new MdfxPageError("NotBrainPage", "MDFX can only render files inside this workspace's .brain directory.");
          }
          if (raw) return; // Vite's explicit text import is data, never a Svelte compilation.
          sourcePath = join(".brain", relative(realBrain, realFile));
          loadedFiles.add(filename);
          watchRegistry();
          compiler = await importMdfx("mdfx");
          const { remarkMdfx, rehypeMdfxEscape } = compiler;
          const snapshot = registrySnapshot(root);
          if (cache?.key !== snapshot.key) {
            const files = new Set<string>();
            dependencies = files;
            const registry = loadRegistry(root, snapshot, compiler, (path) => {
              const actual = watchPath(path);
              files.add(path);
              files.add(actual);
              server?.watcher.add(actual);
            });
            cache = { key: snapshot.key, registry };
          }
          const attempt = cache;
          const registry = await attempt.registry.catch((error: unknown) => {
            if (cache === attempt) cache = undefined;
            throw error;
          });
          // mdsvex types its option tuple as unified settings, but passes it to the plugin as-is.
          const mdfxRemark = [remarkMdfx, { registry, emit: "svelte", sourcePath } satisfies Parameters<typeof remarkMdfx>[0]] as unknown as RemarkPlugin;
          const { markup } = mdsvex({
            extensions: [".mdfx"],
            // mdsvex's Prism highlighter emits a Svelte {@html} expression, not static code markup.
            highlight: false,
            // MDFX reads and validates YAML itself; don't let mdsvex's older YAML parser run first.
            frontmatter: { type: "yaml", marker: "-", parse: () => undefined },
            remarkPlugins: [mdfxRemark, ...(pipeline.remarkPlugins ?? [])],
            rehypePlugins: [...(pipeline.rehypePlugins ?? []), preserveEncodedBraceUrls, rehypeMdfxEscape],
          });
          const result = await markup?.({ content: source, filename });
          if (!result) throw new Error("No output from MDFX preprocessor");
          return { code: bindMdfxComponents(result.code, registry, root), map: null };
        } catch (error) {
          if (raw) throw error;
          if (compiler && error instanceof compiler.MdfxDiagnostics) return { code: diagnosticPage(source, error.diagnostics), map: null };
          if (!(error instanceof MdfxPageError)) console.error(`pi-notes: could not render ${sourcePath}`, error);
          const code = error instanceof MdfxPageError ? error.code : "RenderError";
          const message = error instanceof MdfxPageError ? error.message : "Check the Document Host log for the rendering error.";
          return { code: diagnosticPage(code === "NotBrainPage" ? "" : source, [{ sourcePath, line: 1, column: 1, code, message }]), map: null };
        }
      },
    },
  };
}

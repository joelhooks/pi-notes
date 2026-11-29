import { existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MdfxDiagnostics, mdfxRegistryFromSvelte, rehypeMdfxEscape, remarkMdfx } from "mdfx";
import { ratStackMdfxRegistry } from "mdfx/rat-stack";
import { Schema } from "mdfx/schema";
import { mdsvex, type MdsvexOptions } from "mdsvex";
import { parse, type AST } from "svelte/compiler";
import { runnerImport, type Plugin } from "vite";
import { defaultBrainComponentImports, loadBrainPipelineConfig, projectComponentImports, projectSvelteComponents } from "./brain-pipeline";

type Registry = ReturnType<typeof mdfxRegistryFromSvelte>;
type ComponentSpec = Parameters<typeof mdfxRegistryFromSvelte>[0][number];
type Pipeline = Pick<MdsvexOptions, "remarkPlugins" | "rehypePlugins">;
type RemarkPlugin = NonNullable<MdsvexOptions["remarkPlugins"]>[number];

function schemaImports(): Plugin {
  return {
    name: "pi-notes-mdfx-schema-imports",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer?.endsWith(".schema.ts") || (source !== "mdfx" && !source.startsWith("mdfx/"))) return;
      // Keep the host's package instance (and its Effect copy) even when the workspace has no node_modules.
      return this.resolve(source, fileURLToPath(import.meta.url), { skipSelf: true });
    },
  };
}

async function loadRegistry(root: string, watch: (path: string) => void) {
  const { mdfxRegistry } = loadBrainPipelineConfig(root);
  if (mdfxRegistry !== undefined && mdfxRegistry !== "mdfx/rat-stack") {
    throw new Error(`Unsupported MDFX registry in .brain/pipeline.config.ts: ${mdfxRegistry}`);
  }
  const packaged: Registry = mdfxRegistry === "mdfx/rat-stack" ? ratStackMdfxRegistry : {};
  const local = await Promise.all(projectSvelteComponents(root)
    .filter(({ name }) => /^[A-Z][A-Za-z0-9]*$/.test(name))
    .map(async ({ name, file }): Promise<ComponentSpec | undefined> => {
      const schemaFile = file.replace(/\.svelte$/, ".schema.ts");
      if (!existsSync(schemaFile)) return Object.hasOwn(packaged, name) ? undefined : { name };
      watch(schemaFile);
      const { module, dependencies } = await runnerImport<{ default: ComponentSpec["props"] }>(schemaFile, {
        root,
        plugins: [schemaImports()],
      });
      for (const path of dependencies) watch(path);
      if (!Schema.isSchema(module.default)) throw new Error(`${relative(root, schemaFile)} must default-export a Schema from mdfx/schema`);
      return { name, props: module.default };
    }));
  return { ...packaged, ...mdfxRegistryFromSvelte(local.filter((component) => component !== undefined)) };
}

function* findComponents(node: unknown): Generator<AST.Component> {
  if (node === null || typeof node !== "object") return;
  if ("type" in node && node.type === "Component") yield node as AST.Component;
  for (const child of Object.values(node)) yield* findComponents(child);
}

function bindMdfxComponents(code: string, registry: Registry, root: string) {
  const bindings = {
    ...defaultBrainComponentImports,
    Ref: "$lib/brain-components/BrainRef.svelte",
    ...projectComponentImports(root),
  } as Record<string, string>;
  const imports = new Map<string, string>();
  const unbound: AST.Component[] = [];
  for (const node of findComponents(parse(code, { modern: true }).fragment)) {
    if (!Object.hasOwn(registry, node.name)) throw new Error(`Unexpected unregistered component in MDFX output: ${node.name}`);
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
  return {
    name: "pi-notes-brain-mdfx-pipeline",
    enforce: "pre",
    async transform(source, id) {
      const [filename, query = ""] = id.split("?", 2);
      if (!filename?.endsWith(".mdfx") || new URLSearchParams(query).has("raw")) return;
      const sourcePath = relative(root, filename);
      if (isAbsolute(sourcePath) || !sourcePath.startsWith(`.brain${sep}`)) return;
      try {
        const configPath = join(root, ".brain", "pipeline.config.ts");
        if (existsSync(configPath)) this.addWatchFile(configPath);
        const registry = await loadRegistry(root, (path) => this.addWatchFile(path));
        // mdsvex types its option tuple as unified settings, but passes it to the plugin as-is.
        const mdfxRemark = [remarkMdfx, { registry, emit: "svelte", sourcePath } satisfies Parameters<typeof remarkMdfx>[0]] as unknown as RemarkPlugin;
        const { markup } = mdsvex({
          extensions: [".mdfx"],
          // MDFX reads and validates YAML itself; don't let mdsvex's older YAML parser run first.
          frontmatter: { type: "yaml", marker: "-", parse: () => undefined },
          remarkPlugins: [mdfxRemark, ...(pipeline.remarkPlugins ?? [])],
          rehypePlugins: [...(pipeline.rehypePlugins ?? []), rehypeMdfxEscape],
        });
        const result = await markup?.({ content: source, filename });
        if (!result) throw new Error("No output from MDFX preprocessor");
        return { code: bindMdfxComponents(result.code, registry, root), map: null };
      } catch (error) {
        if (error instanceof MdfxDiagnostics) return { code: diagnosticPage(source, error.diagnostics), map: null };
        // Workspace schema/renderer errors must not break the listing or turn into a Vite overlay on the page.
        console.error(`pi-notes: could not render ${sourcePath}`, error);
        return { code: diagnosticPage(source, [{ sourcePath, line: 1, column: 1, code: "RenderError", message: "Check the Document Host log for the rendering error." }]), map: null };
      }
    },
  };
}

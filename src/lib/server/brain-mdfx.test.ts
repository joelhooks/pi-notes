import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Component } from "svelte";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { mdfxModuleImportPath } from "../brain-page";
import { listBrainEntries, loadBrainReviewDocument, loadBrainReviewDocuments } from "./brain-docs";

const valid = `# MDFX demo {#demo}

<Stamp label="Checked" />

<Plain label="No schema" />

A literal \`<Stamp />\` and an escaped \\{brace\\}.

\`\`\`svx
<Stamp label="Code example" />
\`\`\`

- Reference
  <Ref target="#demo" />

<HumanOnly>

Visible child prose.

</HumanOnly>
`;
const legacy = `# Legacy

<script>const message = "Computed by Svelte";</script>

{message}
`;
const invalid = [
  ["unknown", "UnknownTag", "<Unregistered />"],
  ["bad-props", "BadProps", '<Stamp label="Wrong" />'],
  ["expression", "SvelteExpression", "{expression}"],
] as const;

let root: string;
let server: ViteDevServer | undefined;
let origin: string;
const previousRoot = process.env.PI_NOTES_WORKSPACE_ROOT;

async function startHost(workspace: string, cacheDir: string) {
  process.env.PI_NOTES_WORKSPACE_ROOT = workspace;
  const instance = await createServer({
    cacheDir,
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    await instance.listen();
  } catch (error) {
    await instance.close();
    throw error;
  }
  return { server: instance, origin: `http://127.0.0.1:${(instance.httpServer!.address() as AddressInfo).port}` };
}

beforeAll(async () => {
  // This workspace is outside pi-notes, with no MDFX dependency or node_modules.
  root = mkdtempSync(join(tmpdir(), "pi-notes-mdfx-"));
  const brain = join(root, ".brain");
  mkdirSync(join(brain, "areas"), { recursive: true });
  mkdirSync(join(brain, "components"));
  const file = (path: string, body: string) => writeFileSync(join(brain, path), body);
  file("index.mdfx", "# Brain home\n");
  file("areas/demo.mdfx", valid);
  file("legacy.svx", legacy);
  file("twin.svx", "# Legacy twin\n");
  file("twin.mdfx", "# MDFX twin\n");
  file("ignored.md", "# Not a Brain page\n");
  file("pipeline.config.ts", 'export default { mdfxRegistry: "mdfx/rat-stack" };\n');
  file("components/Stamp.svelte", '<script lang="ts">let { label }: { label: string } = $props();</script><strong class="stamp">{label}</strong>');
  file("components/Stamp.schema.ts", 'import { Schema } from "mdfx/schema";\nexport default Schema.Struct({ label: Schema.Literal("Checked") });\n');
  file("components/Plain.svelte", '<script>let { label } = $props();</script><strong class="plain">{label}</strong>');
  for (const [name, , source] of invalid) file(`${name}.mdfx`, `# Broken\n\n${source}\n`);
  file("all-errors.mdfx", `# Broken\n\n${invalid.map(([, , source]) => source).join("\n\n")}\n`);

  ({ server, origin } = await startHost(root, join(root, ".vite")));
}, 30_000);

afterAll(async () => {
  await server?.close();
  if (previousRoot === undefined) delete process.env.PI_NOTES_WORKSPACE_ROOT;
  else process.env.PI_NOTES_WORKSPACE_ROOT = previousRoot;
  if (root) rmSync(root, { recursive: true, force: true });
});

async function renderModule(instance: ViteDevServer, filename: string, product?: string) {
  const { render } = await instance.ssrLoadModule("svelte/server") as typeof import("svelte/server");
  const module = await instance.ssrLoadModule(`/@fs${filename}`) as { default: Component };
  const { brainProductContext } = await instance.ssrLoadModule("/src/lib/brain-page.ts") as typeof import("../brain-page");
  return render(module.default, { context: new Map(product ? [[brainProductContext, () => product]] : []) }).body.replace(/<!--[^]*?-->/g, "");
}

function renderPage(file: string) {
  return renderModule(server!, join(root, ".brain", file));
}

async function withWorkspace(create: (dir: string) => string, run: (host: Awaited<ReturnType<typeof startHost>>, workspace: string, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "pi-notes-mdfx-case-"));
  const previous = process.env.PI_NOTES_WORKSPACE_ROOT;
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    const workspace = create(dir);
    host = await startHost(workspace, join(dir, ".vite"));
    await run(host, workspace, dir);
  } finally {
    await host?.server.close();
    if (previous === undefined) delete process.env.PI_NOTES_WORKSPACE_ROOT;
    else process.env.PI_NOTES_WORKSPACE_ROOT = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("mixed Brain workspaces", () => {
  test("lists both formats by extensionless ID and preserves source paths", async () => {
    const entries = listBrainEntries(root);
    expect(entries.map(({ id }) => id)).toEqual(["all-errors", "areas/demo", "bad-props", "expression", "index", "legacy", "twin", "unknown"]);
    expect(await loadBrainReviewDocuments(root)).toHaveLength(entries.length);
    const document = await loadBrainReviewDocument(root, "areas/demo");
    expect(document).toMatchObject({ id: "areas/demo", para: "Areas", sourcePath: ".brain/areas/demo.mdfx" });
    expect(document?.blocks.find(({ kind }) => kind === "code")?.html).toMatch(/(?:&lt;|&#x3C;)Stamp label=/i);
    expect(await loadBrainReviewDocument(root, "legacy")).toMatchObject({ id: "legacy", sourcePath: ".brain/legacy.svx" });
    expect(entries.find(({ id }) => id === "index")?.para).toBe("Resources");
    const listing = await fetch(`${origin}/notes`);
    expect(listing.status).toBe(200);
    expect(await listing.text()).toContain('href="/notes/areas/demo"');
  });

  test("one listing link leads to a card naming both files for a twin", async () => {
    const index = await (await fetch(`${origin}/notes`)).text();
    expect(index.match(/href="\/notes\/twin"/g)).toHaveLength(1);
    expect(index).toContain("Conflicting Brain files");
    const page = await fetch(`${origin}/notes/twin`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("data-brain-twin");
    expect(html).toMatch(/<code[^>]*>\.brain\/twin\.mdfx<\/code>/);
    expect(html).toMatch(/<code[^>]*>\.brain\/twin\.svx<\/code>/);
  });

  test("binds a workspace Schema and Svelte component, renders an anchor and nested Ref, preserves literal markup", async () => {
    const html = await renderPage("areas/demo.mdfx");
    expect(html).toContain('<h1 id="demo">MDFX demo</h1>');
    expect(html).toContain('<strong class="stamp">Checked</strong>');
    expect(html).toContain('<a href="#demo">#demo</a>');
    expect(html).toContain('<strong class="plain">No schema</strong>');
    expect(html).toMatch(/<code>&lt;Stamp \/(?:>|&gt;)<\/code>/);
    expect(html).toContain("{brace}");
    expect(html).toContain("Code example");
    expect(html).not.toContain("data-mdfx-diagnostics");
  });

  test("serves the dynamic browser module with an import query", async () => {
    const name = "A@b+c,d:e f";
    const path = `.brain/areas/${name}.mdfx`;
    writeFileSync(join(root, path), "# Browser file {#demo}\n");
    expect((await fetch(`${origin}/notes/areas/${encodeURI(name)}`)).status).toBe(200);
    const response = await fetch(`${origin}${mdfxModuleImportPath(root, path)}&t=1234567890000`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(await response.text()).toContain('id="demo"');
  });

  test("a cross-page Ref uses the active product slug", async () => {
    const file = join(root, ".brain/product-link.mdfx");
    writeFileSync(file, '<Ref page="/areas/demo" id="demo" />\n');
    expect(await renderModule(server!, file, "research")).toContain('href="/research/areas/demo#demo"');
    const relative = join(root, ".brain/relative-ref.mdfx");
    writeFileSync(relative, '<Ref page="areas/demo" id="demo" />\n');
    expect(await renderModule(server!, relative, "research")).toContain('data-diagnostic-code="BadProps"');
  });

  test("shows the missing-component card for a registered tag without a renderer", async () => {
    const html = await renderPage("areas/demo.mdfx");
    expect(html).toContain('data-brain-missing-component="HumanOnly"');
    expect(html).toContain("Visible child prose.");
  });

  test.each(invalid)("shows positioned diagnostics for %s", async (name, code, source) => {
    const html = await renderPage(`${name}.mdfx`);
    expect(html).toContain("data-mdfx-diagnostics");
    expect(html).toContain(`data-diagnostic-code="${code}"`);
    expect(html).toMatch(new RegExp(`\\.brain/${name}\\.mdfx:3:\\d+`));
    const sourceText = /<pre[^>]*>([^]*?)<\/pre>/.exec(html)?.[1];
    expect(sourceText?.replaceAll("&lt;", "<").replaceAll("&gt;", ">")).toContain(`# Broken\n\n${source}`);
  });

  test("shows every diagnostic on a page in source order", async () => {
    const html = await renderPage("all-errors.mdfx");
    expect([...html.matchAll(/data-diagnostic-code="([^"]+)"/g)].map((match) => match[1])).toEqual(invalid.map(([, code]) => code));
  });

  test("reports a changed MDFX file on the Brain event stream in an isolated workspace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-notes-mdfx-events-"));
    const previous = process.env.PI_NOTES_WORKSPACE_ROOT;
    try {
      process.env.PI_NOTES_WORKSPACE_ROOT = dir;
      mkdirSync(join(dir, ".brain"));
      const response = await fetch(`${origin}/api/events`, { signal: AbortSignal.timeout(3000) });
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      try {
        expect((await reader.read()).value).toContain("event: ready");
        writeFileSync(join(dir, ".brain", "event-test.mdfx"), "# An edited page\n");
        let events = "";
        while (!events.includes(".brain/event-test.mdfx")) {
          const { done, value } = await reader.read();
          if (done) throw new Error("Brain event stream ended before the edit arrived");
          events += value;
        }
        expect(events).toContain("event: changed");
      } finally {
        await reader.cancel();
      }
    } finally {
      process.env.PI_NOTES_WORKSPACE_ROOT = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves the braces and closing script tag in inline code and fenced code", async () => {
    writeFileSync(join(root, ".brain", "literals.mdfx"), [
      "# Examples", "", "Inline `brace {inline}`.", "", "```text", "{fenced} </script>", "```", "",
      '```mermaid width="{notCode}"', 'flowchart LR', '  A["{x} </script>"]', "```", "",
      "[Link](./%7Bencoded%7D) ![Image](./%7Bimage%7D.png)", "",
    ].join("\n"));
    const html = await renderPage("literals.mdfx");
    expect(html).not.toContain("data-mdfx-diagnostics");
    expect(html).toContain("brace {inline}");
    expect(html).toContain("{fenced} &lt;/script");
    expect(html).toContain("{x} &lt;/script");
    expect(html).not.toContain("mermaid-diagram");
    expect(html).toContain('href="./%7bencoded%7d"');
    expect(html).toContain('src="./%7bimage%7d.png"');
  });

  test("keeps escaped braces in Markdown headings and tables literal", async () => {
    writeFileSync(join(root, ".brain", "brace-markup.mdfx"), [
      "# Heading \\{x\\}", "", "| Cell |", "| --- |", "| \\{x\\} |", "",
    ].join("\n"));
    const html = await renderPage("brace-markup.mdfx");
    expect(html).not.toContain("data-mdfx-diagnostics");
    expect(html).toContain("Heading {x}</h1>");
    expect(html).toContain("<td>{x}</td>");
  });

  test.each([
    ["title", '[Link](./a "{x}")'],
    ["alt", "![{x}](a.png)"],
  ])("reports the MDFX contract's brace rejection in Markdown %s", async (attribute, markdown) => {
    const file = `brace-${attribute}.mdfx`;
    writeFileSync(join(root, ".brain", file), markdown);
    const html = await renderPage(file);
    expect(html).toContain('data-diagnostic-code="SvelteExpression"');
    expect(html).toContain(`Braces in Markdown \`${attribute}\``);
  });

  test("keeps quoted prop braces literal and rejects page-authored Svelte options", async () => {
    writeFileSync(join(root, ".brain", "brace-prop.mdfx"), '<Plain label="{x}" />\n');
    expect(await renderPage("brace-prop.mdfx")).toContain(">{x}</");
    writeFileSync(join(root, ".brain", "options.mdfx"), '<svelte:options runes={false} />\n');
    const html = await renderPage("options.mdfx");
    expect(html).toContain('data-diagnostic-code="ForbiddenTag"');
    expect(html).not.toContain("<svelte:options");
  });

  test("does not treat a raw script as a component or ordinary HTML", async () => {
    writeFileSync(join(root, ".brain", "script.mdfx"), legacy);
    const html = await renderPage("script.mdfx");
    expect(html).toContain('data-diagnostic-code="ForbiddenTag"');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<p>Computed by Svelte</p>");
  });

  test("invalidates the same module when a component is added, its schema changes, or it is removed", async () => {
    const path = ".brain/live.mdfx";
    const component = join(root, ".brain/components/Late.svelte");
    const schema = join(root, ".brain/components/Late.schema.ts");
    writeFileSync(join(root, path), '<Late label="Earlier" />\n');
    const request = async () => (await fetch(`${origin}${mdfxModuleImportPath(root, path)}`)).text();
    expect(await request()).toContain("UnknownTag");
    writeFileSync(component, '<script>let { label } = $props();</script><strong>{label}</strong>');
    await expect.poll(request, { timeout: 2500 }).toContain("Late.svelte");
    writeFileSync(schema, 'import { Schema } from "mdfx/schema"; export default Schema.Struct({ label: Schema.Literal("Earlier") });');
    await expect.poll(request, { timeout: 2500 }).toContain("Late.svelte");
    writeFileSync(schema, 'import { Schema } from "mdfx/schema"; export default Schema.Struct({ label: Schema.Literal("Later") });');
    await expect.poll(request, { timeout: 2500 }).toContain("BadProps");
    unlinkSync(component);
    await expect.poll(request, { timeout: 2500 }).toContain("UnknownTag");
  }, 12_000);

  test("preserves Shiki's special languages and keeps SVX's existing unknown-language behavior", async () => {
    writeFileSync(join(root, ".brain/language.mdfx"), "```ansi\n\u001b[31mred\u001b[0m\n```\n");
    const html = (await loadBrainReviewDocument(root, "language"))?.blocks[0]?.html;
    expect(html).toContain("red");
    expect(html).not.toContain("\u001b");
    writeFileSync(join(root, ".brain/unknown-language.svx"), "```not-a-shiki-language\nexample\n```\n");
    await expect(loadBrainReviewDocument(root, "unknown-language")).rejects.toThrow("not-a-shiki-language");
  });

  test("legacy SVX retains its Svelte script and expression", async () => {
    const html = await renderPage("legacy.svx");
    expect(html).toContain("<h1>Legacy</h1>");
    expect(html).toContain("Computed by Svelte");
    expect(html).not.toContain("data-mdfx-diagnostics");
  });
});

describe("MDFX filesystem and config boundaries", () => {
  test.each(["workspace", ".brain"])("renders through a symlinked %s", async (link) => {
    await withWorkspace((dir) => {
      const workspace = join(dir, "workspace");
      if (link === "workspace") {
        const actual = join(dir, "actual");
        mkdirSync(join(actual, ".brain"), { recursive: true });
        symlinkSync(actual, workspace, "dir");
      } else {
        mkdirSync(workspace);
        mkdirSync(join(dir, "actual-brain"));
        symlinkSync(join(dir, "actual-brain"), join(workspace, ".brain"), "dir");
      }
      writeFileSync(join(workspace, ".brain/page.mdfx"), "# Verified {#anchor}\n");
      return workspace;
    }, async ({ server, origin }, workspace) => {
      const response = await fetch(`${origin}${mdfxModuleImportPath(workspace, ".brain/page.mdfx")}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('id="anchor"');
      expect(await renderModule(server, join(workspace, ".brain/page.mdfx"))).toContain('<h1 id="anchor">Verified</h1>');
    });
  });

  test("a resolvable .mdfx outside .brain fails closed instead of compiling raw Svelte", async () => {
    await withWorkspace((dir) => {
      mkdirSync(join(dir, ".brain"));
      writeFileSync(join(dir, "outside.mdfx"), legacy);
      symlinkSync(join(dir, "outside.mdfx"), join(dir, ".brain/linked.mdfx"));
      writeFileSync(join(dir, ".brain/legacy.svx"), legacy);
      symlinkSync(join(dir, ".brain/legacy.svx"), join(dir, ".brain/misnamed.mdfx"));
      return dir;
    }, async ({ server, origin }, workspace) => {
      const response = await fetch(`${origin}${mdfxModuleImportPath(workspace, "outside.mdfx")}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("NotBrainPage");
      for (const file of ["outside.mdfx", ".brain/linked.mdfx", ".brain/misnamed.mdfx"]) {
        const html = await renderModule(server, join(workspace, file));
        expect(html).toContain('data-diagnostic-code="NotBrainPage"');
        expect(html).not.toContain("Computed by Svelte");
      }
    });
  });

  test("only Vite asset flags bypass rendering; files outside the workspace get 403", async () => {
    await withWorkspace((dir) => {
      const workspace = join(dir, "workspace");
      mkdirSync(join(workspace, ".brain"), { recursive: true });
      writeFileSync(join(workspace, ".brain/page.mdfx"), "# Asset fixture\n");
      writeFileSync(join(dir, "outside.mdfx"), "# Outside workspace\n");
      return workspace;
    }, async ({ server, origin }, workspace, dir) => {
      const file = `/@fs${join(workspace, ".brain/page.mdfx")}`;
      expect(await (await fetch(`${origin}${file}?import&raw`)).text()).toContain("# Asset fixture");
      const asset = await fetch(`${origin}${file}?import&url`);
      expect(asset.status).toBe(200);
      expect(await asset.text()).toContain(`export default \"${file}\"`);
      expect((await fetch(`${origin}${file}?import&raw=1`)).status).toBe(500);
      // HTTP URL normalization can decode %72 before it reaches the transform. Check the module id itself.
      await expect(server.ssrLoadModule(`${file}?%72aw`)).rejects.toThrow("Use the bare ?raw flag");
      expect((await fetch(`${origin}${mdfxModuleImportPath(dir, "outside.mdfx")}`)).status).toBe(403);
    });
  });

  test("does not add watches until MDFX use and does not full-reload on Svelte content edits", async () => {
    await withWorkspace((dir) => {
      mkdirSync(join(dir, ".brain/components"), { recursive: true });
      writeFileSync(join(dir, ".brain/legacy.svx"), legacy);
      writeFileSync(join(dir, ".brain/page.mdfx"), "<Example />\n");
      writeFileSync(join(dir, ".brain/components/Example.svelte"), "<p>Before</p>");
      return dir;
    }, async ({ server }, workspace) => {
      const add = vi.spyOn(server.watcher, "add");
      const send = vi.spyOn(server.ws, "send");
      await renderModule(server, join(workspace, ".brain/legacy.svx"));
      expect(add.mock.calls.flat(2)).not.toContain(join(workspace, ".brain/components"));
      await renderModule(server, join(workspace, ".brain/page.mdfx"));
      // Chokidar internally observes parents of the exact file paths. Check our explicit registration.
      const watch = add.mock.calls.find(([paths]) => Array.isArray(paths) && paths.includes(join(workspace, ".brain/components")));
      expect(watch?.[0]).toEqual(["components", "pipeline.config.ts", "pipeline.config.js", "components.config.ts", "components.config.js"].map((file) => join(workspace, ".brain", file)));
      send.mockClear();
      server.watcher.emit("all", "change", join(workspace, ".brain/components/Example.svelte"));
      expect(send).not.toHaveBeenCalledWith({ type: "full-reload" });
      server.watcher.emit("all", "change", join(workspace, ".brain/pipeline.config.js"));
      expect(send).toHaveBeenCalledWith({ type: "full-reload" });
    });
  });

  test("recovers a failed registry when a helper outside symlinked components changes", async () => {
    await withWorkspace((dir) => {
      mkdirSync(join(dir, ".brain"));
      mkdirSync(join(dir, "real-brain/components"), { recursive: true });
      mkdirSync(join(dir, "real-brain/data"));
      symlinkSync(join(dir, "real-brain/components"), join(dir, ".brain/components"));
      writeFileSync(join(dir, "real-brain/components/Example.svelte"), "<p>Recovered</p>");
      writeFileSync(join(dir, "real-brain/components/Example.schema.ts"), 'import { Schema } from "mdfx/schema"; import { label } from "../data/helper"; export default Schema.Struct({ label: Schema.Literal(label) });');
      writeFileSync(join(dir, "real-brain/data/helper.ts"), 'throw new Error("Broken helper"); export const label = "OK";');
      writeFileSync(join(dir, ".brain/page.mdfx"), '<Example label="OK" />\n');
      return dir;
    }, async ({ origin }, workspace) => {
      const request = async () => (await fetch(`${origin}${mdfxModuleImportPath(workspace, ".brain/page.mdfx")}`)).text();
      expect(await request()).toContain("Broken helper");
      writeFileSync(join(workspace, "real-brain/data/helper.ts"), 'export const label = "OK";');
      await expect.poll(request, { timeout: 3000 }).toContain("Example.svelte");
    });
  });

  test("no .brain lists no entries; a NUL entry is a 404", async () => {
    await withWorkspace((dir) => dir, async ({ origin }, dir) => {
      expect(listBrainEntries(dir)).toEqual([]);
      expect(await loadBrainReviewDocuments(dir)).toEqual([]);
      expect(await loadBrainReviewDocument(dir, "test\0entry")).toBeUndefined();
      expect((await fetch(`${origin}/notes/test%00entry`)).status).toBe(404);
    });
  });

  test("reads pipeline.config.js and shows the unsupported registry value", async () => {
    await withWorkspace((dir) => {
      mkdirSync(join(dir, ".brain"));
      writeFileSync(join(dir, ".brain/pipeline.config.js"), 'export default { mdfxRegistry: "mdfx/other" };');
      writeFileSync(join(dir, ".brain/page.mdfx"), "# Example\n");
      return dir;
    }, async ({ server }, workspace) => {
      const html = await renderModule(server, join(workspace, ".brain/page.mdfx"));
      expect(html).toContain('data-diagnostic-code="ConfigError"');
      expect(html).toContain("Unsupported MDFX registry in .brain/pipeline.config.js: mdfx/other");
    });
  });

  test.each([
    ["bad default export", 'export default {};', "Must default-export a Schema from mdfx/schema"],
    ["schema helper", 'export { schema as default } from "./helper";', "mdfx/schema"],
  ])("shows the real config error for a %s", async (_case, schema, detail) => {
    await withWorkspace((dir) => {
      mkdirSync(join(dir, ".brain/components"), { recursive: true });
      writeFileSync(join(dir, ".brain/components/Example.svelte"), "<p>Example</p>");
      writeFileSync(join(dir, ".brain/components/Example.schema.ts"), schema);
      writeFileSync(join(dir, ".brain/components/helper.ts"), 'import { Schema } from "mdfx/schema"; export const schema = Schema.Struct({});');
      writeFileSync(join(dir, ".brain/page.mdfx"), "<Example />\n");
      return dir;
    }, async ({ server }, workspace) => {
      const html = await renderModule(server, join(workspace, ".brain/page.mdfx"));
      expect(html).toContain('data-diagnostic-code="ConfigError"');
      expect(html).toContain("Example.schema.ts");
      expect(html).toContain(detail);
      if (_case === "schema helper") expect(html).toContain("helper.ts");
    });
  });
});

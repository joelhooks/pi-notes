import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Component } from "svelte";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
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

  process.env.PI_NOTES_WORKSPACE_ROOT = root;
  server = await createServer({ cacheDir: join(root, ".vite"), server: { host: "127.0.0.1", port: 0, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] } });
  await server.listen();
  origin = `http://127.0.0.1:${(server.httpServer!.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  await server?.close();
  if (previousRoot === undefined) delete process.env.PI_NOTES_WORKSPACE_ROOT;
  else process.env.PI_NOTES_WORKSPACE_ROOT = previousRoot;
  if (root) rmSync(root, { recursive: true, force: true });
});

async function renderPage(file: string) {
  const { render } = await server!.ssrLoadModule("svelte/server") as typeof import("svelte/server");
  const module = await server!.ssrLoadModule(`/@fs${join(root, ".brain", file)}`) as { default: Component };
  return render(module.default).body.replace(/<!--[^]*?-->/g, "");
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
    const response = await fetch(`${origin}/@fs${join(root, ".brain/areas/demo.mdfx")}?import&t=1234567890000`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(await response.text()).toContain('id="demo"');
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

  test("reports a changed MDFX file on the Brain event stream", async () => {
    const response = await fetch(`${origin}/api/events`, { signal: AbortSignal.timeout(3000) });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      expect((await reader.read()).value).toContain("event: ready");
      writeFileSync(join(root, ".brain", "event-test.mdfx"), "# An edited page\n");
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
  });

  test("legacy SVX retains its Svelte script and expression", async () => {
    const html = await renderPage("legacy.svx");
    expect(html).toContain("<h1>Legacy</h1>");
    expect(html).toContain("Computed by Svelte");
    expect(html).not.toContain("data-mdfx-diagnostics");
  });
});

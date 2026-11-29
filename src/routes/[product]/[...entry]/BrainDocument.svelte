<script lang="ts">
  import { setContext, tick } from "svelte";
  import type { Component } from "svelte";
  import { brainProductContext, mdfxModuleImportPath } from "$lib/brain-page";

  type FallbackBlock = { id: string; kind: string; text: string; html: string; hash: string };
  type Props = { entry: string; product: string; sourcePath: string; conflicts?: string[]; fallbackBlocks?: FallbackBlock[] };
  type BrainModule = { default: Component };

  let { entry, product, sourcePath, conflicts, fallbackBlocks = [] }: Props = $props();
  setContext(brainProductContext, () => product);

  const workspaceRoot = import.meta.env.VITE_PI_NOTES_WORKSPACE_ROOT as string | undefined;
  let component = $state<Component | null>(null);
  let error = $state<string | null>(null);

  const isMdfx = $derived(sourcePath.endsWith(".mdfx"));
  const importPath = $derived(isMdfx
    ? mdfxModuleImportPath(workspaceRoot || "", sourcePath)
    : `/@fs${workspaceRoot || ""}/.brain/${entry}.svx`);

  let host = $state<HTMLElement>();

  function hashText(value: string) {
    let result = 0;
    for (const char of value) result = Math.imul(31, result) + char.charCodeAt(0) | 0;
    return Math.abs(result).toString(16);
  }

  function markSelectableBlocks() {
    if (!host) return;
    const candidates = host.querySelectorAll("h1,h2,h3,h4,p,li,pre,table,blockquote,article");
    candidates.forEach((element) => {
      if (!(element instanceof HTMLElement)) return;
      if (element.closest("[data-nested-selectable-root]") && !element.matches("article")) return;
      const text = element.innerText.trim();
      if (!text) return;
      const kind = element.tagName.toLowerCase();
      element.dataset.selectableBlock = "true";
      element.dataset.blockKind = kind;
      element.dataset.blockId = `rendered-${hashText(`${kind}:${text}`)}`;
      element.dataset.selected = "false";
      if (element.matches("article")) element.dataset.nestedSelectableRoot = "true";
    });
  }

  $effect(() => {
    component = null;
    error = null;
    if (conflicts?.length) return;
    let current = true;
    import(/* @vite-ignore */ importPath)
      .then(async (module: BrainModule) => {
        if (!current) return;
        component = module.default;
        await tick();
        if (current) markSelectableBlocks();
      })
      .catch((cause: unknown) => {
        if (current) error = cause instanceof Error ? cause.message : String(cause);
      });
    return () => { current = false; };
  });
</script>

<div bind:this={host} class="brain-document">
{#if conflicts?.length}
  <section class="brain-render-error" data-brain-twin>
    <strong>Two Brain files share this entry ID</strong>
    {#each conflicts as file (file)}<code>{file}</code>{/each}
    <p>Keep one file for this entry, or rename one to a different ID.</p>
  </section>
{:else if error}
  {#if isMdfx}
    {@render mdfxRenderFailure()}
  {:else if fallbackBlocks.length > 0}
    <section class="brain-render-fallback">
      <strong>MDSvX render failed; showing review-safe fallback.</strong>
      <code>{error}</code>
    </section>
    {#each fallbackBlocks as block (block.id)}
      <article
        data-selectable-block="true"
        data-block-kind={block.kind}
        data-block-id={`${entry}:${block.id}`}
        data-selected="false"
        class:code-block={block.kind === "code"}
      >
        {@html block.html}
      </article>
    {/each}
  {:else}
    <section class="brain-render-error">
      <strong>MDSvX render failed</strong>
      <code>{error}</code>
    </section>
  {/if}
{:else if component}
  {@const DocumentComponent = component}
  {#if isMdfx}
    <svelte:boundary>
      <DocumentComponent />
      {#snippet failed()}{@render mdfxRenderFailure()}{/snippet}
    </svelte:boundary>
  {:else}
    <DocumentComponent />
  {/if}
{:else}
  <section class="brain-render-loading">Loading {isMdfx ? "MDFX" : "MDSvX"} document...</section>
{/if}
</div>

{#snippet mdfxRenderFailure()}
  <section class="brain-render-error" data-brain-render-error>
    <strong>MDFX rendering failed</strong>
    <code>{sourcePath}</code>
    <p>Check the Document Host log for the rendering error.</p>
  </section>
{/snippet}

<style>
  .brain-document :global([data-selectable-block]) { cursor: pointer; border-radius: 8px; transition: outline-color .12s ease, background-color .12s ease; }
  .brain-document :global([data-selectable-block][data-selected="true"]) { outline: 3px solid color-mix(in srgb, #2563eb 52%, transparent); outline-offset: 4px; background: color-mix(in srgb, #2563eb 7%, transparent); }
  .brain-render-error, .brain-render-loading, .brain-render-fallback {
    border: 1px solid #fecaca;
    border-radius: 16px;
    background: #fff1f2;
    color: #991b1b;
    padding: 1rem;
  }
  .brain-render-error code, .brain-render-fallback code { display: block; margin-top: .5rem; white-space: pre-wrap; }
  .brain-render-fallback { border-color: #fed7aa; background: #fff7ed; color: #9a3412; margin-bottom: 1rem; }
  article[data-selectable-block] { display: block; margin: 0 0 1rem; }
</style>

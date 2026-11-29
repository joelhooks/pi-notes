<script lang="ts">
  import type { Snippet } from "svelte";
  let { componentName, children }: { componentName: string; children?: Snippet } = $props();
</script>

<div class="card" data-brain-missing-component={componentName}>
  <strong>Missing Brain component: <code>{componentName}</code></strong>
  <p>This tag is registered, but the Document Host has no Svelte renderer for it.</p>
  {@render children?.()}
</div>

<style>
  .card {
    border: 1px solid #fed7aa;
    border-radius: 16px;
    background: #fff7ed;
    color: #9a3412;
    padding: 1rem;
  }
</style>

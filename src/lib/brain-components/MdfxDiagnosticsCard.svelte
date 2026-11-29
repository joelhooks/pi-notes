<script lang="ts">
  type Diagnostic = { sourcePath: string; line: number; column: number; code: string; message: string };
  let { diagnostics, source }: { diagnostics: Diagnostic[]; source: string } = $props();
</script>

<section class="card" data-mdfx-diagnostics>
  <strong>MDFX could not render this page</strong>
  <ul>
    {#each diagnostics as diagnostic}
      <li data-diagnostic-code={diagnostic.code}>
        <code>{diagnostic.sourcePath}:{diagnostic.line}:{diagnostic.column}</code>
        <strong>{diagnostic.code}</strong>: {diagnostic.message}
      </li>
    {/each}
  </ul>
  <details open>
    <summary>Source</summary>
    <pre>{source}</pre>
  </details>
</section>

<style>
  .card {
    border: 1px solid #fecaca;
    border-radius: 16px;
    background: #fff1f2;
    color: #991b1b;
    padding: 1rem;
    overflow-wrap: anywhere;
  }
  pre { max-height: 28rem; overflow: auto; white-space: pre-wrap; }
</style>

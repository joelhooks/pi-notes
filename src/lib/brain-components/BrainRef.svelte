<script lang="ts">
  let { target, page, id }: { target?: string; page?: string; id?: string } = $props();
  const reference = $derived(target ?? (page && id ? `${page}#${id}` : ""));
  const href = $derived(reference.startsWith("#") ? reference :
    reference.startsWith("/") && !reference.startsWith("//") ? `/notes${reference}` : undefined);
</script>

{#if href}<a {href}>{reference}</a>{:else}<code>{reference}</code>{/if}

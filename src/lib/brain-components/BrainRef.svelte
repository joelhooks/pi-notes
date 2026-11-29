<script lang="ts">
  import { base } from "$app/paths";
  import { getContext } from "svelte";
  import { brainProductContext } from "$lib/brain-page";

  let { target, page, id }: { target?: string; page?: string; id?: string } = $props();
  // Match the packaged Ref schema: a page must start with `/` to become a link.
  const reference = $derived(target ?? (page && id ? `${page}#${id}` : ""));
  const getProduct = getContext<(() => string) | undefined>(brainProductContext);
  const product = $derived(getProduct?.());
  const href = $derived(reference.startsWith("#") ? reference :
    product && reference.startsWith("/") && !reference.startsWith("//") ? `${base}/${encodeURIComponent(product)}${reference}` : undefined);
</script>

{#if href}<a {href}>{reference}</a>{:else}<code>{reference}</code>{/if}

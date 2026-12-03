<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    open = $bindable(false),
    title,
    header,
  }: { open?: boolean; title: string; header?: Snippet<[string]> } = $props();

  export function show() {
    open = true;
  }
  export const version = 2;
</script>

{#if open}
  <div role="dialog">
    {@render header?.(title)}
  </div>
{/if}

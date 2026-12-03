<script lang="ts">
  import type { Snippet } from 'svelte';

  interface Props {
    label: string;
    size?: 'sm' | 'lg';
    onpress?: (event: MouseEvent) => void;
    children?: Snippet;
    icon?: Snippet;
  }

  let { label, size = 'sm', onpress, children, icon, ...rest }: Props = $props();
</script>

<button {...rest} onclick={onpress}>
  {@render icon?.()}
  {#if children}{@render children()}{:else}{label}{/if}
</button>

<script lang="ts">
  import { createEventDispatcher } from 'svelte';

  export let active: string;
  export let lazy = false;
  export let direction: 'top' | 'bottom' = 'top';
  const dispatch = createEventDispatcher<{ change: string; close: null }>();

  export function select(id: string) {
    dispatch('change', id);
  }
  $: label = active.toUpperCase();
</script>

<div class="tabs">
  <slot name="tab" {active} />
  <slot {lazy} />
  <button on:click>forwarded</button>
</div>

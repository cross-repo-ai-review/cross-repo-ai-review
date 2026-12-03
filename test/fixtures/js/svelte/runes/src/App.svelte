<script lang="ts">
  import { Card, Panel } from '@acme/cards';
  import Legacy from '@acme/cards/Legacy.svelte';
  import * as ui from '@acme/cards/ui';

  let open = $state(false);
  let panel: Panel;
  function reset() {
    panel.clear();
  }
</script>

<Card title="Hello" {open} bind:value onclose={reset} {...extra}>
  {#snippet header(item)}
    <b>{item}</b>
  {/snippet}
  body
</Card>
<Panel bind:this={panel} />
<ui.Badge count={3} />
<Legacy />

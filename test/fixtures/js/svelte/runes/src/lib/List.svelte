<script>
  let { items = [], onselect } = $props();
</script>

<ul>
  {#each items as item}
    <li><button onclick={() => onselect?.(item)}>{item}</button></li>
  {/each}
</ul>

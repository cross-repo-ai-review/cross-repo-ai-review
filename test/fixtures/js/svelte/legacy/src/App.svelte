<script>
  import { DataTable } from 'grid-lib';
  let table;
  function refresh() {
    table.reload();
  }
</script>

<DataTable bind:this={table} columns={cols} on:rowclick={pick} on:load let:row>
  <svelte:fragment slot="cell" let:index>{index}</svelte:fragment>
  <p slot="footer">end</p>
  {#if ready}<span>x</span>{/if}
</DataTable>

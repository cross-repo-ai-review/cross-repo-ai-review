<script>
import { DataTable } from 'grid-lib';

export default {
  components: { 'data-grid': DataTable },
  data: () => ({ rows: [], cols: [] }),
};
</script>

<template>
  <data-grid v-model="rows" :columns.sync="cols" :page-size="20" @row-click="pick" @scroll.native="onScroll">
    <template slot="cell" slot-scope="{ row, index }">{{ row }} {{ index }}</template>
    <p slot="footer">end</p>
  </data-grid>
</template>

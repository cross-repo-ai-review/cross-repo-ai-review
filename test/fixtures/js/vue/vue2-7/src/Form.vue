<script setup>
import { DataTable } from 'grid-lib';
import { ref } from 'vue';

const rows = ref([]);
const table = ref(null);
function reload() {
  table.value.refresh();
}
</script>

<template>
  <DataTable ref="table" v-model="rows" :striped="true" @load="reload" />
</template>

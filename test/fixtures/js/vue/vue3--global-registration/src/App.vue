<script setup>
import { ref } from 'vue';

const choice = ref(null);
const options = ['a', 'b'];
function onSelect(value) {
  choice.value = value;
}
</script>

<template>
  <acme-select v-model="choice" :options="options" searchable @select="onSelect" />
</template>

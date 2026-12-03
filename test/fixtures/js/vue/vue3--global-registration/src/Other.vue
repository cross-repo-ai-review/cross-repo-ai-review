<script setup>
// The file's own component shadows the global one of the same name.
import AcmeSelect from './Local.vue';
</script>

<template>
  <AcmeSelect :options="[]" />
</template>

<script setup lang="ts">
const open = defineModel<boolean>('open', { required: true });
const { title = 'Dialog' } = defineProps<{ title?: string; width: number }>();
function show() {
  open.value = true;
}
function hide() {
  open.value = false;
}
defineExpose({ show, hide });
</script>

<template>
  <div v-if="open" class="modal">
    <header><slot name="header" :title="title" :close-label="'Close'" /></header>
    <slot />
    <button @click="$emit('dismissed')">x</button>
  </div>
</template>

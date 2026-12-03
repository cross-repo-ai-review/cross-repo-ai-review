<script setup>
const props = defineProps({ value: Boolean, label: { type: String, required: true } });
const emit = defineEmits(['input', 'focus']);
function flip() {
  emit('input', !props.value);
}
defineExpose({ flip });
</script>

<template>
  <button @click="flip"><slot name="label" :text="label" />{{ label }}</button>
</template>

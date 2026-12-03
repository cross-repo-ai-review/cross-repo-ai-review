<script setup lang="ts">
interface Props {
  label: string;
  size?: 'sm' | 'lg';
  disabled?: boolean;
}
const props = withDefaults(defineProps<Props>(), { size: 'sm' });
const emit = defineEmits<{
  (e: 'press', event: MouseEvent): void;
  (e: 'hover'): void;
}>();
defineSlots<{ default(props: { pressed: boolean }): unknown; icon?(): unknown }>();
</script>

<template>
  <button :disabled="props.disabled" @click="emit('press', $event)">
    <slot :pressed="false">{{ props.label }}</slot>
    <slot name="icon" />
  </button>
</template>

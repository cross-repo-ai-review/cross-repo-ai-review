<script lang="ts">
import { defineComponent, type PropType } from 'vue';

export default defineComponent({
  props: {
    name: { type: String, required: true },
    value: { type: [String, Number], default: '' },
    rules: { type: Array as PropType<string[]>, default: () => [] },
    hint: String,
  },
  emits: ['change', 'blur'],
  methods: {
    update(v: string) {
      this.$emit('change', v);
    },
  },
});
</script>

<template>
  <label :for="name"><slot name="label" :text="name" /><input :value="value" @input="update" /></label>
</template>

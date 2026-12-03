<script>
export default {
  name: 'Tabs',
  props: {
    value: { type: String, required: true },
    lazy: Boolean,
    direction: { type: String, default: 'top' },
  },
  methods: {
    select(id) {
      this.$emit('input', id);
      this.$emit('change', id, this.direction);
    },
  },
};
</script>

<template>
  <div class="tabs">
    <slot name="tab" :active="value" />
    <slot :lazy="lazy" />
  </div>
</template>

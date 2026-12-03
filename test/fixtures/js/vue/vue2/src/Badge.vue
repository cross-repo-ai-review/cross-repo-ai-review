<script>
import Vue from 'vue';

export default Vue.extend({
  props: ['count', 'tone'],
  mixins: [],
  filters: { cap: (v) => String(v).toUpperCase() },
});
</script>

<template>
  <span class="badge">{{ count | cap }}<slot /></span>
</template>

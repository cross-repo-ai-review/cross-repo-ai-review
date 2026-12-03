import { defineComponent } from 'vue';

export default defineComponent({
  props: ['title', 'collapsed'],
  emits: { toggle: (open: boolean) => typeof open === 'boolean' },
  expose: ['reset'],
});

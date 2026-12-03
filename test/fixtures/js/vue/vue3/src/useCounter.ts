import { ref } from 'vue';

export function useCounter(start = 0) {
  const count = ref(start);
  const increment = () => count.value++;
  return { count, increment };
}

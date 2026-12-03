import { useCartStore } from '@shop/state';
import { storeToRefs } from 'pinia';

export function useTotals() {
  const lines = useCartStore((s) => s.lines);
  const cart = useCartStore();
  const { currency } = storeToRefs(cart);
  cart.clear();
  return { lines, currency, total: useCartStore.getState().total };
}

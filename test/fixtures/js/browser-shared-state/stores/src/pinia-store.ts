import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

export const useWishlistStore = defineStore('wishlist', {
  state: () => ({ skus: [] as string[], owner: '' }),
  getters: { size: (s) => s.skus.length },
  actions: { add(sku: string) { this.skus.push(sku); } },
});

export const useSessionStore = defineStore('session', () => {
  const token = ref('');
  const signedIn = computed(() => token.value !== '');
  function signOut() { token.value = ''; }
  return { token, signedIn, signOut };
});

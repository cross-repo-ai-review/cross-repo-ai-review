import { defineConfig, loadEnv } from 'vite';
import { federation } from '@module-federation/vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [
      federation({
        name: 'storefront',
        exposes: { './Header': './src/Header.js' },
        remotes: { shop: { type: 'module', name: 'shopContainer', entry: env.VITE_SHOP_ENTRY } },
        shared: { react: { singleton: true } },
      }),
    ],
  };
});

import { defineConfig } from '@rsbuild/core';
import { pluginModuleFederation } from '@module-federation/rsbuild-plugin';

export default defineConfig({
  plugins: [
    pluginModuleFederation({
      name: 'catalog',
      exposes: { './Grid': './src/Grid.tsx' },
      remotes: { cart: 'cart@http://localhost:3002/mf-manifest.json' },
      shared: { react: { singleton: true, requiredVersion: '^19.0.0' } },
    }),
  ],
});

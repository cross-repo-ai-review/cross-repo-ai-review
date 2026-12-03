import { defineConfig } from 'vite';
import federation from '@originjs/vite-plugin-federation';

export default defineConfig({
  plugins: [
    federation({
      name: 'legacyPanel',
      filename: 'remoteEntry.js',
      exposes: { './Widget': './src/widget.ts' },
      remotes: { main: 'http://localhost:5000/assets/remoteEntry.js' },
      shared: ['vue'],
    }),
  ],
});

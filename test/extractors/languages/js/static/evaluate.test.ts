import { describe, expect, it } from 'vitest';
import { parseJsFile } from '../../../../../src/extractors/languages/js/parse/parse.js';
import { StaticEvaluator } from '../../../../../src/extractors/languages/js/static/evaluate.js';
import { toJson } from '../../../../../src/extractors/languages/js/static/values.js';

function evaluate(
  code: string,
  options: { file?: string; mode?: string; env?: Record<string, string> } = {},
): unknown {
  const file = options.file ?? 'vite.config.ts';
  const mode = options.mode ?? 'development';
  const env = new Map(Object.entries({ NODE_ENV: mode, ...options.env }));
  const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.';
  return toJson(
    new StaticEvaluator(parseJsFile(file, code).sourceFile, { dir, mode, env }).exported(),
  );
}

const HOST_CONFIG = `
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { federation } from '@module-federation/vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [
      react(),
      federation({
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: { './ui': './src/ui/index.js' },
        remotes: {
          cart: { type: 'module', name: 'cart', entry: env.VITE_CART_ENTRY },
          account: { type: 'module', name: 'account', entry: env.VITE_ACCOUNT_ENTRY },
        },
        shared: { react: { singleton: true } },
        dts: false,
      }),
    ],
    server: { port: 5173, cors: true },
  };
});
`;

describe('StaticEvaluator on real-world config shapes', () => {
  it('evaluates a Vite federation host per mode, with remote entries from .env', () => {
    const config = evaluate(HOST_CONFIG, {
      env: { VITE_CART_ENTRY: 'http://localhost:5176/remoteEntry.js' },
    });
    expect(config).toEqual({
      plugins: [
        { $call: 'react', from: '@vitejs/plugin-react', args: [] },
        {
          $call: 'federation',
          from: '@module-federation/vite',
          args: [
            {
              name: 'host',
              filename: 'remoteEntry.js',
              exposes: { './ui': './src/ui/index.js' },
              remotes: {
                cart: {
                  type: 'module',
                  name: 'cart',
                  entry: 'http://localhost:5176/remoteEntry.js',
                },
                // Not in the repo's .env files, so it may come from the build machine.
                account: {
                  type: 'module',
                  name: 'account',
                  entry: { $opaque: 'VITE_ACCOUNT_ENTRY may be set outside the repo' },
                },
              },
              shared: { react: { singleton: true } },
              dts: false,
            },
          ],
        },
      ],
      server: { port: 5173, cors: true },
    });
  });

  it('evaluates a CommonJS webpack config function with argv.mode and path.resolve', () => {
    const code = `
      const path = require('path');
      const { ModuleFederationPlugin } = require('webpack').container;
      module.exports = (env, argv) => ({
        mode: argv.mode,
        resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
        plugins: [
          new ModuleFederationPlugin({
            name: 'shell',
            remotes: {
              app: argv.mode === 'production'
                ? 'app@https://cdn.example.com/app/remoteEntry.js'
                : 'app@http://localhost:3001/remoteEntry.js',
            },
          }),
        ],
      });`;
    const file = 'apps/shell/webpack.config.js';
    expect(evaluate(code, { file, mode: 'production' })).toEqual({
      mode: 'production',
      resolve: { alias: { '@': { $path: 'apps/shell/src' } } },
      plugins: [
        {
          $call: 'ModuleFederationPlugin',
          from: 'webpack',
          new: true,
          args: [
            { name: 'shell', remotes: { app: 'app@https://cdn.example.com/app/remoteEntry.js' } },
          ],
        },
      ],
    });
    expect(evaluate(code, { file, mode: 'development' })).toMatchObject({
      plugins: [{ args: [{ remotes: { app: 'app@http://localhost:3001/remoteEntry.js' } }] }],
    });
  });

  it('understands fileURLToPath(new URL(…, import.meta.url)) aliases', () => {
    const code = `
      import { fileURLToPath, URL } from 'node:url';
      export default { resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } } };`;
    expect(evaluate(code, { file: 'web/vite.config.mjs' })).toEqual({
      resolve: { alias: { '@': { $path: 'web/src' } } },
    });
  });

  it('follows consts, spreads, templates, helper functions, if branches and ??', () => {
    const code = `
      import { defineConfig } from 'vite';
      const base = { server: { port: 3000 } };
      function entry(host) { return \`\${host}/remoteEntry.js\`; }
      export default defineConfig(({ command }) => {
        if (command === 'build') {
          return { ...base, base: '/app/', remote: entry('https://cdn.example.com') };
        }
        return { ...base, remote: entry(process.env.REMOTE_HOST ?? 'http://localhost:5001'), env: process.env.NODE_ENV };
      });`;
    expect(evaluate(code, { mode: 'production' })).toEqual({
      server: { port: 3000 },
      base: '/app/',
      remote: 'https://cdn.example.com/remoteEntry.js',
    });
    expect(
      evaluate(code, { mode: 'development', env: { REMOTE_HOST: 'http://10.0.0.5:5001' } }),
    ).toEqual({
      server: { port: 3000 },
      remote: 'http://10.0.0.5:5001/remoteEntry.js',
      env: 'development',
    });
  });

  it('reads destructured loadEnv results and computed keys', () => {
    const code = `
      import { loadEnv } from 'vite';
      export default ({ mode }) => {
        const { VITE_API } = loadEnv(mode, process.cwd());
        const key = 'proxy';
        return { [key]: { '/api': VITE_API } };
      };`;
    expect(evaluate(code, { env: { VITE_API: 'http://localhost:8080', SECRET: 'x' } })).toEqual({
      proxy: { '/api': 'http://localhost:8080' },
    });
  });
});

describe('StaticEvaluator never guesses', () => {
  it('marks runtime-only values as opaque instead of failing', () => {
    const code = `
      import shared from './shared.config.js';
      export default {
        root: shared,
        port: Number(process.env.PORT),
        plugins: [...helpers.map((x) => x)],
        build: { outDir: process.env.CI ? 'ci-dist' : 'dist' },
        onWarn(msg) { console.log(msg); },
        abs: require('path').resolve('/etc', 'x'),
      };`;
    expect(evaluate(code)).toEqual({
      root: { $opaque: 'imported from ./shared.config.js' },
      port: { $call: 'Number', args: [{ $opaque: "PORT is not set in the repo's .env files" }] },
      plugins: [{ $opaque: 'spread of a runtime value' }],
      build: { outDir: { $opaque: 'branch depends on a runtime value' } },
      onWarn: { $opaque: 'function' },
      abs: { $call: "require('path').resolve", args: ['/etc', 'x'] },
    });
  });

  it('refuses paths that leave the repo or point at the build machine', () => {
    const code = `
      import path from 'node:path';
      export default { a: path.resolve(__dirname, '../../outside'), b: path.join('/usr', 'lib') };`;
    expect(evaluate(code, { file: 'web/vite.config.ts' })).toEqual({
      a: { $opaque: 'path outside the repo' },
      b: { $opaque: 'absolute path outside the repo' },
    });
  });

  it('survives circular references and files without an export', () => {
    expect(evaluate('const a = b; const b = a; export default { a };')).toEqual({
      a: { $opaque: 'circular reference' },
    });
    expect(evaluate('const config = {};')).toEqual({ $opaque: 'no default export' });
  });

  it('stops on configs too deep to evaluate', () => {
    const deep = `export default ${'['.repeat(200)}1${']'.repeat(200)};`;
    expect(JSON.stringify(evaluate(deep))).toContain('config is too complex to evaluate');
  });
});

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bundlerAliases,
  mergeAliases,
} from '../../../../../src/extractors/languages/js/config/aliases.js';
import { evaluateBundlerConfigs } from '../../../../../src/extractors/languages/js/config/bundler-config.js';
import { ManifestReader } from '../../../../../src/extractors/contracts/manifest-reader.js';
import { createRepoFiles } from '../../../../../src/extractors/core/repo-files.js';
import { loadEnvFiles } from '../../../../../src/extractors/languages/js/static/env.js';
import { getPath, toJson } from '../../../../../src/extractors/languages/js/static/values.js';
import { ImportResolver } from '../../../../../src/extractors/languages/js/parse/resolve.js';
import { JsSources } from '../../../../../src/extractors/languages/js/parse/sources.js';

let dir: string | undefined;
afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function repo(files: Record<string, string>) {
  dir = await mkdtemp(path.join(tmpdir(), 'crr-config-'));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.join(dir, path.dirname(name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  const fileSet = new Set(Object.keys(files));
  const repoFiles = createRepoFiles(dir, fileSet);
  return {
    sources: new JsSources(repoFiles),
    reader: new ManifestReader(repoFiles),
    files: fileSet,
  };
}

describe('loadEnvFiles', () => {
  it('applies Vite’s file order and expands references', async () => {
    const { reader, files } = await repo({
      'web/.env': 'HOST=localhost\nENTRY=http://${HOST}:5176/remoteEntry.js\nMODE_ONLY=base',
      'web/.env.local': 'HOST=127.0.0.1',
      'web/.env.production': 'ENTRY=https://cdn.example.com/remoteEntry.js',
      'web/.env.production.local': 'MODE_ONLY=prod-local',
    });
    const dev = await loadEnvFiles('web', 'development', files, reader);
    expect(dev.get('ENTRY')).toBe('http://127.0.0.1:5176/remoteEntry.js');
    expect(dev.get('NODE_ENV')).toBe('development');
    const prod = await loadEnvFiles('web', 'production', files, reader);
    expect(prod.get('ENTRY')).toBe('https://cdn.example.com/remoteEntry.js');
    expect(prod.get('MODE_ONLY')).toBe('prod-local');
  });
});

describe('evaluateBundlerConfigs', () => {
  it('evaluates every bundler config once per mode, with that mode’s .env', async () => {
    const { sources, reader } = await repo({
      'vite.config.js': `
        import { defineConfig, loadEnv } from 'vite';
        export default defineConfig(({ mode }) => ({ remote: loadEnv(mode, process.cwd(), '').VITE_CART }));`,
      '.env.development': 'VITE_CART=http://localhost:5176/remoteEntry.js',
      '.env.production': 'VITE_CART=https://cart.example.com/remoteEntry.js',
      'src/main.js': 'export {};',
    });
    const configs = await evaluateBundlerConfigs(sources, reader);
    expect(
      configs.map((c) => [c.file, c.tool, c.mode, toJson(getPath(c.value, 'remote') ?? c.value)]),
    ).toEqual([
      ['vite.config.js', 'vite', 'development', 'http://localhost:5176/remoteEntry.js'],
      ['vite.config.js', 'vite', 'production', 'https://cart.example.com/remoteEntry.js'],
    ]);
  });
});

describe('bundlerAliases', () => {
  it('turns object, array and exact aliases into resolver aliases, skipping package rewrites', async () => {
    const { sources, reader, files } = await repo({
      'apps/web/vite.config.ts': `
        import path from 'node:path';
        export default {
          resolve: {
            alias: [
              { find: '@', replacement: path.resolve(__dirname, 'src') },
              { find: 'vue', replacement: 'vue/dist/vue.esm-bundler.js' },
              { find: /^~/, replacement: '' },
            ],
          },
        };`,
      'apps/shell/webpack.config.js': `
        module.exports = { resolve: { alias: { config$: './config/index.js', lib: '/lib' } } };`,
      'apps/web/src/components/Button.tsx': '',
      'apps/shell/config/index.js': '',
      'apps/shell/lib/date.js': '',
    });
    const aliases = bundlerAliases(await evaluateBundlerConfigs(sources, reader));
    expect(aliases.get('apps/web')).toEqual([
      { pattern: '@', targets: ['apps/web/src'] },
      { pattern: '@/*', targets: ['apps/web/src/*'] },
    ]);
    expect(aliases.get('apps/shell')).toEqual([
      { pattern: 'config', targets: ['apps/shell/config/index.js'] },
      { pattern: 'lib', targets: ['apps/shell/lib'] },
      { pattern: 'lib/*', targets: ['apps/shell/lib/*'] },
    ]);

    const resolver = new ImportResolver(files, mergeAliases(aliases, new Map()));
    expect(resolver.resolve('@/components/Button', 'apps/web/src/main.ts')).toEqual({
      kind: 'file',
      file: 'apps/web/src/components/Button.tsx',
    });
    expect(resolver.resolve('lib/date', 'apps/shell/src/app.js')).toEqual({
      kind: 'file',
      file: 'apps/shell/lib/date.js',
    });
    expect(resolver.resolve('vue', 'apps/web/src/main.ts')).toEqual({
      kind: 'package',
      name: 'vue',
    });
  });

  it('merges alias maps per directory, earlier maps first', () => {
    const merged = mergeAliases(
      new Map([['.', [{ pattern: '@/*', targets: ['src/*'] }]]]),
      new Map([
        ['.', [{ pattern: '~/*', targets: ['lib/*'] }]],
        ['pkg', [{ pattern: 'x', targets: ['pkg/x'] }]],
      ]),
    );
    expect(merged.get('.')?.map((a) => a.pattern)).toEqual(['@/*', '~/*']);
    expect(merged.get('pkg')).toHaveLength(1);
  });
});

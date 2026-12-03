import { describe, expect, it } from 'vitest';
import {
  ImportResolver,
  isPackageName,
} from '../../../../../src/extractors/languages/js/parse/resolve.js';
import type { AliasesByDir } from '../../../../../src/extractors/languages/js/parse/tsconfig.js';

const FILES = new Set([
  'src/App.tsx',
  'src/util.ts',
  'src/ui/index.js',
  'src/ui/Button.jsx',
  'src/components/Card.vue',
  'src/data.json',
  'apps/admin/src/main.ts',
  'apps/admin/src/lib/api.ts',
]);

describe('ImportResolver', () => {
  const resolver = new ImportResolver(FILES);

  it('resolves relative imports with and without extensions, and folder index files', () => {
    expect(resolver.resolve('./util', 'src/App.tsx')).toEqual({
      kind: 'file',
      file: 'src/util.ts',
    });
    expect(resolver.resolve('./ui', 'src/App.tsx')).toEqual({
      kind: 'file',
      file: 'src/ui/index.js',
    });
    expect(resolver.resolve('./Button.jsx', 'src/ui/index.js')).toEqual({
      kind: 'file',
      file: 'src/ui/Button.jsx',
    });
    expect(resolver.resolve('../data.json', 'src/ui/index.js')).toEqual({
      kind: 'file',
      file: 'src/data.json',
    });
    expect(resolver.resolve('./components/Card.vue', 'src/App.tsx')).toEqual({
      kind: 'file',
      file: 'src/components/Card.vue',
    });
  });

  it('maps an ESM `.js` import to the TypeScript source file', () => {
    expect(resolver.resolve('./util.js', 'src/App.tsx')).toEqual({
      kind: 'file',
      file: 'src/util.ts',
    });
  });

  it('treats a leading slash as the repo root and strips bundler query suffixes', () => {
    expect(resolver.resolve('/src/util', 'apps/admin/src/main.ts')).toEqual({
      kind: 'file',
      file: 'src/util.ts',
    });
    expect(resolver.resolve('./data.json?raw', 'src/App.tsx')).toEqual({
      kind: 'file',
      file: 'src/data.json',
    });
  });

  it('reports missing files and imports that leave the repo', () => {
    expect(resolver.resolve('./nope', 'src/App.tsx')).toEqual({
      kind: 'unresolved',
      specifier: './nope',
      reason: 'missing-file',
    });
    expect(resolver.resolve('../../etc/passwd', 'src/App.tsx')).toMatchObject({
      reason: 'outside-repo',
    });
  });

  it('recognises Node built-ins', () => {
    expect(resolver.resolve('fs', 'src/util.ts')).toEqual({ kind: 'builtin', name: 'fs' });
    expect(resolver.resolve('node:path', 'src/util.ts')).toEqual({ kind: 'builtin', name: 'path' });
  });

  it('splits package names and subpaths, including scopes and federation remotes', () => {
    expect(resolver.resolve('react', 'src/App.tsx')).toEqual({ kind: 'package', name: 'react' });
    expect(resolver.resolve('@acme/ui/button/index', 'src/App.tsx')).toEqual({
      kind: 'package',
      name: '@acme/ui',
      subpath: 'button/index',
    });
    expect(resolver.resolve('host/ui', 'src/App.tsx')).toEqual({
      kind: 'package',
      name: 'host',
      subpath: 'ui',
    });
  });
});

describe('ImportResolver with aliases', () => {
  const aliases: AliasesByDir = new Map([
    [
      '.',
      [
        { pattern: '@/*', targets: ['src/*'] },
        { pattern: '@/components/*', targets: ['src/ui/*'] },
        { pattern: '~util', targets: ['src/util.ts'] },
      ],
    ],
    ['apps/admin', [{ pattern: '@/*', targets: ['apps/admin/src/*'] }]],
  ]);
  const resolver = new ImportResolver(FILES, aliases);

  it('uses the most specific pattern first', () => {
    expect(resolver.resolve('@/components/Button', 'src/App.tsx')).toEqual({
      kind: 'file',
      file: 'src/ui/Button.jsx',
    });
    expect(resolver.resolve('@/util', 'src/App.tsx')).toEqual({
      kind: 'file',
      file: 'src/util.ts',
    });
    expect(resolver.resolve('~util', 'src/App.tsx')).toEqual({ kind: 'file', file: 'src/util.ts' });
  });

  it('uses the nearest config’s aliases in a monorepo', () => {
    expect(resolver.resolve('@/lib/api', 'apps/admin/src/main.ts')).toEqual({
      kind: 'file',
      file: 'apps/admin/src/lib/api.ts',
    });
  });

  it('falls back to a package when no alias target exists', () => {
    expect(resolver.resolve('@/missing', 'src/App.tsx')).toEqual({
      kind: 'package',
      name: '@/missing',
    });
  });
});

describe('isPackageName', () => {
  it.each(['react', '@acme/ui', 'lodash.debounce', 'left_pad', 'JSONStream', '@a/b-c', 'vue-demi'])(
    'accepts %s',
    (name) => {
      expect(isPackageName(name)).toBe(true);
    },
  );

  it.each([
    '~',
    '@/util',
    '#components',
    '@',
    '@acme',
    '',
    '$lib',
    '~~/x',
    '-x',
    '.x',
    '_x',
    'a b',
  ])('rejects %j', (name) => {
    expect(isPackageName(name)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { defaultRegistry } from '../../../../../src/extractors/core/packs.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = defaultRegistry();
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['js-modules']),
    registry,
  });
  const result = await runExtractors({ repoId: 'repo', repo, profile, registry });
  return {
    ...result,
    exposed: result.exposes.map((e) => `${e.kind} ${e.name} ${e.confidence}`),
    consumed: result.consumes.map(
      (c) =>
        `${c.kind} ${c.reference.specifier}::${c.reference.name} ${c.usages.map((u) => u.location.line).join(',')}`,
    ),
  };
}

describe('js-modules entry points', () => {
  it('follows export conditions, skips wildcard and excluded subpaths, and falls back to index', async () => {
    const result = await scan({
      'package.json': JSON.stringify({
        name: 'lib',
        exports: {
          '.': { types: './src/index.ts', default: './dist/index.js' },
          './a': './src/a.js',
          './b': null,
          './c/*': './src/c/*.js',
        },
      }),
      'src/index.ts': 'export const root = 1;',
      'src/a.js': 'export function a() {}',
      'src/b.js': 'export const hidden = 1;',
    });
    expect(result.exposed).toEqual(['function ./a#a high', 'value root high']);

    const fallback = await scan({
      'package.json': '{ "name": "app" }',
      'src/index.js': 'export const x = 1;',
    });
    expect(fallback.exposed).toEqual(['value x high']);
  });

  it('exposes nothing for a package without a name or manifest', async () => {
    expect((await scan({ 'src/index.js': 'export const x = 1;' })).exposes).toEqual([]);
    expect(
      (await scan({ 'package.json': '{}', 'index.js': 'export const x = 1;' })).exposes,
    ).toEqual([]);
  });

  it('survives re-export cycles and reports re-exports it cannot resolve', async () => {
    const result = await scan({
      'package.json': '{ "name": "cyc", "main": "a.js" }',
      'a.js':
        "export * from './b.js';\nexport const fromA = 1;\nexport { gone } from './missing.js';",
      'b.js': "export * from './a.js';\nexport const fromB = 2;",
    });
    expect(result.exposed).toEqual(['value fromA high', 'value fromB high', 'value gone possible']);
    expect(result.problems.map((p) => p.message)).toEqual([
      'Re-export from ./missing.js could not be resolved (missing-file)',
    ]);
  });
});

describe('js-modules usages', () => {
  it('does not count names shadowed by catch, loop, block and function declarations', async () => {
    const result = await scan({
      'package.json': '{ "name": "app", "dependencies": { "lib": "1.0.0" } }',
      'src/app.js': [
        "import { x } from 'lib';",
        'try { run(); } catch (x) { x.message; }',
        'for (const x of list) { x.y; }',
        '{ const x = 2; x; }',
        'function inner() { function x() {} return x; }',
        'x();',
      ].join('\n'),
    });
    expect(result.consumed).toEqual(['function lib::x 1,6']);
  });

  it('marks the import statement apart from the references to the name', async () => {
    const result = await scan({
      'package.json': '{ "name": "app", "dependencies": { "lib": "1.0.0" } }',
      'src/app.js': "import { format } from 'lib';\nformat(1);\nimport { x } from 'lib'; x();",
    });
    const usages = (name: string) =>
      result.consumes
        .find((c) => c.reference.name === name)
        ?.usages.map((u) => [u.location.line, u.details ?? {}]);
    expect(usages('format')).toEqual([
      [1, { importStatement: true }],
      [2, {}],
    ]);
    // A line that both imports and references the name is a use.
    expect(usages('x')).toEqual([[3, {}]]);
  });

  it('records a namespace used as a whole, and members when they are read', async () => {
    const result = await scan({
      'package.json': '{ "name": "app" }',
      'src/a.js': "import * as ns from 'lib';\nconsole.log(ns);\nns.run();",
    });
    expect(result.consumed).toEqual(['function lib::run 3', 'value lib::* 1,2']);
  });

  it('ignores imports of the package itself and of Node built-ins', async () => {
    const result = await scan({
      'package.json': '{ "name": "self" }',
      'src/a.js':
        "import { y } from 'self';\nimport fs from 'node:fs';\nimport path from 'path';\ny(fs, path);",
    });
    expect(result.consumes).toEqual([]);
  });

  it('reads members destructured from an awaited dynamic import', async () => {
    const result = await scan({
      'package.json': '{ "name": "app" }',
      'src/a.js':
        "export async function load() {\n  const { Page } = await import('remote/Page');\n  return Page;\n}",
    });
    expect(result.consumed).toEqual(['value remote/Page::Page 2,3']);
  });

  it('counts uses of a require made inside a function, which declares its own binding', async () => {
    const result = await scan({
      'package.json': '{ "name": "app" }',
      'src/a.js':
        "function send() {\n  const { publish } = require('bus');\n  return publish('x');\n}",
    });
    expect(result.consumed).toEqual(['function bus::publish 2,3']);
  });

  it('records one problem for a file with many syntax errors: the first, and how many more', async () => {
    // A test baseline named .js that is not JavaScript has thousands (the monorepo load check).
    const result = await scan({
      'package.json': '{ "name": "app" }',
      'baseline.js': 'Output::\n>> 1 2 3 @@@\n=== broken === ;;; )))\n',
      'src/a.js': 'export const ok = 1;',
    });
    const mine = result.problems.filter((p) => p.path === 'baseline.js');
    expect(mine).toHaveLength(1);
    expect(mine[0]?.message).toMatch(/^Syntax error at 1:\d+: .+ \(and \d+ more in this file\)$/);
  });

  it('passes syntax errors through as problems and keeps what it can read', async () => {
    const result = await scan({
      'package.json': '{ "name": "app" }',
      'src/a.js': "import { ok } from 'lib';\nok(;",
    });
    expect(result.runs[0]?.status).toBe('ok');
    expect(result.problems[0]?.message).toMatch(/^Syntax error at 2:/);
    expect(result.consumed).toEqual(['function lib::ok 1,2']);
  });
});

describe('js-modules in component files', () => {
  const manifest = JSON.stringify({ name: 'app', dependencies: { vue: '3.5.0', svelte: '5.0.0' } });

  it('reads imports and uses in the script blocks of a Vue component, with file lines', async () => {
    const result = await scan({
      'package.json': manifest,
      'Cart.vue': [
        '<template><p>{{ total }}</p></template>',
        '',
        '<script>',
        "import { formatPrice } from 'lib';",
        'export default { methods: { show() { return formatPrice(1); } } };',
        '</script>',
        '<script setup lang="ts">',
        "import { Money, type Currency } from 'lib/money';",
        'const m = new Money();',
        '</script>',
      ].join('\n'),
    });
    expect(result.consumed).toEqual([
      'class lib/money::Money 8,9',
      'function lib::formatPrice 4,5',
      'type lib/money::Currency 8',
    ]);
    expect(
      result.consumes.find((c) => c.reference.name === 'formatPrice')?.usages[0]?.snippet,
    ).toBe("import { formatPrice } from 'lib';");
  });

  it('reads the instance and module scripts of a Svelte component', async () => {
    const result = await scan({
      'package.json': manifest,
      'Cart.svelte': [
        '<script module>',
        "  import { cache } from 'lib/cache';",
        '</script>',
        '<script>',
        "  import { formatPrice } from 'lib';",
        '  const p = formatPrice(2);',
        '</script>',
        '<p>{p}</p>',
      ].join('\n'),
    });
    expect(result.consumed).toEqual(['function lib::formatPrice 5,6', 'value lib/cache::cache 2']);
    expect(
      result.consumes.find((c) => c.reference.name === 'formatPrice')?.usages.map((u) => u.snippet),
    ).toEqual(["import { formatPrice } from 'lib';", 'const p = formatPrice(2);']);
  });

  it('reads nothing from a component without scripts, from a script src, or from the template', async () => {
    const result = await scan({
      'package.json': manifest,
      'A.vue': '<template><p /></template>',
      'B.vue': '<script src="./b.ts"></script>',
      'C.svelte': '<p>{formatPrice(1)}</p>',
    });
    expect(result.consumed).toEqual([]);
  });

  it('keeps going when a component cannot be read, and reports its error once', async () => {
    const repo = memoryRepo(
      new Map(
        Object.entries({
          'package.json': manifest,
          'Bad.vue': '<script>const = ;</script>',
          'Good.vue': "<script>import { a } from 'lib';\nexport default {};</script>",
        }),
      ),
    );
    const registry = defaultRegistry();
    const { profile } = await detectRepoStack(repo, {
      availableExtractors: registry.availableExtractors(),
      registry,
    });
    const result = await runExtractors({ repoId: 'repo', repo, profile, registry });
    expect(result.consumes.map((c) => c.reference.name)).toContain('a');
    const errors = result.problems.filter((p) => p.path === 'Bad.vue');
    expect(errors).toHaveLength(1);
    expect(result.runs.every((r) => r.status === 'ok')).toBe(true);
  });

  it('does not report components of the same package as external', async () => {
    const result = await scan({
      'package.json': JSON.stringify({ name: 'app', dependencies: { vue: '3.5.0' } }),
      'A.vue':
        "<script setup>\nimport { x } from 'app/util';\nimport { y } from './local.js';\n</script>",
      'local.js': 'export const y = 1;',
    });
    expect(result.consumed).toEqual([]);
  });

  it('does not read build-tool aliases as packages', async () => {
    const result = await scan({
      'package.json': manifest,
      'A.vue':
        "<script setup>\nimport { useImage } from '#build/image';\nimport { x } from '~/util';\nimport { y } from '@/y';\nimport { z } from 'lib';\n</script>",
    });
    expect(result.consumed).toEqual(['value lib::z 5']);
  });
});

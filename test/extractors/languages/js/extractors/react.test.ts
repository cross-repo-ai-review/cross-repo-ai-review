import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['react']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

const component = 'export function Box({ size }) {\n  return <div>{size}</div>;\n}\n';

describe('react dialects', () => {
  it('chooses the dialect per file: React 19 APIs win over a React 18 version', async () => {
    const result = await scan({
      'package.json': '{ "name": "ui", "main": "index.js", "dependencies": { "react": "18.3.1" } }',
      'index.js': "export { Box } from './box.js';\nexport { Theme } from './theme.js';",
      'box.js': component,
      'theme.js':
        "import { use } from 'react';\nexport function Theme({ ctx }) {\n  return <b>{use(ctx)}</b>;\n}\n",
    });
    expect(result.exposes.map((e) => [e.name, e.dialect, e.confidence])).toEqual([
      ['Box', 'hooks', 'high'],
      ['Theme', 'react19', 'high'],
    ]);
  });

  it('reads an unknown future major as possible and reports it for coverage', async () => {
    const result = await scan({
      'package.json': '{ "name": "ui", "main": "box.js", "dependencies": { "react": "20.0.0" } }',
      'box.js': component,
    });
    expect(result.exposes[0]).toMatchObject({ dialect: 'react19', confidence: 'possible' });
    expect(result.problems).toEqual([{ path: '.', message: 'react 20: untested version' }]);
  });

  it('reads Preact with the hooks dialect, as possible', async () => {
    const result = await scan({
      'package.json': '{ "name": "ui", "main": "box.js", "dependencies": { "preact": "10.24.0" } }',
      'box.js': component,
    });
    expect(result.exposes[0]).toMatchObject({ dialect: 'hooks', confidence: 'possible' });
  });
});

describe('react contracts', () => {
  it('exposes components of a Module Federation expose read from vite.config and .env', async () => {
    const result = await scan({
      'package.json':
        '{ "name": "host", "private": true, "dependencies": { "react": "18.3.1" }, "devDependencies": { "@module-federation/vite": "1.23.3" } }',
      '.env.production': 'VITE_EXPOSE=./src/ui/index.js',
      'vite.config.js': [
        "import { defineConfig, loadEnv } from 'vite';",
        "import { federation } from '@module-federation/vite';",
        'export default defineConfig(({ mode }) => {',
        "  const env = loadEnv(mode, process.cwd(), '');",
        "  return { plugins: [federation({ name: 'host', exposes: { './ui': env.VITE_EXPOSE ?? './src/ui/index.js' } })] };",
        '});',
      ].join('\n'),
      'src/ui/index.js': "export { Button } from './Button.jsx';",
      'src/ui/Button.jsx':
        'export function Button({ loading = false, children }) {\n  return <button disabled={loading}>{children}</button>;\n}\n',
    });
    expect(result.exposes.map((e) => [e.contractId, e.exposedVia])).toEqual([
      ['repo:component:./ui#Button', 'module-federation:host'],
    ]);
    expect(result.exposes[0]?.signature).toEqual({
      component: 'function',
      props: [{ name: 'children' }, { name: 'loading', default: 'false', required: false }],
    });
  });

  it('reads hook result fields accessed through a variable', async () => {
    const result = await scan({
      'package.json': '{ "name": "app", "dependencies": { "react": "18.3.1" } }',
      'src/App.jsx':
        "import { useCart } from 'host/ui';\nexport function App() {\n  const cart = useCart();\n  return <p>{cart.count}{cart.total}</p>;\n}\n",
    });
    expect(result.consumes.map((c) => [c.reference.name, c.usages.map((u) => u.details)])).toEqual([
      ['useCart', [{ fieldsRead: ['count', 'total'] }]],
    ]);
  });

  describe('the items of a list a hook returns', () => {
    const store = (set: string) =>
      [
        "import { useSyncExternalStore } from 'react';",
        'const store = createStore([]);',
        'export const cart = {',
        `  add(p) { store.set(${set}); },`,
        '  clear() { store.set([]); },',
        '};',
        'export function useCart() {',
        '  const items = useSyncExternalStore(store.subscribe, store.get);',
        '  const count = items.length;',
        '  return { items, count, ...cart };',
        '}',
      ].join('\n');
    const provider = (file: string) => ({
      'package.json':
        '{ "name": "host", "dependencies": { "react": "18.3.1" }, "devDependencies": { "@module-federation/vite": "1.23.3" } }',
      'vite.config.js':
        "import { federation } from '@module-federation/vite';\nexport default { plugins: [federation({ name: 'host', exposes: { './ui': './src/ui.js' } })] };\n",
      'src/ui.js': file,
    });

    it('records the fields of the objects a store is given, and skips partial updates', async () => {
      const result = await scan(
        provider(
          store('(items) => [...items, { id: p.id, title: p.title }, { ...items[0], seen: true }]'),
        ),
      );
      expect(result.exposes.find((e) => e.name.endsWith('useCart'))?.signature).toMatchObject({
        returns: { elementFields: { items: ['id', 'title'] } },
      });
    });

    it('records nothing when the store is never given a list of plain objects', async () => {
      const result = await scan(provider(store('(items) => items.filter((i) => i.id !== p.id)')));
      const returns = (
        result.exposes.find((e) => e.name.endsWith('useCart'))?.signature as {
          returns: Record<string, unknown>;
        }
      ).returns;
      expect(returns).not.toHaveProperty('elementFields');
    });

    const reads = async (body: string) => {
      const result = await scan({
        'package.json': '{ "name": "app", "dependencies": { "react": "18.3.1" } }',
        'src/App.jsx': `import { useCart } from 'host/ui';\nexport function App() {\n${body}\n}\n`,
      });
      return result.consumes[0]?.usages.map(
        (u) => (u.details as { elementReads?: unknown }).elementReads,
      );
    };

    it('records the lines where each field of each item is read', async () => {
      expect(
        await reads(
          [
            '  const { items } = useCart();',
            '  const a = items.map((item) => item.title);',
            '  for (const row of items) console.log(row.title, row.price);',
            '  items.forEach(({ price }) => price);',
            '  return null;',
          ].join('\n'),
        ),
      ).toEqual([{ items: { price: [5, 6], title: [4, 5] } }]);
    });

    it('reads through the result variable and the second parameter of reduce', async () => {
      expect(
        await reads(
          [
            '  const cart = useCart();',
            '  const n = cart.items.reduce((sum, i) => sum + i.qty, 0);',
            '  return null;',
          ].join('\n'),
        ),
      ).toEqual([{ items: { qty: [4] } }]);
    });

    it('records no reads for an item handed to another function', async () => {
      expect(
        await reads(
          ['  const { items } = useCart();', '  items.map(render);', '  return null;'].join('\n'),
        ),
      ).toEqual([undefined]);
    });
  });

  it('ignores lower-case functions and components it cannot see rendering', async () => {
    const result = await scan({
      'package.json': '{ "name": "ui", "main": "index.js", "dependencies": { "react": "18.3.1" } }',
      'index.js':
        'export function helper() { return 1; }\nexport function Config() { return { a: 1 }; }\n',
    });
    expect(result.exposes).toEqual([]);
  });

  it('does not read build-tool aliases as packages', async () => {
    const result = await scan({
      'package.json': '{ "name": "app", "private": true, "dependencies": { "react": "18.3.1" } }',
      'App.jsx':
        "import { Logo } from '~/components/Logo';\nimport { Nav } from '@/components/Nav';\nimport { Card } from 'cards';\nexport const App = () => <><Logo /><Nav /><Card /></>;\n",
    });
    expect(result.consumes.map((c) => c.reference.specifier)).toEqual(['cards']);
  });
});

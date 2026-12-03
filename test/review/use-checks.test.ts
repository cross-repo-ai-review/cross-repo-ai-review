import { describe, expect, it } from 'vitest';
import type { RepoScan } from '../../src/brain/provider-index.js';
import { memoryRepo } from '../../src/extractors/core/memory-repo.js';
import { defaultRegistry } from '../../src/extractors/core/packs.js';
import { runExtractors } from '../../src/extractors/core/pipeline.js';
import { detectRepoStack } from '../../src/extractors/detect/detect.js';
import { checkChangedUses, useMismatchFinding } from '../../src/review/use-checks.js';
import { mfeHost, mfeRemote } from '../helpers/scan.js';

async function scan(repoId: string, files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = defaultRegistry();
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: registry.availableExtractors(),
    registry,
  });
  return { repoId, ...(await runExtractors({ repoId, repo, profile, registry })) };
}
type Scan = Awaited<ReturnType<typeof scan>>;

const check = (base: Scan, head: Scan, providers: RepoScan[]) =>
  checkChangedUses({
    repoId: head.repoId,
    baseConsumes: base.consumes,
    headConsumes: head.consumes,
    headExposes: head.exposes,
    providers: () => Promise.resolve(providers),
  });

describe('the uses a PR adds or changes, checked against what their provider offers', () => {
  // `host` exposes Button({ label, size }) where `label` is required and `size` has a default.
  const host = () =>
    scan('host', {
      ...mfeHost(['Button']),
      'src/ui.jsx': `export function Button({ label, size = 'm' }) { return <button className={size}>{label}</button>; }\n`,
    });
  const cart = mfeRemote('cart', ['Button']);
  const withApp = (jsx: string) => ({
    ...cart,
    'src/App.jsx': `import { Button } from 'host/ui';\nexport function App(props) { return <>${jsx}</>; }\n`,
  });

  it('breaks a use that passes a prop the component does not take, with a reason from the user side', async () => {
    const provider = await host();
    const out = await check(
      await scan('cart', withApp('<Button label="x" />')),
      await scan('cart', withApp('<Button label="x" tone="dark" />')),
      [provider],
    );
    expect(out.mismatches).toEqual([
      expect.objectContaining({
        providerRepo: 'host',
        path: 'src/App.jsx',
        line: 2,
        verdict: 'breaks-now',
        reason: 'passes prop `tone`, which `./ui#Button` does not take',
      }),
    ]);
    expect(out.counts).toEqual({ changed: 1, linked: 1, mismatched: 1 });
    const [first] = out.mismatches;
    if (first === undefined) throw new Error('no mismatch');
    const finding = useMismatchFinding(first, 'cart');
    expect(finding).toMatchObject({
      category: 'missing_use',
      severity: 'high',
      title: 'Passes prop `tone`, which `./ui#Button` does not take',
      provider: { repo: 'cart', path: 'src/App.jsx', line: 2, side: 'head' },
    });
  });

  it('breaks a use that leaves out a required prop, and puts one that spreads props at risk', async () => {
    const provider = await host();
    const base = await scan('cart', withApp('<Button label="x" />'));
    const missing = await check(base, await scan('cart', withApp('<Button size="s" />')), [
      provider,
    ]);
    expect(missing.mismatches.map((m) => [m.verdict, m.reason])).toEqual([
      ['breaks-now', 'does not pass prop `label`, which `./ui#Button` requires'],
    ]);
    const spread = await check(base, await scan('cart', withApp('<Button {...props} />')), [
      provider,
    ]);
    expect(spread.mismatches.map((m) => m.verdict)).toEqual(['at-risk']);
  });

  it('says nothing about a use the PR does not change, or only moves', async () => {
    const provider = await host();
    const base = await scan('cart', withApp('<Button label="x" />'));
    const same = await check(base, await scan('cart', withApp('<Button label="x" />')), [provider]);
    expect(same).toEqual({ mismatches: [], counts: { changed: 0, linked: 0, mismatched: 0 } });
    const moved = await scan('cart', {
      ...withApp('<Button label="x" />'),
      'src/App.jsx': `// moved down\nimport { Button } from 'host/ui';\nexport function App(props) { return <><Button label="x" /></>; }\n`,
    });
    expect((await check(base, moved, [provider])).mismatches).toEqual([]);
  });

  describe('HTTP', () => {
    const orders = () =>
      scan('orders', {
        'package.json': JSON.stringify({ name: 'orders', dependencies: { express: '4.21.2' } }),
        'src/index.ts': [
          "import express from 'express';",
          'const app = express();',
          "app.get('/orders/:id', (req, res) => { res.json({ id: 1, total: 5 }); });",
          "app.post('/orders', (req, res) => { res.status(201).json({ id: 1 }); });",
          'app.listen(3000);',
          '',
        ].join('\n'),
      });
    const web = (code: string) =>
      scan('web', {
        'package.json': JSON.stringify({ name: 'web', dependencies: { react: '18.3.1' } }),
        'src/api.ts': code,
      });

    it('puts at risk a read of a response field the endpoint is not seen sending', async () => {
      const provider = await orders();
      const read = (field: string) =>
        web(
          `export async function load(id: string) { const r = await fetch(\`/orders/\${id}\`); const o = await r.json(); return o.${field}; }\n`,
        );
      const out = await check(await read('total'), await read('amount'), [provider]);
      expect(out.mismatches.map((m) => [m.verdict, m.reason])).toEqual([
        [
          'at-risk',
          'reads `amount` from the response of `GET /orders/{id}`, which does not send it',
        ],
      ]);
    });

    it('breaks a call that does not send a field the endpoint requires', async () => {
      const provider = await orders();
      // The endpoint's signature as a validator would declare it.
      const route = provider.exposes.find((e) => e.name === 'POST /orders');
      if (route === undefined) throw new Error('no route');
      route.signature = {
        ...(route.signature as object),
        requestFields: ['sku', 'qty'],
        requiredRequestFields: ['sku'],
      };
      const send = (body: string) =>
        web(
          `export const create = () => fetch('/orders', { method: 'POST', body: JSON.stringify(${body}) });\n`,
        );
      const out = await check(await send('{ sku: 1, qty: 2 }'), await send('{ qty: 2 }'), [
        provider,
      ]);
      expect(out.mismatches.map((m) => [m.verdict, m.reason])).toEqual([
        ['breaks-now', 'does not send `sku`, which `POST /orders` requires'],
      ]);
    });

    it('does not take a read that only moved to another line for a changed use', async () => {
      const provider = await orders();
      const read = (pad: string) =>
        web(
          `${pad}export async function load(id: string) { const r = await fetch(\`/orders/\${id}\`); const o = await r.json(); return o.nope; }\n`,
        );
      const out = await check(await read(''), await read('// moved\n// down\n'), [provider]);
      expect(out).toEqual({ mismatches: [], counts: { changed: 0, linked: 0, mismatched: 0 } });
    });

    it('does not judge reads against an endpoint that lists no response fields', async () => {
      const provider = await orders();
      for (const e of provider.exposes)
        if (e.kind === 'http-endpoint')
          e.signature = { ...(e.signature as object), responseFields: [] };
      const read = (field: string) =>
        web(
          `export async function load(id: string) { const r = await fetch(\`/orders/\${id}\`); const o = await r.json(); return o.${field}; }\n`,
        );
      const out = await check(await read('total'), await read('amount'), [provider]);
      expect(out.mismatches).toEqual([]);
      expect(out.counts.linked).toBeGreaterThan(0);
    });

    it('does not judge reads against an endpoint whose response fields are unknown', async () => {
      const provider = await orders();
      for (const e of provider.exposes)
        if (e.kind === 'http-endpoint') {
          const sig = { ...(e.signature as Record<string, never>) };
          delete sig['responseFields'];
          e.signature = sig;
        }
      const read = (field: string) =>
        web(
          `export async function load(id: string) { const r = await fetch(\`/orders/\${id}\`); const o = await r.json(); return o.${field}; }\n`,
        );
      const out = await check(await read('total'), await read('amount'), [provider]);
      expect(out.mismatches).toEqual([]);
      expect(out.counts.linked).toBeGreaterThan(0);
    });
  });
});

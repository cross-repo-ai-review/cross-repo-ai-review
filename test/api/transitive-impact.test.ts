import type { Express } from 'express';
import type { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { impactResponseSchema } from '../../src/api/repos/schemas.js';
import { BrainStore, openOnFirstUse } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createImpactService } from '../../src/services/impact.js';
import { asAdmin, createBrainTestApp } from '../helpers/app.js';
import { mfeRemote, scanFiles } from '../helpers/scan.js';

// The chain of the consumers API test, seen from a pull request on the host:
//   host exposes Button; cart's App uses it and is exposed; account's Shell loads cart's App and
//   is exposed; host's Root loads account's Shell, which is a loop back to the provider.
const BUTTON = 'host:component:./ui#Button';
const CART_APP = 'cart:component:./App#App';
const ACCOUNT_SHELL = 'account:component:./Shell#Shell';

function federated(
  name: string,
  container: string,
  exposes: Record<string, string>,
  remotes: string[],
  files: Record<string, string>,
): Record<string, string> {
  const declared = remotes
    .map((r) => `${r}: { type: 'module', name: '${r}', entry: 'http://localhost/${r}.js' }`)
    .join(', ');
  return {
    'package.json': JSON.stringify({
      name,
      private: true,
      dependencies: { react: '19.1.0' },
      devDependencies: { '@module-federation/vite': '1.23.3', vite: '7.1.0' },
    }),
    'vite.config.js': `import { defineConfig } from 'vite';
import { federation } from '@module-federation/vite';
export default defineConfig({ plugins: [federation({ name: '${container}', exposes: ${JSON.stringify(exposes)}, remotes: { ${declared} } })] });
`,
    ...files,
  };
}

const host = (button: string) =>
  federated('host', 'shell', { './ui': './src/ui.jsx' }, ['account'], {
    'src/ui.jsx': button,
    'src/Root.jsx':
      "import { Shell } from 'account/Shell';\nexport function Root() { return <Shell />; }\n",
  });

const BASE =
  'export function Button({ label, extra }) { return <button>{label}{extra}</button>; }\n';

describe('GET /api/v1/repos/{repoId}/impact?transitive=true', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  /** The chain is tracked with `BASE` on the host; a pull request then changes the host's Button. */
  async function world(name: string, head: string): Promise<Express> {
    const db = client.db(name);
    const store = await BrainStore.open(db);
    const save = async (repoId: string, files: Record<string, string>, commitSha: string) => {
      const { profile, result } = await scanFiles(repoId, files);
      await store.saveVersion({ repoId, commitSha, stack: profile, result });
    };
    await save('host', host(BASE), 'main');
    await save('cart', mfeRemote('cart', ['Button'], true), 'main');
    await save(
      'account',
      federated('account', 'account', { './Shell': './src/Shell.jsx' }, ['cart'], {
        'src/Shell.jsx':
          "import { App } from 'cart/App';\nexport function Shell() { return <App />; }\n",
      }),
      'main',
    );
    await store.rebuildReverseIndex();
    await save('host', host(head), 'pr');
    return createBrainTestApp({ impact: createImpactService(openOnFirstUse(db)) });
  }

  const impact = async (app: Express, query: Record<string, string> = {}) => {
    const res = await asAdmin(app).get('/api/v1/repos/host/impact').query(query);
    expect(res.status).toBe(200);
    const body = impactResponseSchema.parse(res.body);
    if (!body.comparable) throw new Error('expected comparable versions');
    return body;
  };

  const REMOVE_LABEL =
    'export function Button({ text, extra }) { return <button>{text}{extra}</button>; }\n';
  const REMOVE_EXTRA = 'export function Button({ label }) { return <button>{label}</button>; }\n';

  it('does not look for consumers of consumers unless asked, and the answer is the one it was', async () => {
    const app = await world('ti-default', REMOVE_LABEL);
    const body = await impact(app);
    expect(body.verdict).toBe('breaks-now');
    expect(body.counts).toEqual({
      'breaks-now': 1,
      'breaks-on-upgrade': 0,
      'at-risk': 0,
      'breaks-tests': 0,
    });
    expect(body).not.toHaveProperty('transitive');
    for (const change of body.changes) expect(change).not.toHaveProperty('transitive');
  });

  it('lists the consumers of what the hit consumer wraps as at-risk, with the path, and counts them', async () => {
    const app = await world('ti-chain', REMOVE_LABEL);
    const body = await impact(app, { transitive: 'true' });
    const change = body.changes.find((c) => c.contractId === BUTTON);
    // Direct impact is untouched: cart breaks now.
    expect(change?.consumers.map((c) => [c.repo, c.verdict])).toEqual([['cart', 'breaks-now']]);
    expect(change?.transitive?.map((c) => [c.depth, c.repo, c.verdict, c.via])).toEqual([
      [2, 'account', 'at-risk', [BUTTON, CART_APP]],
      [3, 'host', 'at-risk', [BUTTON, CART_APP, ACCOUNT_SHELL]],
    ]);
    const shell = change?.transitive?.[0]?.usages[0];
    expect(shell).toMatchObject({ path: 'src/Shell.jsx', verdict: 'at-risk' });
    expect(shell?.reasons).toEqual([
      `uses ${CART_APP}, which is built on ${BUTTON}, and that changed`,
    ]);
    // They count as call sites, but never lift the verdict above the direct one.
    expect(body.verdict).toBe('breaks-now');
    const sites = (change?.transitive ?? []).flatMap((c) => c.usages).length;
    expect(sites).toBeGreaterThan(2);
    expect(body.counts).toMatchObject({ 'breaks-now': 1, 'at-risk': sites });
    expect(body.transitive).toEqual({ maxDepth: 3, truncated: false });
  });

  it('stops at the depth asked for', async () => {
    const app = await world('ti-depth', REMOVE_LABEL);
    const body = await impact(app, { transitive: 'true', maxDepth: '2' });
    expect(body.changes[0]?.transitive?.map((c) => [c.depth, c.repo])).toEqual([[2, 'account']]);
    expect(body.counts['at-risk']).toBe(
      body.changes[0]?.transitive?.flatMap((c) => c.usages).length,
    );
    expect(body.transitive).toEqual({ maxDepth: 2, truncated: false });
  });

  it('follows only the consumers the change hits: a wrapper of an untouched use is left alone', async () => {
    // `extra` is a prop nobody passes, so removing it hits no use and nothing wraps a hit.
    const app = await world('ti-untouched', REMOVE_EXTRA);
    const body = await impact(app, { transitive: 'true' });
    expect(body.verdict).toBe('safe');
    expect(body.changes.flatMap((c) => c.consumers)).toEqual([]);
    expect(body.changes.flatMap((c) => c.transitive ?? [])).toEqual([]);
    expect(body.counts).toEqual({
      'breaks-now': 0,
      'breaks-on-upgrade': 0,
      'at-risk': 0,
      'breaks-tests': 0,
    });
  });

  it('refuses a depth without transitive and a depth out of range', async () => {
    // Refused before the service is reached, so no brain is needed.
    const app = createBrainTestApp({
      impact: { find: () => Promise.reject(new Error('the service must not be called')) },
    });
    for (const query of [{ maxDepth: '2' }, { transitive: 'true', maxDepth: '6' }]) {
      const res = await asAdmin(app).get('/api/v1/repos/host/impact').query(query);
      expect(res.status, JSON.stringify(query)).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    }
  });
});

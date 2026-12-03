import type { Express } from 'express';
import type { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consumersResponseSchema } from '../../src/api/consumers/schemas.js';
import { BrainStore, openOnFirstUse } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createConsumersService } from '../../src/services/consumers.js';
import { asAdmin, createBrainTestApp } from '../helpers/app.js';
import { mfeRemote, scanFiles } from '../helpers/scan.js';

// A chain of wrappers around one component, and a loop back to where it started:
//   host exposes Button; cart's App uses it and is exposed; account's Shell loads cart's App and
//   is exposed; host's Root loads account's Shell.
const BUTTON = 'host:component:./ui#Button';
const CART_APP = 'cart:component:./App#App';
const ACCOUNT_SHELL = 'account:component:./Shell#Shell';

function federated(
  name: string,
  /** The federation name other repos load it by, when it is not the repo's name. */
  container: string,
  exposes: Record<string, string>,
  remotes: Record<string, string>,
  files: Record<string, string>,
): Record<string, string> {
  const declared = Object.keys(remotes)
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

describe('GET /api/v1/consumers?transitive=true', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let app: Express;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
    const db = client.db('transitive-api');
    const store = await BrainStore.open(db);
    const repos: [string, Record<string, string>][] = [
      [
        'host',
        federated(
          'host',
          'shell',
          { './ui': './src/ui.jsx' },
          { account: '' },
          {
            'src/ui.jsx':
              'export function Button({ label }) { return <button>{label}</button>; }\n',
            'src/Root.jsx':
              "import { Shell } from 'account/Shell';\nexport function Root() { return <Shell />; }\n",
          },
        ),
      ],
      ['cart', mfeRemote('cart', ['Button'], true)],
      [
        'account',
        federated(
          'account',
          'account',
          { './Shell': './src/Shell.jsx' },
          { cart: '' },
          {
            'src/Shell.jsx':
              "import { App } from 'cart/App';\nexport function Shell() { return <App />; }\n",
          },
        ),
      ],
    ];
    for (const [repoId, files] of repos) {
      const { profile, result } = await scanFiles(repoId, files);
      await store.saveVersion({ repoId, commitSha: 'a1', stack: profile, result });
    }
    await store.rebuildReverseIndex();
    app = createBrainTestApp({ consumers: createConsumersService(openOnFirstUse(db)) });
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  const get = (query: Record<string, string>) =>
    asAdmin(app)
      .get('/api/v1/consumers')
      .query({ contractId: BUTTON, ...query });

  it('lists nothing more by default, so existing clients see the same answer', async () => {
    const res = await get({});
    expect(res.status).toBe(200);
    const body = consumersResponseSchema.parse(res.body);
    expect(body.consumers.map((c) => c.repo)).toEqual(['cart']);
    expect(body).not.toHaveProperty('transitive');
  });

  it('follows the wrappers, reports each consumer with its depth and path, and ends the loop', async () => {
    const res = await get({ transitive: 'true' });
    expect(res.status).toBe(200);
    const body = consumersResponseSchema.parse(res.body);
    // Direct consumers are unchanged and not repeated.
    expect(body.consumers.map((c) => c.repo)).toEqual(['cart']);
    expect(body.transitive).toMatchObject({ maxDepth: 3, truncated: false });
    expect(body.transitive?.consumers.map((c) => [c.depth, c.repo, c.via])).toEqual([
      [2, 'account', [BUTTON, CART_APP]],
      // The chain comes back to the repo that owns Button: affected through its own remote.
      [3, 'host', [BUTTON, CART_APP, ACCOUNT_SHELL]],
    ]);
    const root = body.transitive?.consumers.find((c) => c.repo === 'host');
    expect(root?.usages.map((u) => u.path)).toContain('src/Root.jsx');
  });

  it('stops at the depth asked for, without calling that a truncation', async () => {
    const body = consumersResponseSchema.parse(
      (await get({ transitive: 'true', maxDepth: '2' })).body,
    );
    expect(body.transitive).toMatchObject({ maxDepth: 2, truncated: false });
    expect(body.transitive?.consumers.map((c) => [c.depth, c.repo])).toEqual([[2, 'account']]);

    const direct = consumersResponseSchema.parse(
      (await get({ transitive: 'true', maxDepth: '1' })).body,
    );
    expect(direct.transitive?.consumers).toEqual([]);
  });

  it('answers for a contract nothing wraps with an empty list', async () => {
    const res = await asAdmin(app)
      .get('/api/v1/consumers')
      .query({ contractId: ACCOUNT_SHELL, transitive: 'true' });
    const body = consumersResponseSchema.parse(res.body);
    expect(body.consumers.map((c) => c.repo)).toEqual(['host']);
    expect(body.transitive?.consumers).toEqual([]);
  });

  it('refuses a depth without transitive, a depth out of range and a non-boolean', async () => {
    const queries: Record<string, string>[] = [
      { maxDepth: '2' },
      { transitive: 'true', maxDepth: '6' },
      { transitive: 'true', maxDepth: '0' },
      { transitive: 'yes' },
    ];
    for (const query of queries) {
      const res = await get(query);
      expect(res.status, JSON.stringify(query)).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    }
  });
});

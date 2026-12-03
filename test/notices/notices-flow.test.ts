import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { purgeRepoData } from '../../src/brain/purge.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { NoticeChannels } from '../../src/notices/channels.js';
import { createNoticeSender, type NoticeUse } from '../../src/notices/notify.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { SecretStore } from '../../src/secrets/store.js';
import { createNoticeAdminService } from '../../src/services/notice-admin.js';
import { createTestApp, silentLogger } from '../helpers/app.js';
import { emptyDatabase } from '../helpers/mongo.js';

const TOKEN = 'notices-flow-token-0123456789-abcdef';
const auth = { Authorization: `Bearer ${TOKEN}` };
const SLACK = 'https://hooks.slack.com/services/T0/B0/SLACK-SECRET-TOKEN';
const SLACK2 = 'https://hooks.slack.com/services/T0/B0/SECOND-SECRET-TOKEN';
const TEAMS = 'https://contoso.webhook.office.com/webhookb2/TEAMS-SECRET-TOKEN/IncomingWebhook/x/y';
const sleep = () => Promise.resolve();
const REPOS = new Set(['cart', 'catalog', 'billing', 'lonely', 'host']);

describe('notice channels per repo, and notices, end to end', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let channels: NoticeChannels;
  let audit: AuditLog;
  let posted: { url: string; body: unknown }[];
  let status: number;
  let app: ReturnType<typeof createTestApp>;

  const fakeFetch = ((url: string, init: RequestInit) => {
    posted.push({
      url,
      body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') as unknown,
    });
    return Promise.resolve(new Response('ok', { status }));
  }) as unknown as typeof fetch;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('notices-flow');
    await emptyDatabase(db);
    const secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    channels = new NoticeChannels(db, secrets);
    audit = new AuditLog(db);
    posted = [];
    status = 200;
    app = createTestApp({
      notices: createNoticeAdminService({
        channels,
        repoExists: (id) => Promise.resolve(REPOS.has(id)),
        audit,
        logger: silentLogger,
        fetch: fakeFetch,
        sleep,
      }),
      config: { adminToken: TOKEN, bodyLimit: '1mb' },
    });
  });

  const set = (repo: string, kind: string, webhookUrl: string) =>
    request(app).put(`/api/v1/repos/${repo}/notice-channel`).set(auth).send({ kind, webhookUrl });

  describe('the API', () => {
    it('sets a repo’s channel and never shows or stores the address in the clear', async () => {
      const res = await set('cart', 'slack', SLACK);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        repoId: 'cart',
        kind: 'slack',
        host: 'hooks.slack.com',
        createdAt: expect.any(String) as unknown,
        createdBy: 'admin-token',
        updatedAt: expect.any(String) as unknown,
        updatedBy: 'admin-token',
        lastTest: null,
      });
      const got = await request(app).get('/api/v1/repos/cart/notice-channel').set(auth);
      expect(JSON.stringify(got.body)).not.toContain('SLACK-SECRET-TOKEN');
      const list = await request(app).get('/api/v1/notice-channels').set(auth);
      expect((list.body as { items: unknown[] }).items).toHaveLength(1);

      // Nowhere in the database, in any collection, is the address readable: the secret is encrypted.
      for (const { name } of await db.listCollections().toArray()) {
        const text = JSON.stringify(await db.collection(name).find({}).toArray());
        expect(text, name).not.toContain('SLACK-SECRET-TOKEN');
      }
      const entries = (await audit.list({}, { limit: 20 })).items;
      expect(entries.map((e) => e.action)).toContain('notice.channel-set');
    });

    it('replaces the channel (another address, or the other service) and keeps who first set it', async () => {
      const first = await set('cart', 'slack', SLACK);
      await new Promise((r) => setTimeout(r, 10));
      const replaced = await set('cart', 'teams', TEAMS);
      expect(replaced.status).toBe(200);
      const a = first.body as { createdAt: string; updatedAt: string };
      const b = replaced.body as { createdAt: string; updatedAt: string };
      expect(b.createdAt).toBe(a.createdAt);
      expect(b.updatedAt).not.toBe(a.updatedAt);
      expect(replaced.body).toMatchObject({ kind: 'teams', host: 'contoso.webhook.office.com' });
      expect(await channels.webhookOf('cart')).toEqual({ kind: 'teams', url: TEAMS });
      expect((await audit.list({}, { limit: 20 })).items.map((e) => e.action)).toContain(
        'notice.channel-replace',
      );
    });

    it('keeps each repo’s channel to itself', async () => {
      await set('cart', 'slack', SLACK);
      await set('catalog', 'slack', SLACK2);
      expect((await channels.webhookOf('cart'))?.url).toBe(SLACK);
      expect((await channels.webhookOf('catalog'))?.url).toBe(SLACK2);
      expect(await channels.webhookOf('billing')).toBeUndefined();
      const none = await request(app).get('/api/v1/repos/billing/notice-channel').set(auth);
      expect(none.status).toBe(404);
      expect(none.body).toMatchObject({ error: { code: 'NOTICE_CHANNEL_NOT_FOUND' } });
    });

    it('refuses an address that is not the service’s own, a bad service, and a repo that is not registered', async () => {
      const wrongHost = await set('cart', 'slack', 'https://evil.example/services/x');
      expect(wrongHost.status).toBe(400);
      expect(JSON.stringify(wrongHost.body)).not.toContain('evil.example/services');
      expect((await set('cart', 'email', SLACK)).status).toBe(400);
      expect((await set('cart', 'teams', SLACK)).status).toBe(400);
      const unknown = await set('nobody', 'slack', SLACK);
      expect(unknown.status).toBe(404);
      expect(unknown.body).toMatchObject({ error: { code: 'REPO_NOT_REGISTERED' } });
      expect(await channels.list()).toEqual([]);
    });

    it('tests the channel with an example message and records how it went', async () => {
      await set('billing', 'teams', TEAMS);
      const ok = await request(app).post('/api/v1/repos/billing/notice-channel/test').set(auth);
      expect(ok.body).toEqual({ ok: true });
      expect(posted).toHaveLength(1);
      expect(posted[0]?.url).toBe(TEAMS);

      status = 500;
      const failed = await request(app).post('/api/v1/repos/billing/notice-channel/test').set(auth);
      expect(failed.status).toBe(200);
      expect(failed.body).toEqual({ ok: false, code: 'NOTICE_DELIVERY_FAILED' });
      const got = (await request(app).get('/api/v1/repos/billing/notice-channel').set(auth))
        .body as { lastTest: { ok: boolean; code: string } };
      expect(got.lastTest).toMatchObject({ ok: false, code: 'NOTICE_DELIVERY_FAILED' });
    });

    it('removes the channel and its address, and says so when there is none', async () => {
      await set('cart', 'slack', SLACK);
      const removed = await request(app).delete('/api/v1/repos/cart/notice-channel').set(auth);
      expect(removed.body).toEqual({ repoId: 'cart' });
      expect(await channels.webhookOf('cart')).toBeUndefined();
      expect(await db.collection(COLLECTIONS.secrets).countDocuments()).toBe(0);
      const gone = await request(app).delete('/api/v1/repos/cart/notice-channel').set(auth);
      expect(gone.status).toBe(404);
      expect(
        (await request(app).post('/api/v1/repos/cart/notice-channel/test').set(auth)).status,
      ).toBe(404);
    });

    it('needs a signed-in person', async () => {
      expect((await request(app).get('/api/v1/notice-channels')).status).toBe(401);
      expect((await request(app).put('/api/v1/repos/cart/notice-channel').send({})).status).toBe(
        401,
      );
    });

    it('goes with the repo when it is purged, address included', async () => {
      await set('cart', 'slack', SLACK);
      await set('catalog', 'slack', SLACK2);
      await purgeRepoData(db, 'cart');
      expect(await channels.get('cart')).toBeUndefined();
      expect(await channels.webhookOf('catalog')).toEqual({ kind: 'slack', url: SLACK2 });
      expect(await db.collection(COLLECTIONS.secrets).countDocuments()).toBe(1);
    });
  });

  describe('telling the owners', () => {
    const sender = () =>
      createNoticeSender({
        db,
        channels,
        prUrlOf: (repo, pr) =>
          Promise.resolve(`https://github.com/acme/${repo}/pull/${String(pr)}`),
        logger: silentLogger,
        fetch: fakeFetch,
        sleep,
      });
    const use = (repo: string, verdict = 'breaks-now', line = 1): NoticeUse => ({
      repo,
      path: 'src/a.js',
      line,
      verdict,
    });
    const input = (uses: NoticeUse[], headSha = 'a'.repeat(40)) => ({
      providerRepo: 'host',
      pr: 7,
      headSha,
      uses,
    });

    beforeEach(async () => {
      await set('cart', 'slack', SLACK);
      await set('catalog', 'slack', SLACK2);
      await set('billing', 'teams', TEAMS);
    });

    it('sends each repo’s own message on its own channel, with only that repo in it', async () => {
      const report = await sender()(
        input([use('cart'), use('cart', 'breaks-now', 2), use('catalog'), use('billing')]),
      );
      expect(report).toEqual({ sent: 3, repeated: 0, failed: 0 });
      expect(posted.map((p) => p.url).sort()).toEqual([SLACK, SLACK2, TEAMS].sort());
      const cart = posted.find((p) => p.url === SLACK)?.body as { text: string };
      expect(cart.text).toContain('breaks 2 uses in your repo `cart`.');
      expect(cart.text).not.toContain('catalog');
      const catalog = posted.find((p) => p.url === SLACK2)?.body as { text: string };
      expect(catalog.text).toContain('breaks 1 use in your repo `catalog`.');
      expect(catalog.text).toContain('https://github.com/acme/host/pull/7');
    });

    it('tells only about what breaks now, never the provider’s own repo, and never a repo with no channel', async () => {
      const report = await sender()(
        input([
          use('cart', 'at-risk'),
          use('billing', 'breaks-on-upgrade'),
          use('host'),
          use('lonely'),
        ]),
      );
      expect(report).toEqual({ sent: 0, repeated: 0, failed: 0 });
      expect(posted).toEqual([]);
    });

    it('does not tell a repo twice about one head commit, but does for a new push', async () => {
      const send = sender();
      await send(input([use('cart')]));
      expect(await send(input([use('cart')]))).toEqual({ sent: 0, repeated: 1, failed: 0 });
      expect(posted).toHaveLength(1);
      expect(await send(input([use('cart')], 'b'.repeat(40)))).toMatchObject({ sent: 1 });
      expect(posted).toHaveLength(2);
    });

    it('counts a failure without throwing, keeps going with the other repos, and sends it on the next review', async () => {
      const send = sender();
      status = 500;
      expect(await send(input([use('cart'), use('catalog')]))).toEqual({
        sent: 0,
        repeated: 0,
        failed: 2,
      });
      expect(await db.collection(COLLECTIONS.noticeLog).countDocuments()).toBe(0);
      status = 200;
      expect(await send(input([use('cart'), use('catalog')]))).toEqual({
        sent: 2,
        repeated: 0,
        failed: 0,
      });
    });

    it('does not send when the PR has no address the hub built', async () => {
      const noUrl = createNoticeSender({
        db,
        channels,
        prUrlOf: () => Promise.resolve(undefined),
        logger: silentLogger,
        fetch: fakeFetch,
        sleep,
      });
      expect(await noUrl(input([use('cart')]))).toEqual({ sent: 0, repeated: 0, failed: 0 });
      expect(posted).toEqual([]);
    });
  });
});

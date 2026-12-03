import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { ProviderSettings, secretNameOf } from '../../src/providers/settings.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { SecretStore } from '../../src/secrets/store.js';
import { createProviderAdminService } from '../../src/services/provider-admin.js';
import { createTestApp, silentLogger } from '../helpers/app.js';
import { startFakeLlm, type FakeLlm } from '../helpers/fake-llm.js';
import { emptyDatabase } from '../helpers/mongo.js';

const TOKEN = 'providers-flow-token-0123456789-abcdef';
const KEY = 'sk-ant-the-key-that-must-stay-secret';
const auth = { Authorization: `Bearer ${TOKEN}` };
const claude = {
  name: 'claude',
  type: 'anthropic',
  model: 'claude-test',
  contextWindow: 200_000,
  maxOutputTokens: 4_096,
  dataLocation: 'external',
  credential: KEY,
};
const ollama = (url: string) => ({
  name: 'local-ollama',
  type: 'openai-compatible',
  baseUrl: url,
  model: 'fake-model',
  contextWindow: 8_000,
  maxOutputTokens: 256,
  supportsJsonOutput: true,
  dataLocation: 'local',
});

// The whole path with the real service, database, encrypted secret store and audit log.
describe('provider API, end to end', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let secrets: SecretStore;
  let audit: AuditLog;
  let llm: FakeLlm;
  let app: ReturnType<typeof createTestApp>;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('providers-flow');
    await emptyDatabase(db);
    secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    audit = new AuditLog(db);
    llm = await startFakeLlm();
    app = createTestApp({
      providers: createProviderAdminService({
        settings: await ProviderSettings.open(db, secrets),
        audit,
        logger: silentLogger,
      }),
      config: { adminToken: TOKEN, bodyLimit: '1mb' },
    });
  });
  afterEach(async () => {
    await llm.close();
  });

  type Page = { items: { name: string }[]; nextCursor: string | null };
  type Check = { name: string; ok: boolean };
  type Err = { error: { code: string; message: string } };
  const pageOf = (res: { body: unknown }) => res.body as Page;
  const checksOf = (res: { body: unknown }) => (res.body as { checks: Check[] }).checks;
  const errorOf = (res: { body: unknown }) => (res.body as Err).error;

  const entries = async () => (await audit.list({}, { limit: 50 })).items;

  it('adds an external provider only when it is acknowledged, and records who agreed', async () => {
    const refused = await request(app).post('/api/v1/providers').set(auth).send(claude);
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ error: { code: 'PROVIDER_EXTERNAL_NOT_ACKNOWLEDGED' } });
    expect(pageOf(await request(app).get('/api/v1/providers').set(auth)).items).toEqual([]);

    const added = await request(app)
      .post('/api/v1/providers')
      .set(auth)
      .send({ ...claude, acknowledgeExternal: true });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({
      name: 'claude',
      dataLocation: 'external',
      acknowledgedBy: 'admin-token',
      hasCredential: true,
      enabled: true,
    });
    expect((added.body as { acknowledgedAt: unknown }).acknowledgedAt).toEqual(expect.any(String));
  });

  it('shows a provider with exactly these fields, so a new one has to be added on purpose', async () => {
    const res = await request(app)
      .post('/api/v1/providers')
      .set(auth)
      .send({ ...claude, acknowledgeExternal: true });
    expect(Object.keys(res.body as object).sort()).toEqual(
      [
        'acknowledgedAt',
        'acknowledgedBy',
        'apiVersion',
        'baseUrl',
        'command',
        'contextWindow',
        'createdAt',
        'dataLocation',
        'enabled',
        'hasCredential',
        'maxConcurrency',
        'maxOutputTokens',
        'model',
        'name',
        'supportsJsonOutput',
        'temperature',
        'timeoutMs',
        'type',
        'updatedAt',
        'updatedBy',
      ].sort(),
    );
  });

  it('keeps the key out of every response, the database documents and the audit log', async () => {
    await request(app)
      .post('/api/v1/providers')
      .set(auth)
      .send({ ...claude, acknowledgeExternal: true });

    const shown = [
      (await request(app).get('/api/v1/providers').set(auth)).text,
      (await request(app).get('/api/v1/providers/claude').set(auth)).text,
      JSON.stringify(await entries()),
      JSON.stringify(await db.collection(COLLECTIONS.providers).find().toArray()),
      JSON.stringify(await db.collection(COLLECTIONS.secrets).find().toArray()),
      JSON.stringify(await db.collection(COLLECTIONS.auditLog).find().toArray()),
    ];
    for (const text of shown) expect(text).not.toContain(KEY);
    expect(await secrets.get(secretNameOf('claude'))).toBe(KEY);
  });

  it('writes an audit entry for each change, naming what changed and never the key', async () => {
    await request(app)
      .post('/api/v1/providers')
      .set(auth)
      .send({ ...claude, acknowledgeExternal: true, reason: 'pilot' });
    await request(app).patch('/api/v1/providers/claude').set(auth).send({ enabled: false });
    await request(app).put('/api/v1/provider-roles').set(auth).send({ reasoning: 'claude' });
    await request(app).delete('/api/v1/providers/claude').set(auth);
    await request(app).put('/api/v1/provider-roles').set(auth).send({});
    await request(app).delete('/api/v1/providers/claude').set(auth);

    const log = (await entries()).reverse().map((e) => [e.action, e.outcome, e.error?.code]);
    expect(log).toEqual([
      ['provider.add', 'succeeded', undefined],
      ['provider.disable', 'succeeded', undefined],
      ['provider.roles', 'succeeded', undefined],
      ['provider.remove', 'failed', 'PROVIDER_IN_USE'],
      ['provider.roles', 'succeeded', undefined],
      ['provider.remove', 'succeeded', undefined],
    ]);
    const add = (await entries()).find((e) => e.action === 'provider.add');
    expect(add).toMatchObject({
      actor: 'admin-token',
      reason: 'pilot',
      target: { type: 'provider', id: 'claude' },
      details: {
        after: { dataLocation: 'external', hasCredential: true, acknowledgedExternal: true },
      },
    });
    expect((await entries()).find((e) => e.action === 'provider.disable')?.details).toEqual({
      changes: { enabled: { from: true, to: false } },
    });
  });

  it('records a refused add as a failed attempt', async () => {
    await request(app).post('/api/v1/providers').set(auth).send(claude);
    expect((await entries())[0]).toMatchObject({
      action: 'provider.add',
      outcome: 'failed',
      error: { code: 'PROVIDER_EXTERNAL_NOT_ACKNOWLEDGED' },
    });
  });

  it('will not add a name twice, and leaves the first untouched', async () => {
    await request(app)
      .post('/api/v1/providers')
      .set(auth)
      .send({ ...claude, acknowledgeExternal: true });
    const again = await request(app)
      .post('/api/v1/providers')
      .set(auth)
      .send({ ...claude, model: 'other', credential: 'sk-ant-other', acknowledgeExternal: true });

    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: { code: 'PROVIDER_EXISTS' } });
    expect((await request(app).get('/api/v1/providers/claude').set(auth)).body).toMatchObject({
      model: 'claude-test',
    });
    expect(await secrets.get(secretNameOf('claude'))).toBe(KEY);
  });

  it('switches a provider off and on, and answers 404 for one that is not there', async () => {
    await request(app).post('/api/v1/providers').set(auth).send(ollama(llm.baseUrl));
    const off = await request(app)
      .patch('/api/v1/providers/local-ollama')
      .set(auth)
      .send({ enabled: false });
    expect(off.body).toMatchObject({ name: 'local-ollama', enabled: false });
    expect(
      (await request(app).patch('/api/v1/providers/nope').set(auth).send({ enabled: true })).status,
    ).toBe(404);
    expect((await request(app).get('/api/v1/providers/nope').set(auth)).body).toMatchObject({
      error: { code: 'PROVIDER_NOT_FOUND' },
    });
    // A request for something that does not exist is not a change that was attempted.
    expect((await entries()).filter((e) => e.target.id === 'nope')).toEqual([]);
  });

  it('maps roles, refuses a provider that does not exist, and blocks removal while one is in use', async () => {
    await request(app).post('/api/v1/providers').set(auth).send(ollama(llm.baseUrl));
    const set = await request(app)
      .put('/api/v1/provider-roles')
      .set(auth)
      .send({ summary: 'local-ollama', fallback: 'local-ollama' });
    expect(set.body).toEqual({
      reasoning: null,
      summary: 'local-ollama',
      extraction: null,
      fallback: 'local-ollama',
    });
    expect((await request(app).get('/api/v1/provider-roles').set(auth)).body).toEqual(set.body);

    const missing = await request(app)
      .put('/api/v1/provider-roles')
      .set(auth)
      .send({ summary: 'nope' });
    expect(missing.status).toBe(404);
    expect((await request(app).get('/api/v1/provider-roles').set(auth)).body).toEqual(set.body);

    const blocked = await request(app).delete('/api/v1/providers/local-ollama').set(auth);
    expect(blocked.status).toBe(409);
    expect(errorOf(blocked).message).toContain('summary, fallback');
  });

  it('removes a provider and its key', async () => {
    await request(app)
      .post('/api/v1/providers')
      .set(auth)
      .send({ ...claude, acknowledgeExternal: true });
    expect((await request(app).delete('/api/v1/providers/claude').set(auth)).body).toEqual({
      name: 'claude',
    });
    expect(await secrets.info(secretNameOf('claude'))).toBeUndefined();
    expect((await request(app).get('/api/v1/providers/claude').set(auth)).status).toBe(404);
  });

  it('tests a provider for real: a pass, then a failure as a result and not an error', async () => {
    await request(app).post('/api/v1/providers').set(auth).send(ollama(llm.baseUrl));
    const pass = await request(app).post('/api/v1/providers/local-ollama/test').set(auth);
    expect(pass.status).toBe(200);
    expect(pass.body).toMatchObject({ ok: true });
    expect(checksOf(pass).map((c) => c.name)).toEqual(['auth', 'model', 'round-trip']);

    llm.models = ['something-else'];
    const fail = await request(app).post('/api/v1/providers/local-ollama/test').set(auth);
    expect(fail.status).toBe(200);
    expect(fail.body).toMatchObject({ ok: false });
    expect(checksOf(fail).find((c) => c.name === 'model')).toMatchObject({ ok: false });
    expect((await entries()).filter((e) => e.action === 'provider.test')).toHaveLength(2);
  });

  it('pages through providers by name', async () => {
    for (const name of ['c-three', 'a-one', 'b-two'])
      await request(app)
        .post('/api/v1/providers')
        .set(auth)
        .send({ ...ollama(llm.baseUrl), name });

    const first = await request(app).get('/api/v1/providers?limit=2').set(auth);
    expect(pageOf(first).items.map((p) => p.name)).toEqual(['a-one', 'b-two']);
    expect(pageOf(first).nextCursor).not.toBeNull();
    expect((first.body as { total: number }).total).toBe(3);
    const second = await request(app)
      .get(`/api/v1/providers?limit=2&cursor=${pageOf(first).nextCursor ?? ''}`)
      .set(auth);
    expect(pageOf(second).items.map((p) => p.name)).toEqual(['c-three']);
    expect(pageOf(second).nextCursor).toBeNull();
  });

  it('searches and sorts the providers, and refuses a cursor it did not make', async () => {
    for (const name of ['c-three', 'a-one', 'b-two'])
      await request(app)
        .post('/api/v1/providers')
        .set(auth)
        .send({ ...ollama(llm.baseUrl), name });

    const found = await request(app).get('/api/v1/providers?q=TWO').set(auth);
    expect(pageOf(found).items.map((p) => p.name)).toEqual(['b-two']);
    expect((found.body as { total: number }).total).toBe(1);
    const sorted = await request(app).get('/api/v1/providers?order=desc').set(auth);
    expect(pageOf(sorted).items.map((p) => p.name)).toEqual(['c-three', 'b-two', 'a-one']);
    const bad = await request(app).get('/api/v1/providers?cursor=b-two').set(auth);
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: { code: 'INVALID_CURSOR' } });
  });
});

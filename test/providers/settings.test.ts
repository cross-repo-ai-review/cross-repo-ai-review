import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { ProviderSettings, secretNameOf, type NewProvider } from '../../src/providers/settings.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { SecretStore } from '../../src/secrets/store.js';
import { startFakeLlm, type FakeLlm } from '../helpers/fake-llm.js';
import { emptyDatabase } from '../helpers/mongo.js';

const local: NewProvider = {
  name: 'local-ollama',
  type: 'openai-compatible',
  baseUrl: 'http://gpu-box:11434/v1',
  model: 'qwen',
  contextWindow: 32_000,
  maxOutputTokens: 2_048,
  dataLocation: 'local',
};
const claude: NewProvider = {
  name: 'claude',
  type: 'anthropic',
  model: 'claude-test',
  contextWindow: 200_000,
  maxOutputTokens: 4_096,
  dataLocation: 'external',
  credential: 'sk-ant-secret-value',
  acknowledgeExternal: true,
};

describe('provider settings', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let secrets: SecretStore;
  let settings: ProviderSettings;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('providers');
    await emptyDatabase(db);
    secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    settings = await ProviderSettings.open(db, secrets);
  });

  it('stores a local provider without needing any acknowledgement', async () => {
    const doc = await settings.add(local, 'cli:admin');
    expect(doc).toMatchObject({
      name: 'local-ollama',
      dataLocation: 'local',
      enabled: true,
      updatedBy: 'cli:admin',
    });
    expect(doc.acknowledgedAt).toBeUndefined();
    expect((await settings.get('local-ollama'))?.model).toBe('qwen');
    expect((await settings.list()).map((p) => p.name)).toEqual(['local-ollama']);
  });

  describe('the page of providers', () => {
    const more: NewProvider = {
      ...local,
      name: 'gateway',
      model: 'llama3',
      baseUrl: 'http://gw:8080/v1',
    };
    const names = async (options: Partial<Parameters<ProviderSettings['page']>[0]> = {}) =>
      (await settings.page({ limit: 10, offset: 0, ...options })).items.map((p) => p.name);

    beforeEach(async () => {
      await settings.add(local, 'cli:admin');
      await settings.add(claude, 'cli:admin');
      await settings.add(more, 'cli:admin');
      await settings.setEnabled('gateway', false, 'cli:admin');
    });

    it('lists by name, with how many there are', async () => {
      const page = await settings.page({ limit: 10, offset: 0 });
      expect(page.items.map((p) => p.name)).toEqual(['claude', 'gateway', 'local-ollama']);
      expect(page.total).toBe(3);
    });

    it('sorts either way, by type, where the data goes, or whether it is enabled', async () => {
      expect(await names({ order: 'desc' })).toEqual(['local-ollama', 'gateway', 'claude']);
      // `external` comes before `local` alphabetically, ties by name.
      expect(await names({ sort: 'dataLocation', order: 'asc' })).toEqual([
        'claude',
        'gateway',
        'local-ollama',
      ]);
      expect(await names({ sort: 'dataLocation', order: 'desc' })).toEqual([
        'gateway',
        'local-ollama',
        'claude',
      ]);
      // `openai-compatible` sorts after `anthropic`, so descending puts it first, ties by name.
      expect(await names({ sort: 'type', order: 'desc' })).toEqual([
        'gateway',
        'local-ollama',
        'claude',
      ]);
      expect(await names({ sort: 'status', order: 'asc' })).toEqual([
        'gateway',
        'claude',
        'local-ollama',
      ]);
    });

    it('finds by part of the name or the model, ignoring case, and takes the text as text', async () => {
      expect(await names({ q: 'OLL' })).toEqual(['local-ollama']);
      expect(await names({ q: 'llama3' })).toEqual(['gateway']);
      expect(await names({ q: '.*' })).toEqual([]);
      expect((await settings.page({ limit: 1, offset: 0, q: 'a' })).total).toBe(3);
    });

    it('pages by position with no gap and no repeat, and counts all of them each time', async () => {
      const first = await settings.page({ limit: 2, offset: 0 });
      const second = await settings.page({ limit: 2, offset: 2 });
      expect([...first.items, ...second.items].map((p) => p.name)).toEqual([
        'claude',
        'gateway',
        'local-ollama',
      ]);
      expect([first.total, second.total]).toEqual([3, 3]);
      expect((await settings.page({ limit: 2, offset: 4 })).items).toEqual([]);
    });

    it('never returns the key, only the stored document', async () => {
      expect(JSON.stringify(await settings.page({ limit: 10, offset: 0 }))).not.toContain(
        'sk-ant-secret-value',
      );
    });
  });

  describe('an external provider', () => {
    it('is refused, and nothing is stored, unless the admin acknowledges that code leaves the network', async () => {
      await expect(
        settings.add({ ...claude, acknowledgeExternal: undefined }, 'cli:admin'),
      ).rejects.toMatchObject({
        code: 'PROVIDER_EXTERNAL_NOT_ACKNOWLEDGED',
      });
      await expect(
        settings.add({ ...claude, acknowledgeExternal: false }, 'cli:admin'),
      ).rejects.toMatchObject({
        code: 'PROVIDER_EXTERNAL_NOT_ACKNOWLEDGED',
      });
      expect(await settings.list()).toEqual([]);
      expect(await secrets.info(secretNameOf('claude'))).toBeUndefined();
    });

    it('records who agreed and when', async () => {
      const now = new Date('2026-11-06T10:00:00Z');
      const doc = await settings.add(claude, 'cli:alice', now);
      expect(doc).toMatchObject({ acknowledgedBy: 'cli:alice', acknowledgedAt: now });
    });
  });

  describe('the credential', () => {
    it('goes to the encrypted secret store and nowhere else', async () => {
      await settings.add(claude, 'cli:admin');

      expect(await secrets.get(secretNameOf('claude'))).toBe('sk-ant-secret-value');
      const stored = JSON.stringify(await db.collection(COLLECTIONS.providers).find().toArray());
      expect(stored).not.toContain('sk-ant-secret-value');
      const everything = JSON.stringify(await db.collection(COLLECTIONS.secrets).find().toArray());
      expect(everything).not.toContain('sk-ant-secret-value');
      expect(JSON.stringify(await settings.list())).not.toContain('sk-ant-secret-value');
    });

    it('is required by the Anthropic API, and a provider that could never work is not stored', async () => {
      await expect(
        settings.add({ ...claude, credential: undefined }, 'cli:admin'),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
      await expect(
        settings.add({ ...local, baseUrl: undefined }, 'cli:admin'),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
      expect(await settings.list()).toEqual([]);
    });

    it('leaves no provider behind when the secret cannot be saved', async () => {
      const keyless = await SecretStore.open(db, undefined);
      const without = await ProviderSettings.open(db, keyless);
      await expect(without.add(claude, 'cli:admin')).rejects.toMatchObject({
        code: 'SECRETS_KEY_MISSING',
      });
      expect(await without.list()).toEqual([]);
    });
  });

  describe('names', () => {
    it('are a letter, then letters, digits or hyphens, short enough for the secret that goes with them', async () => {
      for (const name of ['Bad', '1abc', 'has space', 'under_score', `a${'b'.repeat(55)}`])
        await expect(settings.add({ ...local, name }, 'cli:admin'), name).rejects.toThrow();
      const longest = `a${'b'.repeat(54)}`;
      await settings.add({ ...claude, name: longest }, 'cli:admin');
      expect(secretNameOf(longest).length).toBeLessThanOrEqual(64);
      expect(await secrets.get(secretNameOf(longest))).toBe('sk-ant-secret-value');
    });

    it('cannot be added twice: the provider that was acknowledged stays exactly as it was', async () => {
      await settings.add(claude, 'cli:alice');
      const before = await settings.get('claude');
      await expect(
        settings.add({ ...claude, model: 'other', credential: 'sk-ant-other' }, 'cli:mallory'),
      ).rejects.toMatchObject({ code: 'PROVIDER_EXISTS' });

      expect(await settings.get('claude')).toEqual(before);
      expect(await secrets.get(secretNameOf('claude'))).toBe('sk-ant-secret-value');
    });
  });

  it('switches a provider off and on', async () => {
    await settings.add(local, 'cli:admin');
    expect((await settings.setEnabled('local-ollama', false, 'cli:bob')).enabled).toBe(false);
    expect((await settings.get('local-ollama'))?.updatedBy).toBe('cli:bob');
    expect((await settings.setEnabled('local-ollama', true, 'cli:bob')).enabled).toBe(true);
    await expect(settings.setEnabled('nope', true, 'cli:bob')).rejects.toMatchObject({
      code: 'PROVIDER_NOT_FOUND',
    });
  });

  describe('roles', () => {
    beforeEach(async () => {
      await settings.add(local, 'cli:admin');
      await settings.add(claude, 'cli:admin');
    });

    it('start empty, and are replaced as a whole', async () => {
      expect(await settings.roles()).toEqual({});
      await settings.setRoles(
        { reasoning: 'claude', summary: 'local-ollama', fallback: 'local-ollama' },
        'cli:admin',
      );
      expect(await settings.roles()).toEqual({
        reasoning: 'claude',
        summary: 'local-ollama',
        fallback: 'local-ollama',
      });
      await settings.setRoles({ summary: 'local-ollama' }, 'cli:admin');
      expect(await settings.roles()).toEqual({ summary: 'local-ollama' });
    });

    it('can only name providers that exist, and change nothing when one does not', async () => {
      await settings.setRoles({ reasoning: 'claude' }, 'cli:admin');
      await expect(settings.setRoles({ reasoning: 'nope' }, 'cli:admin')).rejects.toMatchObject({
        code: 'PROVIDER_NOT_FOUND',
      });
      expect(await settings.roles()).toEqual({ reasoning: 'claude' });
    });

    it('refuse a role that does not exist', async () => {
      await expect(
        settings.setRoles({ planner: 'claude' } as never, 'cli:admin'),
      ).rejects.toThrow();
    });
  });

  describe('removing', () => {
    beforeEach(async () => {
      await settings.add(claude, 'cli:admin');
    });

    it('takes the provider and its credential away', async () => {
      await settings.remove('claude');
      expect(await settings.get('claude')).toBeUndefined();
      expect(await secrets.info(secretNameOf('claude'))).toBeUndefined();
    });

    it('is refused while a role uses the provider, naming the roles', async () => {
      await settings.setRoles({ reasoning: 'claude', fallback: 'claude' }, 'cli:admin');
      await expect(settings.remove('claude')).rejects.toMatchObject({
        code: 'PROVIDER_IN_USE',
        message: expect.stringContaining('reasoning, fallback') as string,
      });
      expect(await settings.get('claude')).toBeDefined();
      expect(await secrets.info(secretNameOf('claude'))).toBeDefined();
    });

    it('says so for a provider that is not there', async () => {
      await expect(settings.remove('nope')).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });
    });

    it('lets a provider be added again with different settings, and asks for the acknowledgement again', async () => {
      await settings.remove('claude');
      await expect(
        settings.add({ ...claude, acknowledgeExternal: undefined, model: 'other' }, 'cli:admin'),
      ).rejects.toMatchObject({ code: 'PROVIDER_EXTERNAL_NOT_ACKNOWLEDGED' });
      await settings.add({ ...claude, model: 'other' }, 'cli:admin');
      expect((await settings.get('claude'))?.model).toBe('other');
    });
  });

  describe('building the adapter', () => {
    let llm: FakeLlm;
    beforeEach(async () => {
      llm = await startFakeLlm();
    });
    afterEach(async () => {
      await llm.close();
    });

    it('gives a working provider with its stored credential, without it ever being in the document', async () => {
      await settings.add(
        { ...local, baseUrl: llm.baseUrl, model: 'fake-model', credential: 'sk-local-key' },
        'cli:admin',
      );
      const provider = await settings.build('local-ollama');
      const result = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });

      expect(result.text).toBe('{"ok":true}');
      expect(llm.seen.at(-1)?.authorization).toBe('Bearer sk-local-key');
    });

    it('works without a credential for a provider that has none', async () => {
      await settings.add({ ...local, baseUrl: llm.baseUrl, model: 'fake-model' }, 'cli:admin');
      await (await settings.build('local-ollama')).complete({ messages: [] });
      expect(llm.seen.at(-1)?.authorization).toBeUndefined();
    });

    it('says so for a provider that is not there', async () => {
      await expect(settings.build('nope')).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });
    });
  });
});

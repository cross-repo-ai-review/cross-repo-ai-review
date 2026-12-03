import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { runProvidersCli } from '../../src/providers/cli.js';
import { ProviderSettings, secretNameOf } from '../../src/providers/settings.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { SecretStore } from '../../src/secrets/store.js';
import { startFakeLlm, type FakeLlm } from '../helpers/fake-llm.js';
import { emptyDatabase } from '../helpers/mongo.js';

const KEY = 'sk-ant-the-secret-key';
const connection = {
  type: 'anthropic',
  model: 'claude-test',
  contextWindow: 200_000,
  maxOutputTokens: 4_096,
};

describe('pnpm providers', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let secrets: SecretStore;
  let settings: ProviderSettings;
  let store: BrainStore;
  let files: Record<string, string>;
  let output: string[];

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('providers-cli');
    await emptyDatabase(db);
    secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    settings = await ProviderSettings.open(db, secrets);
    store = await BrainStore.open(db);
    files = {};
    output = [];
  });

  const providers = (...argv: string[]) =>
    runProvidersCli(argv, {
      settings,
      store,
      actor: 'cli:alice',
      readFile: (path) =>
        path in files ? Promise.resolve(files[path] ?? '') : Promise.reject(new Error('ENOENT')),
      print: (line) => output.push(line),
    });
  const define = (path: string, body: Record<string, unknown>) => {
    files[path] = JSON.stringify(body);
  };
  const said = () => output.join('\n');

  describe('add', () => {
    it('adds a local provider from a file', async () => {
      define('ollama.json', {
        name: 'local-ollama',
        type: 'openai-compatible',
        baseUrl: 'http://gpu:11434/v1',
        model: 'qwen',
        contextWindow: 32_000,
        maxOutputTokens: 2_048,
        dataLocation: 'local',
      });
      await providers('add', '--file', 'ollama.json');

      expect(said()).toBe('added local-ollama (openai-compatible, local)');
      expect((await settings.get('local-ollama'))?.updatedBy).toBe('cli:alice');
    });

    it('adds an external provider only with --acknowledge-external, and records who agreed', async () => {
      define('claude.json', { name: 'claude', ...connection, dataLocation: 'external' });
      files['key.txt'] = `${KEY}\n`;

      await expect(
        providers('add', '--file', 'claude.json', '--credential-file', 'key.txt'),
      ).rejects.toMatchObject({
        code: 'PROVIDER_EXTERNAL_NOT_ACKNOWLEDGED',
      });
      expect(await settings.list()).toEqual([]);
      expect(await secrets.info(secretNameOf('claude'))).toBeUndefined();

      await providers(
        'add',
        '--file',
        'claude.json',
        '--credential-file',
        'key.txt',
        '--acknowledge-external',
      );
      expect(await settings.get('claude')).toMatchObject({ acknowledgedBy: 'cli:alice' });
      expect(said()).toContain(
        'cli:alice acknowledged that code of repos that are not local-only may be sent',
      );
    });

    it('stores the credential from its file, without the trailing newline, and prints none of it', async () => {
      define('claude.json', { name: 'claude', ...connection, dataLocation: 'external' });
      files['key.txt'] = `${KEY}\n`;
      await providers(
        'add',
        '--file',
        'claude.json',
        '--credential-file',
        'key.txt',
        '--acknowledge-external',
      );

      expect(await secrets.get(secretNameOf('claude'))).toBe(KEY);
      expect(said()).toContain('credential stored encrypted');
      expect(said()).not.toContain(KEY);
    });

    it('refuses a credential or an acknowledgement written into the file, which would end up in files and history', async () => {
      define('a.json', {
        name: 'claude',
        ...connection,
        dataLocation: 'external',
        credential: KEY,
      });
      await expect(providers('add', '--file', 'a.json')).rejects.toMatchObject({
        message: expect.stringContaining('--credential-file') as string,
      });
      define('b.json', {
        name: 'claude',
        ...connection,
        dataLocation: 'external',
        acknowledgeExternal: true,
      });
      await expect(providers('add', '--file', 'b.json')).rejects.toMatchObject({
        message: expect.stringContaining('--acknowledge-external') as string,
      });
      expect(await settings.list()).toEqual([]);
    });

    it('says what is wrong with a file, an option or a field, without a stack trace or any secret', async () => {
      files['broken.json'] = '{ nope';
      await expect(providers('add', '--file', 'broken.json')).rejects.toMatchObject({
        message: expect.stringContaining('broken.json is not readable JSON') as string,
      });
      await expect(providers('add', '--file', 'missing.json')).rejects.toMatchObject({
        message: expect.stringContaining('missing.json is not readable JSON') as string,
      });
      await expect(providers('add')).rejects.toMatchObject({
        message: expect.stringContaining('--file') as string,
      });
      await expect(providers('add', '--file')).rejects.toMatchObject({
        message: expect.stringContaining('needs a value') as string,
      });
      await expect(providers('add', '--file', 'x', '--frobnicate')).rejects.toMatchObject({
        message: expect.stringContaining('unknown option --frobnicate') as string,
      });
      define('bad.json', { name: 'claude', type: 'anthropic', dataLocation: 'external' });
      files['key.txt'] = KEY;
      const error = await providers(
        'add',
        '--file',
        'bad.json',
        '--credential-file',
        'key.txt',
        '--acknowledge-external',
      ).catch((e: unknown) => e);
      expect(error).toMatchObject({
        code: 'VALIDATION_FAILED',
        message: expect.stringContaining('model') as string,
      });
      expect((error as Error).message).not.toContain(KEY);
      files['empty.txt'] = '  \n';
      define('ok.json', { name: 'claude', ...connection, dataLocation: 'external' });
      await expect(
        providers(
          'add',
          '--file',
          'ok.json',
          '--credential-file',
          'empty.txt',
          '--acknowledge-external',
        ),
      ).rejects.toMatchObject({
        message: expect.stringContaining('is empty') as string,
      });
    });
  });

  describe('list', () => {
    it('says so when there are none', async () => {
      await providers('list');
      expect(said()).toBe('no providers are set up');
    });

    it('shows each provider’s location, acknowledgement, state, credential and roles, never a key', async () => {
      define('claude.json', { name: 'claude', ...connection, dataLocation: 'external' });
      files['key.txt'] = KEY;
      await providers(
        'add',
        '--file',
        'claude.json',
        '--credential-file',
        'key.txt',
        '--acknowledge-external',
      );
      define('ollama.json', {
        name: 'local-ollama',
        type: 'openai-compatible',
        baseUrl: 'http://gpu:11434/v1',
        model: 'qwen',
        contextWindow: 1,
        maxOutputTokens: 1,
        dataLocation: 'local',
      });
      await providers('add', '--file', 'ollama.json');
      await providers('roles', 'set', '--reasoning', 'claude', '--fallback', 'local-ollama');
      await providers('disable', 'local-ollama');
      output.length = 0;

      await providers('list');
      const [claude, ollama] = output;
      expect(claude).toMatch(
        /^claude {2}anthropic {2}claude-test {2}EXTERNAL \(acknowledged by cli:alice on \d{4}-/,
      );
      expect(claude).toContain('enabled  credential: yes  roles: reasoning');
      expect(ollama).toBe(
        'local-ollama  openai-compatible  qwen  local  DISABLED  credential: no  roles: fallback',
      );
      expect(said()).not.toContain(KEY);
    });
  });

  describe('enable, disable and remove', () => {
    beforeEach(async () => {
      define('ollama.json', {
        name: 'local-ollama',
        type: 'openai-compatible',
        baseUrl: 'http://gpu:11434/v1',
        model: 'qwen',
        contextWindow: 1,
        maxOutputTokens: 1,
        dataLocation: 'local',
      });
      await providers('add', '--file', 'ollama.json');
      output.length = 0;
    });

    it('switches a provider off and on', async () => {
      await providers('disable', 'local-ollama');
      expect((await settings.get('local-ollama'))?.enabled).toBe(false);
      await providers('enable', 'local-ollama');
      expect((await settings.get('local-ollama'))?.enabled).toBe(true);
      expect(output).toEqual(['local-ollama is now disabled', 'local-ollama is now enabled']);
    });

    it('removes a provider, but not one a role uses', async () => {
      await providers('roles', 'set', '--summary', 'local-ollama');
      await expect(providers('remove', 'local-ollama')).rejects.toMatchObject({
        code: 'PROVIDER_IN_USE',
      });
      await providers('roles', 'set');
      await providers('remove', 'local-ollama');
      expect(await settings.get('local-ollama')).toBeUndefined();
    });

    it('needs exactly one provider name', async () => {
      for (const argv of [['remove'], ['remove', 'a', 'b'], ['enable', '--x'], ['test']])
        await expect(providers(...argv), argv.join(' ')).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
        });
    });
  });

  describe('roles', () => {
    beforeEach(async () => {
      define('ollama.json', {
        name: 'local-ollama',
        type: 'openai-compatible',
        baseUrl: 'http://gpu:11434/v1',
        model: 'qwen',
        contextWindow: 1,
        maxOutputTokens: 1,
        dataLocation: 'local',
      });
      await providers('add', '--file', 'ollama.json');
      output.length = 0;
    });

    it('shows nothing mapped, then what was set', async () => {
      await providers('roles', 'show');
      expect(said()).toBe(
        'reasoning: (none)\nsummary: (none)\nextraction: (none)\nfallback: (none)',
      );
      output.length = 0;
      await providers('roles', 'set', '--summary', 'local-ollama', '--fallback', 'local-ollama');
      expect(said()).toBe(
        'reasoning: (none)\nsummary: local-ollama\nextraction: (none)\nfallback: local-ollama',
      );
      expect(await settings.roles()).toEqual({ summary: 'local-ollama', fallback: 'local-ollama' });
    });

    it('replaces the whole mapping: a role left out is cleared', async () => {
      await providers('roles', 'set', '--summary', 'local-ollama', '--fallback', 'local-ollama');
      await providers('roles', 'set', '--summary', 'local-ollama');
      expect(await settings.roles()).toEqual({ summary: 'local-ollama' });
    });

    it('refuses a provider that does not exist and keeps the old mapping', async () => {
      await providers('roles', 'set', '--summary', 'local-ollama');
      await expect(providers('roles', 'set', '--summary', 'nope')).rejects.toMatchObject({
        code: 'PROVIDER_NOT_FOUND',
      });
      expect(await settings.roles()).toEqual({ summary: 'local-ollama' });
    });

    it('refuses a role that does not exist', async () => {
      await expect(providers('roles', 'set', '--planner', 'local-ollama')).rejects.toMatchObject({
        message: expect.stringContaining('unknown option --planner') as string,
      });
      await expect(providers('roles')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    });
  });

  describe('repo local-only', () => {
    beforeEach(async () => {
      await store.registerRepo({
        repoId: 'host',
        host: 'github',
        gitUrl: 'https://github.com/acme/host.git',
        trackedBranch: 'main',
      });
    });

    it('marks a repo local-only and back, saying what that means', async () => {
      await providers('repo', 'local-only', 'host', 'on');
      expect((await store.getRepo('host'))?.localOnly).toBe(true);
      expect(output.at(-1)).toContain('never be sent to an external provider');
      await providers('repo', 'local-only', 'host', 'off');
      expect((await store.getRepo('host'))?.localOnly).toBe(false);
      expect(output.at(-1)).toContain('no longer local-only');
    });

    it('says so for a repo that is not registered, and for a bad state', async () => {
      await expect(providers('repo', 'local-only', 'nope', 'on')).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
      });
      for (const argv of [
        ['repo', 'local-only', 'host'],
        ['repo', 'local-only', 'host', 'maybe'],
        ['repo', 'other', 'host', 'on'],
        ['repo', 'local-only', 'host', 'on', 'extra'],
      ])
        await expect(providers(...argv), argv.join(' ')).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
        });
    });
  });

  describe('test', () => {
    let llm: FakeLlm;
    beforeEach(async () => {
      llm = await startFakeLlm();
    });
    afterEach(async () => {
      await llm.close();
    });

    it('runs the connection test and prints each check and the speed', async () => {
      define('ollama.json', {
        name: 'local-ollama',
        type: 'openai-compatible',
        baseUrl: llm.baseUrl,
        model: 'fake-model',
        contextWindow: 1,
        maxOutputTokens: 64,
        dataLocation: 'local',
        supportsJsonOutput: true,
      });
      await providers('add', '--file', 'ollama.json');
      output.length = 0;

      await providers('test', 'local-ollama');
      expect(output.slice(0, 3)).toEqual(['ok      auth', 'ok      model', 'ok      round-trip']);
      expect(output[3]).toMatch(/^speed: [\d.]+ tokens per second$/);
    });

    it('fails with the reason when a check fails, and warns that an external provider gets a test prompt', async () => {
      llm.models = ['something-else'];
      define('gateway.json', {
        name: 'gateway',
        type: 'openai-compatible',
        baseUrl: llm.baseUrl,
        model: 'fake-model',
        contextWindow: 1,
        maxOutputTokens: 64,
        dataLocation: 'external',
      });
      await providers('add', '--file', 'gateway.json', '--acknowledge-external');
      output.length = 0;

      await expect(providers('test', 'gateway')).rejects.toMatchObject({
        message: expect.stringContaining('did not pass its connection test') as string,
      });
      expect(output[0]).toBe(
        'this sends a short test prompt to the provider; no repository code is sent',
      );
      expect(said()).toMatch(/FAILED {2}model: .*fake-model is not listed/);
    });

    it('says so for a provider that is not there', async () => {
      await expect(providers('test', 'nope')).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });
    });
  });

  it('prints the usage for no command or an unknown one', async () => {
    for (const argv of [[], ['frobnicate']])
      await expect(providers(...argv)).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        message: expect.stringContaining('usage: providers add') as string,
      });
    await expect(providers('list', 'extra')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('writes nothing outside the providers, roles, secrets and repos', async () => {
    define('ollama.json', {
      name: 'local-ollama',
      type: 'openai-compatible',
      baseUrl: 'http://gpu:11434/v1',
      model: 'qwen',
      contextWindow: 1,
      maxOutputTokens: 1,
      dataLocation: 'local',
    });
    await providers('add', '--file', 'ollama.json');
    expect(await db.collection(COLLECTIONS.reviewRuns).countDocuments()).toBe(0);
    expect(await db.collection(COLLECTIONS.findings).countDocuments()).toBe(0);
  });
});

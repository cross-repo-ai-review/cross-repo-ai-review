import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createProvider,
  providerConfigSchema,
  type ProviderConfig,
} from '../../src/providers/index.js';
import { startFakeAnthropic, type FakeAnthropic } from '../helpers/fake-anthropic.js';
import { reply } from '../helpers/fake-llm.js';

describe('anthropic provider', () => {
  let api: FakeAnthropic;
  beforeAll(async () => {
    api = await startFakeAnthropic();
  });
  afterAll(async () => {
    await api.close();
  });
  beforeEach(() => {
    api.seen.length = 0;
    api.models = ['claude-test'];
    api.onMessages((_req, res) => {
      reply(res, 200, {
        model: 'claude-test',
        content: [{ type: 'text', text: '{"ok":true}' }],
        usage: { input_tokens: 21, output_tokens: 7 },
      });
    });
  });

  const config = (over: Partial<Record<keyof ProviderConfig, unknown>> = {}): ProviderConfig =>
    providerConfigSchema.parse({
      name: 'claude',
      type: 'anthropic',
      baseUrl: api.baseUrl,
      credential: api.key,
      model: 'claude-test',
      contextWindow: 200_000,
      maxOutputTokens: 2048,
      dataLocation: 'external',
      ...over,
    });

  it('sends a Messages API request with the key and version headers, and reads text and tokens', async () => {
    const result = await createProvider(config()).complete({
      system: 'be brief',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 100,
    });

    expect(result).toMatchObject({
      text: '{"ok":true}',
      model: 'claude-test',
      usage: { inputTokens: 21, outputTokens: 7 },
    });
    const seen = api.seen[0];
    expect(seen?.headers).toMatchObject({
      'x-api-key': api.key,
      'anthropic-version': '2023-06-01',
    });
    expect(seen?.body).toEqual({
      model: 'claude-test',
      temperature: 0,
      max_tokens: 100,
      system: 'be brief',
      messages: [{ role: 'user', content: 'hi' }],
    });
  });

  it('uses the configured API version, and never asks for more output than allowed', async () => {
    await createProvider(config({ apiVersion: '2099-01-01' })).complete({
      messages: [],
      maxOutputTokens: 999_999,
    });
    expect(api.seen[0]?.headers['anthropic-version']).toBe('2099-01-01');
    expect(api.seen[0]?.body).toMatchObject({ max_tokens: 2048 });
    expect(api.seen[0]?.body).not.toHaveProperty('system');
  });

  it('tells the model to answer in JSON only when asked for JSON', async () => {
    await createProvider(config()).complete({ system: 'judge', messages: [], json: true });
    expect(api.seen[0]?.body?.system).toMatch(/^judge\n\n.*JSON/s);
  });

  it('joins the text blocks and skips the others', async () => {
    api.onMessages((_req, res) => {
      reply(res, 200, {
        content: [
          { type: 'thinking', thinking: 'hmm', text: 'private reasoning' },
          { type: 'text', text: 'one ' },
          { type: 'text', text: 'two' },
        ],
      });
    });
    const result = await createProvider(config()).complete({ messages: [] });
    expect(result).toMatchObject({ text: 'one two', model: 'claude-test' });
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it('rejects an answer with no text, and one that is not a message', async () => {
    api.onMessages((_req, res) => {
      reply(res, 200, { content: [{ type: 'tool_use' }] });
    });
    await expect(createProvider(config()).complete({ messages: [] })).rejects.toMatchObject({
      code: 'PROVIDER_RESPONSE_INVALID',
    });
    api.onMessages((_req, res) => {
      reply(res, 200, { nothing: true });
    });
    await expect(createProvider(config()).complete({ messages: [] })).rejects.toMatchObject({
      code: 'PROVIDER_RESPONSE_INVALID',
    });
  });

  it('marks overload as retryable and a bad key as not, without echoing the key', async () => {
    api.onMessages((_req, res) => {
      reply(res, 529, { type: 'error', error: { type: 'overloaded_error' } });
    });
    await expect(createProvider(config()).complete({ messages: [] })).rejects.toMatchObject({
      retryable: true,
    });
    const error = await createProvider(config({ credential: 'sk-ant-wrong' }))
      .complete({ messages: [] })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'PROVIDER_REQUEST_FAILED', retryable: false });
    expect((error as Error).message).toContain('HTTP 401');
    expect((error as Error).message).not.toContain('sk-ant-wrong');
  });

  it('refuses to be built without a credential', () => {
    expect(() => createProvider(config({ credential: undefined }))).toThrow(
      expect.objectContaining({ code: 'PROVIDER_CONFIG_INVALID' }) as Error,
    );
  });

  describe('connection test', () => {
    it('checks the key, the model and a round trip', async () => {
      const report = await createProvider(config()).testConnection();
      expect(report.ok).toBe(true);
      expect(report.checks.map((c) => [c.name, c.ok])).toEqual([
        ['auth', true],
        ['model', true],
        ['round-trip', true],
      ]);
      expect(report.tokensPerSecond).toBeGreaterThan(0);
    });

    it('fails auth for a wrong key and skips nothing silently', async () => {
      const report = await createProvider(config({ credential: 'sk-ant-wrong' })).testConnection();
      expect(report.ok).toBe(false);
      expect(report.checks[0]).toMatchObject({ name: 'auth', ok: false });
      expect(JSON.stringify(report)).not.toContain('sk-ant-wrong');
    });

    it('fails the model check for a model the API does not know', async () => {
      const report = await createProvider(config({ model: 'claude-nope' })).testConnection();
      expect(report.checks.find((c) => c.name === 'model')).toMatchObject({ ok: false });
      expect(report.ok).toBe(false);
    });
  });
});

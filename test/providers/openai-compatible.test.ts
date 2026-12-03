import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createProvider,
  providerConfigSchema,
  type ProviderConfig,
} from '../../src/providers/index.js';
import { reply, startFakeLlm, type FakeLlm } from '../helpers/fake-llm.js';

describe('openai-compatible provider', () => {
  let llm: FakeLlm;
  beforeAll(async () => {
    llm = await startFakeLlm();
  });
  afterAll(async () => {
    await llm.close();
  });
  /** The chat requests the fake saw, without the one-time check for Ollama. */
  const chats = () => llm.seen.filter((r) => r.path !== '/api/version');
  beforeEach(() => {
    llm.seen.length = 0;
    llm.ollama = false;
    llm.models = ['fake-model'];
    llm.onChat((_req, res) => {
      reply(res, 200, {
        model: 'fake-model',
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 12, completion_tokens: 5 },
      });
    });
  });

  const config = (over: Partial<Record<keyof ProviderConfig, unknown>> = {}): ProviderConfig =>
    providerConfigSchema.parse({
      name: 'local-ollama',
      type: 'openai-compatible',
      baseUrl: llm.baseUrl,
      model: 'fake-model',
      contextWindow: 32_000,
      maxOutputTokens: 1024,
      supportsJsonOutput: true,
      dataLocation: 'local',
      ...over,
    });

  it('sends the request in the chat format and returns text, tokens and time', async () => {
    const provider = createProvider(config());
    const result = await provider.complete({
      system: 'be brief',
      messages: [{ role: 'user', content: 'hi' }],
      json: true,
      maxOutputTokens: 100,
    });

    expect(result).toMatchObject({
      text: '{"ok":true}',
      model: 'fake-model',
      usage: { inputTokens: 12, outputTokens: 5 },
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(chats()[0]?.body).toMatchObject({
      model: 'fake-model',
      temperature: 0,
      max_tokens: 100,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
    });
  });

  it('never asks for more output than the provider allows, nor for JSON mode it lacks', async () => {
    const provider = createProvider(config({ supportsJsonOutput: false }));
    await provider.complete({ messages: [], json: true, maxOutputTokens: 99_999 });
    expect(chats()[0]?.body).toMatchObject({ max_tokens: 1024 });
    expect(chats()[0]?.body).not.toHaveProperty('response_format');
  });

  it('sends the bearer token only when there is one', async () => {
    await createProvider(config()).complete({ messages: [] });
    await createProvider(config({ credential: 'sk-secret' })).complete({ messages: [] });
    expect(chats().map((r) => r.authorization)).toEqual([undefined, 'Bearer sk-secret']);
  });

  it('marks 429 and 5xx as retryable, other errors not, and never echoes the key', async () => {
    const failWith = (status: number, body: string) => {
      llm.onChat((_req, res) => {
        reply(res, status, body);
      });
    };
    const provider = createProvider(config({ credential: 'sk-secret' }));
    failWith(503, 'overloaded');
    await expect(provider.complete({ messages: [] })).rejects.toMatchObject({
      code: 'PROVIDER_REQUEST_FAILED',
      retryable: true,
    });
    failWith(429, 'slow down');
    await expect(provider.complete({ messages: [] })).rejects.toMatchObject({ retryable: true });
    failWith(401, 'bad key sk-secret');
    const error = await provider.complete({ messages: [] }).catch((e: unknown) => e);
    expect(error).toMatchObject({ retryable: false });
    expect((error as Error).message).toContain('HTTP 401');
    expect((error as Error).message).not.toContain('sk-secret');
  });

  it('rejects an answer that is not the documented shape', async () => {
    llm.onChat((_req, res) => {
      reply(res, 200, { choices: [] });
    });
    await expect(createProvider(config()).complete({ messages: [] })).rejects.toMatchObject({
      code: 'PROVIDER_RESPONSE_INVALID',
    });
    llm.onChat((_req, res) => {
      reply(res, 200, 'not json at all');
    });
    await expect(createProvider(config()).complete({ messages: [] })).rejects.toMatchObject({
      code: 'PROVIDER_RESPONSE_INVALID',
    });
  });

  it('stops waiting after the timeout, and when the caller aborts', async () => {
    llm.onChat(() => undefined); // never answers
    await expect(
      createProvider(config({ timeoutMs: 100 })).complete({ messages: [] }),
    ).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED', retryable: false });
    await expect(
      createProvider(config()).complete({ messages: [], signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' });
  });

  it('reports an unreachable provider as retryable', async () => {
    const dead = createProvider(config({ baseUrl: 'http://127.0.0.1:1/v1' }));
    await expect(dead.complete({ messages: [] })).rejects.toMatchObject({ retryable: true });
  });

  describe('connection test', () => {
    it('passes auth, model and a JSON round trip, and measures speed', async () => {
      const report = await createProvider(config()).testConnection();
      expect(report.ok).toBe(true);
      expect(report.checks.map((c) => [c.name, c.ok])).toEqual([
        ['auth', true],
        ['model', true],
        ['round-trip', true],
      ]);
      expect(report.tokensPerSecond).toBeGreaterThan(0);
    });

    it('fails the model check when the model is not listed, and still tries the round trip', async () => {
      llm.models = ['something-else'];
      const report = await createProvider(config()).testConnection();
      expect(report.ok).toBe(false);
      expect(report.checks.find((c) => c.name === 'model')).toMatchObject({
        ok: false,
        detail: expect.stringContaining('fake-model') as string,
      });
    });

    it('reports a dead provider as failed checks instead of throwing', async () => {
      const report = await createProvider(
        config({ baseUrl: 'http://127.0.0.1:1/v1', credential: 'sk-secret' }),
      ).testConnection();
      expect(report.ok).toBe(false);
      expect(report.checks[0]).toMatchObject({ name: 'auth', ok: false });
      expect(JSON.stringify(report)).not.toContain('sk-secret');
    });
  });

  describe('Ollama', () => {
    beforeEach(() => {
      llm.ollama = true;
    });

    it('asks natively, with the configured context window, since its OpenAI endpoint cannot take one', async () => {
      const provider = createProvider(config({ contextWindow: 32_768 }));
      const result = await provider.complete({
        system: 'be brief',
        messages: [{ role: 'user', content: 'hi' }],
        json: true,
        maxOutputTokens: 100,
      });
      expect(result).toMatchObject({
        text: '{"ok":true}',
        model: 'fake-model',
        usage: { inputTokens: 12, outputTokens: 5 },
      });
      const chat = llm.seen.find((r) => r.path === '/api/chat');
      expect(chat?.body).toEqual({
        model: 'fake-model',
        messages: [
          { role: 'system', content: 'be brief' },
          { role: 'user', content: 'hi' },
        ],
        stream: false,
        options: { num_ctx: 32_768, num_predict: 100, temperature: 0 },
        format: 'json',
      });
      expect(llm.seen.some((r) => r.path === '/v1/chat/completions')).toBe(false);
    });

    it('asks whether it is Ollama once, and not for JSON it lacks', async () => {
      const provider = createProvider(config({ supportsJsonOutput: false }));
      await provider.complete({ messages: [{ role: 'user', content: 'a' }], json: true });
      await provider.complete({ messages: [{ role: 'user', content: 'b' }] });
      expect(llm.seen.map((r) => r.path)).toEqual(['/api/version', '/api/chat', '/api/chat']);
      expect(llm.seen[1]?.body).not.toHaveProperty('format');
    });

    it('rejects a native answer that is not the documented shape', async () => {
      llm.onOllamaChat((_req, res) => {
        reply(res, 200, { done: true });
      });
      const provider = createProvider(config());
      await expect(
        provider.complete({ messages: [{ role: 'user', content: 'x' }] }),
      ).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' });
    });
  });

  it('keeps the OpenAI route for a server that is not Ollama, and asks only once', async () => {
    const provider = createProvider(config());
    await provider.complete({ messages: [{ role: 'user', content: 'a' }] });
    await provider.complete({ messages: [{ role: 'user', content: 'b' }] });
    expect(llm.seen.map((r) => r.path)).toEqual([
      '/api/version',
      '/v1/chat/completions',
      '/v1/chat/completions',
    ]);
  });

  it('validates the config', () => {
    expect(() => config({ name: 'Bad Name' })).toThrow();
    expect(() => config({ contextWindow: 0 })).toThrow();
    expect(config()).toMatchObject({ temperature: 0, timeoutMs: 120_000, maxConcurrency: 1 });
  });
});

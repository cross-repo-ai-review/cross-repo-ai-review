import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { providerConfigSchema, type ProviderConfig } from '../../../src/providers/index.js';
import { createAcmeProvider } from './example-provider.js';

// The worked example of docs/guides/authoring-a-provider.md, against a small fake of its API.

const KEY = 'acme-key-that-must-not-leak';

describe('the authoring guide’s example provider', () => {
  let server: Server;
  let baseUrl: string;
  let seen: { path: string; authorization: string | undefined; body: Record<string, unknown> }[];
  let answer: { status: number; body: unknown };

  beforeAll(async () => {
    server = createServer((req, res) => {
      void bodyOf(req).then((body) => {
        seen.push({ path: req.url ?? '', authorization: req.headers.authorization, body });
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  );
  beforeEach(() => {
    seen = [];
    answer = { status: 200, body: { text: '{"ok":true}', input_tokens: 9, output_tokens: 4 } };
  });

  const config = (over: Partial<Record<keyof ProviderConfig, unknown>> = {}): ProviderConfig =>
    providerConfigSchema.parse({
      name: 'acme',
      type: 'openai-compatible',
      baseUrl,
      credential: KEY,
      model: 'acme-1',
      contextWindow: 8_000,
      maxOutputTokens: 256,
      dataLocation: 'external',
      ...over,
    });

  it('sends the key and one prompt, caps the output and counts the tokens', async () => {
    const result = await createAcmeProvider(config()).complete({
      system: 'be brief',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 5_000,
    });

    expect(result).toMatchObject({
      text: '{"ok":true}',
      model: 'acme-1',
      usage: { inputTokens: 9, outputTokens: 4 },
    });
    expect(seen[0]).toMatchObject({
      path: '/v1/generate',
      authorization: `Bearer ${KEY}`,
      body: { model: 'acme-1', system: 'be brief', prompt: 'user: hi', max_tokens: 256 },
    });
  });

  it('refuses to be built without a credential, in words an admin can act on', () => {
    expect(() => createAcmeProvider(config({ credential: undefined }))).toThrow(
      /needs a credential/,
    );
  });

  it('turns a failing API into a typed error that never holds the key, and retries only what may help', async () => {
    answer = { status: 503, body: `overloaded, your key ${KEY} is fine` };
    const error = (await createAcmeProvider(config())
      .complete({ messages: [{ role: 'user', content: 'x' }] })
      .catch((e: unknown) => e)) as Error;
    expect(error).toMatchObject({ code: 'PROVIDER_REQUEST_FAILED', retryable: true });
    expect(error.message).not.toContain(KEY);

    answer = { status: 401, body: { error: 'bad key' } };
    await expect(
      createAcmeProvider(config()).complete({ messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toMatchObject({ retryable: false });
  });

  it('rejects an answer that is not the API’s, as an invalid response', async () => {
    answer = { status: 200, body: { unexpected: true } };
    await expect(
      createAcmeProvider(config()).complete({ messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' });
  });

  it('reports a connection test as checks, and does not throw when the provider is down', async () => {
    const good = await createAcmeProvider(config()).testConnection();
    expect(good.ok).toBe(true);
    expect(good.checks.map((c) => [c.name, c.ok])).toEqual([
      ['auth', true],
      ['round-trip', true],
    ]);

    answer = { status: 401, body: { error: 'bad key' } };
    const bad = await createAcmeProvider(config()).testConnection();
    expect(bad.ok).toBe(false);
    expect(bad.checks.find((c) => c.name === 'auth')).toMatchObject({ ok: false });
    expect(JSON.stringify(bad)).not.toContain(KEY);
  });

  it('is shown in full in the guide', async () => {
    const guide = await readFile('docs/guides/authoring-a-provider.md', 'utf8');
    const code = (await readFile('test/providers/authoring/example-provider.ts', 'utf8')).trim();
    expect(guide).toContain(code);
  });
});

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
}

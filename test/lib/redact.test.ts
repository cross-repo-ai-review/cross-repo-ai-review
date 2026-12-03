import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/lib/logger.js';
import { isSecretKey, redactDeep, scrubUrls } from '../../src/lib/redact.js';

describe('isSecretKey', () => {
  it.each([
    'token',
    'apiKey',
    'api_key',
    'API-KEY',
    'clientSecret',
    'refreshToken',
    'csrfToken',
    'password',
    'Authorization',
    'set-cookie',
    'privateKey',
    'passphrase',
    'credentials',
  ])('treats %s as a secret', (key) => {
    expect(isSecretKey(key)).toBe(true);
  });

  it.each([
    'tokens',
    'inputTokens',
    'maxTokens',
    'tokenCount',
    'key',
    'cacheKey',
    'repoId',
    'path',
  ])('does not take %s for one', (key) => {
    expect(isSecretKey(key)).toBe(false);
  });
});

describe('scrubUrls', () => {
  it('takes the user and password out of a URL, wherever it is in the text', () => {
    expect(scrubUrls('clone https://x-access-token:ghs_abc@github.com/a/b.git failed')).toBe(
      'clone https://[redacted]@github.com/a/b.git failed',
    );
    expect(scrubUrls('ssh://git:pw@host/x and https://user@host/y')).toBe(
      'ssh://[redacted]@host/x and https://[redacted]@host/y',
    );
  });
  it('leaves a URL without credentials and text with an at sign alone', () => {
    expect(scrubUrls('see https://github.com/a/b and mail me@example.com')).toBe(
      'see https://github.com/a/b and mail me@example.com',
    );
  });
});

describe('redactDeep', () => {
  it('replaces secrets at any depth, in arrays too, and does not change its input', () => {
    const input = { a: { b: { c: { token: 'T' } } }, list: [{ password: 'P', ok: 1 }], n: 3 };
    const out = redactDeep(input);
    expect(out).toEqual({
      a: { b: { c: { token: '[redacted]' } } },
      list: [{ password: '[redacted]', ok: 1 }],
      n: 3,
    });
    expect(input.a.b.c.token).toBe('T');
  });

  it('keeps the counts a model call logs, and leaves dates and cycles alone', () => {
    const when = new Date(0);
    const loop: Record<string, unknown> = { when, tokens: { input: 1, output: 2 } };
    loop['self'] = loop;
    const out = redactDeep(loop) as Record<string, unknown>;
    expect(out['tokens']).toEqual({ input: 1, output: 2 });
    expect(out['when']).toBe(when);
    expect(() => JSON.stringify({ ...out, self: undefined })).not.toThrow();
  });

  it('does not walk without end', () => {
    let deep: Record<string, unknown> = { token: 'T' };
    for (let i = 0; i < 20; i += 1) deep = { next: deep };
    expect(() => redactDeep(deep)).not.toThrow();
  });
});

describe('the logger', () => {
  const lines: string[] = [];
  const log = createLogger(
    'info',
    new Writable({
      write(chunk: Buffer, _enc: string, done: () => void) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );

  it('cleans a real error and the message too, where a failed clone or request puts a URL', () => {
    const before = lines.length;
    const failure = new Error('git clone https://x-access-token:LEAK-6@github.com/a/b.git failed');
    log.error({ err: failure }, 'clone failed https://u:LEAK-7@h/x');
    log.info('plain https://u:LEAK-8@h/x');
    const text = lines.slice(before).join('');
    for (const n of [6, 7, 8]) expect(text).not.toContain(`LEAK-${String(n)}`);
    expect(text).toContain('clone failed');
    expect(text).toContain('plain');
  });

  it('writes no credential under a secret-looking name, however deep, or in a URL', () => {
    log.info(
      {
        provider: { apiKey: 'LEAK-1' },
        mail: { clientSecret: 'LEAK-2', refreshToken: 'LEAK-3' },
        err: {
          message: 'failed https://u:LEAK-4@host/x',
          config: { headers: { Authorization: 'LEAK-5' } },
        },
        usage: { tokens: { input: 5, output: 6 } },
      },
      'a call went wrong',
    );
    const text = lines.join('');
    for (let i = 1; i <= 5; i += 1) expect(text).not.toContain(`LEAK-${String(i)}`);
    expect(text).toContain('"input":5');
    expect(text).toContain('a call went wrong');
  });
});

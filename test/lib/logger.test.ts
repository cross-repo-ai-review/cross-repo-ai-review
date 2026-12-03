import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/lib/logger.js';

function capture() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk.toString());
      done();
    },
  });
  return { log: createLogger('info', stream), output: () => chunks.join('') };
}

describe('logger redaction', () => {
  const SECRET = 'ghs_THIS-MUST-NEVER-APPEAR';

  it.each([
    ['a token', { token: SECRET }],
    ['a nested token', { auth: { token: SECRET } }],
    ['a private key', { privateKey: SECRET }],
    ['a provider credential', { credential: SECRET }],
    ['a nested provider credential', { provider: { credential: SECRET } }],
    ['a nested private key', { app: { privateKey: SECRET } }],
    ['a password', { password: SECRET }],
    ['a nested secret', { settings: { secret: SECRET } }],
    ['an authorization header', { req: { headers: { authorization: `Bearer ${SECRET}` } } }],
    ['a cookie', { req: { headers: { cookie: `session=${SECRET}` } } }],
  ])('hides %s', (_name, fields) => {
    const { log, output } = capture();
    log.info(fields, 'something happened');
    expect(output()).not.toContain(SECRET);
    expect(output()).toContain('[redacted]');
    expect(output()).toContain('something happened');
  });

  it('keeps everything else', () => {
    const { log, output } = capture();
    log.info({ repoId: 'host', attempt: 2 }, 'scan finished');
    expect(JSON.parse(output())).toMatchObject({
      repoId: 'host',
      attempt: 2,
      msg: 'scan finished',
    });
  });
});

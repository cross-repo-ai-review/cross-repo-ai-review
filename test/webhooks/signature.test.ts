import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hasSignatureShape, verifySignature } from '../../src/webhooks/signature.js';

const SECRET = 's'.repeat(40);
const sign = (body: Buffer | string, secret = SECRET) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

describe('webhook signature', () => {
  const body = Buffer.from('{"zen":"Keep it logically awesome."}\n');

  it('accepts the HMAC-SHA256 of the exact body', () => {
    expect(verifySignature(SECRET, body, sign(body))).toBe(true);
  });

  it('refuses another secret, a changed body, and a body re-serialised from its parsed form', () => {
    expect(verifySignature(SECRET, body, sign(body, 'x'.repeat(40)))).toBe(false);
    expect(verifySignature(SECRET, Buffer.from('{"zen":"x"}\n'), sign(body))).toBe(false);
    const spaced = Buffer.from('{ "a": 1 }');
    expect(
      verifySignature(
        SECRET,
        Buffer.from(JSON.stringify(JSON.parse(spaced.toString()))),
        sign(spaced),
      ),
    ).toBe(false);
  });

  it('signs bytes, not characters', () => {
    const utf8 = Buffer.from('{"name":"zoë ✓"}', 'utf8');
    expect(verifySignature(SECRET, utf8, sign(utf8))).toBe(true);
    expect(verifySignature(SECRET, Buffer.from(utf8.toString('utf8'), 'latin1'), sign(utf8))).toBe(
      false,
    );
  });

  it('refuses headers that are not a lowercase sha256 hex digest', () => {
    const good = sign(body);
    const digest = good.slice('sha256='.length);
    for (const header of [
      undefined,
      '',
      'sha256=',
      digest,
      `sha1=${digest}`,
      `SHA256=${digest}`,
      `sha256=${digest.toUpperCase()}`,
      `sha256=${digest.slice(1)}`,
      `sha256=${digest}0`,
      `sha256=${digest.slice(0, 63)}g`,
      ` ${good}`,
      `${good} `,
      `${good}\n`,
    ])
      expect(verifySignature(SECRET, body, header), String(header)).toBe(false);
  });

  it('recognises the shape without a secret', () => {
    expect(hasSignatureShape(sign(body))).toBe(true);
    expect(hasSignatureShape(undefined)).toBe(false);
    expect(hasSignatureShape('sha256=abc')).toBe(false);
  });

  it('accepts an empty body signed correctly, and refuses it signed for another', () => {
    expect(verifySignature(SECRET, Buffer.alloc(0), sign(''))).toBe(true);
    expect(verifySignature(SECRET, Buffer.alloc(0), sign(body))).toBe(false);
  });
});

import { createHmac, timingSafeEqual } from 'node:crypto';

const PREFIX = 'sha256=';
const HEX_DIGEST = /^[0-9a-f]{64}$/;

/** True when the header has the shape GitHub sends, so a request without one is refused before any secret is read. */
export function hasSignatureShape(header: string | undefined): header is string {
  return (
    header !== undefined &&
    header.startsWith(PREFIX) &&
    HEX_DIGEST.test(header.slice(PREFIX.length))
  );
}

/**
 * Checks `X-Hub-Signature-256`: the HMAC-SHA256 of the raw request body under the webhook
 * secret. The comparison takes the same time wherever the two differ, and the body is the exact
 * bytes received, never a parsed and re-serialised copy.
 */
export function verifySignature(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!hasSignatureShape(header)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(header.slice(PREFIX.length), 'hex'));
}

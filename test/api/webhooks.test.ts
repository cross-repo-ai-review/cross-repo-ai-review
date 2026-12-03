import { createHmac } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { WEBHOOK_BODY_LIMIT } from '../../src/api/webhooks/routes.js';
import { WebhookNotConfiguredError, WebhookSignatureError } from '../../src/webhooks/errors.js';
import type { GitHubWebhookService, WebhookDelivery } from '../../src/webhooks/github.js';
import { verifySignature } from '../../src/webhooks/signature.js';
import { createTestApp } from '../helpers/app.js';

const SECRET = 'a-webhook-secret-of-at-least-32-characters';
const sign = (body: Buffer | string) =>
  `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

/** Checks the signature the way the real service does, over what the route hands it. */
function recording(outcome: Awaited<ReturnType<GitHubWebhookService['handle']>>) {
  const seen: WebhookDelivery[] = [];
  const webhooks: GitHubWebhookService = {
    handle: (delivery) => {
      seen.push(delivery);
      if (!verifySignature(SECRET, delivery.body, delivery.signature))
        return Promise.reject(new WebhookSignatureError());
      return Promise.resolve(outcome);
    },
  };
  return { seen, webhooks };
}

describe('POST /webhooks/github', () => {
  it('hands the service the exact bytes, so a signature over odd JSON still verifies', async () => {
    const { seen, webhooks } = recording({ status: 'pong' });
    // Whitespace, key order, escapes and non-ASCII: all lost if the body were parsed first.
    const raw = '{ "zen" :  "caf\\u00e9 ✓",\n "b":1, "a":2 }\n';
    const res = await request(createTestApp({ webhooks }))
      .post('/webhooks/github')
      .set('content-type', 'application/json')
      .set('x-github-event', 'ping')
      .set('x-github-delivery', 'abc')
      .set('x-hub-signature-256', sign(raw))
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'pong' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body.toString('utf8')).toBe(raw);
    expect(seen[0]).toMatchObject({ event: 'ping', delivery: 'abc', signature: sign(raw) });
  });

  it('answers 202 for a queued scan and 200 for anything else it accepts', async () => {
    const queued = recording({ status: 'queued', scans: [] });
    const res = await request(createTestApp({ webhooks: queued.webhooks }))
      .post('/webhooks/github')
      .set('x-hub-signature-256', sign('{}'))
      .set('content-type', 'application/json')
      .send('{}');
    expect(res.status).toBe(202);
    const ignored = recording({ status: 'ignored', reason: 'x' });
    const res2 = await request(createTestApp({ webhooks: ignored.webhooks }))
      .post('/webhooks/github')
      .set('x-hub-signature-256', sign('{}'))
      .set('content-type', 'application/json')
      .send('{}');
    expect(res2.status).toBe(200);
  });

  it('reads the body whatever its content type, since the signature covers bytes, not a format', async () => {
    const { seen, webhooks } = recording({ status: 'pong' });
    const app = createTestApp({ webhooks });
    for (const type of [
      'application/x-www-form-urlencoded',
      'text/plain',
      'application/octet-stream',
    ]) {
      const body = `payload=%7B%7D&type=${type}`;
      const res = await request(app)
        .post('/webhooks/github')
        .set('content-type', type)
        .set('x-hub-signature-256', sign(body))
        .send(body);
      expect(res.status, type).toBe(200);
    }
    expect(seen).toHaveLength(3);
  });

  it('answers 401 in the API error shape for a bad signature, and 503 while not set up', async () => {
    const { webhooks } = recording({ status: 'pong' });
    const bad = await request(createTestApp({ webhooks }))
      .post('/webhooks/github')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', `sha256=${'0'.repeat(64)}`)
      .send('{}');
    expect(bad.status).toBe(401);
    expect(bad.body).toMatchObject({ error: { code: 'WEBHOOK_SIGNATURE_INVALID' } });
    expect(JSON.stringify(bad.body)).not.toContain(SECRET);

    const off = await request(
      createTestApp({
        webhooks: { handle: () => Promise.reject(new WebhookNotConfiguredError()) },
      }),
    )
      .post('/webhooks/github')
      .send('{}');
    expect(off.status).toBe(503);
    // Like every 5xx, the reason stays in the hub's log and is not sent to the caller.
    expect(off.body).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
  });

  it('refuses a body over the limit with 413 before any signature work', async () => {
    const { seen, webhooks } = recording({ status: 'pong' });
    const res = await request(createTestApp({ webhooks }))
      .post('/webhooks/github')
      .set('content-type', 'application/json')
      .send(Buffer.alloc(Number.parseInt(WEBHOOK_BODY_LIMIT, 10) * 1024 * 1024 + 1, 'a'));
    expect(res.status).toBe(413);
    expect(seen).toEqual([]);
  });

  it('hands over an empty body when none was sent, and the service refuses it', async () => {
    const { seen, webhooks } = recording({ status: 'pong' });
    const res = await request(createTestApp({ webhooks })).post('/webhooks/github');
    expect(res.status).toBe(401);
    expect(seen[0]?.body.length).toBe(0);
  });

  it('only accepts POST', async () => {
    const { webhooks } = recording({ status: 'pong' });
    const app = createTestApp({ webhooks });
    expect((await request(app).get('/webhooks/github')).status).toBe(404);
    expect((await request(app).put('/webhooks/github').send('{}')).status).toBe(404);
  });

  it('is throttled like the rest of the hub', async () => {
    const { webhooks } = recording({ status: 'pong' });
    const app = createTestApp({
      webhooks,
      config: { rateLimit: { windowMs: 60_000, max: 2 } },
    });
    const send = () =>
      request(app)
        .post('/webhooks/github')
        .set('content-type', 'application/json')
        .set('x-hub-signature-256', sign('{}'))
        .send('{}');
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(429);
  });

  it('leaves the JSON API on its own, smaller body limit', async () => {
    const { webhooks } = recording({ status: 'pong' });
    const res = await request(createTestApp({ webhooks }))
      .post('/api/v1/consumers')
      .set('content-type', 'application/json')
      .send(JSON.stringify({ pad: 'x'.repeat(5_000) }));
    expect(res.status).toBe(413);
  });
});

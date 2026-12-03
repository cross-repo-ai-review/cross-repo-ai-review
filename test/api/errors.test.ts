import express from 'express';
import { pinoHttp } from 'pino-http';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { errorHandler } from '../../src/api/middleware/errors.js';
import { genReqId } from '../../src/api/middleware/request-id.js';
import { errorResponseSchema } from '../../src/api/schemas/error.js';
import { AppError } from '../../src/lib/errors.js';
import { createTestApp, silentLogger, testConfig } from '../helpers/app.js';

function appThatThrows(err: unknown) {
  const app = express();
  app.use(pinoHttp({ logger: silentLogger, genReqId }));
  app.get('/boom', () => {
    throw err;
  });
  app.use(errorHandler);
  return app;
}

describe('request ids', () => {
  it('generates one and returns it in the header and the error body', async () => {
    const res = await request(createTestApp()).get('/nope');
    const id = res.headers['x-request-id'];
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(errorResponseSchema.parse(res.body).error.requestId).toBe(id);
  });

  it('reuses a safe caller-supplied id', async () => {
    const res = await request(createTestApp()).get('/healthz').set('x-request-id', 'trace-123');
    expect(res.headers['x-request-id']).toBe('trace-123');
  });

  it('replaces an unsafe caller-supplied id', async () => {
    const res = await request(createTestApp()).get('/healthz').set('x-request-id', 'a b<script>');
    expect(res.headers['x-request-id']).not.toBe('a b<script>');
  });
});

describe('error shape', () => {
  it('returns 404 NOT_FOUND for unknown routes', async () => {
    const res = await request(createTestApp()).get('/api/v1/unknown');
    expect(res.status).toBe(404);
    expect(errorResponseSchema.parse(res.body).error.code).toBe('NOT_FOUND');
  });

  it('returns 400 INVALID_JSON for a malformed body', async () => {
    const res = await request(createTestApp())
      .post('/api/v1/anything')
      .set('content-type', 'application/json')
      .send('{"broken":');
    expect(res.status).toBe(400);
    expect(errorResponseSchema.parse(res.body).error.code).toBe('INVALID_JSON');
  });

  it('returns 413 PAYLOAD_TOO_LARGE above the body limit', async () => {
    const res = await request(createTestApp())
      .post('/api/v1/anything')
      .send({ data: 'x'.repeat(2_000) });
    expect(res.status).toBe(413);
    expect(errorResponseSchema.parse(res.body).error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('returns 429 RATE_LIMITED past the limit', async () => {
    const app = createTestApp({ config: { rateLimit: { windowMs: 60_000, max: 1 } } });
    await request(app).get('/api/v1/anything');
    const res = await request(app).get('/api/v1/anything');
    expect(res.status).toBe(429);
    expect(errorResponseSchema.parse(res.body).error.code).toBe('RATE_LIMITED');
  });

  it('reads the limit again at each request, so a change applies at once, in the same window', async () => {
    let max = 1;
    const config = { rateLimit: { windowMs: 60_000, max: 1 } };
    const app = createTestApp({
      config,
      live: () => ({ ...testConfig, ...config, rateLimit: { windowMs: 60_000, max } }),
    });
    expect((await request(app).get('/api/v1/anything')).status).not.toBe(429);
    expect((await request(app).get('/api/v1/anything')).status).toBe(429);
    // Raised while the hub runs: the same address is let through again, with no restart.
    max = 100;
    expect((await request(app).get('/api/v1/anything')).status).not.toBe(429);
    // And lowered again: it is refused again.
    max = 1;
    expect((await request(app).get('/api/v1/anything')).status).toBe(429);
  });

  it('passes through the code and message of a client AppError', async () => {
    const res = await request(
      appThatThrows(new AppError('REPO_NOT_FOUND', 'No such repo', 404)),
    ).get('/boom');
    expect(res.status).toBe(404);
    expect(errorResponseSchema.parse(res.body).error).toMatchObject({
      code: 'REPO_NOT_FOUND',
      message: 'No such repo',
    });
  });

  it('hides the details of unexpected errors', async () => {
    const res = await request(appThatThrows(new Error('connection string mongodb://secret'))).get(
      '/boom',
    );
    expect(res.status).toBe(500);
    const { error } = errorResponseSchema.parse(res.body);
    expect(error).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Internal server error' });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('hides the message of a server-side AppError but keeps its status', async () => {
    const res = await request(
      appThatThrows(new AppError('UPSTREAM', 'GitHub token abc123', 502)),
    ).get('/boom');
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain('abc123');
  });

  it('sets security headers', async () => {
    const res = await request(createTestApp()).get('/healthz');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

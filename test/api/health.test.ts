import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { healthResponseSchema, readinessResponseSchema } from '../../src/api/health/schemas.js';
import { createTestApp } from '../helpers/app.js';

const up = (name: string) => ({ name, check: () => Promise.resolve() });
const down = (name: string) => ({ name, check: () => Promise.reject(new Error('refused')) });
const hanging = (name: string) => ({ name, check: () => new Promise<void>(() => undefined) });

describe('GET /healthz', () => {
  it('returns ok without checking dependencies', async () => {
    const res = await request(createTestApp({ probes: [down('mongodb')] })).get('/healthz');
    expect(res.status).toBe(200);
    expect(healthResponseSchema.parse(res.body)).toEqual({ status: 'ok' });
  });
});

describe('GET /readyz', () => {
  it('returns 200 when every probe is up', async () => {
    const res = await request(createTestApp({ probes: [up('mongodb'), up('redis')] })).get(
      '/readyz',
    );
    expect(res.status).toBe(200);
    expect(readinessResponseSchema.parse(res.body)).toEqual({
      status: 'ready',
      checks: [
        { name: 'mongodb', status: 'up' },
        { name: 'redis', status: 'up' },
      ],
    });
  });

  it('returns 503 and names the failing probe', async () => {
    const res = await request(createTestApp({ probes: [up('mongodb'), down('redis')] })).get(
      '/readyz',
    );
    expect(res.status).toBe(503);
    const body = readinessResponseSchema.parse(res.body);
    expect(body.status).toBe('not_ready');
    expect(body.checks).toContainEqual({ name: 'redis', status: 'down' });
  });

  it('treats a probe that never answers as down', async () => {
    const res = await request(createTestApp({ probes: [hanging('mongodb')] })).get('/readyz');
    expect(res.status).toBe(503);
    expect(readinessResponseSchema.parse(res.body).checks).toEqual([
      { name: 'mongodb', status: 'down' },
    ]);
  });

  it('does not leak the failure reason', async () => {
    const res = await request(createTestApp({ probes: [down('mongodb')] })).get('/readyz');
    expect(JSON.stringify(res.body)).not.toContain('refused');
  });

  it('is not rate limited', async () => {
    const app = createTestApp({ config: { rateLimit: { windowMs: 60_000, max: 1 } } });
    for (let i = 0; i < 3; i++) {
      expect((await request(app).get('/readyz')).status).toBe(200);
    }
  });
});

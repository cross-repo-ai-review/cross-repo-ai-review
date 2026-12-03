import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(deps: Record<string, string>, files: Record<string, string>) {
  const pkg = JSON.stringify({ name: 'svc', dependencies: deps });
  const repo = memoryRepo(new Map(Object.entries({ 'package.json': pkg, ...files })));
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['http-node']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
const sig = (r: Awaited<ReturnType<typeof scan>>, name: string) =>
  r.exposes.find((e) => e.name === name)?.signature as Record<string, unknown> | undefined;

describe('http-node: what a route declares it takes and answers with', () => {
  it('Fastify: a JSON Schema body with its required fields, and only the success responses', async () => {
    const result = await scan(
      { fastify: '^5.0.0' },
      {
        'app.js': `const app = require('fastify')();
const orderBody = {
  type: 'object',
  required: ['sku', 'lines'],
  properties: {
    sku: { type: 'string' },
    note: { type: 'string' },
    lines: { type: 'array', items: { type: 'object', required: ['qty'], properties: { qty: { type: 'integer' } } } },
  },
};
app.post('/orders', {
  schema: {
    body: orderBody,
    response: {
      201: { type: 'object', properties: { id: { type: 'string' }, total: { type: 'number' } } },
      400: { type: 'object', properties: { message: { type: 'string' } } },
    },
  },
}, async () => ({}));
app.route({
  method: 'GET',
  url: '/orders/:id',
  schema: { response: { '2xx': { type: 'object', properties: { id: { type: 'string' }, state: { type: 'string' } } } } },
  handler: async () => ({}),
});`,
      },
    );
    expect(sig(result, 'POST /orders')).toMatchObject({
      requestFields: ['lines', 'lines[].qty', 'note', 'sku'],
      requiredRequestFields: ['lines', 'lines[].qty', 'sku'],
      responseFields: ['id', 'total'],
    });
    expect(sig(result, 'GET /orders/{id}')).toMatchObject({ responseFields: ['id', 'state'] });
  });

  it('Fastify with TypeBox, also from another file', async () => {
    const result = await scan(
      { fastify: '^5.0.0', '@sinclair/typebox': '^0.32.0' },
      {
        'schemas.ts': `import { Type } from '@sinclair/typebox';
export const User = Type.Object({ id: Type.String(), email: Type.String(), nick: Type.Optional(Type.String()) });`,
        'app.ts': `import Fastify from 'fastify';
import { User } from './schemas';
const app = Fastify();
app.post('/users', { schema: { body: User, response: { 200: User } } }, async () => ({}));`,
      },
    );
    expect(sig(result, 'POST /users')).toMatchObject({
      requestFields: ['email', 'id', 'nick'],
      requiredRequestFields: ['email', 'id'],
      responseFields: ['email', 'id', 'nick'],
    });
  });

  it('Express: Response<Dto> on the response parameter; Fastify: the type a handler returns', async () => {
    const result = await scan(
      { express: '^4.21.0', fastify: '^5.0.0' },
      {
        'types.ts':
          'export interface Invoice { id: string; amount: number; lines: { sku: string }[] }',
        'express.ts': `import express, { type Request, type Response } from 'express';
import type { Invoice } from './types';
const app = express();
app.get('/invoices/:id', (req: Request, res: Response<Invoice>) => { res.json(load(req.params.id)); });`,
        'fastify.ts': `import Fastify from 'fastify';
import type { Invoice } from './types';
const f = Fastify();
f.get('/v2/invoices/:id', async (request): Promise<Invoice> => load(request.params));`,
      },
    );
    const fields = ['amount', 'id', 'lines', 'lines[].sku'];
    expect(sig(result, 'GET /invoices/{id}')).toMatchObject({ responseFields: fields });
    expect(sig(result, 'GET /v2/invoices/{id}')).toMatchObject({ responseFields: fields });
  });

  it('reads the query a route declares, and which parameters it requires', async () => {
    const fastify = await scan(
      { fastify: '^5.0.0' },
      {
        'app.js': `const app = require('fastify')();
app.get('/f', { schema: { querystring: { type: 'object', required: ['tenant'], properties: { tenant: { type: 'string' }, page: { type: 'integer' } } } } }, async () => ({}));`,
      },
    );
    expect(sig(fastify, 'GET /f')).toMatchObject({
      queryParams: ['page', 'tenant'],
      requiredQueryParams: ['tenant'],
    });
    const express = await scan(
      { express: '^5.0.0', celebrate: '^15.0.0', joi: '^17.0.0' },
      {
        'app.ts': `import express, { Request, Response } from 'express';
import { celebrate, Joi, Segments } from 'celebrate';
const app = express();
interface Filter { status: string; page?: number }
app.get('/typed', (req: Request<{}, {}, {}, Filter>, res: Response) => res.json({}));
app.get('/joi', celebrate({ [Segments.QUERY]: Joi.object({ q: Joi.string().required(), limit: Joi.number() }) }), (req, res) => res.json({}));`,
      },
    );
    expect(sig(express, 'GET /typed')).toMatchObject({
      queryParams: ['page', 'status'],
      requiredQueryParams: ['status'],
    });
    expect(sig(express, 'GET /joi')).toMatchObject({
      queryParams: ['limit', 'q'],
      requiredQueryParams: ['q'],
    });
    const hono = await scan(
      { hono: '^4.6.0', zod: '^3.23.0', '@hono/zod-validator': '^0.4.0' },
      {
        'app.ts': `import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
const app = new Hono();
app.get('/z', zValidator('query', z.object({ page: z.string().optional(), id: z.string() })), (c) => c.json({}));
app.post('/b', zValidator('json', z.object({ name: z.string() })), (c) => c.json({}));`,
      },
    );
    expect(sig(hono, 'GET /z')).toMatchObject({
      queryParams: ['id', 'page'],
      requiredQueryParams: ['id'],
    });
    expect(sig(hono, 'POST /b')).not.toHaveProperty('queryParams');
  });
});

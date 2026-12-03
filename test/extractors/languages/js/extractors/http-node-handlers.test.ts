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
const signatures = (r: Awaited<ReturnType<typeof scan>>) =>
  Object.fromEntries(r.exposes.map((e) => [e.name, e.signature]));

describe('http-node: what handlers of Fastify, Koa, Hono and Hapi read and send', () => {
  it('Fastify: the body through destructuring and a helper, headers, codes, and what is returned or sent', async () => {
    const result = await scan(
      { fastify: '^5.0.0' },
      {
        'app.js': `import Fastify from 'fastify';
import { price } from './price';
const app = Fastify();
app.post('/orders', async (request, reply) => {
  const { sku, lines } = request.body;
  for (const line of lines) price(line);
  if (!request.headers.authorization) return reply.code(401).send({ error: 'no' });
  reply.status(201);
  return { id: 1, sku, total: 2 };
});
app.route({ method: 'GET', url: '/orders/:id', handler: (request, reply) => reply.send({ id: request.params.id, state: 'open' }) });`,
        'price.js': 'export function price(line) { return line.unitPrice * line.quantity; }',
      },
    );
    expect(signatures(result)).toEqual({
      'POST /orders': {
        method: 'POST',
        path: '/orders',
        params: [],
        statuses: [201, 401],
        requestHeaders: ['authorization'],
        requestFields: ['lines', 'lines[].quantity', 'lines[].unitPrice', 'sku'],
        responseFields: ['id', 'sku', 'total'],
      },
      'GET /orders/{id}': {
        method: 'GET',
        path: '/orders/{id}',
        params: ['id'],
        responseFields: ['id', 'state'],
      },
    });
  });

  it('Koa: ctx.request.body, ctx.get, ctx.status, ctx.throw and ctx.body', async () => {
    const result = await scan(
      { koa: '^2.15.0', '@koa/router': '^12.0.0' },
      {
        'app.js': `const Router = require('@koa/router');
const router = new Router();
router.post('/users', async (ctx) => {
  const email = ctx.request.body.email;
  if (!ctx.get('X-Tenant')) ctx.throw(400);
  ctx.status = 201;
  ctx.body = { id: 7, email };
});`,
      },
    );
    expect(signatures(result)['POST /users']).toEqual({
      method: 'POST',
      path: '/users',
      params: [],
      statuses: [201, 400],
      requestHeaders: ['x-tenant'],
      requestFields: ['email'],
      responseFields: ['email', 'id'],
    });
  });

  it('Hono: await c.req.json(), c.req.header, and c.json with its status', async () => {
    const result = await scan(
      { hono: '^4.0.0' },
      {
        'app.ts': `import { Hono } from 'hono';
const app = new Hono();
app.post('/carts', async (c) => {
  const { items } = await c.req.json();
  const token = c.req.header('Authorization');
  if (!token) return c.json({ error: 'auth' }, 401);
  if (items.length === 0) return c.notFound();
  return c.json({ cartId: 'c1', count: items.length }, 201);
});`,
      },
    );
    expect(signatures(result)['POST /carts']).toEqual({
      method: 'POST',
      path: '/carts',
      params: [],
      statuses: [201, 401, 404],
      requestHeaders: ['authorization'],
      requestFields: ['items'],
      responseFields: ['cartId', 'count'],
    });
  });

  it('Hapi: request.payload, h.response(…).code(…), Boom, and the handler in options', async () => {
    const result = await scan(
      { '@hapi/hapi': '^21.0.0' },
      {
        'app.js': `const Hapi = require('@hapi/hapi');
const Boom = require('@hapi/boom');
const server = Hapi.server();
server.route({
  method: 'POST',
  path: '/invoices',
  options: {
    handler: (request, h) => {
      const { amount, currency } = request.payload;
      if (!request.headers['x-account']) throw Boom.unauthorized();
      return h.response({ invoiceId: 'i1', amount }).code(201);
    },
  },
});
server.route({ method: 'GET', path: '/health', handler: () => ({ ok: true }) });`,
      },
    );
    expect(signatures(result)).toEqual({
      'POST /invoices': {
        method: 'POST',
        path: '/invoices',
        params: [],
        statuses: [201, 401],
        requestHeaders: ['x-account'],
        requestFields: ['amount', 'currency'],
        responseFields: ['amount', 'invoiceId'],
      },
      'GET /health': { method: 'GET', path: '/health', params: [], responseFields: ['ok'] },
    });
  });

  it('keeps an error response out of the response fields, and reads nothing it cannot tell', async () => {
    const result = await scan(
      { fastify: '^5.0.0' },
      {
        'app.js': `const app = require('fastify')();
app.get('/a', async (request, reply) => { reply.code(404).send({ message: 'gone' }); });
app.get('/b', handlerFromSomewhere);`,
      },
    );
    expect(signatures(result)['GET /a']).toEqual({
      method: 'GET',
      path: '/a',
      params: [],
      statuses: [404],
    });
    expect(signatures(result)['GET /b']).toEqual({ method: 'GET', path: '/b', params: [] });
  });

  it('reads the query parameters a handler reads, in each framework', async () => {
    const q = (r: Awaited<ReturnType<typeof scan>>, name: string) =>
      (signatures(r)[name] as { queryParams?: string[] } | undefined)?.queryParams;
    const express = await scan(
      { express: '^5.0.0' },
      {
        'app.js': `const express = require('express');
const app = express();
app.get('/orders', (req, res) => {
  const { status, page } = req.query;
  res.json({ sort: req.query.sort, limit: req.query['limit'] });
});`,
      },
    );
    expect(q(express, 'GET /orders')).toEqual(['limit', 'page', 'sort', 'status']);
    const fastify = await scan(
      { fastify: '^5.0.0' },
      {
        'app.js': `const app = require('fastify')();\napp.get('/a', async (request) => ({ q: request.query.q }));`,
      },
    );
    expect(q(fastify, 'GET /a')).toEqual(['q']);
    const koa = await scan(
      { koa: '^2.15.0', '@koa/router': '^12.0.1' },
      {
        'app.js': `const Router = require('@koa/router');
const router = new Router();
router.get('/k', async (ctx) => { const { from } = ctx.query; ctx.body = { to: ctx.request.query.to, from }; });`,
      },
    );
    expect(q(koa, 'GET /k')).toEqual(['from', 'to']);
    const hono = await scan(
      { hono: '^4.6.0' },
      {
        'app.ts': `import { Hono } from 'hono';
const app = new Hono();
app.get('/h', (c) => c.json({ page: c.req.query('page') }));`,
      },
    );
    expect(q(hono, 'GET /h')).toEqual(['page']);
    const hapi = await scan(
      { '@hapi/hapi': '^21.0.0' },
      {
        'app.js': `const Hapi = require('@hapi/hapi');
const server = Hapi.server();
server.route({ method: 'GET', path: '/p', handler: (request) => ({ n: request.query.n }) });`,
      },
    );
    expect(q(hapi, 'GET /p')).toEqual(['n']);
  });
});

import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';
import { routeOf } from '../../../../../src/extractors/languages/js/extractors/http-node/file-routes.js';
import { toTemplate } from '../../../../../src/extractors/languages/js/extractors/http-node/path-template.js';

const PACKAGE = '{ "name": "svc", "dependencies": { "express": "^4.21.0" } }';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries({ 'package.json': PACKAGE, ...files })));
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['http-node']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

const names = (r: Awaited<ReturnType<typeof scan>>) => r.exposes.map((e) => e.name);

describe('http-node (Express)', () => {
  it('joins the prefixes of nested mounts', async () => {
    const result = await scan({
      'app.js': `const express = require('express');
const a = express.Router(); const b = express.Router(); const app = express();
b.get('/leaf', h); a.use('/b', b); app.use('/a', a);`,
    });
    expect(names(result)).toEqual(['GET /a/b/leaf']);
    expect(result.exposes[0]?.confidence).toBe('high');
  });

  it('does not loop on routers that mount each other', async () => {
    const result = await scan({
      'app.js': `const express = require('express');
const a = express.Router(); const b = express.Router(); const app = express();
a.use('/b', b); b.use('/a', a); a.get('/x', h); app.use(a);`,
    });
    expect(result.runs[0]?.status).toBe('ok');
    expect(names(result)).toContain('GET /x');
  });

  it('reads a setting with app.get(name) as no route, and takes path arrays', async () => {
    const result = await scan({
      'app.js': `import express from 'express';
const app = express();
app.get('env');
app.post(['/a', '/b'], h);`,
    });
    expect(names(result)).toEqual(['POST /a', 'POST /b']);
  });

  it('skips paths it cannot read statically', async () => {
    const result = await scan({
      'app.js': `import express from 'express';
const app = express();
app.get(PREFIX + '/x', h); app.get(/^\\/re/, h);`,
    });
    expect(result.exposes).toEqual([]);
  });

  it('does nothing in a file that does not import express', async () => {
    const result = await scan({ 'other.js': `const app = make(); app.get('/x', h);` });
    expect(result.exposes).toEqual([]);
  });

  it('marks a router nothing mounts as possible', async () => {
    const result = await scan({
      'r.js': `import { Router } from 'express'; const r = Router(); r.get('/solo', h);`,
    });
    expect(result.exposes[0]).toMatchObject({ name: 'GET /solo', confidence: 'possible' });
  });

  it('turns Express path syntax into templates', () => {
    expect(toTemplate('/api/', '/users/:id(\\d+)?/')).toMatchObject({
      path: '/api/users/{id}',
      params: ['id'],
    });
    expect(toTemplate('', '/files/*')).toMatchObject({ path: '/files/{wildcard}' });
    expect(toTemplate('', '/')).toMatchObject({ path: '/' });
    expect(toTemplate('/v2', '/')).toMatchObject({ path: '/v2' });
  });
});

const scanWith = async (dependencies: Record<string, string>, files: Record<string, string>) => {
  const repo = memoryRepo(
    new Map(
      Object.entries({
        'package.json': JSON.stringify({ name: 'svc', dependencies }),
        ...files,
      }),
    ),
  );
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['http-node']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
};

describe('http-node (Fastify)', () => {
  const deps = { fastify: '^4.28.0' };

  it('reads shorthand routes with options, route() with several methods, and not a setting', async () => {
    const result = await scanWith(deps, {
      'app.js': `const fastify = require('fastify')();
fastify.get('/a/:id', { schema: {} }, async () => ({}));
fastify.route({ method: ['POST', 'PUT'], url: '/b', handler: async () => ({}) });
fastify.get('setting');`,
    });
    expect(names(result)).toEqual(['GET /a/{id}', 'POST /b', 'PUT /b']);
    expect(result.exposes[0]?.dialect).toBe('fastify');
  });

  it('joins the prefix of a plugin registered from another file, and an inline one', async () => {
    const result = await scanWith(deps, {
      'app.js': `import Fastify from 'fastify';
import plugin from './plugin.js';
const app = Fastify();
app.register(plugin, { prefix: '/p' });
app.register(async (i) => { i.get('/inline', h); }, { prefix: '/q' });`,
      'plugin.js': `export default async function (fastify) { fastify.get('/x', async () => ({})); }`,
    });
    expect(names(result)).toEqual(['GET /p/x', 'GET /q/inline']);
    expect(result.exposes.every((e) => e.confidence === 'high')).toBe(true);
  });

  it('reads a plugin wrapped by fastify-plugin, and marks one nothing registers as possible', async () => {
    const result = await scanWith(deps, {
      'solo.js': `const fp = require('fastify-plugin');
module.exports = fp(async function (app) { app.post('/solo', async () => ({})); });`,
    });
    expect(names(result)).toEqual(['POST /solo']);
    expect(result.exposes[0]?.confidence).toBe('possible');
  });

  it('does not take a function that merely has a parameter for a plugin', async () => {
    const result = await scanWith(deps, {
      'util.js': `export default function run(x) { return x.get('k'); }`,
    });
    expect(result.exposes).toEqual([]);
  });

  it('says what a handler reads and sends, from Fastify’s request and reply', async () => {
    const result = await scanWith(deps, {
      'app.js': `const f = require('fastify')();
f.post('/x', async (req, reply) => { req.headers['x-id']; return reply.code(201).send({ id: 1 }); });`,
    });
    expect(result.exposes[0]?.signature).toEqual({
      method: 'POST',
      path: '/x',
      params: [],
      statuses: [201],
      requestHeaders: ['x-id'],
      responseFields: ['id'],
    });
  });
});

describe('http-node (Koa)', () => {
  const deps = { koa: '^2.15.0', '@koa/router': '^12.0.0' };

  it('applies the router prefix and a mount prefix, with allowedMethods after routes', async () => {
    const result = await scanWith(deps, {
      'app.js': `const Router = require('@koa/router');
const a = new Router({ prefix: '/api' }); const b = new Router();
b.get('/x/:id', h); a.use('/b', b.routes(), b.allowedMethods());`,
    });
    expect(names(result)).toEqual(['GET /api/b/x/{id}']);
  });

  it('reads a named route and the all() method, and the wildcard of path-to-regexp', async () => {
    const result = await scanWith(deps, {
      'app.js': `import Router from 'koa-router';
const r = new Router();
r.get('user', '/u/:id', h); r.all('/any/(.*)', h);`,
    });
    expect(names(result)).toEqual(['ALL /any/{wildcard}', 'GET /u/{id}']);
  });
});

describe('http-node (Hono)', () => {
  const deps = { hono: '^4.6.0' };

  it('follows chained calls and a base path, and strips the pattern of a parameter', async () => {
    const result = await scanWith(deps, {
      'app.ts': `import { Hono } from 'hono';
const app = new Hono().basePath('/api');
app.get('/a/:id{[0-9]+}', h).post('/b', h);`,
    });
    expect(names(result)).toEqual(['GET /api/a/{id}', 'POST /api/b']);
  });

  it('mounts an app from another file with route(), and does not list it twice', async () => {
    const result = await scanWith(deps, {
      'app.ts': `import { Hono } from 'hono';
import { users } from './users';
const app = new Hono(); app.route('/users', users); export default app;`,
      'users.ts': `import { Hono } from 'hono';
export const users = new Hono(); users.get('/:id', h);`,
    });
    expect(names(result)).toEqual(['GET /users/{id}']);
  });

  it('reads on() with several methods', async () => {
    const result = await scanWith(deps, {
      'app.ts': `import { Hono } from 'hono';
const app = new Hono(); app.on(['GET', 'HEAD'], '/x', h);`,
    });
    expect(names(result)).toEqual(['GET /x', 'HEAD /x']);
  });

  it('reads nothing in a file that does not import hono', async () => {
    const result = await scanWith(deps, {
      'other.ts': `const app = make(); app.get('/x', h);`,
    });
    expect(result.exposes).toEqual([]);
  });
});

describe('http-node with more than one framework in a repo', () => {
  it('reads each file with the framework it uses', async () => {
    const result = await scanWith(
      { express: '^4.21.0', hono: '^4.6.0' },
      {
        'a.js': `const express = require('express'); const a = express(); a.get('/e', h);`,
        'b.ts': `import { Hono } from 'hono'; const b = new Hono(); b.get('/h', h);`,
      },
    );
    expect(result.exposes.map((e) => `${e.name} ${e.dialect}`)).toEqual([
      'GET /e express-4',
      'GET /h hono',
    ]);
  });
});

describe('http-node (NestJS)', () => {
  const deps = { '@nestjs/core': '^10.4.0', '@nestjs/common': '^10.4.0' };
  const controller = `import { Controller, Get, Post, Delete, Version } from '@nestjs/common';
@Controller('cats')
export class Cats {
  @Get() all() {}
  @Get(':id') one() {}
  @Post() add() {}
}`;

  it('reads the routes of a controller from its decorators', async () => {
    const result = await scanWith(deps, { 'cats.controller.ts': controller });
    expect(names(result)).toEqual(['GET /cats', 'GET /cats/{id}', 'POST /cats']);
    expect(result.exposes[0]?.dialect).toBe('nestjs');
    expect(result.exposes.every((e) => e.confidence === 'high')).toBe(true);
  });

  it('puts the global prefix of main.ts before every controller, in any file', async () => {
    const result = await scanWith(deps, {
      'cats.controller.ts': controller,
      'main.ts': `const app = await NestFactory.create(AppModule); app.setGlobalPrefix('/api/');`,
    });
    expect(names(result)).toEqual(['GET /api/cats', 'GET /api/cats/{id}', 'POST /api/cats']);
  });

  it('adds the version only when URI versioning is on, and lets a method override its controller', async () => {
    const files = {
      'a.controller.ts': `import { Controller, Get, Version } from '@nestjs/common';
@Controller({ path: 'a', version: '1' })
export class A { @Get() one() {} @Get('x') @Version('2') two() {} }`,
    };
    const off = await scanWith(deps, files);
    expect(names(off)).toEqual(['GET /a', 'GET /a/x']);
    const on = await scanWith(deps, {
      ...files,
      'main.ts': `app.enableVersioning({ type: VersioningType.URI });`,
    });
    expect(names(on)).toEqual(['GET /v1/a', 'GET /v2/a/x']);
    const custom = await scanWith(deps, {
      ...files,
      'main.ts': `app.enableVersioning({ type: VersioningType.URI, prefix: false });`,
    });
    expect(names(custom)).toEqual(['GET /1/a', 'GET /2/a/x']);
  });

  it('reads an array of paths and the verbs of a controller with no path', async () => {
    const result = await scanWith(deps, {
      'x.controller.ts': `import { Controller, Put, All } from '@nestjs/common';
@Controller(['a', 'b'])
export class X { @Put(['p', 'q']) m() {} @All() any() {} }`,
    });
    expect(names(result)).toEqual([
      'ALL /a',
      'ALL /b',
      'PUT /a/p',
      'PUT /a/q',
      'PUT /b/p',
      'PUT /b/q',
    ]);
  });

  it('ignores a class that is not a controller and a decorator that is not NestJS', async () => {
    const result = await scanWith(deps, {
      'x.ts': `import { Get } from './my-decorators';
class X { @Get('/x') m() {} }`,
      'y.ts': `import { Injectable } from '@nestjs/common';
@Injectable() export class Y { get() {} }`,
    });
    expect(result.exposes).toEqual([]);
  });
});

describe('http-node (Hapi)', () => {
  const deps = { '@hapi/hapi': '^21.3.0' };

  it('reads route(), an array of routes, several methods and Hapi’s own path syntax', async () => {
    const result = await scanWith(deps, {
      'server.js': `const Hapi = require('@hapi/hapi');
const server = Hapi.server({ port: 1 });
server.route([
  { method: 'GET', path: '/a/{id}', handler: h },
  { method: ['POST', 'PUT'], path: '/b/{id?}', handler: h },
  { method: '*', path: '/c/{rest*}', handler: h },
]);`,
    });
    expect(names(result)).toEqual(['ALL /c/{rest}', 'GET /a/{id}', 'POST /b/{id}', 'PUT /b/{id}']);
    expect(result.exposes[0]?.dialect).toBe('hapi');
  });

  it('joins the prefix of a plugin from another file, and of one written in the call', async () => {
    const result = await scanWith(deps, {
      'server.js': `const Hapi = require('@hapi/hapi');
const users = require('./users');
const server = Hapi.server();
server.register(users.plugin, { routes: { prefix: '/u' } });
server.register({ plugin: { name: 'x', register: (s) => { s.route({ method: 'GET', path: '/in', handler: h }); } }, routes: { prefix: '/i' } });`,
      'users.js': `exports.plugin = { name: 'users', register: async (server) => { server.route({ method: 'GET', path: '/{id}', handler: h }); } };`,
    });
    expect(names(result)).toEqual(['GET /i/in', 'GET /u/{id}']);
  });

  it('reads a plugin held in a variable and registered by name', async () => {
    const result = await scanWith(deps, {
      'server.js': `import Hapi from '@hapi/hapi';
const plugin = { name: 'p', register(server) { server.route({ method: 'GET', path: '/p', handler: h }); } };
const server = Hapi.server();
await server.register(plugin, { routes: { prefix: '/api' } });`,
    });
    expect(names(result)).toEqual(['GET /api/p']);
    expect(result.exposes[0]?.confidence).toBe('high');
  });

  it('does nothing in a file that does not use Hapi', async () => {
    const result = await scanWith(deps, {
      'other.js': `const server = make(); server.route({ method: 'GET', path: '/x', handler: h });`,
    });
    expect(result.exposes).toEqual([]);
  });
});

describe('the route a file is, for the frameworks whose routes are files', () => {
  it.each([
    ['nextjs', 'app/api/users/route.ts', '/api/users'],
    ['nextjs', 'src/app/api/users/[id]/route.js', '/api/users/{id}'],
    ['nextjs', 'app/(shop)/cart/route.ts', '/cart'],
    ['nextjs', 'app/files/[...path]/route.ts', '/files/{path}'],
    ['nextjs', 'app/files/[[...path]]/route.ts', '/files/{path}'],
    ['nextjs', 'app/route.ts', '/'],
    ['nextjs', 'pages/api/index.ts', '/api'],
    ['nextjs', 'pages/api/users/[id].ts', '/api/users/{id}'],
    ['nuxt', 'server/api/users/[id].get.ts', '/api/users/{id}'],
    ['nuxt', 'server/routes/health.ts', '/health'],
    ['remix', 'app/routes/users.$id.tsx', '/users/{id}'],
    ['remix', 'app/routes/_auth.login.tsx', '/login'],
    ['remix', 'app/routes/files.$.ts', '/files/{splat}'],
    ['remix', 'app/routes/users.$id/route.tsx', '/users/{id}'],
    ['remix', 'app/routes/api/users.ts', '/api/users'],
    ['sveltekit', 'src/routes/api/[id=int]/+server.ts', '/api/{id}'],
    ['sveltekit', 'src/routes/(app)/health/+server.js', '/health'],
    ['astro', 'src/pages/api/[...rest].ts', '/api/{rest}'],
    ['astro', 'src/pages/index.ts', '/'],
    ['vercel', 'api/users/[id].ts', '/api/users/{id}'],
    ['netlify', 'netlify/functions/hello.mjs', '/.netlify/functions/hello'],
  ] as const)('%s: %s is %s', (framework, file, path) => {
    expect(routeOf(framework, file)?.path).toBe(path);
  });

  it.each([
    ['nextjs', 'app/page.tsx'],
    ['nextjs', 'app/api/users/helpers.ts'],
    ['nextjs', 'app/_internal/route.ts'],
    ['nextjs', 'app/@modal/login/route.ts'],
    ['nextjs', 'components/route.ts'],
    ['nuxt', 'server/middleware/auth.ts'],
    ['nuxt', 'app/api/x.ts'],
    ['sveltekit', 'src/routes/+page.ts'],
    ['sveltekit', 'src/routes/api/helpers.ts'],
    ['astro', 'src/pages/api/_helpers.ts'],
    ['astro', 'src/pages/index.astro'],
    ['vercel', 'src/api/x.ts'],
    ['vercel', 'api/_lib/db.ts'],
    ['netlify', 'netlify/functions/lib/x.ts'],
    ['remix', 'app/root.tsx'],
  ] as const)('%s: %s is not a route', (framework, file) => {
    expect(routeOf(framework, file)).toBeUndefined();
  });
});

describe('http-node (file-based routes)', () => {
  it('reads Next.js app and pages routes together, each with the dialect of its syntax', async () => {
    const result = await scanWith(
      { next: '^14.2.0' },
      {
        'app/api/a/route.ts': `export async function GET() { return Response.json({}); }
export async function POST() { return Response.json({}); }`,
        'pages/api/b.ts': `export default function handler(req, res) { res.json({}); }`,
        'app/api/c/route.ts': `export const { GET, POST } = handlers;`,
        'app/api/d/route.ts': `const x = 1; export const dynamic = 'force-dynamic';`,
      },
    );
    expect(result.exposes.map((e) => `${e.name} ${e.dialect}`)).toEqual([
      'ALL /api/b nextjs-pages',
      'GET /api/a nextjs-app',
      'GET /api/c nextjs-app',
      'POST /api/a nextjs-app',
      'POST /api/c nextjs-app',
    ]);
  });

  it('serves a route nothing exports a method for as no route', async () => {
    const result = await scanWith(
      { '@sveltejs/kit': '^2.5.0' },
      { 'src/routes/x/+server.ts': `export const prerender = true; const GET_ = 1;` },
    );
    expect(result.exposes).toEqual([]);
  });

  it('takes a Remix route with a page as a page and one without as a resource route', async () => {
    const result = await scanWith(
      { '@remix-run/react': '^2.12.0' },
      {
        'app/routes/page.tsx': `export async function loader() { return null; }
export default function Page() { return null; }`,
        'app/routes/data.ts': `export async function loader() { return null; }`,
        'app/routes/form.ts': `export async function action() { return null; }`,
      },
    );
    expect(names(result)).toEqual([
      'DELETE /form',
      'GET /data',
      'PATCH /form',
      'POST /form',
      'PUT /form',
    ]);
  });

  it('reads a monorepo package by its own folders', async () => {
    const repo = memoryRepo(
      new Map(
        Object.entries({
          'package.json': '{ "name": "root", "workspaces": ["apps/*"] }',
          'apps/web/package.json': '{ "name": "web", "dependencies": { "next": "^14.0.0" } }',
          'apps/web/app/api/x/route.ts': `export async function GET() { return Response.json({}); }`,
          'app/api/not-in-a-package/route.ts': `export async function GET() { return Response.json({}); }`,
        }),
      ),
    );
    const registry = new PackRegistry().register(jsPack);
    const { profile } = await detectRepoStack(repo, {
      availableExtractors: new Set(['http-node']),
      registry,
    });
    const result = await runExtractors({ repoId: 'repo', repo, profile, registry });
    expect(names(result)).toEqual(['GET /api/x']);
    expect(result.exposes[0]?.location.path).toBe('apps/web/app/api/x/route.ts');
  });

  it('refines a Next.js pages handler to the methods it tells apart, with switch too', async () => {
    const result = await scanWith(
      { next: '^13.5.0' },
      {
        'pages/api/s.ts': `export default function handler(req, res) {
  switch (req.method) { case 'PUT': return res.end(); case 'POST': return res.end(); }
}`,
      },
    );
    expect(names(result)).toEqual(['POST /api/s', 'PUT /api/s']);
  });

  it('gives a Netlify function the paths it names itself', async () => {
    const result = await scanWith(
      { '@netlify/functions': '^2.8.0' },
      {
        'netlify/functions/a.ts': `export default async () => new Response('ok');
export const config = { path: '/a' };`,
      },
    );
    expect(names(result)).toEqual(['ALL /a']);
  });
});

describe('http-node: the body a route declares (zod, Joi and TypeScript types)', () => {
  const fieldsOf = (r: Awaited<ReturnType<typeof scan>>, name: string) => {
    const sig = r.exposes.find((e) => e.name === name)?.signature as
      { requestFields?: string[]; requiredRequestFields?: string[] } | undefined;
    return { fields: sig?.requestFields ?? [], required: sig?.requiredRequestFields ?? [] };
  };
  const deps = { express: '^4.21.0', zod: '^3.23.0', joi: '^17.13.0' };

  it('reads a zod schema the handler parses req.body with, and which fields it leaves optional', async () => {
    const result = await scanWith(deps, {
      'a.ts': `import express from 'express';
import { z } from 'zod';
const app = express();
const body = z.object({
  a: z.string(),
  b: z.number().optional(),
  c: z.string().nullish(),
  d: z.boolean().default(true),
  e: z.string().nullable(),
  n: z.object({ x: z.string(), y: z.string().optional() }),
  l: z.array(z.object({ k: z.string() })),
});
app.post('/x', (req, res) => { const v = body.parse(req.body); res.json(v); });
app.put('/y', async (req, res) => { const r = await body.safeParseAsync(req.body); res.json(r); });`,
    });
    const x = fieldsOf(result, 'POST /x');
    expect(x.fields).toEqual(['a', 'b', 'c', 'd', 'e', 'l', 'l[].k', 'n', 'n.x', 'n.y']);
    expect(x.required).toEqual(['a', 'e', 'l', 'l[].k', 'n', 'n.x']);
    expect(fieldsOf(result, 'PUT /y')).toEqual(x);
  });

  it('applies partial, omit, pick, extend and merge, and reads a schema from another file', async () => {
    const result = await scanWith(deps, {
      'schemas.ts': `import { z } from 'zod';
export const base = z.object({ a: z.string(), b: z.string(), c: z.string() });
export const extra = z.object({ z: z.string() });`,
      'a.ts': `import express from 'express';
import { base, extra } from './schemas';
const app = express();
const p = base.partial();
const o = base.omit({ a: true }).extend({ d: z.number() });
const k = base.pick({ a: true }).merge(extra);
app.post('/p', (req, res) => { p.parse(req.body); });
app.post('/o', (req, res) => { o.parse(req.body); });
app.post('/k', (req, res) => { k.parse(req.body); });`,
    });
    expect(fieldsOf(result, 'POST /p')).toEqual({ fields: ['a', 'b', 'c'], required: [] });
    expect(fieldsOf(result, 'POST /o')).toEqual({
      fields: ['b', 'c', 'd'],
      required: ['b', 'c', 'd'],
    });
    expect(fieldsOf(result, 'POST /k')).toEqual({ fields: ['a', 'z'], required: ['a', 'z'] });
  });

  it('reads Joi, where a field is optional unless it is required', async () => {
    const result = await scanWith(deps, {
      'a.ts': `import express from 'express';
import Joi from 'joi';
const app = express();
const s = Joi.object({
  a: Joi.string().required(),
  b: Joi.number(),
  c: Joi.string().optional(),
  l: Joi.array().items(Joi.object({ k: Joi.string().required() })).required(),
  n: Joi.object({ x: Joi.string().required() }),
});
app.post('/j', (req, res) => { const { value } = s.validate(req.body); res.json(value); });`,
    });
    const j = fieldsOf(result, 'POST /j');
    expect(j.fields).toEqual(['a', 'b', 'c', 'l', 'l[].k', 'n', 'n.x']);
    expect(j.required).toEqual(['a', 'l', 'l[].k']);
  });

  it('reads the type of req (Request<P, Res, Body>), with Partial, Pick, Omit, intersections and extends', async () => {
    const result = await scanWith(deps, {
      'a.ts': `import express, { Request } from 'express';
const app = express();
interface Base { id: string }
interface Item extends Base { name: string; tags?: string[]; box: { w: number; h?: number } }
type Patch = Partial<Item>;
type Slim = Omit<Item, 'box' | 'tags'>;
type Both = Pick<Item, 'name'> & { extra: boolean };
app.post('/i', (req: Request<{}, {}, Item>, res) => {});
app.patch('/p', (req: Request<{}, {}, Patch>, res) => {});
app.post('/s', (req: Request<{}, {}, Slim>, res) => {});
app.post('/b', (req: Request<{}, {}, Both>, res) => {});`,
    });
    expect(fieldsOf(result, 'POST /i')).toEqual({
      fields: ['box', 'box.h', 'box.w', 'id', 'name', 'tags'],
      required: ['box', 'box.w', 'id', 'name'],
    });
    expect(fieldsOf(result, 'PATCH /p').required).toEqual([]);
    expect(fieldsOf(result, 'POST /s')).toEqual({
      fields: ['id', 'name'],
      required: ['id', 'name'],
    });
    expect(fieldsOf(result, 'POST /b')).toEqual({
      fields: ['extra', 'name'],
      required: ['extra', 'name'],
    });
  });

  it('reads z.infer, a validator with a body key, and a validate(schema) middleware only on a route that takes a body', async () => {
    const result = await scanWith(deps, {
      'a.ts': `import express, { Request } from 'express';
import { z } from 'zod';
const app = express();
const s = z.object({ a: z.string(), b: z.string().optional() });
app.post('/t', (req: Request<{}, {}, z.infer<typeof s>>, res) => {});
app.post('/c', celebrate({ body: s }), (req, res) => {});
app.post('/v', validate(s), (req, res) => {});
app.get('/v', validate(s), (req, res) => {});
app.post('/q', validate(s, 'query'), (req, res) => {});`,
    });
    for (const name of ['POST /t', 'POST /c', 'POST /v'])
      expect(fieldsOf(result, name)).toEqual({ fields: ['a', 'b'], required: ['a'] });
    expect(fieldsOf(result, 'GET /v').fields).toEqual([]);
    expect(fieldsOf(result, 'POST /q').fields).toEqual([]);
  });

  it('keeps what the handler reads of the body as well as what the schema declares', async () => {
    const result = await scanWith(deps, {
      'a.ts': `import express from 'express';
import { z } from 'zod';
const app = express();
const s = z.object({ a: z.string() });
app.post('/m', (req, res) => { s.parse(req.body); const extra = req.body.undeclared; });`,
    });
    expect(fieldsOf(result, 'POST /m')).toEqual({ fields: ['a', 'undeclared'], required: ['a'] });
  });

  it('says nothing for a schema it cannot read, an unknown type, or a body it is not given', async () => {
    const result = await scanWith(deps, {
      'a.ts': `import express, { Request } from 'express';
import { z } from 'zod';
const app = express();
const s = makeSchema();
const u = z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]);
app.post('/a', (req, res) => { s.parse(req.body); });
app.post('/b', (req, res) => { u.parse(req.body); });
app.post('/c', (req: Request<{}, {}, Mystery>, res) => {});
app.post('/d', (req, res) => { z.object({ a: z.string() }).parse(req.query); });`,
    });
    for (const name of ['POST /a', 'POST /b', 'POST /c', 'POST /d'])
      expect(fieldsOf(result, name)).toEqual({ fields: [], required: [] });
  });

  it('reads a NestJS @Body() class with its decorators, base class and Partial, and not @Body(field)', async () => {
    const result = await scanWith(
      { '@nestjs/core': '^10.4.0', '@nestjs/common': '^10.4.0' },
      {
        'dto.ts': `import { IsOptional } from 'class-validator';
export class Base { name: string }
export class Dto extends Base {
  age: number;
  @IsOptional() nick: string;
  note?: string;
  static skip = 1;
}`,
        'c.controller.ts': `import { Body, Controller, Post, Put } from '@nestjs/common';
import { Dto } from './dto';
@Controller('c')
export class C {
  @Post() a(@Body() d: Dto) {}
  @Put() b(@Body() d: Partial<Dto>) {}
  @Post('one') c(@Body('name') name: Dto) {}
}`,
      },
    );
    expect(fieldsOf(result, 'POST /c')).toEqual({
      fields: ['age', 'name', 'nick', 'note'],
      required: ['age', 'name'],
    });
    expect(fieldsOf(result, 'PUT /c').required).toEqual([]);
    expect(fieldsOf(result, 'POST /c/one').fields).toEqual([]);
  });

  it('reads Hono’s zValidator for the json body, and not for the query', async () => {
    const result = await scanWith(
      { hono: '^4.6.0', zod: '^3.23.0' },
      {
        'a.ts': `import { Hono } from 'hono';
import { z } from 'zod';
const s = z.object({ a: z.string(), b: z.string().optional() });
const app = new Hono();
app.post('/j', zValidator('json', s), (c) => c.json({}));
app.get('/q', zValidator('query', s), (c) => c.json({}));`,
      },
    );
    expect(fieldsOf(result, 'POST /j')).toEqual({ fields: ['a', 'b'], required: ['a'] });
    expect(fieldsOf(result, 'GET /q').fields).toEqual([]);
  });
});

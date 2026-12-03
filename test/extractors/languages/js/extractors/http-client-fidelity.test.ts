import { describe, expect, it } from 'vitest';
import { linkAgainst } from '../../../../../src/brain/linker.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { defaultRegistry } from '../../../../../src/extractors/core/packs.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';

// The HTTP client probe (recall plan, client helpers): common ways a front end calls an API, each
// of which must link to both routes of the provider. Front ends call through small helpers, and a
// call that does not link can be checked by nothing: no break reaches it, and nothing it reads or
// sends can be judged.

async function scan(repoId: string, files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = defaultRegistry();
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: registry.availableExtractors(),
    registry,
  });
  return { repoId, ...(await runExtractors({ repoId, repo, profile, registry })) };
}

const web = (files: Record<string, string>) =>
  scan('web', {
    'package.json': JSON.stringify({
      name: 'web',
      dependencies: { react: '18.3.1', axios: '1.7.9' },
    }),
    ...files,
  });

describe('the HTTP client probe: calls made through common helpers link to the routes they call', async () => {
  const provider = await scan('orders', {
    'package.json': JSON.stringify({ name: 'orders', dependencies: { express: '4.21.2' } }),
    'src/index.ts':
      "import express from 'express';\nconst app = express();\napp.post('/orders', (req, res) => { res.status(201).json({ id: 1 }); });\napp.get('/orders/:id', (req, res) => { res.json({ id: 1, total: 5 }); });\napp.listen(3000);\n",
  });
  const cases: [string, Record<string, string>][] = [
    [
      'control: direct fetch',
      {
        'src/api.ts':
          "export const createOrder = (b: unknown) => fetch('/orders', { method: 'POST', body: JSON.stringify(b) });\nexport const getOrder = (id: string) => fetch(`/orders/${id}`).then((r) => r.json());\n",
      },
    ],
    [
      'axios instance',
      {
        'src/api.ts':
          "import axios from 'axios';\nconst api = axios.create({ baseURL: '/' });\nexport const createOrder = (b: unknown) => api.post('/orders', b);\nexport const getOrder = (id: string) => api.get(`/orders/${id}`);\n",
      },
    ],
    [
      'helper, method in options',
      {
        'src/api.ts':
          "const BASE = '';\nasync function request(path: string, opts: RequestInit = {}) { const r = await fetch(`${BASE}${path}`, opts); return r.json(); }\nexport const createOrder = (b: unknown) => request('/orders', { method: 'POST', body: JSON.stringify(b) });\nexport const getOrder = (id: string) => request(`/orders/${id}`);\n",
      },
    ],
    [
      'helper, method parameter',
      {
        'src/api.ts':
          "async function request(method: string, path: string, body?: unknown) { const r = await fetch(path, { method, body: JSON.stringify(body) }); return r.json(); }\nexport const createOrder = (b: unknown) => request('POST', '/orders', b);\nexport const getOrder = (id: string) => request('GET', `/orders/${id}`);\n",
      },
    ],
    [
      'helper, method spread into options',
      {
        'src/api.ts':
          "async function request(path: string, init?: RequestInit) { const r = await fetch(path, { headers: { a: 'b' }, ...init }); return r.json(); }\nexport const createOrder = (b: unknown) => request('/orders', { method: 'POST', body: JSON.stringify(b) });\nexport const getOrder = (id: string) => request(`/orders/${id}`);\n",
      },
    ],
    [
      'object of methods',
      {
        'src/api.ts':
          "const api = { get: (p: string) => fetch(p).then((r) => r.json()), post: (p: string, b: unknown) => fetch(p, { method: 'POST', body: JSON.stringify(b) }).then((r) => r.json()) };\nexport const createOrder = (b: unknown) => api.post('/orders', b);\nexport const getOrder = (id: string) => api.get(`/orders/${id}`);\n",
      },
    ],
    [
      'class client',
      {
        'src/api.ts':
          "class Client { constructor(private base = '') {}\n  private async request(method: string, path: string, body?: unknown) { const r = await fetch(this.base + path, { method, body: JSON.stringify(body) }); return r.json(); }\n  createOrder(b: unknown) { return this.request('POST', '/orders', b); }\n  getOrder(id: string) { return this.request('GET', `/orders/${id}`); } }\nexport const client = new Client();\n",
      },
    ],
    [
      'helper in another file',
      {
        'src/http.ts':
          'export async function request(path: string, opts: RequestInit = {}) { const r = await fetch(path, opts); return r.json(); }\n',
        'src/api.ts':
          "import { request } from './http';\nexport const createOrder = (b: unknown) => request('/orders', { method: 'POST', body: JSON.stringify(b) });\nexport const getOrder = (id: string) => request(`/orders/${id}`);\n",
      },
    ],
    [
      'env base with a fallback',
      {
        'src/api.ts':
          "const BASE = import.meta.env.VITE_ORDERS_URL ?? '';\nexport const createOrder = (b: unknown) => fetch(`${BASE}/orders`, { method: 'POST', body: JSON.stringify(b) });\nexport const getOrder = (id: string) => fetch(`${BASE}/orders/${id}`).then((r) => r.json());\n",
      },
    ],
    [
      'options in a const',
      {
        'src/api.ts':
          "const post = { method: 'POST' } as const;\nexport const createOrder = (b: unknown) => fetch('/orders', { ...post, body: JSON.stringify(b) });\nexport const getOrder = (id: string) => fetch(`/orders/${id}`);\n",
      },
    ],
  ];

  for (const [name, files] of cases)
    it(name, async () => {
      const c = await web(files);
      const linked = linkAgainst({ repoId: 'web', exposes: c.exposes, consumes: c.consumes }, [
        provider,
      ]).filter((x) => x.kind === 'http-endpoint' && x.link === 'linked');
      expect(new Set(linked.map((x) => x.target))).toEqual(
        new Set(['orders:http-endpoint:POST /orders', 'orders:http-endpoint:GET /orders/{id}']),
      );
    });

  it("does not take another object's method of the same name for a helper", async () => {
    const c = await web({
      'src/api.ts': [
        'const api = { get: (p: string) => fetch(p).then((r) => r.json()) };',
        'export const getOrder = (id: string) => api.get(`/orders/${id}`);',
        "export const read = (headers: Headers, params: URLSearchParams) => [headers.get('x-id'), params.get('id')];",
        '',
      ].join('\n'),
    });
    const calls = c.consumes
      .filter((x) => x.kind === 'http-endpoint')
      .map((x) => x.reference.specifier);
    expect(calls).toEqual(['/orders/{id}']);
  });
});

import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(
    new Map(Object.entries({ 'package.json': '{ "name": "web" }', ...files })),
  );
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['http-client']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

const refs = (r: Awaited<ReturnType<typeof scan>>) =>
  r.consumes.map((c) => `${c.reference.name} ${c.reference.specifier} ${c.confidence}`);

describe('http-client (JS)', () => {
  it('reads fetch with a method, and defaults to GET', async () => {
    const result = await scan({
      'a.js': `fetch('/api/a'); fetch('/api/b', { method: 'put' }); window.fetch('/api/c');`,
    });
    expect(refs(result)).toEqual(['GET /api/a high', 'PUT /api/b high', 'GET /api/c high']);
  });

  it('merges repeated calls into one use list', async () => {
    const result = await scan({ 'a.js': `fetch('/api/a'); fetch('/api/a');` });
    expect(result.consumes).toHaveLength(1);
    expect(result.consumes[0]?.usages).toHaveLength(2);
  });

  it('reads constants, env vars and string concatenation', async () => {
    const result = await scan({
      'a.js': `const BASE = process.env.API;
fetch(BASE + '/users/' + id);
fetch(import.meta.env['VITE_X'] + '/y');`,
    });
    expect(refs(result)).toEqual(['GET {env:API}/users/{id} high', 'GET {env:VITE_X}/y high']);
  });

  it('marks a URL that starts with an unknown value possible, and skips a bare variable', async () => {
    const result = await scan({ 'a.js': 'fetch(`${origin}/api/z`); fetch(url); fetch(`${a}`);' });
    expect(refs(result)).toEqual(['GET {origin}/api/z possible']);
  });

  it('does not take helpers or look-alikes for clients', async () => {
    const result = await scan({
      'a.js': `import { isAxiosError } from 'axios';
isAxiosError('/not/a/call');
const api = { get(url) {} };
api.get('/local/object');
cache.get('/other');`,
    });
    expect(result.consumes).toEqual([]);
  });

  it('chains a base URL through create and extend', async () => {
    const result = await scan({
      'a.js': `import got from 'got';
const a = got.extend({ prefixUrl: 'https://svc.example.com/api' });
const b = a.extend({ prefixUrl: 'v2' });
b.get('items');`,
    });
    expect(refs(result)).toEqual(['GET https://svc.example.com/api/v2/items high']);
  });

  it('keeps the path after a call placeholder and drops the query string', async () => {
    const result = await scan({ 'a.js': 'fetch(`/api/${encodeURIComponent(id)}/x?y=1`);' });
    expect(refs(result)).toEqual(['GET /api/{?}/x high']);
  });
});

/** The response fields the code reads, by field, with the lines (`readsFields` of the one use). */
const readsOf = (r: Awaited<ReturnType<typeof scan>>): Record<string, number[]> => {
  const [use] = r.consumes;
  const [usage] = use?.usages ?? [];
  const details = usage?.details as { readsFields?: Record<string, number[]> } | undefined;
  return details?.readsFields ?? {};
};

// Response fields read (http-client 1.4.0, architecture: Stack detection and extractors) are
// followed "through variables, destructuring, loops, map, calls that pass it on". A promise chain
// is the same flow written with callbacks: what the first `then` gives the next is the parsed body.
describe('http-client (JS): response fields read through promise chains', () => {
  it('follows fetch().then(r => r.json()).then(body => …)', async () => {
    const result = await scan({
      'a.js': `function load() {
  return fetch('/api/orders/1')
    .then((r) => r.json())
    .then((order) => order.total + order.customer.name);
}`,
    });
    expect(readsOf(result)).toEqual({ total: [4], customer: [4], 'customer.name': [4] });
  });

  it('follows function callbacks with a return, and a destructured parameter', async () => {
    const plain = await scan({
      'a.js': `fetch('/api/orders/1')
  .then(function (r) { return r.json(); })
  .then(function (order) {
    return order.total;
  });`,
    });
    expect(readsOf(plain)).toEqual({ total: [4] });
    const destructured = await scan({
      'a.js': `fetch('/api/orders/1').then((r) => r.json()).then(({ total, customer }) => total + customer.name);`,
    });
    expect(Object.keys(readsOf(destructured)).sort()).toEqual([
      'customer',
      'customer.name',
      'total',
    ]);
  });

  it('follows an async callback that awaits the parsed body', async () => {
    const result = await scan({
      'a.js': `fetch('/api/orders/1').then(async (r) => {
  const order = await r.json();
  return order.total;
});`,
    });
    expect(readsOf(result)).toEqual({ total: [3] });
  });

  it('follows axios and ofetch the same way', async () => {
    const axiosResult = await scan({
      'a.js': `import axios from 'axios';
axios.get('/api/orders/1').then((res) => res.data.total);`,
    });
    expect(readsOf(axiosResult)).toEqual({ total: [2] });
    const axiosBody = await scan({
      'a.js': `import axios from 'axios';
axios.get('/api/orders/1').then((res) => res.data).then((order) => order.total);`,
    });
    expect(readsOf(axiosBody)).toEqual({ total: [2] });
    const ofetchResult = await scan({
      'a.js': `import { $fetch } from 'ofetch';
$fetch('/api/orders/1').then((order) => order.total);`,
    });
    expect(readsOf(ofetchResult)).toEqual({ total: [2] });
  });

  it('keeps following through a catch', async () => {
    const result = await scan({
      'a.js': `fetch('/api/orders/1')
  .then((r) => r.json())
  .catch(() => null)
  .then((order) => order?.total);`,
    });
    expect(readsOf(result)).toEqual({ total: [4] });
  });

  it('does not take the response, the text, or another promise for the body', async () => {
    const status = await scan({ 'a.js': `fetch('/api/a').then((r) => r.status === 200 && r.ok);` });
    expect(readsOf(status)).toEqual({});
    const text = await scan({
      'a.js': `fetch('/api/a').then((r) => r.text()).then((t) => t.length);`,
    });
    expect(readsOf(text)).toEqual({});
    const other = await scan({
      'a.js': `fetch('/api/a').then((r) => r.json());
somethingElse().then((r) => r.json()).then((x) => x.total);`,
    });
    expect(readsOf(other)).toEqual({});
  });

  it('never takes a method of the promise for a field of the body', async () => {
    const named = await scan({
      'a.js': `fetch('/api/orders/1').then((r) => r.json()).then(setOrder);
fetch('/api/orders/2').then((r) => r.json()).finally(() => done());
fetch('/api/orders/3').then((r) => r.json()).then(handle, onError);`,
    });
    for (const use of named.consumes) {
      const details = use.usages[0]?.details as
        { readsFields?: Record<string, number[]> } | undefined;
      expect(details?.readsFields ?? {}).toEqual({});
    }
    expect(refs(named)).toHaveLength(3);
  });

  it('still reads the plain forms, once, with no field named then', async () => {
    const result = await scan({
      'a.js': `async function f() {
  const order = await (await fetch('/api/orders/1')).json();
  return order.total;
}`,
    });
    expect(readsOf(result)).toEqual({ total: [3] });
  });
});

/** Every use as `METHOD url` with the lines where each is written (the usage locations). */
const usesWithLines = (r: Awaited<ReturnType<typeof scan>>) =>
  r.consumes.map((c) => ({
    use: `${c.reference.name} ${c.reference.specifier} ${c.confidence}`,
    at: c.usages.map((u) => `${u.location.path}:${String(u.location.line)}`),
  }));

// A request helper takes the path from its caller. Body fields sent already follow "the
// parameters of a function, read from what its callers pass, up to three calls away" (architecture,
// `http-client` 1.3.0); the URL of the request follows the same rule, so the use is the endpoint
// the caller names, at the caller's line.
describe('http-client (JS): the URL of a request made by a helper', () => {
  it('resolves a path parameter from what each caller passes, at the line of the caller', async () => {
    const result = await scan({
      'api.js': `const BASE = '/api';
export async function getJson(path) {
  const res = await fetch(BASE + path);
  return res.json();
}`,
      'orders.js': `import { getJson } from './api.js';
export async function one() {
  const order = await getJson('/orders/1');
  return order.total;
}
export async function all() {
  const list = await getJson('/orders');
  return list.map((o) => o.customer);
}`,
    });
    expect(usesWithLines(result)).toEqual([
      { use: 'GET /api/orders high', at: ['orders.js:7'] },
      { use: 'GET /api/orders/1 high', at: ['orders.js:3'] },
    ]);
  });

  it("reads the fields of each caller's own answer, and no other caller's", async () => {
    const result = await scan({
      'api.js': `export async function getJson(url) {
  const res = await fetch(url);
  return res.json();
}`,
      'orders.js': `import { getJson } from './api.js';
export async function one() {
  const order = await getJson('/api/orders/1');
  return order.total;
}
export async function all() {
  const list = await getJson('/api/orders');
  return list.map((o) => o.customer);
}`,
    });
    const reads = Object.fromEntries(
      result.consumes.map((c) => [
        c.reference.specifier,
        Object.keys(
          (c.usages[0]?.details as { readsFields?: Record<string, number[]> } | undefined)
            ?.readsFields ?? {},
        ),
      ]),
    );
    expect(reads).toEqual({ '/api/orders': ['[].customer'], '/api/orders/1': ['total'] });
  });

  it('keeps a placeholder for what the caller builds, and the method of a helper that sends one', async () => {
    const result = await scan({
      'api.js': `export const api = (method, path, body) =>
  fetch('/api' + path, { method, body: JSON.stringify(body) });`,
      'users.js': `import { api } from './api.js';
export const save = (id, user) => api('PUT', '/users/' + id, user);`,
    });
    // The method is a parameter here too, so the use is only possible, but the path is known.
    expect(result.consumes.map((c) => c.reference.specifier)).toEqual(['/api/users/{id}']);
  });

  it('follows a helper that is called by another helper', async () => {
    const result = await scan({
      'http.js': `export function request(url) { return fetch(url).then((r) => r.json()); }`,
      'client.js': `import { request } from './http.js';
export const get = (path) => request('/v1' + path);`,
      'users.js': `import { get } from './client.js';
export async function user() {
  const u = await get('/users/me');
  return u.name;
}`,
    });
    expect(usesWithLines(result)).toEqual([{ use: 'GET /v1/users/me high', at: ['users.js:3'] }]);
    const [use] = result.consumes;
    expect(
      Object.keys(
        (use?.usages[0]?.details as { readsFields?: Record<string, number[]> } | undefined)
          ?.readsFields ?? {},
      ),
    ).toEqual(['name']);
  });

  it('leaves a helper alone when no caller gives a path it can read, and when it is never called', async () => {
    const unread = await scan({
      'api.js': `export async function getJson(url) { return (await fetch(url)).json(); }
export async function run(input) { return getJson(input.path); }`,
    });
    expect(unread.consumes).toEqual([]);
    // With a literal in it the helper's own use stays, as it always did.
    const partial = await scan({
      'api.js': `export async function getJson(id) { return (await fetch('/api/items/' + id)).json(); }`,
    });
    expect(refs(partial)).toEqual(['GET /api/items/{id} high']);
  });

  it('keeps a value inside one path segment as a placeholder, whatever the caller passes', async () => {
    const result = await scan({
      'api.js': `export const loadUser = (id) => fetch(\`/api/users/\${id}\`);`,
      'page.js': `import { loadUser } from './api.js';
loadUser('42');
loadUser('7');`,
    });
    // One endpoint, `/users/{id}`, as the linker matches it, not one use per id a caller writes.
    expect(refs(result)).toEqual(['GET /api/users/{id} high']);
  });

  it('resolves a parameter that carries more than one segment, even after a slash', async () => {
    const result = await scan({
      'api.js': `export const get = (p) => fetch(\`/api/\${p}\`);`,
      'page.js': `import { get } from './api.js';
get('orders/1');`,
    });
    expect(refs(result)).toEqual(['GET /api/orders/1 high']);
  });

  it("keeps the helper's own use, and the line where a field is read, when the callers tell nothing more", async () => {
    const result = await scan({
      'iam.js': `const base = () => process.env.IAM_URL;
export async function getUser(id) {
  const res = await fetch(\`\${base()}/users/\${id}\`);
  if (res.status === 404) return null;
  return res.json();
}`,
      'cart.js': `import { getUser } from './iam.js';
export async function summary(cart) {
  const user = await getUser(cart.userId);
  return user.fullName + user.email;
}`,
    });
    // The URL is the helper's own, as before. The caller's argument is not a value it can read, so
    // nothing moves to the caller's line: the request stays on the helper's line, with its status
    // check, and the fields are a use on the line that reads them.
    expect(usesWithLines(result)).toEqual([
      { use: 'GET {?}/users/{id} possible', at: ['iam.js:3', 'cart.js:4'] },
    ]);
  });

  it('does not take a method call on some other object for the helper', async () => {
    const result = await scan({
      'api.js': `export async function getJson(path) { return (await fetch('/api' + path)).json(); }`,
      'other.js': `const cache = { getJson(p) { return p; } };
cache.getJson('/not/the/helper');`,
    });
    expect(refs(result)).toEqual(['GET /api{path} high']);
  });
});

describe('http-client (Angular HttpClient)', () => {
  const header = `import { HttpClient } from '@angular/common/http';`;

  it('reads every verb and request(method, url) on a class property, however it is injected', async () => {
    const result = await scan({
      'a.ts': `${header}
class A {
  private http = inject(HttpClient);
  go() {
    this.http.get('/api/a'); this.http.post('/api/b', { x: 1 }); this.http.put('/api/c', {});
    this.http.patch('/api/d', {}); this.http.delete('/api/e'); this.http.head('/api/f');
    this.http.request('OPTIONS', '/api/g'); this.http.request(method, '/api/h');
  }
}
class B { constructor(private readonly client: HttpClient) {} go() { this.client.get('/api/i'); } }`,
    });
    expect(refs(result)).toEqual([
      'GET /api/a high',
      'POST /api/b high',
      'PUT /api/c high',
      'PATCH /api/d high',
      'DELETE /api/e high',
      'HEAD /api/f high',
      'OPTIONS /api/g high',
      'ANY /api/h possible',
      'GET /api/i high',
    ]);
  });

  it('reads an HttpClient held in a variable or passed as a parameter', async () => {
    const result = await scan({
      'a.ts': `${header}
const http = inject(HttpClient);
http.get('/api/local');
export function load(client: HttpClient) { return client.get('/api/param'); }`,
    });
    expect(refs(result)).toEqual(['GET /api/local high', 'GET /api/param high']);
  });

  it('keeps the fields a post sends', async () => {
    const result = await scan({
      'a.ts': `${header}
class A { constructor(private http: HttpClient) {} go(o: { id: string }) { return this.http.post('/api/orders', { customerId: o.id, note: 'x' }); } }`,
    });
    const usage = result.consumes[0]?.usages[0] as
      { details?: { sendsFields?: Record<string, number[]> } } | undefined;
    expect(Object.keys(usage?.details?.sendsFields ?? {})).toEqual(['customerId', 'note']);
  });

  it('does not take another object called http, or an HttpClient it was not told is one', async () => {
    const result = await scan({
      'a.ts': `class A { http = makeHttp(); go() { this.http.get('/api/nope'); } }
const http = makeHttp(); http.get('/api/nope2');`,
      'b.ts': `import { HttpClient } from './my-client';
class B { constructor(private http: HttpClient) {} go() { this.http.get('/api/nope3'); } }`,
    });
    expect(refs(result)).toEqual([]);
  });
});

describe('http-client (SWR)', () => {
  it('reads the key as a GET, as a string, a template or the first element of an array', async () => {
    const result = await scan({
      'a.ts': `import useSWR from 'swr';
import useSWRImmutable from 'swr/immutable';
useSWR('/api/a', f); useSWR(\`/api/b/\${id}\`, f); useSWR(['/api/c', token], f); useSWRImmutable('/api/d', f);`,
    });
    expect(refs(result)).toEqual([
      'GET /api/a high',
      'GET /api/b/{id} high',
      'GET /api/c high',
      'GET /api/d high',
    ]);
  });

  it('reads nothing for a key that is not a URL it can see, or a hook that is not SWR’s', async () => {
    const result = await scan({
      'a.ts': `import useSWR from 'swr';
useSWR(cond ? '/api/x' : null, f); useSWR(key, f);
function useSWR2(k) {} useSWRMutation('/api/y', f); useQuery('/api/z');`,
    });
    expect(refs(result)).toEqual([]);
  });
});

describe('http-client (TanStack Query)', () => {
  it('finds the calls in queryFn and mutationFn like any other call, with their methods', async () => {
    const result = await scan({
      'a.ts': `import axios from 'axios';
import { useQuery, useMutation } from '@tanstack/react-query';
useQuery({ queryKey: ['a'], queryFn: () => fetch('/api/a') });
useMutation({ mutationFn: (b) => fetch('/api/b', { method: 'DELETE' }) });
useQuery({ queryKey: ['c'], queryFn: async () => (await axios.get('/api/c')).data });`,
    });
    expect(refs(result)).toEqual(['GET /api/a high', 'DELETE /api/b high', 'GET /api/c high']);
  });
});

describe('http-client (RTK Query)', () => {
  const api = (endpoints: string, base = `fetchBaseQuery({ baseUrl: '/api' })`) => `
import { createApi, fetchBaseQuery } from '@reduxjs/toolkit/query/react';
export const api = createApi({ baseQuery: ${base}, endpoints: (build) => ({ ${endpoints} }) });`;

  it('joins the base URL to a query, a mutation with a method, and a template with its parameter', async () => {
    const result = await scan({
      'a.ts': api(`
        list: build.query({ query: () => 'items' }),
        one: build.query({ query: (id) => \`items/\${id}\` }),
        add: build.mutation({ query: (body) => ({ url: 'items', method: 'POST', body }) }),
        del: build.mutation({ query: (id) => ({ url: \`items/\${id}\`, method: 'DELETE' }) }),`),
    });
    expect(refs(result).sort()).toEqual([
      'DELETE /api/items/{id} high',
      'GET /api/items high',
      'GET /api/items/{id} high',
      'POST /api/items high',
    ]);
  });

  it('finds the base URL of a baseQuery held in a variable, or wrapped in retry()', async () => {
    const held = await scan({
      'a.ts': `import { createApi, fetchBaseQuery } from '@reduxjs/toolkit/query';
const raw = fetchBaseQuery({ baseUrl: 'https://svc.example/v1' });
export const api = createApi({ baseQuery: raw, endpoints: (build) => ({ x: build.query({ query: () => '/x' }) }) });`,
    });
    expect(refs(held)).toEqual(['GET https://svc.example/v1/x high']);
    const wrapped = await scan({
      'a.ts': api(
        `x: build.query({ query: () => '/x' }),`,
        `retry(fetchBaseQuery({ baseUrl: '/r' }), { maxRetries: 2 })`,
      ),
    });
    expect(refs(wrapped)).toEqual(['GET /r/x high']);
  });

  it('reads infiniteQuery endpoints too, and no other method of the builder', async () => {
    const result = await scan({
      'a.ts': api(`
        pages: build.infiniteQuery({ infiniteQueryOptions: {}, query: ({ pageParam }) => \`feed?page=\${pageParam}\` }),
        other: build.somethingElse({ query: () => '/nope' }),`),
    });
    expect(refs(result)).toEqual(['GET /api/feed high']);
  });

  it('reads injectEndpoints with no base, and ignores a query that is not an endpoint', async () => {
    const result = await scan({
      'a.ts': `import { api } from './api';
export const more = api.injectEndpoints({ endpoints: (build) => ({ r: build.query({ query: () => '/reviews' }) }) });
const other = { query: () => '/not-an-endpoint' };
db.query({ query: () => '/also-not' });`,
    });
    expect(refs(result)).toEqual(['GET /reviews high']);
  });

  it('reads the query parameters a call sends, in its URL and its params, and marks what it cannot name', async () => {
    const result = await scan({
      'a.js': `import axios from 'axios';
import ky from 'ky';
fetch('/api/orders?status=open&page=2');
axios.get('/api/items', { params: { sort: 'asc', 'page-size': 10 } });
ky.get('/api/users', { searchParams: { ...filters, q } });
fetch(\`/api/search?\${qs}\`);
axios.get('/api/tags', { params: built });
fetch('/api/plain');`,
    });
    const details = Object.fromEntries(
      result.consumes.map((c) => [c.reference.specifier, c.usages[0]?.details]),
    );
    expect(details['/api/orders']).toMatchObject({ sendsQuery: { page: [3], status: [3] } });
    expect(details['/api/items']).toMatchObject({ sendsQuery: { 'page-size': [4], sort: [4] } });
    expect(details['/api/users']).toMatchObject({ sendsQuery: { q: [5] }, spreadsQuery: true });
    expect(details['/api/search']).toMatchObject({ spreadsQuery: true });
    expect(details['/api/tags']).toMatchObject({ spreadsQuery: true });
    expect(details['/api/tags']).not.toHaveProperty('sendsQuery');
    expect(details['/api/plain']).not.toHaveProperty('sendsQuery');
    expect(details['/api/plain']).not.toHaveProperty('spreadsQuery');
  });
});

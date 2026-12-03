import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearToolchains } from '../../../../../src/extractors/contracts/toolchain.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { pythonPack } from '../../../../../src/extractors/languages/python/pack.js';
import { installToolchains } from '../../../../../src/extractors/toolchains/index.js';
import { findPython } from '../../../../helpers/python.js';

const python = findPython();

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(
    new Map(Object.entries({ 'requirements.txt': 'requests\nhttpx\naiohttp\n', ...files })),
  );
  const registry = new PackRegistry().register(pythonPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['http-client']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
const refs = (r: Awaited<ReturnType<typeof scan>>) =>
  r.consumes.map((c) => `${c.reference.name} ${c.reference.specifier} ${c.confidence}`);

describe.skipIf(python === undefined)('http-client (Python)', () => {
  let toolchains: ReturnType<typeof installToolchains>;
  beforeAll(() => {
    toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
  });
  afterAll(async () => {
    await toolchains.close();
    clearToolchains();
  });

  it('reads the verb helpers and request(method, url)', async () => {
    const result = await scan({
      'a.py': `import requests
requests.get("/api/a")
requests.request("put", "/api/b")
requests.request(m, "/api/c")`,
    });
    expect(refs(result)).toEqual(['GET /api/a high', 'PUT /api/b high', 'ANY /api/c possible']);
  });

  it('merges repeated calls into one use list with their lines', async () => {
    const result = await scan({
      'a.py': 'import requests\nrequests.get("/a")\n\nrequests.get("/a")\n',
    });
    expect(result.consumes).toHaveLength(1);
    expect(result.consumes[0]?.usages.map((u) => u.location.line)).toEqual([2, 4]);
    expect(result.consumes[0]?.usages[0]?.snippet).toBe('requests.get("/a")');
  });

  it('joins the base_url of a client, also on self and in a with block', async () => {
    const result = await scan({
      'a.py': `import httpx
class C:
    def __init__(self):
        self.h = httpx.Client(base_url="https://x.example.com/api")
    def go(self):
        self.h.delete("/items/1")
with httpx.AsyncClient(base_url="https://y.example.com") as c:
    c.get("v1/ping")`,
    });
    expect(refs(result)).toEqual([
      'DELETE https://x.example.com/api/items/1 high',
      'GET https://y.example.com/v1/ping high',
    ]);
  });

  it('reads environment lookups, f-strings and constants', async () => {
    const result = await scan({
      'a.py': `import os, requests
from os import getenv
BASE = os.environ.get("API", "http://localhost")
requests.get(f"{BASE}/users/{uid}")
requests.get(getenv("OTHER") + "/x")`,
    });
    expect(refs(result)).toEqual(['GET {env:API}/users/{uid} high', 'GET {env:OTHER}/x high']);
  });

  it('marks a URL that starts with an unknown value possible, and skips a bare variable', async () => {
    const result = await scan({
      'a.py':
        'import requests\nrequests.get(f"{origin}/api/z")\nrequests.get(url)\nrequests.get(f"{a}")\n',
    });
    expect(refs(result)).toEqual(['GET {origin}/api/z possible']);
  });

  it('does not take look-alikes for clients', async () => {
    const result = await scan({
      'a.py': 'import requests\ncache.get("/x")\nself.session.get("/y")\nrequests.Session.get\n',
    });
    expect(result.consumes).toEqual([]);
  });
  const detailsOf = (r: Awaited<ReturnType<typeof scan>>, i = 0) =>
    r.consumes[0]?.usages[i]?.details;

  it('records what a call sends, the statuses it checks and the fields it reads', async () => {
    const result = await scan({
      'a.py': `import requests
def go(o):
    r = requests.post("/api/x", json={"a": 1, "lines": [{"sku": o}]}, headers={"X-Key": "k"})
    if r.status_code == 404 or r.status_code in (409, 500):
        return None
    d = r.json()
    return d["id"], [i["price"] for i in d["items"]]`,
    });
    expect(detailsOf(result)).toEqual({
      client: 'requests',
      sendsHeaders: { 'x-key': [3] },
      sendsFields: { a: [3], lines: [3], 'lines[].sku': [3] },
      statusChecks: { '404': [4], '409': [4], '500': [4] },
      readsFields: { id: [7], items: [7], 'items[].price': [7] },
    });
  });

  it('follows an awaited response, a chained json() and a body built by a function, and flags a spread header', async () => {
    const result = await scan({
      'a.py': `import httpx
def body(x): return {"n": x, "tags": [{"t": 1}]}
async def a(c: httpx.AsyncClient):
    r = await httpx.post("/one", json=body(1), headers={**more, "A": "1"})
    return (await r.json())["ok"]
def b():
    return httpx.get("/two").json()["fine"]
def c():
    r = httpx.get("/three")
    other = {"x": 1}
    return other["x"], r.status_code == 200`,
    });
    const [one, three, two] = result.consumes;
    expect(one?.usages[0]?.details).toMatchObject({
      sendsFields: { n: [2], tags: [2], 'tags[].t': [2] },
      sendsHeaders: { a: [4] },
      spreadsHeaders: true,
      readsFields: { ok: [5] },
    });
    expect(two?.usages[0]?.details).toMatchObject({ readsFields: { fine: [7] } });
    expect(three?.usages[0]?.details).toEqual({ client: 'httpx', statusChecks: { '200': [11] } });
  });

  it('says nothing about a body, headers or answer it cannot read', async () => {
    const result = await scan({
      'a.py': `import requests
def go(payload, h):
    r = requests.post("/api/x", json=payload, headers=h)
    return r.text, other.status_code == 404`,
    });
    expect(detailsOf(result)).toEqual({ client: 'requests' });
  });
});

describe('placeholders in URLs', () => {
  it('keeps a ? inside a placeholder and still drops the query string', async () => {
    // The JS side shares the helper; this holds for both languages.
    const { joinUrl } = await import('../../../../../src/extractors/contracts/url-template.js');
    expect(joinUrl(undefined, { text: '/a/{?}?x=1#top', anchored: true }).text).toBe('/a/{?}');
  });
});

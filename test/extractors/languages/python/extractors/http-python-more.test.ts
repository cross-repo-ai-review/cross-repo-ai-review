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

async function scan(requirements: string, files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries({ 'requirements.txt': requirements, ...files })));
  const registry = new PackRegistry().register(pythonPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['http-python']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
const routes = (r: Awaited<ReturnType<typeof scan>>) =>
  r.exposes.map((e) => `${e.name} ${e.confidence}`).sort();

describe.skipIf(python === undefined)('http-python: Starlette, Litestar, aiohttp, Sanic', () => {
  let toolchains: ReturnType<typeof installToolchains>;
  beforeAll(() => {
    toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
  });
  afterAll(async () => {
    await toolchains.close();
    clearToolchains();
  });

  it('follows a Litestar router imported from another module, and marks one nothing lists as possible', async () => {
    const result = await scan('litestar\n', {
      'svc/app.py': `from litestar import Litestar
from svc.billing import billing
app = Litestar(route_handlers=[billing])`,
      'svc/billing.py': `from litestar import Router, get
@get("/invoices/{invoice_id:uuid}")
async def invoice(invoice_id) -> dict: ...
billing = Router(path="/billing", route_handlers=[invoice])`,
      'svc/orphan.py': `from litestar import post
@post("/webhooks")
async def hook() -> None: ...`,
    });
    expect(routes(result)).toEqual([
      'GET /billing/invoices/{invoice_id} high',
      'POST /webhooks possible',
    ]);
  });

  it('reads Starlette add_route and mount on an app', async () => {
    const result = await scan('starlette\n', {
      'main.py': `from starlette.applications import Starlette
from starlette.routing import Route, Router
app = Starlette()
inner = Router(routes=[Route("/me", me)])
app.add_route("/ping", ping, methods=["HEAD"])
app.mount("/account", inner)`,
    });
    expect(routes(result)).toEqual(['GET /account/me high', 'HEAD /ping high']);
  });

  it("joins a Sanic group's prefix to a blueprint's, and lets app.blueprint(url_prefix=…) replace it", async () => {
    const result = await scan('sanic\n', {
      'main.py': `from sanic import Blueprint, Sanic
app = Sanic("x")
bp = Blueprint("a", url_prefix="/a")
@bp.post("/items/<item_id>")
async def add(request, item_id): ...
group = Blueprint.group(bp, url_prefix="/api")
app.blueprint(group)
other = Blueprint("b", url_prefix="/b")
@other.get("/")
async def root(request): ...
app.blueprint(other, url_prefix="/new")`,
    });
    expect(routes(result)).toEqual(['GET /new high', 'POST /api/a/items/{item_id} high']);
  });

  it('reads aiohttp sub-applications only under the prefix they are mounted at', async () => {
    const result = await scan('aiohttp\n', {
      'main.py': `from aiohttp import web
api = web.Application()
api.router.add_post("/orders", create)
app = web.Application()
app.add_subapp("/api", api)`,
    });
    expect(routes(result)).toEqual(['POST /api/orders high']);
  });

  it('reads nothing from an aiohttp client or a file of another library', async () => {
    const result = await scan('aiohttp\n', {
      'client.py': `import aiohttp
async def fetch(session: aiohttp.ClientSession):
    async with session.get("https://example.com/x") as r:
        return await r.json()`,
      'other.py': `class App:
    def get(self, path): ...
app = App()
@app.get("/nope")
def nope(): ...`,
    });
    expect(result.exposes).toEqual([]);
  });
});

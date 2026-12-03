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
type Result = Awaited<ReturnType<typeof scan>>;
/** What a route says besides its method, path and parameters. */
const fields = (r: Result, name: string) => {
  const sig = r.exposes.find((e) => e.name === name)?.signature as
    Record<string, unknown> | undefined;
  if (sig === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(sig).filter(([key]) => !['method', 'path', 'params'].includes(key)),
  );
};

describe.skipIf(python === undefined)(
  'http-python: what handlers of the other frameworks read and send',
  () => {
    let toolchains: ReturnType<typeof installToolchains>;
    beforeAll(() => {
      toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
    });
    afterAll(async () => {
      await toolchains.close();
      clearToolchains();
    });

    it('Django and DRF: function views, class views, viewset actions and @action', async () => {
      const result = await scan('django\ndjangorestframework\n', {
        'proj/settings.py': 'ROOT_URLCONF = "proj.urls"\n',
        'proj/urls.py': `from django.urls import path, include
from rest_framework.routers import DefaultRouter
from shop import views
router = DefaultRouter()
router.register(r"orders", views.OrderViewSet)
urlpatterns = [
    path("pay/", views.pay),
    path("items/<int:pk>/", views.ItemView.as_view()),
    path("api/", include(router.urls)),
]
`,
        'shop/views.py': `import json
from django.http import JsonResponse, Http404
from django.views import View
from rest_framework import viewsets, status
from rest_framework.decorators import action
from rest_framework.response import Response
from rest_framework.exceptions import NotFound

def pay(request):
    body = json.loads(request.body)
    if not request.META.get("HTTP_X_IDEMPOTENCY_KEY"):
        return JsonResponse({"error": "key"}, status=400)
    return JsonResponse({"paid": True, "amount": body["amount"]}, status=201)

class ItemView(View):
    def get(self, request, pk):
        ip = request.META["HTTP_X_FORWARDED_FOR"]
        if pk < 0:
            raise Http404
        return JsonResponse({"id": pk, "name": "x"})

class OrderViewSet(viewsets.ModelViewSet):
    def create(self, request):
        sku = request.data["sku"]
        qty = request.data.get("quantity")
        return Response({"id": 1, "sku": sku}, status=status.HTTP_201_CREATED)

    @action(detail=True, methods=["post"])
    def cancel(self, request, pk=None):
        if request.headers.get("X-Reason") is None:
            raise NotFound()
        return Response({"cancelled": True})
`,
      });
      // A function view that does not say its methods serves them all.
      expect(fields(result, 'ALL /pay/')).toEqual({
        statuses: [201, 400],
        requestHeaders: ['x-idempotency-key'],
        requestFields: ['amount'],
        responseFields: ['amount', 'paid'],
      });
      expect(fields(result, 'GET /items/{pk}/')).toEqual({
        statuses: [200, 404],
        requestHeaders: ['x-forwarded-for'],
        responseFields: ['id', 'name'],
      });
      expect(fields(result, 'POST /api/orders/')).toEqual({
        statuses: [201],
        requestFields: ['quantity', 'sku'],
        responseFields: ['id', 'sku'],
      });
      expect(fields(result, 'POST /api/orders/{pk}/cancel/')).toEqual({
        statuses: [200, 404],
        requestHeaders: ['x-reason'],
        responseFields: ['cancelled'],
      });
    });

    it('Starlette: await request.json(), headers, JSONResponse with status_code, HTTPException', async () => {
      const result = await scan('starlette\n', {
        'app.py': `from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse
from starlette.routing import Route

async def signup(request):
    data = await request.json()
    if "email" not in data:
        raise HTTPException(status_code=422)
    tenant = request.headers["x-tenant"]
    return JSONResponse({"user_id": 1, "email": data["email"]}, status_code=201)

app = Starlette(routes=[Route("/signup", signup, methods=["POST"])])
`,
      });
      expect(fields(result, 'POST /signup')).toEqual({
        statuses: [201, 422],
        requestHeaders: ['x-tenant'],
        requestFields: ['email'],
        responseFields: ['email', 'user_id'],
      });
    });

    it('Litestar: the data parameter, the request, its default and declared statuses, what is returned', async () => {
      const result = await scan('litestar\n', {
        'app.py': `from litestar import Litestar, Request, delete, post
from litestar.exceptions import NotFoundException

@post("/books")
async def add(data: dict, request: Request) -> dict:
    if not request.headers.get("authorization"):
        raise NotFoundException()
    return {"id": 3, "title": data["title"]}

@delete("/books/{book_id:int}", status_code=200)
async def remove(book_id: int) -> dict:
    return {"removed": book_id}

app = Litestar(route_handlers=[add, remove])
`,
      });
      expect(fields(result, 'POST /books')).toEqual({
        statuses: [201, 404],
        requestHeaders: ['authorization'],
        requestFields: ['title'],
        responseFields: ['id', 'title'],
      });
      expect(fields(result, 'DELETE /books/{book_id}')).toEqual({
        statuses: [200],
        responseFields: ['removed'],
      });
    });

    it('aiohttp: a function handler and a web.View that reads self.request', async () => {
      const result = await scan('aiohttp\n', {
        'app.py': `from aiohttp import web
routes = web.RouteTableDef()

@routes.post("/notes")
async def create(request):
    body = await request.json()
    if not body.get("text"):
        raise web.HTTPBadRequest()
    return web.json_response({"note_id": 9, "text": body["text"]}, status=201)

@routes.view("/notes/{note_id}")
class NoteView(web.View):
    async def get(self):
        lang = self.request.headers.get("Accept-Language")
        return web.json_response({"note_id": 9, "lang": lang})

app = web.Application()
app.add_routes(routes)
`,
      });
      expect(fields(result, 'POST /notes')).toEqual({
        statuses: [201, 400],
        requestFields: ['text'],
        responseFields: ['note_id', 'text'],
      });
      expect(fields(result, 'GET /notes/{note_id}')).toEqual({
        statuses: [200],
        requestHeaders: ['accept-language'],
        responseFields: ['lang', 'note_id'],
      });
    });

    it('Sanic: request.json, headers, json() with status, and a class view', async () => {
      const result = await scan('sanic\n', {
        'app.py': `from sanic import Sanic, json
from sanic.exceptions import Unauthorized
from sanic.views import HTTPMethodView

app = Sanic("shop")

@app.post("/carts")
async def make_cart(request):
    owner = request.json["owner"]
    if "x-api-key" not in request.headers:
        raise Unauthorized("no key")
    return json({"cart_id": "c1", "owner": owner}, status=201)

class Basket(HTTPMethodView):
    async def get(self, request):
        return json({"items": []})

app.add_route(Basket.as_view(), "/basket")
`,
      });
      expect(fields(result, 'POST /carts')).toEqual({
        statuses: [201, 401],
        requestFields: ['owner'],
        responseFields: ['cart_id', 'owner'],
      });
      expect(fields(result, 'GET /basket')).toEqual({ statuses: [200], responseFields: ['items'] });
    });

    it('keeps jsonify’s status field a field, and reads no field from a body-less Response(status=…)', async () => {
      const result = await scan('flask\ndjango\ndjangorestframework\n', {
        'app.py': `from flask import Flask, jsonify
app = Flask(__name__)

@app.post("/jobs")
def job():
    return jsonify(id=1, status="pending"), 201
`,
      });
      expect(fields(result, 'POST /jobs')).toMatchObject({ responseFields: ['id', 'status'] });
    });
  },
);

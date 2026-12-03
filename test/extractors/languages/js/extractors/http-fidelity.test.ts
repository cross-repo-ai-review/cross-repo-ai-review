import { describe, expect, it } from 'vitest';
import { diffContracts } from '../../../../../src/brain/diff.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { defaultRegistry } from '../../../../../src/extractors/core/packs.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';

// The HTTP fidelity probe (recall plan, W-HTTP): common ways an Express service is written, each
// with a change a caller breaks on. A change is seen when the endpoint's contract diff is breaking
// or risky. The cases not seen yet are known gaps: `it.fails` turns red the day one is fixed, so
// it moves to the seen list with the fix.

const pkg = JSON.stringify({
  name: 'orders',
  dependencies: { express: '4.21.2' },
  devDependencies: { typescript: '5.6.3' },
});
const app = (routes: string) =>
  `import express from 'express';
const app = express();
app.use(express.json());
${routes}
app.listen(3000);
`;
type Files = Record<string, string>;

async function scan(files: Files) {
  const repo = memoryRepo(new Map(Object.entries({ 'package.json': pkg, ...files })));
  const registry = defaultRegistry();
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: registry.availableExtractors(),
    registry,
  });
  return runExtractors({ repoId: 'orders', repo, profile, registry });
}

async function seen(base: Files, head: Files): Promise<boolean> {
  const d = diffContracts(await scan(base), await scan(head));
  return d.comparable && d.changes.some((c) => c.kind === 'http-endpoint' && c.severity !== 'safe');
}

const KNOWN_GAPS: ReadonlySet<string> = new Set([
  'field value type changed',
  'field type from a TS interface changed',
  'field removed from a TS interface',
  'request body field now required via TS type',
]);

const cases: [string, Files, Files][] = [
  [
    'control: inline field removed',
    {
      'src/index.ts': app(
        `app.get('/orders/:id', (req, res) => { res.json({ id: 1, total: 5 }); });`,
      ),
    },
    { 'src/index.ts': app(`app.get('/orders/:id', (req, res) => { res.json({ id: 1 }); });`) },
  ],
  [
    'field value type changed (number to string)',
    {
      'src/index.ts': app(
        `app.get('/orders/:id', (req, res) => { res.json({ id: 1, total: 5 }); });`,
      ),
    },
    {
      'src/index.ts': app(
        `app.get('/orders/:id', (req, res) => { res.json({ id: 1, total: '5.00' }); });`,
      ),
    },
  ],
  [
    'field type from a TS interface changed',
    {
      'src/index.ts': app(
        `interface Order { id: string; total: number }\napp.get('/orders/:id', (req, res) => { const o: Order = load(); res.json(o); });\ndeclare function load(): any;`,
      ),
    },
    {
      'src/index.ts': app(
        `interface Order { id: string; total: string }\napp.get('/orders/:id', (req, res) => { const o: Order = load(); res.json(o); });\ndeclare function load(): any;`,
      ),
    },
  ],
  [
    'field removed from a TS interface the response is typed with',
    {
      'src/index.ts': app(
        `interface Order { id: string; total: number }\napp.get('/orders/:id', (req, res) => { const o: Order = load(); res.json(o); });\ndeclare function load(): any;`,
      ),
    },
    {
      'src/index.ts': app(
        `interface Order { id: string }\napp.get('/orders/:id', (req, res) => { const o: Order = load(); res.json(o); });\ndeclare function load(): any;`,
      ),
    },
  ],
  [
    'controller object method wired by reference',
    {
      'src/index.ts': app(
        `import { orders } from './controller';\napp.get('/orders/:id', orders.get);`,
      ),
      'src/controller.ts': `export const orders = { get(req: any, res: any) { res.json({ id: 1, total: 5 }); } };\n`,
    },
    {
      'src/index.ts': app(
        `import { orders } from './controller';\napp.get('/orders/:id', orders.get);`,
      ),
      'src/controller.ts': `export const orders = { get(req: any, res: any) { res.json({ id: 1 }); } };\n`,
    },
  ],
  [
    'controller class method bound',
    {
      'src/index.ts': app(
        `import { OrdersController } from './controller';\nconst c = new OrdersController();\napp.get('/orders/:id', c.get.bind(c));`,
      ),
      'src/controller.ts': `export class OrdersController { get(req: any, res: any) { res.json({ id: 1, total: 5 }); } }\n`,
    },
    {
      'src/index.ts': app(
        `import { OrdersController } from './controller';\nconst c = new OrdersController();\napp.get('/orders/:id', c.get.bind(c));`,
      ),
      'src/controller.ts': `export class OrdersController { get(req: any, res: any) { res.json({ id: 1 }); } }\n`,
    },
  ],
  [
    'response from a service class method',
    {
      'src/index.ts': app(
        `import { service } from './service';\napp.get('/orders/:id', async (req, res) => { res.json(await service.find(req.params.id)); });`,
      ),
      'src/service.ts': `class Svc { async find(id: string) { return { id, total: 5 }; } }\nexport const service = new Svc();\n`,
    },
    {
      'src/index.ts': app(
        `import { service } from './service';\napp.get('/orders/:id', async (req, res) => { res.json(await service.find(req.params.id)); });`,
      ),
      'src/service.ts': `class Svc { async find(id: string) { return { id }; } }\nexport const service = new Svc();\n`,
    },
  ],
  [
    'response object built then mutated',
    {
      'src/index.ts': app(
        `app.get('/orders/:id', (req, res) => { const out: any = { id: 1 }; out.total = 5; res.json(out); });`,
      ),
    },
    {
      'src/index.ts': app(
        `app.get('/orders/:id', (req, res) => { const out: any = { id: 1 }; res.json(out); });`,
      ),
    },
  ],
  [
    'field in a spread of a helper result',
    {
      'src/index.ts': app(
        `const base = () => ({ id: 1, total: 5 });\napp.get('/orders/:id', (req, res) => { res.json({ ...base(), ok: true }); });`,
      ),
    },
    {
      'src/index.ts': app(
        `const base = () => ({ id: 1 });\napp.get('/orders/:id', (req, res) => { res.json({ ...base(), ok: true }); });`,
      ),
    },
  ],
  [
    'mapper four calls away',
    {
      'src/index.ts': app(
        `const d = (x: any) => ({ id: x.id, total: x.t });\nconst c = (x: any) => d(x);\nconst b = (x: any) => c(x);\nconst a = (x: any) => b(x);\napp.get('/orders/:id', (req, res) => { res.json(a({})); });`,
      ),
    },
    {
      'src/index.ts': app(
        `const d = (x: any) => ({ id: x.id });\nconst c = (x: any) => d(x);\nconst b = (x: any) => c(x);\nconst a = (x: any) => b(x);\napp.get('/orders/:id', (req, res) => { res.json(a({})); });`,
      ),
    },
  ],
  [
    'status code through a constant',
    {
      'src/index.ts': app(
        `const CREATED = 201;\napp.post('/orders', (req, res) => { res.status(CREATED).json({ id: 1 }); });`,
      ),
    },
    {
      'src/index.ts': app(
        `const CREATED = 202;\napp.post('/orders', (req, res) => { res.status(CREATED).json({ id: 1 }); });`,
      ),
    },
  ],
  [
    'status code through an enum',
    {
      'src/index.ts': app(
        `enum Http { Created = 201, Accepted = 202 }\napp.post('/orders', (req, res) => { res.status(Http.Created).json({ id: 1 }); });`,
      ),
    },
    {
      'src/index.ts': app(
        `enum Http { Created = 201, Accepted = 202 }\napp.post('/orders', (req, res) => { res.status(Http.Accepted).json({ id: 1 }); });`,
      ),
    },
  ],
  [
    'path through a constant prefix',
    {
      'src/index.ts': app(
        `const BASE = '/api/orders';\napp.get(\`\${BASE}/:id\`, (req, res) => { res.json({ id: 1 }); });`,
      ),
    },
    {
      'src/index.ts': app(
        `const BASE = '/api/v2/orders';\napp.get(\`\${BASE}/:id\`, (req, res) => { res.json({ id: 1 }); });`,
      ),
    },
  ],
  [
    'router mounted under a prefix from config',
    {
      'src/index.ts': app(
        `import { router } from './routes';\nimport { config } from './config';\napp.use(config.prefix, router);`,
      ),
      'src/routes.ts': `import { Router } from 'express';\nexport const router = Router();\nrouter.get('/orders/:id', (req, res) => { res.json({ id: 1 }); });\n`,
      'src/config.ts': `export const config = { prefix: '/api' };\n`,
    },
    {
      'src/index.ts': app(
        `import { router } from './routes';\nimport { config } from './config';\napp.use(config.prefix, router);`,
      ),
      'src/routes.ts': `import { Router } from 'express';\nexport const router = Router();\nrouter.get('/orders/:id', (req, res) => { res.json({ id: 1 }); });\n`,
      'src/config.ts': `export const config = { prefix: '/api/v2' };\n`,
    },
  ],
  [
    'request body field now required via TS type',
    {
      'src/index.ts': app(
        `interface NewOrder { sku: string; note?: string }\napp.post('/orders', (req, res) => { const b = req.body as NewOrder; res.status(201).json({ id: 1 }); });`,
      ),
    },
    {
      'src/index.ts': app(
        `interface NewOrder { sku: string; note: string }\napp.post('/orders', (req, res) => { const b = req.body as NewOrder; res.status(201).json({ id: 1 }); });`,
      ),
    },
  ],
  [
    'request field renamed, read in a service',
    {
      'src/index.ts': app(
        `import { create } from './service';\napp.post('/orders', (req, res) => { res.status(201).json(create(req.body)); });`,
      ),
      'src/service.ts': `export function create(b: any) { return { id: 1, sku: b.sku, qty: b.qty }; }\n`,
    },
    {
      'src/index.ts': app(
        `import { create } from './service';\napp.post('/orders', (req, res) => { res.status(201).json(create(req.body)); });`,
      ),
      'src/service.ts': `export function create(b: any) { return { id: 1, sku: b.sku, qty: b.quantity }; }\n`,
    },
  ],
  [
    'response field renamed in an array map',
    {
      'src/index.ts': app(
        `app.get('/orders', (req, res) => { const rows: any[] = []; res.json(rows.map((r) => ({ id: r.id, total: r.t }))); });`,
      ),
    },
    {
      'src/index.ts': app(
        `app.get('/orders', (req, res) => { const rows: any[] = []; res.json(rows.map((r) => ({ id: r.id, amount: r.t }))); });`,
      ),
    },
  ],
  [
    'response wrapped in an envelope helper',
    {
      'src/index.ts': app(
        `const ok = (res: any, data: unknown) => res.json({ data });\napp.get('/orders/:id', (req, res) => { ok(res, { id: 1, total: 5 }); });`,
      ),
    },
    {
      'src/index.ts': app(
        `const ok = (res: any, data: unknown) => res.json({ data });\napp.get('/orders/:id', (req, res) => { ok(res, { id: 1 }); });`,
      ),
    },
  ],
  [
    'error status changed (404 to 410)',
    {
      'src/index.ts': app(
        `app.get('/orders/:id', (req, res) => { if (!req.params.id) { res.status(404).json({ error: 'x' }); return; } res.json({ id: 1 }); });`,
      ),
    },
    {
      'src/index.ts': app(
        `app.get('/orders/:id', (req, res) => { if (!req.params.id) { res.status(410).json({ error: 'x' }); return; } res.json({ id: 1 }); });`,
      ),
    },
  ],
  [
    'route method changed (PUT to PATCH)',
    { 'src/index.ts': app(`app.put('/orders/:id', (req, res) => { res.json({ id: 1 }); });`) },
    { 'src/index.ts': app(`app.patch('/orders/:id', (req, res) => { res.json({ id: 1 }); });`) },
  ],
];

describe('the HTTP fidelity probe: a breaking change in common Express code is seen', () => {
  for (const [name, base, head] of cases) {
    const gap = [...KNOWN_GAPS].some((g) => name.startsWith(g));
    (gap ? it.fails : it)(`${gap ? '(known gap) ' : ''}${name}`, async () => {
      expect(await seen(base, head)).toBe(true);
    });
  }
});

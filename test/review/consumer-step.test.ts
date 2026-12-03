import { describe, expect, it } from 'vitest';
import { createBenchModel } from '../../scripts/bench-model.js';
import type { NameIndex } from '../../src/extractors/core/names.js';
import {
  consumerStep,
  providerSpot,
  type ConsumerStepInput,
} from '../../src/review/consumer-step.js';

/** A fake OpenAI-compatible model: the reviewer reports `findings`, the second look supports them. */
function fakeFetch(findings: { window: string; line: number; quote: string; reason: string }[]) {
  const asked: string[] = [];
  const doFetch = ((_url: unknown, init?: { body?: string }) => {
    const body = init?.body ?? '';
    let content = '{}';
    if (body.includes('code in other repositories that may depend on')) {
      asked.push(body);
      content = JSON.stringify({ findings });
    } else if (body.includes('Check each of these claims')) {
      const ids = [...new Set([...body.matchAll(/\bb\d+\b/g)].map((m) => m[0]))];
      content = JSON.stringify({
        checks: ids.map((id) => ({ id, check: 'supported', reason: 'The line shows it.' })),
      });
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({
          model: 'fake',
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
  }) as unknown as typeof fetch;
  return { doFetch, asked };
}

const local = (doFetch: typeof fetch) =>
  createBenchModel({ provider: 'ollama', model: 'fake', fetch: doFetch }).runner;
const external = (doFetch: typeof fetch) =>
  createBenchModel({
    provider: 'groq',
    model: 'fake',
    credential: 'k',
    allowExternal: true,
    fetch: doFetch,
    sleep: () => Promise.resolve(),
  }).runner;

const head: NameIndex = { names: new Map(), cut: false };
const WEB = 'const r = await fetch(`/orders/${id}`);\nconst t = (await r.json()).totalAmount;\n';

function input(runner: ConsumerStepInput['runner'], over: Partial<ConsumerStepInput> = {}) {
  const read: { repo: string; path: string }[] = [];
  const base: ConsumerStepInput = {
    runner,
    repo: 'orders',
    providerLocalOnly: false,
    pins: [
      { repoId: 'orders', version: 1 },
      { repoId: 'web', version: 3 },
      { repoId: 'vault', version: 2 },
    ],
    changes: [],
    names: { head, contractNames: [], anchors: ['orders-api'] },
    patches: [
      {
        path: 'src/routes.ts',
        patch: '@@ -10,1 +10,1 @@\n-  res.json({ id, totalAmount })\n+  res.json({ id, total })',
      },
    ],
    classify: (_repo, p) => (p.includes('.test.') ? 'test' : 'production'),
    store: {
      namesAt: (tokens) =>
        Promise.resolve(
          tokens.includes('orders-api')
            ? [
                { repoId: 'web', token: 'orders-api', places: [{ path: 'src/api.ts', line: 1 }] },
                { repoId: 'vault', token: 'orders-api', places: [{ path: 'src/v.ts', line: 1 }] },
              ]
            : [],
        ),
      consumersOfProvider: () => Promise.resolve([]),
      getRepo: (repoId: string) =>
        Promise.resolve({ repoId, localOnly: repoId === 'vault' } as never),
    },
    read: (files) => {
      read.push(...files);
      return Promise.resolve(new Map(files.map((f) => [`${f.repo}|${f.path}`, WEB])));
    },
    key: (repo, p) => `${repo}|${p}`,
    reported: new Set(),
    ...over,
  };
  return { value: base, read };
}

const kept = [
  {
    window: 'w1',
    line: 2,
    quote: 'const t = (await r.json()).totalAmount;',
    reason: 'totalAmount is now total.',
  },
];

describe('the consumer review in a review', () => {
  it('turns a kept line into an at-risk finding marked as the model’s, with a checked note', async () => {
    const { doFetch } = fakeFetch(kept);
    const out = await consumerStep(input(local(doFetch)).value);
    expect(out.summary).toEqual({ files: 2, repos: 2, found: 1, leftOut: [] });
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]).toMatchObject({
      category: 'cross_repo_breaking',
      severity: 'medium',
      provider: { repo: 'orders', path: 'src/routes.ts', line: 10, side: 'head' },
      consumers: [
        {
          repo: 'vault',
          path: 'src/v.ts',
          line: 2,
          verdict: 'at-risk',
          ai: { assessment: 'breaks', reason: 'totalAmount is now total.', check: 'confirmed' },
        },
      ],
    });
    expect(out.findings[0]?.contractId).toBeUndefined();
    expect(out.calls.length).toBeGreaterThan(0);
  });

  it('leaves out a local-only repo when only an outside provider is set up, and names it', async () => {
    const { doFetch, asked } = fakeFetch([]);
    const { value, read } = input(external(doFetch));
    const out = await consumerStep(value);
    expect(out.summary.leftOut).toEqual(['vault']);
    expect(read.map((f) => f.repo)).toEqual(['web']);
    // Not one line of the local-only repo was sent.
    expect(asked.join('\n')).not.toContain('src/v.ts');
  });

  it('does not repeat a place the review already reports', async () => {
    const { doFetch } = fakeFetch(kept);
    const out = await consumerStep(
      input(local(doFetch), { reported: new Set(['vault\u0000src/v.ts\u00002']) }).value,
    );
    expect(out.findings).toEqual([]);
    expect(out.summary.found).toBe(0);
  });

  it('reads nothing when the PR changes no production file', async () => {
    const { doFetch, asked } = fakeFetch(kept);
    const { value, read } = input(local(doFetch), {
      patches: [{ path: 'src/routes.test.ts', patch: '@@ -1 +1 @@\n-a\n+b' }],
    });
    const out = await consumerStep(value);
    expect(out).toEqual({
      findings: [],
      calls: [],
      summary: { files: 0, repos: 0, found: 0, leftOut: [] },
    });
    expect(read).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe('where a consumer-review finding points in the PR', () => {
  const isTest = (p: string) => p.includes('.test.');
  it('picks the changed file sharing most names with the line, at its first changed line', () => {
    expect(
      providerSpot(
        [
          { path: 'src/other.ts', patch: '@@ -1,1 +1,1 @@\n-const x = 1\n+const x = 2' },
          { path: 'src/routes.ts', patch: '@@ -10,2 +12,1 @@\n-  totalAmount,\n-  id\n+  total' },
          { path: 'src/routes.test.ts', patch: '@@ -1,1 +1,1 @@\n-totalAmount\n+totalAmount' },
        ],
        'const t = data.totalAmount;',
        isTest,
      ),
    ).toEqual({ path: 'src/routes.ts', line: 12, side: 'head' });
  });

  it('points at the base for a file that only loses lines', () => {
    expect(
      providerSpot([{ path: 'src/gone.ts', patch: '@@ -1,3 +0,0 @@\n-a\n-b\n-c' }], 'a', isTest),
    ).toEqual({ path: 'src/gone.ts', line: 1, side: 'base' });
  });
});

import { describe, expect, it } from 'vitest';
import { createBenchModel } from '../../scripts/bench-model.js';
import {
  quotesLine,
  reviewConsumers,
  type ConsumerWindow,
} from '../../src/review/agent/consumer-reviewer.js';

type Finding = { window: string; line: number; quote: string; reason: string };

/** A fake OpenAI-compatible model: the reviewer answers `findings`, the second look `check`. */
function fake(findings: Finding[], check: 'supported' | 'refuted' = 'supported') {
  const asked: string[] = [];
  const doFetch = ((_url: unknown, init?: { body?: string }) => {
    const body = init?.body ?? '';
    let content = '{}';
    if (body.includes('code in other repositories that may depend on')) {
      asked.push('review');
      content = JSON.stringify({ findings });
    } else if (body.includes('Check each of these claims')) {
      asked.push('check');
      const ids = [...new Set([...body.matchAll(/\bb\d+\b/g)].map((m) => m[0]))];
      content = JSON.stringify({
        checks: ids.map((id) => ({ id, check, reason: 'The line shows it.' })),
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
  return {
    runner: createBenchModel({ provider: 'ollama', model: 'fake', fetch: doFetch }).runner,
    asked,
  };
}

const window: ConsumerWindow = {
  id: 'w1',
  repo: 'web',
  path: 'src/api.ts',
  lines: [
    { line: 10, text: 'export async function load(id: string) {' },
    {
      line: 11,
      text: "  const r = await fetch(`/orders/${id}`, { headers: { 'x-tenant-id': t } });",
    },
    { line: 12, text: '  return (await r.json()).total;' },
    { line: 13, text: '}' },
  ],
  consumerLocalOnly: false,
};
const diff =
  '--- src/routes.ts\n@@ -1 +1 @@\n-  res.json({ id, total })\n+  res.json({ id, amount: total })';
const run = (runner: ReturnType<typeof fake>['runner'], windows = [window]) =>
  reviewConsumers(runner, { diff, providerLocalOnly: false, windows });

describe('the consumer review', () => {
  it('keeps a line whose quote matches and that the second look supports, with the line as written', async () => {
    const { runner, asked } = fake([
      {
        window: 'w1',
        line: 12,
        quote: '  return (await r.json()).total;',
        reason: 'total is now amount.',
      },
    ]);
    const out = await run(runner);
    expect(asked).toEqual(['review', 'check']);
    expect(out.breaks).toEqual([
      {
        repo: 'web',
        path: 'src/api.ts',
        line: 12,
        text: '  return (await r.json()).total;',
        reason: 'total is now amount.',
      },
    ]);
    expect(out.counts).toEqual({ windows: 1, proposed: 1, grounded: 1, supported: 1 });
  });

  it('drops a quote that is not the line, a line outside the window, and a window it was not shown', async () => {
    const { runner, asked } = fake([
      { window: 'w1', line: 12, quote: 'return data.total;', reason: 'x' },
      { window: 'w1', line: 40, quote: '  return (await r.json()).total;', reason: 'x' },
      { window: 'w9', line: 12, quote: '  return (await r.json()).total;', reason: 'x' },
    ]);
    const out = await run(runner);
    expect(out.breaks).toEqual([]);
    expect(out.counts).toMatchObject({ proposed: 3, grounded: 0 });
    // Nothing grounded, so no second look is asked for.
    expect(asked).toEqual(['review']);
  });

  it('keeps a line when the quote is the part of it that breaks', async () => {
    const { runner } = fake([
      { window: 'w1', line: 11, quote: 'fetch(`/orders/${id}`', reason: 'the route moved.' },
    ]);
    const out = await run(runner);
    // The whole line is kept, as written, not the part quoted.
    expect(out.breaks.map((b) => [b.line, b.text])).toEqual([
      [11, "  const r = await fetch(`/orders/${id}`, { headers: { 'x-tenant-id': t } });"],
    ]);
  });

  it('drops what the second look refutes', async () => {
    const { runner } = fake(
      [{ window: 'w1', line: 12, quote: 'return (await r.json()).total;', reason: 'x' }],
      'refuted',
    );
    const out = await run(runner);
    expect(out.breaks).toEqual([]);
    expect(out.counts).toMatchObject({ grounded: 1, supported: 0 });
  });

  it('reports nothing, and asks nothing more, when the model finds nothing', async () => {
    const { runner, asked } = fake([]);
    const out = await run(runner);
    expect(out).toMatchObject({
      breaks: [],
      counts: { windows: 1, proposed: 0, grounded: 0, supported: 0 },
    });
    expect(asked).toEqual(['review']);
  });
});

describe('whether a quote comes from the line', () => {
  const line = ".catch((err) => toast(err.message || 'Checkout failed', 'error'))";
  it('takes the whole line, spaces evened out', () => {
    expect(
      quotesLine(line, "  .catch((err) =>   toast(err.message || 'Checkout failed', 'error'))"),
    ).toBe(true);
  });
  it('takes the expression that breaks, inside the line', () => {
    expect(quotesLine(line, "toast(err.message || 'Checkout failed', 'error')")).toBe(true);
  });
  it('takes a short line’s named half, but not punctuation or a stray word', () => {
    expect(quotesLine('return o.total;', 'o.total;')).toBe(true);
    expect(quotesLine('return o.total;', 'total;')).toBe(false);
    expect(quotesLine(line, "'error'))")).toBe(false);
    expect(quotesLine(line, '))')).toBe(false);
    expect(quotesLine(line, 'toast')).toBe(false);
  });
  it('refuses text that is not on the line', () => {
    expect(quotesLine(line, "toast(err.message, 'danger')")).toBe(false);
    expect(quotesLine(line, '')).toBe(false);
  });
});

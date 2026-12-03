import { describe, expect, it } from 'vitest';
import type { NameIndex } from '../../src/extractors/core/names.js';
import {
  chooseConsumerFiles,
  consumerDiffText,
  consumerWindows,
  type NameLookup,
} from '../../src/review/consumer-files.js';

const index = (names: Record<string, number[]>): NameIndex => ({
  names: new Map(
    Object.entries(names).map(([n, lines]) => [
      n,
      { places: lines.map((line) => ({ path: 'src/a.ts', line })), more: false },
    ]),
  ),
  cut: false,
});

/** Other repos' name index: per repo, per name, the places. */
function lookupOf(repos: Record<string, Record<string, { path: string; line: number }[]>>) {
  const asked: string[][] = [];
  const lookup: NameLookup = (tokens) => {
    asked.push([...tokens]);
    return Promise.resolve(
      Object.entries(repos).flatMap(([repoId, names]) =>
        tokens.flatMap((token) =>
          names[token] === undefined ? [] : [{ repoId, token, places: names[token] }],
        ),
      ),
    );
  };
  return { lookup, asked };
}

const patch = (path: string, ...lines: string[]) => ({
  path,
  patch: `@@ -1,1 +1,1 @@\n${lines.join('\n')}`,
});
const isTest = (_repo: string, p: string) => p.includes('.test.');

describe('the consumer review: which files, from what the brain knows', () => {
  const base = {
    myRepo: 'orders',
    changes: [],
    linkedUses: [],
    contractNames: new Set(['totalAmount']),
    anchors: new Set<string>(),
    isTest,
    repos: 5,
  };

  it('reads a file that names what the PR takes away, and leaves out its own repo and tests', async () => {
    const { lookup } = lookupOf({
      web: { totalAmount: [{ path: 'src/order.ts', line: 12 }] },
      orders: { totalAmount: [{ path: 'src/own.ts', line: 3 }] },
      admin: { totalAmount: [{ path: 'src/order.test.ts', line: 4 }] },
    });
    const chosen = await chooseConsumerFiles({
      ...base,
      patches: [patch('src/routes.ts', '-  res.json({ totalAmount })', '+  res.json({ total })')],
      head: index({ total: [1] }),
      lookup,
    });
    expect(chosen.map((c) => [c.repo, c.path, c.reasons.join(',')])).toEqual([
      ['web', 'src/order.ts', 'taken-name'],
    ]);
  });

  it('takes no name as taken away without the head index, and skips test and comment lines of the diff', async () => {
    const { lookup, asked } = lookupOf({});
    await chooseConsumerFiles({
      ...base,
      patches: [
        patch('src/routes.ts', '-  // totalAmount was here', '+  res.json({ grandTotal })'),
        patch('src/routes.test.ts', '+  expect(secretTestName)'),
      ],
      head: undefined,
      lookup,
    });
    // The diff's names, then the taken names (none), then the anchors (none).
    expect(asked).toHaveLength(3);
    expect(asked[1]).toEqual([]);
    expect(asked[2]).toEqual([]);
    expect(asked[0]).toContain('grandTotal');
    expect(asked[0]).not.toContain('secretTestName');
    expect(asked[0]).not.toContain('totalAmount');
  });

  it('puts the linked uses of changed contracts first', async () => {
    const { lookup } = lookupOf({});
    const chosen = await chooseConsumerFiles({
      ...base,
      changes: [{ consumers: [{ repo: 'web', usages: [{ path: 'src/b.ts', line: 7 }] }] }] as never,
      linkedUses: [{ repo: 'admin', path: 'src/c.ts', line: 2 }],
      patches: [],
      head: undefined,
      lookup,
    });
    expect(chosen.map((c) => `${c.repo}/${c.path} ${c.reasons.join(',')}`)).toEqual([
      'web/src/b.ts changed-use',
      'admin/src/c.ts linked-use',
    ]);
  });
});

describe('what the consumer review is shown', () => {
  it('gives the diff of production files only, one header each', () => {
    expect(
      consumerDiffText(
        [patch('src/a.ts', '+x'), patch('src/a.test.ts', '+y'), { path: 'logo.png' }],
        (p) => p.includes('.test.'),
      ),
    ).toBe('--- src/a.ts\n@@ -1,1 +1,1 @@\n+x');
  });

  it('cuts windows of the files it can read, with stable ids and each repo’s consent', async () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${String(i + 1)}`).join('\n');
    const windows = await consumerWindows(
      [
        { repo: 'web', path: 'src/a.ts', lines: [50], reasons: ['changed-use'] },
        { repo: 'gone', path: 'src/x.ts', lines: [1], reasons: ['anchor'] },
        { repo: 'secret', path: 'src/s.ts', lines: [5], reasons: ['anchor'] },
      ],
      (repo) => Promise.resolve(repo === 'gone' ? undefined : text),
      (repo) => repo === 'secret',
    );
    expect(
      windows.map((w) => [
        w.id,
        w.repo,
        w.lines[0]?.line,
        w.lines.at(-1)?.line,
        w.consumerLocalOnly,
      ]),
    ).toEqual([
      ['w1', 'web', 30, 70, false],
      ['w2', 'secret', 1, 25, true],
    ]);
    expect(windows[0]?.lines[0]?.text).toBe('line 30');
  });
});

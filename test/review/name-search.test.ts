import { describe, expect, it } from 'vitest';
import type { NameIndex } from '../../src/extractors/core/names.js';
import {
  anchorNamesOf,
  findReferences,
  preciseNamesOf,
  removedBetween,
  removedFromPatches,
  removedLines,
  takenAwayNames,
  unlinkedReferenceFinding,
} from '../../src/review/name-search.js';

const index = (
  entries: Record<string, { path: string; line: number }[]>,
  cut = false,
): NameIndex => ({
  names: new Map(Object.entries(entries).map(([k, places]) => [k, { places, more: false }])),
  cut,
});

describe('the lines a PR removes', () => {
  it('reads removed lines with their line numbers in the old file, over several hunks', () => {
    const patch = [
      '@@ -3,3 +3,3 @@',
      ' keep',
      '-gone one',
      '+new',
      ' keep',
      '@@ -20,1 +20,0 @@',
      '-gone two',
    ].join('\n');
    expect(removedLines(patch)).toEqual([
      { text: 'gone one', line: 4 },
      { text: 'gone two', line: 20 },
    ]);
    expect(removedFromPatches([{ path: 'a.ts' }, { path: 'b.ts', patch }])).toHaveLength(1);
  });

  it('finds the lines a whole file lost, counting repeated lines', () => {
    expect(removedBetween('a\nb\na\nc', 'a\nc\nd')).toEqual([
      { text: 'b', line: 2 },
      { text: 'a', line: 3 },
    ]);
  });
});

describe('the names a PR takes away', () => {
  const take = (
    lines: string[],
    head: NameIndex,
    extra: Partial<Parameters<typeof takenAwayNames>[0]> = {},
  ) =>
    takenAwayNames({
      removed: [{ path: 'src/routes.ts', lines: lines.map((text, i) => ({ text, line: i + 1 })) }],
      head,
      contractNames: new Set(['unitPrice', 'cents']),
      isTest: (p) => p.includes('.test.'),
      ...extra,
    }).map((t) => t.name);

  it('takes a contract field or a quoted key that no longer appears in the file', () => {
    expect(take(['  unitPrice: row.price,', "  res.set('x-tenant-id', id);"], index({}))).toEqual([
      'unitPrice',
      'x-tenant-id',
    ]);
  });

  it('leaves a name still in the file, a local that is not offered, and a short name that is no contract', () => {
    expect(
      take(['  unitPrice: row.price,'], index({ unitPrice: [{ path: 'src/routes.ts', line: 9 }] })),
    ).toEqual([]);
    expect(take(['  const temporaryTotal = 1;'], index({}))).toEqual([]);
    expect(take(["  res.set('x-id', id);"], index({}))).toEqual([]);
    expect(take(['  cents: row.cost,'], index({}))).toEqual(['cents']);
  });

  it('for reading, takes every distinctive name, offered or linked precisely', () => {
    const lines = ['  const temporaryTotal = 1;', '  unitPrice: 1,'];
    expect(take(lines, index({}), { precise: new Set(['unitPrice']) })).toEqual([]);
    expect(take(lines, index({}), { precise: new Set(['unitPrice']), forReading: true })).toEqual([
      'temporaryTotal',
      'unitPrice',
    ]);
  });

  it('leaves what the scan links precisely, comments, test files, and a head whose index was cut', () => {
    expect(take(['  unitPrice: 1,'], index({}), { precise: new Set(['unitPrice']) })).toEqual([]);
    expect(take(["  // res.set('x-tenant-id')"], index({}))).toEqual([]);
    expect(
      takenAwayNames({
        removed: [{ path: 'src/a.test.ts', lines: [{ text: "'x-tenant-id'", line: 1 }] }],
        head: index({}),
        contractNames: new Set(),
        isTest: (p) => p.includes('.test.'),
      }),
    ).toEqual([]);
    expect(take(["  res.set('x-tenant-id', id);"], index({}, true))).toEqual([]);
  });
});

describe('where other repos name what the PR takes away', () => {
  const taken = [{ name: 'x-tenant-id', path: 'src/routes.ts', line: 4 }];
  type Doc = {
    repoId: string;
    token: string;
    places: { path: string; line: number }[];
    more?: boolean;
  };
  const lookupOf = (docs: Doc[]) => (tokens: readonly string[]) =>
    Promise.resolve(docs.filter((d) => tokens.includes(d.token)));
  const anchors = new Set(['orders-ms']);
  const anchor = (repoId: string, path: string): Doc => ({
    repoId,
    token: 'orders-ms',
    places: [{ path, line: 1 }],
  });

  it('keeps places in files that also name the PR repo, not in its own repo, not already reported', async () => {
    const hits = await findReferences({
      taken,
      myRepo: 'orders-ms',
      anchors,
      reported: new Set(['web\u0000src/done.ts\u00007']),
      lookup: lookupOf([
        {
          repoId: 'web',
          token: 'x-tenant-id',
          places: [
            { path: 'src/api.ts', line: 3 },
            { path: 'src/other.ts', line: 2 },
            { path: 'src/done.ts', line: 7 },
          ],
        },
        { repoId: 'orders-ms', token: 'x-tenant-id', places: [{ path: 'src/mw.ts', line: 1 }] },
        anchor('web', 'src/api.ts'),
        anchor('web', 'src/done.ts'),
      ]),
    });
    expect(hits).toEqual([
      { ...taken[0], places: [{ repo: 'web', path: 'src/api.ts', line: 3 }], more: false },
    ]);
  });

  it('drops a name that many repos use, or one repo in more places than its index keeps', async () => {
    const docs = (n: number, more = false): Doc[] =>
      Array.from({ length: n }, (_, i) => [
        {
          repoId: `r${String(i)}`,
          token: 'x-tenant-id',
          places: [{ path: 'a.ts', line: 1 }],
          ...(more ? { more } : {}),
        },
        anchor(`r${String(i)}`, 'a.ts'),
      ]).flat();
    expect(
      await findReferences({
        taken,
        myRepo: 'orders-ms',
        anchors,
        reported: new Set(),
        lookup: lookupOf(docs(3)),
      }),
    ).toHaveLength(1);
    expect(
      await findReferences({
        taken,
        myRepo: 'orders-ms',
        anchors,
        reported: new Set(),
        lookup: lookupOf(docs(4)),
      }),
    ).toEqual([]);
    expect(
      await findReferences({
        taken,
        myRepo: 'orders-ms',
        anchors,
        reported: new Set(),
        lookup: lookupOf(docs(1, true)),
      }),
    ).toEqual([]);
  });

  it('keeps at most 20 places a name, and says there were more', async () => {
    const places = Array.from({ length: 25 }, (_, i) => ({ path: 'src/api.ts', line: i + 1 }));
    const [hit] = await findReferences({
      taken,
      myRepo: 'orders-ms',
      anchors,
      reported: new Set(),
      lookup: lookupOf([
        { repoId: 'web', token: 'x-tenant-id', places },
        anchor('web', 'src/api.ts'),
      ]),
    });
    expect(hit?.places).toHaveLength(20);
    expect(hit?.more).toBe(true);
  });

  it('is a low, at-risk finding on the removed line, with each place as an affected use', () => {
    const finding = unlinkedReferenceFinding(
      {
        name: 'x-tenant-id',
        path: 'src/routes.ts',
        line: 4,
        places: [{ repo: 'web', path: 'src/api.ts', line: 3 }],
        more: false,
      },
      'orders-ms',
    );
    expect(finding).toMatchObject({
      category: 'unlinked_reference',
      severity: 'low',
      title: 'Takes away `x-tenant-id`, which 1 place in web still names',
      provider: { repo: 'orders-ms', path: 'src/routes.ts', line: 4, side: 'base' },
      consumers: [{ repo: 'web', path: 'src/api.ts', line: 3, verdict: 'at-risk' }],
    });
  });
});

describe('which names tie a file to a repo, and which the scan links itself', () => {
  it('anchors on the repo, its routes, topics and container, not on its components', () => {
    const anchors = anchorNamesOf('orders-ms', [
      { kind: 'http-endpoint', name: 'GET /invoices/{id}' },
      { kind: 'event', name: 'kafka:orders.created' },
      { kind: 'component', name: './ui#Button' },
      { kind: 'federation-module', name: './ui', exposedVia: 'module-federation:shell' },
    ]);
    for (const n of ['orders-ms', 'invoices', 'orders.created', 'shell'])
      expect(anchors.has(n)).toBe(true);
    expect(anchors.has('Button')).toBe(false);
  });

  it('counts component props and module exports as linked precisely, not HTTP fields', () => {
    const precise = preciseNamesOf([
      { kind: 'component', name: './ui#Button', signature: { props: [{ name: 'loading' }] } },
      { kind: 'http-endpoint', name: 'GET /orders', signature: { responseFields: ['unitPrice'] } },
    ]);
    expect(precise.has('loading')).toBe(true);
    expect(precise.has('unitPrice')).toBe(false);
  });
});

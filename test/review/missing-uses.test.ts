import { describe, expect, it } from 'vitest';
import type { PeerRun } from '../../src/review/conflicts.js';
import type { PrDelta } from '../../src/review/delta.js';
import {
  addedNames,
  dependenciesOf,
  exportNameOf,
  findMissingUses,
  MAX_MISSING_USES,
  missingUseFinding,
  staleDependents,
} from '../../src/review/missing-uses.js';

const use = (over: Partial<PrDelta['addedUses'][number]> = {}): PrDelta['addedUses'][number] => ({
  providerRepo: 'host',
  link: 'missing',
  kind: 'function',
  specifier: 'host/ui',
  name: 'formatPrice',
  path: 'src/PriceTag.jsx',
  line: 3,
  ...over,
});
const mine = (...uses: PrDelta['addedUses']): { delta: PrDelta } => ({
  delta: { changed: [], addedUses: uses },
});
const adds = (change: PrDelta['changed'][number]): PrDelta => ({
  changed: [change],
  addedUses: [],
});
const addedComponent = (name: string): PrDelta['changed'][number] => ({
  contractId: `host:component:./ui#${name}`,
  name: `./ui#${name}`,
  kind: 'component',
  change: 'added',
  severity: 'safe',
  parts: [],
});
const addedExport = (name: string): PrDelta['changed'][number] => ({
  contractId: 'host:federation-module:./ui',
  name: './ui',
  kind: 'federation-module',
  change: 'changed',
  severity: 'safe',
  parts: [{ part: 'export', name, change: 'added', severity: 'safe' }],
});
const peer = (repo: string, pr: number, delta: PrDelta, over: Partial<PeerRun> = {}): PeerRun => ({
  repo,
  pr,
  headSha: String(pr).padStart(40, '0'),
  delta,
  ...over,
});

describe('names', () => {
  it.each([
    ['./ui#Badge', 'Badge'],
    ['./ui', './ui'],
    ['a#b#c', 'c'],
    ['', ''],
  ])('the export a contract stands for: %j is %j', (name, expected) => {
    expect(exportNameOf(name)).toBe(expected);
  });

  it('lists what a change makes available: contracts added, and exports added to one that stays', () => {
    const names = addedNames([
      { name: './ui#Badge', change: 'added', parts: [] },
      {
        name: './ui',
        change: 'changed',
        parts: [
          { part: 'export', name: 'Tooltip', change: 'added' },
          { part: 'export', name: 'formatPrice', change: 'removed' },
          { part: 'prop', name: 'size', change: 'added' },
        ],
      },
      { name: './ui#Card', change: 'removed', parts: [] },
    ]);
    expect([...names].sort()).toEqual(['Badge', 'Tooltip']);
  });
});

describe('new uses of something the provider does not expose', () => {
  it('finds a new use that links to nothing', () => {
    const [found, ...rest] = findMissingUses(mine(use()), []);
    expect(rest).toEqual([]);
    expect(found).toEqual({ use: use() });
  });

  it('leaves a use that links to a contract', () => {
    expect(
      findMissingUses(mine(use({ link: 'linked', target: 'host:component:./ui#Card' })), []),
    ).toEqual([]);
  });

  it('says it depends on the open PR in the provider’s repo that adds the name', () => {
    const [found] = findMissingUses(mine(use({ name: 'Badge' })), [
      peer('host', 9, adds(addedComponent('Badge'))),
    ]);
    expect(found?.dependsOn).toEqual({ repo: 'host', pr: 9, headSha: '9'.padStart(40, '0') });
  });

  it('also when the PR adds the name as an export of a module that stays', () => {
    const [found] = findMissingUses(mine(use({ name: 'Tooltip' })), [
      peer('host', 2, adds(addedExport('Tooltip'))),
    ]);
    expect(found?.dependsOn?.pr).toBe(2);
  });

  it.each([
    ['another name', peer('host', 9, adds(addedComponent('Other')))],
    ['a PR in another repo', peer('cart', 9, adds(addedComponent('Badge')))],
    [
      'a PR that removes it',
      peer('host', 9, adds({ ...addedComponent('Badge'), change: 'removed' })),
    ],
  ])('does not depend on %s', (_name, other) => {
    const [found] = findMissingUses(mine(use({ name: 'Badge' })), [other]);
    expect(found?.dependsOn).toBeUndefined();
  });

  it('names the same PR whatever order the PRs come in', () => {
    const a = peer('host', 3, adds(addedComponent('Badge')));
    const b = peer('host', 9, adds(addedComponent('Badge')));
    const u = mine(use({ name: 'Badge' }));
    expect(findMissingUses(u, [b, a])).toEqual(findMissingUses(u, [a, b]));
    expect(findMissingUses(u, [b, a])[0]?.dependsOn?.pr).toBe(3);
  });

  it('keeps at most the limit', () => {
    const many = Array.from({ length: MAX_MISSING_USES + 5 }, (_, i) =>
      use({ name: `n${String(i)}` }),
    );
    expect(findMissingUses(mine(...many), [])).toHaveLength(MAX_MISSING_USES);
  });
});

describe('the finding for such a use', () => {
  it('says the provider does not expose it, on the line of the use, as a medium finding made by code', () => {
    const f = missingUseFinding({ use: use() }, 'catalog');
    expect(f).toMatchObject({
      category: 'missing_use',
      severity: 'medium',
      title: 'Uses formatPrice from host, which does not expose it',
      provider: { repo: 'catalog', path: 'src/PriceTag.jsx', line: 3, side: 'head' },
      consumers: [],
      fixes: [],
    });
    expect(f.reason).toContain('host does not expose it on its tracked branch');
  });

  it('says which PR has to merge first when an open one adds it', () => {
    const f = missingUseFinding(
      {
        use: use({ name: 'Badge' }),
        dependsOn: { repo: 'host', pr: 9, headSha: '9'.padStart(40, '0') },
      },
      'catalog',
    );
    expect(f.title).toBe('Depends on host#9: it adds Badge');
    expect(f.reason).toContain('host#9 adds it, so that one has to merge first');
  });
});

describe('what a PR depends on', () => {
  const dep = { repo: 'host', pr: 9, headSha: '9'.padStart(40, '0') };

  it('lists each PR once', () => {
    expect(
      dependenciesOf([
        { use: use({ name: 'A' }), dependsOn: dep },
        { use: use({ name: 'B' }), dependsOn: dep },
        { use: use({ name: 'C' }) },
      ]),
    ).toEqual([dep]);
    expect(dependenciesOf([])).toEqual([]);
  });

  it('runs again the PRs that saw an earlier head of this one, and only them', () => {
    const me = { repo: 'host', pr: 9, headSha: 'f'.repeat(40) };
    const saw = (head: string) => ({ dependsOn: [{ repo: 'host', pr: 9, headSha: head }] });
    const older = peer('catalog', 1, { changed: [], addedUses: [] }, saw('0'.repeat(40)));
    const current = peer('catalog', 2, { changed: [], addedUses: [] }, saw(me.headSha));
    const other = peer(
      'catalog',
      3,
      { changed: [], addedUses: [] },
      {
        dependsOn: [{ repo: 'host', pr: 8, headSha: '0'.repeat(40) }],
      },
    );
    const none = peer('catalog', 4, { changed: [], addedUses: [] });
    expect(staleDependents(me, [older, current, other, none])).toEqual([
      { repo: 'catalog', pr: 1, headSha: '1'.padStart(40, '0') },
    ]);
  });
});

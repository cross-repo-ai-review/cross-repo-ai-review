import { describe, expect, it } from 'vitest';
import {
  conflictFinding,
  conflictsWith,
  findConflicts,
  MAX_CONFLICTS,
  staleReviews,
  type PeerRun,
} from '../../src/review/conflicts.js';
import type { PrDelta } from '../../src/review/delta.js';

const MODULE = 'host:federation-module:./ui';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

/** host#1: removes the export formatPrice from ./ui. */
const removal: PrDelta = {
  changed: [
    {
      contractId: MODULE,
      name: './ui',
      kind: 'federation-module',
      change: 'changed',
      severity: 'breaking',
      path: 'vite.config.js',
      line: 12,
      side: 'head',
      file: 'src/ui/index.js',
      parts: [{ part: 'export', name: 'formatPrice', change: 'removed', severity: 'breaking' }],
    },
  ],
  addedUses: [],
};

const uses = (over: Partial<PrDelta['addedUses'][number]> = {}): PrDelta => ({
  changed: [],
  addedUses: [
    {
      providerRepo: 'host',
      target: MODULE,
      link: 'linked',
      kind: 'function',
      specifier: 'host/ui',
      name: 'formatPrice',
      path: 'src/PriceTag.jsx',
      line: 1,
      ...over,
    },
  ],
});

const peer = (repo: string, pr: number, delta: PrDelta, over: Partial<PeerRun> = {}): PeerRun => ({
  repo,
  pr,
  headSha: HEAD_B,
  delta,
  ...over,
});
const host = { repo: 'host', pr: 1, delta: removal };
const catalog = { repo: 'catalog', pr: 1, delta: uses() };

describe('two open PRs that are fine alone and break together', () => {
  it('finds, in the PR that removes an export, the PR that starts using it', () => {
    const [c, ...rest] = findConflicts(host, [peer('catalog', 1, uses())]);
    expect(rest).toEqual([]);
    expect(c).toMatchObject({
      role: 'breaks',
      other: { repo: 'catalog', pr: 1, headSha: HEAD_B },
      providerRepo: 'host',
      contractId: MODULE,
      name: 'formatPrice',
      how: 'changed',
    });
    // Where the removed export is declared; the entry file is the fallback when that is not in the diff.
    expect(c?.anchor).toEqual({
      path: 'vite.config.js',
      line: 12,
      side: 'head',
      fallbackPaths: ['src/ui/index.js'],
    });
  });

  it('finds, in the PR that starts using it, the PR that removes it, on the line of the new use', () => {
    const [c] = findConflicts(catalog, [peer('host', 1, removal)]);
    expect(c).toMatchObject({
      role: 'uses',
      other: { repo: 'host', pr: 1 },
      name: 'formatPrice',
      how: 'changed',
    });
    expect(c?.anchor).toEqual({
      path: 'src/PriceTag.jsx',
      line: 1,
      side: 'head',
      fallbackPaths: [],
    });
  });

  it('is the same pair from either side', () => {
    const fromHost = findConflicts(host, [peer('catalog', 1, catalog.delta)]);
    const fromCatalog = findConflicts(catalog, [peer('host', 1, host.delta)]);
    expect(fromHost.map((c) => [c.role, c.name])).toEqual([['breaks', 'formatPrice']]);
    expect(fromCatalog.map((c) => [c.role, c.name])).toEqual([['uses', 'formatPrice']]);
  });

  it('counts a contract the PR removes whole, whatever name the use gives', () => {
    const gone: PrDelta = {
      changed: [
        {
          contractId: 'host:component:./ui#Card',
          name: './ui#Card',
          kind: 'component',
          change: 'removed',
          severity: 'breaking',
          path: 'src/ui.jsx',
          line: 2,
          side: 'base',
          parts: [],
        },
      ],
      addedUses: [],
    };
    const useCard = uses({ target: 'host:component:./ui#Card', kind: 'component', name: 'Card' });
    const [c] = findConflicts({ repo: 'host', pr: 1, delta: gone }, [peer('cart', 4, useCard)]);
    expect(c).toMatchObject({ how: 'removed', name: 'Card', anchor: { side: 'base', line: 2 } });
  });

  it('names a contract removed whole by its own name when the use is of the whole module', () => {
    const gone: PrDelta = {
      changed: [
        { ...(removal.changed[0] as PrDelta['changed'][number]), change: 'removed', parts: [] },
      ],
      addedUses: [],
    };
    const whole = uses({ name: '*' });
    const [c] = findConflicts({ repo: 'host', pr: 1, delta: gone }, [peer('catalog', 1, whole)]);
    expect(c).toMatchObject({ how: 'removed', name: './ui' });
  });

  it.each([
    ['a use of another export of the same module', uses({ name: 'Button' })],
    ['a use of another contract', uses({ target: 'host:federation-module:./other' })],
    ['a use of another provider', uses({ providerRepo: 'ui-kit' })],
    ['a use the provider does not expose now', uses({ link: 'missing' })],
    ['a use linked to no contract', uses({ target: undefined })],
  ])('finds nothing for %s', (_name, delta) => {
    expect(findConflicts(host, [peer('catalog', 1, delta)])).toEqual([]);
  });

  it.each(['risky', 'safe'] as const)('counts only a breaking change, not a %s one', (severity) => {
    const mild: PrDelta = {
      changed: [
        {
          ...(removal.changed[0] as PrDelta['changed'][number]),
          severity,
          parts: [{ part: 'export', name: 'formatPrice', change: 'changed', severity }],
        },
      ],
      addedUses: [],
    };
    expect(
      findConflicts({ repo: 'host', pr: 1, delta: mild }, [peer('catalog', 1, uses())]),
    ).toEqual([]);
  });

  it('counts only a change that is breaking as a whole, whatever its parts say', () => {
    const odd: PrDelta = {
      changed: [{ ...(removal.changed[0] as PrDelta['changed'][number]), severity: 'risky' }],
      addedUses: [],
    };
    expect(
      findConflicts({ repo: 'host', pr: 1, delta: odd }, [peer('catalog', 1, uses())]),
    ).toEqual([]);
  });

  it('does not count an added or non-breaking part of a changed contract', () => {
    const added: PrDelta = {
      changed: [
        {
          ...(removal.changed[0] as PrDelta['changed'][number]),
          parts: [{ part: 'export', name: 'formatPrice', change: 'added', severity: 'safe' }],
        },
      ],
      addedUses: [],
    };
    expect(
      findConflicts({ repo: 'host', pr: 1, delta: added }, [peer('catalog', 1, uses())]),
    ).toEqual([]);
  });

  it('finds every PR in conflict, in the same order whatever order they come in', () => {
    const peers = [
      peer('catalog', 2, uses()),
      peer('account', 7, uses()),
      peer('catalog', 1, uses()),
    ];
    const forward = findConflicts(host, peers);
    expect(forward.map((c) => `${c.other.repo}#${String(c.other.pr)}`)).toEqual([
      'account#7',
      'catalog#1',
      'catalog#2',
    ]);
    expect(findConflicts(host, [...peers].reverse())).toEqual(forward);
  });

  it('finds both directions when each PR breaks what the other starts using', () => {
    const CART = 'cart:federation-module:./App';
    const meBoth: PrDelta = {
      changed: removal.changed,
      addedUses: [
        {
          ...uses().addedUses[0],
          providerRepo: 'cart',
          target: CART,
          name: 'Page',
          path: 'src/X.jsx',
        } as never,
      ],
    };
    const cartBoth: PrDelta = {
      changed: [
        {
          contractId: CART,
          name: './App',
          kind: 'federation-module',
          change: 'changed',
          severity: 'breaking',
          path: 'vite.config.js',
          line: 3,
          side: 'head',
          parts: [{ part: 'export', name: 'Page', change: 'removed', severity: 'breaking' }],
        },
      ],
      addedUses: uses().addedUses,
    };
    const found = findConflicts({ repo: 'host', pr: 1, delta: meBoth }, [
      peer('cart', 5, cartBoth),
    ]);
    expect(found.map((c) => [c.role, c.name])).toEqual([
      ['breaks', 'formatPrice'],
      ['uses', 'Page'],
    ]);
  });

  it('keeps at most the limit', () => {
    const many = Array.from({ length: MAX_CONFLICTS + 5 }, (_, i) =>
      peer('catalog', i + 1, uses()),
    );
    expect(findConflicts(host, many)).toHaveLength(MAX_CONFLICTS);
  });

  it('finds nothing against no other PR', () => {
    expect(findConflicts(host, [])).toEqual([]);
  });
});

describe('the finding for a conflict', () => {
  const [breaks] = findConflicts(host, [peer('catalog', 1, uses())]);
  const [usesIt] = findConflicts(catalog, [peer('host', 1, removal)]);

  it('says, on the PR that breaks it, that the other starts using it', () => {
    const f = conflictFinding(breaks as never, 'host');
    expect(f).toMatchObject({
      category: 'pr_conflict',
      severity: 'medium',
      title: 'Conflicts with catalog#1: it starts using formatPrice',
      provider: { repo: 'host', path: 'vite.config.js', line: 12, side: 'head' },
      consumers: [],
      fixes: [],
    });
    expect(f.reason).toContain(
      'catalog#1 starts using formatPrice from host, which this pull request breaks',
    );
    expect(f.reason).toContain('whichever merges second breaks');
  });

  it('says, on the PR that uses it, that the other breaks it', () => {
    const f = conflictFinding(usesIt as never, 'catalog');
    expect(f.title).toBe('Conflicts with host#1: it breaks formatPrice');
    expect(f.provider).toEqual({
      repo: 'catalog',
      path: 'src/PriceTag.jsx',
      line: 1,
      side: 'head',
    });
    expect(f.reason).toContain(
      'This pull request starts using formatPrice from host, which host#1 breaks',
    );
  });

  it('says "removes" for a contract that is gone', () => {
    const f = conflictFinding({ ...(usesIt as object), how: 'removed' } as never, 'catalog');
    expect(f.title).toBe('Conflicts with host#1: it removes formatPrice');
  });

  it('does not change with the heads of the PRs, so its comment is edited, not repeated', () => {
    const again = findConflicts(host, [peer('catalog', 1, uses(), { headSha: HEAD_A })]);
    expect(conflictFinding(again[0] as never, 'host')).toEqual(
      conflictFinding(breaks as never, 'host'),
    );
  });
});

describe('which reviews are out of date', () => {
  const me = { repo: 'host', pr: 1, headSha: HEAD_A };
  const conflicts = findConflicts(host, [peer('catalog', 1, uses())]);

  it('lists the PRs in conflict once each, at the head compared with', () => {
    const twice = findConflicts(host, [peer('catalog', 1, uses()), peer('catalog', 1, uses())]);
    expect(conflictsWith(twice)).toEqual([{ repo: 'catalog', pr: 1, headSha: HEAD_B }]);
    expect(conflictsWith([])).toEqual([]);
  });

  it('runs again a PR in conflict that has not accounted for this head', () => {
    expect(staleReviews(me, conflicts, [peer('catalog', 1, uses())])).toEqual([
      { repo: 'catalog', pr: 1, headSha: HEAD_B },
    ]);
    expect(
      staleReviews(me, conflicts, [
        peer('catalog', 1, uses(), {
          conflictsWith: [{ repo: 'host', pr: 1, headSha: 'f'.repeat(40) }],
        }),
      ]),
    ).toHaveLength(1);
  });

  it('leaves alone a PR in conflict that has accounted for this head, so it stops', () => {
    expect(
      staleReviews(me, conflicts, [
        peer('catalog', 1, uses(), { conflictsWith: [{ repo: 'host', pr: 1, headSha: HEAD_A }] }),
      ]),
    ).toEqual([]);
  });

  it('runs again a PR that still records a conflict with this one that is gone', () => {
    expect(
      staleReviews(
        me,
        [],
        [
          peer('catalog', 1, uses(), {
            conflictsWith: [{ repo: 'host', pr: 1, headSha: 'f'.repeat(40) }],
          }),
        ],
      ),
    ).toEqual([{ repo: 'catalog', pr: 1, headSha: HEAD_B }]);
  });

  it('leaves alone a PR that is not in conflict and never was', () => {
    expect(
      staleReviews(
        me,
        [],
        [peer('catalog', 1, uses()), peer('cart', 3, uses(), { conflictsWith: [] })],
      ),
    ).toEqual([]);
  });

  it('leaves alone a PR that records a conflict with some other PR', () => {
    expect(
      staleReviews(
        me,
        [],
        [
          peer('catalog', 1, uses(), {
            conflictsWith: [{ repo: 'account', pr: 9, headSha: HEAD_A }],
          }),
        ],
      ),
    ).toEqual([]);
  });
});

/**
 * The protocol as a whole, without the queue: each review looks at the other PRs' newest finished
 * review, stores what it found, and the PRs it names as out of date are reviewed again. It must
 * settle with each side knowing the other, in a few reviews, whatever the order.
 */
describe('two PRs find each other, in any order, and then it stops', () => {
  interface Reviewed {
    headSha: string;
    delta: PrDelta;
    conflictsWith: { repo: string; pr: number; headSha: string }[];
    reviews: number;
  }

  function world(prs: Readonly<Record<string, { delta: PrDelta }>>) {
    const finished = new Map<string, Reviewed>();
    const sha = (n: string) => n.repeat(40).slice(0, 40);
    const peersOf = (name: string): PeerRun[] =>
      [...finished]
        .filter(([other]) => other !== name)
        .map(([other, r]) => ({
          repo: other,
          pr: 1,
          headSha: r.headSha,
          delta: r.delta,
          conflictsWith: r.conflictsWith,
        }));
    const findingsOf = (name: string) =>
      findConflicts({ repo: name, pr: 1, delta: prs[name]?.delta as PrDelta }, peersOf(name));
    /** One review; returns the PRs it says are out of date. */
    const review = (name: string): string[] => {
      const me = { repo: name, pr: 1, headSha: sha(name[0] ?? 'x') };
      const conflicts = findConflicts({ ...me, delta: prs[name]?.delta as PrDelta }, peersOf(name));
      const stale = staleReviews(me, conflicts, peersOf(name));
      finished.set(name, {
        headSha: me.headSha,
        delta: prs[name]?.delta as PrDelta,
        conflictsWith: conflictsWith(conflicts),
        reviews: (finished.get(name)?.reviews ?? 0) + 1,
      });
      return stale.map((s) => s.repo);
    };
    /** Reviews `first` in order, then whatever they name, until nothing is out of date. */
    const settle = (first: string[]) => {
      const queue = [...first];
      let steps = 0;
      while (queue.length > 0) {
        steps += 1;
        if (steps > 20) throw new Error('it does not settle');
        queue.push(...review(queue.shift() as string));
      }
      return steps;
    };
    return { finished, findingsOf, settle };
  }

  const prs = { host: { delta: removal }, catalog: { delta: uses() } };
  const bothKnow = (w: ReturnType<typeof world>) => {
    expect(w.findingsOf('host').map((c) => c.other.repo)).toEqual(['catalog']);
    expect(w.findingsOf('catalog').map((c) => c.other.repo)).toEqual(['host']);
    expect(w.finished.get('host')?.conflictsWith.map((c) => c.repo)).toEqual(['catalog']);
    expect(w.finished.get('catalog')?.conflictsWith.map((c) => c.repo)).toEqual(['host']);
  };

  it('when the PR that removes is reviewed first', () => {
    const w = world(prs);
    const steps = w.settle(['host', 'catalog']);
    bothKnow(w);
    expect(steps).toBeLessThanOrEqual(3);
  });

  it('when the PR that uses it is reviewed first', () => {
    const w = world(prs);
    const steps = w.settle(['catalog', 'host']);
    bothKnow(w);
    expect(steps).toBeLessThanOrEqual(3);
  });

  it('when both are reviewed before either has finished', () => {
    const w = world(prs);
    // Each saw nothing of the other; the later one to finish names the earlier.
    w.settle(['host']);
    const w2 = world(prs);
    w2.finished.set('host', {
      headSha: 'h'.repeat(40),
      delta: removal,
      conflictsWith: [],
      reviews: 1,
    });
    w2.settle(['catalog']);
    bothKnow(w2);
  });

  it('when a PR that is not in conflict is reviewed, nothing else is run', () => {
    const w = world({ host: { delta: removal }, other: { delta: { changed: [], addedUses: [] } } });
    expect(w.settle(['host', 'other'])).toBe(2);
  });

  it('when the PR that uses it drops the use, the other is run once to forget it, then it stops', () => {
    const w = world(prs);
    w.settle(['host', 'catalog']);
    bothKnow(w);

    // catalog is pushed again without the use.
    const fixed = { host: { delta: removal }, catalog: { delta: { changed: [], addedUses: [] } } };
    const after = world(fixed);
    for (const [name, r] of w.finished) after.finished.set(name, { ...r });
    const steps = after.settle(['catalog']);

    expect(after.findingsOf('host')).toEqual([]);
    expect(after.finished.get('host')?.conflictsWith).toEqual([]);
    expect(after.finished.get('catalog')?.conflictsWith).toEqual([]);
    expect(steps).toBeLessThanOrEqual(3);
  });
});

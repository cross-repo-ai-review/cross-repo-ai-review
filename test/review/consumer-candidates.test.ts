import { describe, expect, it } from 'vitest';
import {
  diffNameWeights,
  selectCandidates,
  windowsOf,
} from '../../src/review/consumer-candidates.js';

const at = (repo: string, path: string, line: number) => ({ repo, path, line });
const none = { changedUses: [], takenNamePlaces: [], linkedUses: [], anchorPlaces: [] };

describe('the files a model reads with a PR', () => {
  it('ranks a linked use of a changed contract over a taken name, a linked use and an anchor', () => {
    const chosen = selectCandidates({
      ...none,
      myRepo: 'orders',
      anchorPlaces: [at('web', 'src/anchor.ts', 1)],
      linkedUses: [at('web', 'src/linked.ts', 2)],
      takenNamePlaces: [at('web', 'src/named.ts', 3)],
      changedUses: [at('web', 'src/changed.ts', 4)],
      isTest: () => false,
    });
    expect(chosen.map((c) => c.path)).toEqual([
      'src/changed.ts',
      'src/named.ts',
      'src/linked.ts',
      'src/anchor.ts',
    ]);
  });

  it('adds up the reasons of one file, keeps its lines sorted, and leaves out its own repo and tests', () => {
    const chosen = selectCandidates({
      ...none,
      myRepo: 'orders',
      anchorPlaces: [
        at('web', 'src/api.ts', 30),
        at('orders', 'src/own.ts', 1),
        at('web', 'src/api.test.ts', 1),
      ],
      takenNamePlaces: [at('web', 'src/api.ts', 12)],
      isTest: (_r, p) => p.includes('.test.'),
    });
    expect(chosen).toEqual([
      { repo: 'web', path: 'src/api.ts', lines: [12, 30], reasons: ['taken-name', 'anchor'] },
    ]);
  });

  it('keeps at most the cap, most telling first', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      at('web', `src/f${String(i).padStart(2, '0')}.ts`, 1),
    );
    const chosen = selectCandidates({
      ...none,
      myRepo: 'orders',
      anchorPlaces: many,
      linkedUses: many.slice(11),
      isTest: () => false,
    });
    expect(chosen).toHaveLength(8);
    expect(chosen[0]?.path).toBe('src/f11.ts');
  });

  it('orders files of equal reasons by how much of the diff they share, and brings in one that shares much', () => {
    const shares = (path: string, token: string, weight: number) => ({
      ...at('web', path, 5),
      token,
      weight,
    });
    const chosen = selectCandidates({
      ...none,
      myRepo: 'orders',
      anchorPlaces: [at('web', 'src/a.ts', 1), at('web', 'src/b.ts', 1)],
      diffPlaces: [
        shares('src/b.ts', 'unitPriceCents', 2.4),
        shares('src/b.ts', 'x-tenant-id', 2.4),
        shares('src/c.ts', 'unitPriceCents', 2.4),
        shares('src/c.ts', 'x-tenant-id', 2.4),
        shares('src/d.ts', 'orders', 0.7),
      ],
      isTest: () => false,
    });
    // b ties a on anchors and shares more; c names no anchor but shares much; d shares too little.
    expect(chosen.map((c) => c.path)).toEqual(['src/b.ts', 'src/a.ts', 'src/c.ts']);
    expect(chosen[2]?.reasons).toEqual(['shares-diff']);
  });

  it('weighs a name by how few repos use it', () => {
    const w = diffNameWeights(
      new Map([
        ['rare', 1],
        ['everywhere', 10],
      ]),
      10,
    );
    expect(w.get('rare')).toBeCloseTo(Math.log(11));
    expect(w.get('everywhere')).toBeCloseTo(Math.log(2));
  });

  it('cuts windows of 20 lines each side, merged where they touch, within the file', () => {
    expect(windowsOf([5, 30, 100], 110)).toEqual([
      { from: 1, to: 50 },
      { from: 80, to: 110 },
    ]);
    expect(windowsOf([], 10)).toEqual([]);
  });
});

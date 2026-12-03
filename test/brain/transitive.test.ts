import { describe, expect, it } from 'vitest';
import type { ReverseIndexConsumer, ReverseIndexEntry } from '../../src/brain/documents.js';
import { MAX_TRANSITIVE_CONTRACTS, walkTransitive } from '../../src/brain/transitive.js';

// The walk over the edges of the transitive index, on a graph given as
// "contract -> [consumer repo -> contracts of that repo it wraps]".
type Graph = Record<string, Record<string, string[]>>;

function entry(contractId: string, consumers: Record<string, string[]>): ReverseIndexEntry {
  const items: ReverseIndexConsumer[] = Object.entries(consumers).map(([repo, wraps]) => ({
    kind: 'component',
    reference: { specifier: 'x', name: contractId },
    usages: [{ location: { path: `${repo}.js`, line: 1 } }],
    confidence: 'high',
    evidence: 'jsx-usage',
    packagePath: '.',
    producedBy: 'react@1.2.0',
    repo,
    version: 1,
    ...(wraps.length === 0 ? {} : { wraps }),
  }));
  return {
    schemaVersion: 1,
    contractId,
    providerRepo: 'p',
    providerVersion: 1,
    kind: 'component',
    consumers: items,
    builtFromVersions: {},
  };
}

function reader(graph: Graph) {
  const calls: string[][] = [];
  const read = (ids: readonly string[]) => {
    calls.push([...ids]);
    return Promise.resolve(
      ids.flatMap((id) => (graph[id] === undefined ? [] : [entry(id, graph[id])])),
    );
  };
  return { read, calls };
}

const start = (graph: Graph, id = 'a') => entry(id, graph[id] ?? {});
const shape = (walk: Awaited<ReturnType<typeof walkTransitive>>) =>
  walk.hops.map((h) => [h.depth, h.entry.contractId, h.via.join('>')]);

describe('walkTransitive', () => {
  it('reaches the consumers of what a consumer wraps, one link further each time', async () => {
    const graph: Graph = { a: { r1: ['b'] }, b: { r2: ['c'] }, c: { r3: [] } };
    const walk = await walkTransitive(start(graph), 5, reader(graph).read);
    expect(shape(walk)).toEqual([
      [2, 'b', 'a>b'],
      [3, 'c', 'a>b>c'],
    ]);
    expect(walk.truncated).toBe(false);
  });

  it('stops at the depth asked for and reads nothing past it', async () => {
    const graph: Graph = { a: { r1: ['b'] }, b: { r2: ['c'] }, c: { r3: ['d'] }, d: { r4: [] } };
    const { read, calls } = reader(graph);
    const walk = await walkTransitive(start(graph), 2, read);
    expect(shape(walk)).toEqual([[2, 'b', 'a>b']]);
    expect(calls).toEqual([['b']]);
    expect(walk.truncated).toBe(false);
    expect((await walkTransitive(start(graph), 1, reader(graph).read)).hops).toEqual([]);
  });

  it('visits each contract once however many paths lead to it, by the shortest path', async () => {
    // a wrapped by r1 as b and c; b and c both wrap d; c also wraps b.
    const graph: Graph = {
      a: { r1: ['b', 'c'] },
      b: { r2: ['d'] },
      c: { r3: ['d', 'b'] },
      d: { r4: [] },
    };
    const walk = await walkTransitive(start(graph), 5, reader(graph).read);
    expect(shape(walk)).toEqual([
      [2, 'b', 'a>b'],
      [2, 'c', 'a>c'],
      [3, 'd', 'a>b>d'],
    ]);
  });

  it('ends a loop back to the start or to an earlier contract', async () => {
    const graph: Graph = { a: { r1: ['b'] }, b: { r2: ['a', 'c'] }, c: { r3: ['b', 'c'] } };
    const walk = await walkTransitive(start(graph), 5, reader(graph).read);
    expect(shape(walk)).toEqual([
      [2, 'b', 'a>b'],
      [3, 'c', 'a>b>c'],
    ]);
  });

  it('skips a wrapped contract nothing uses, and ends when there are no edges', async () => {
    const graph: Graph = { a: { r1: ['b'] } };
    const walk = await walkTransitive(start(graph), 5, reader(graph).read);
    expect(walk).toEqual({ hops: [], truncated: false });
    expect(await walkTransitive(start({ a: { r1: [] } }), 5, reader({}).read)).toEqual({
      hops: [],
      truncated: false,
    });
  });

  it('stops at the contract limit, reads in batches, and says it was cut', async () => {
    const wide = MAX_TRANSITIVE_CONTRACTS + 50;
    const ids = Array.from({ length: wide }, (_, i) => `w${String(i).padStart(4, '0')}`);
    const graph: Graph = { a: { r1: ids } };
    for (const id of ids) graph[id] = { r2: [] };
    const { read, calls } = reader(graph);
    const walk = await walkTransitive(start(graph), 3, read);
    expect(walk.hops).toHaveLength(MAX_TRANSITIVE_CONTRACTS);
    expect(walk.truncated).toBe(true);
    expect(Math.max(...calls.map((c) => c.length))).toBeLessThanOrEqual(100);
    // The ones kept are the first by id, so the same graph always gives the same answer.
    expect(walk.hops[0]?.entry.contractId).toBe('w0000');
  });

  it('follows only the start consumers the caller picks', async () => {
    const graph: Graph = { a: { r1: ['b'], r2: ['c'] }, b: { r3: [] }, c: { r4: [] } };
    const walk = await walkTransitive(start(graph), 3, reader(graph).read, (c) => c.repo === 'r2');
    expect(shape(walk)).toEqual([[2, 'c', 'a>c']]);
    expect((await walkTransitive(start(graph), 3, reader(graph).read, () => false)).hops).toEqual(
      [],
    );
  });
});

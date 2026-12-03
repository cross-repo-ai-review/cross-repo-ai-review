import type { ReverseIndexConsumer, ReverseIndexEntry } from './documents.js';

/** The deepest a walk goes by default, and the most a caller may ask for. */
export const DEFAULT_TRANSITIVE_DEPTH = 3;
export const MAX_TRANSITIVE_DEPTH = 5;
/** Contracts a walk visits and contracts it reads per call; past the first it stops and says so. */
export const MAX_TRANSITIVE_CONTRACTS = 200;
const READ_BATCH = 100;

/** The consumers of one contract reached by following wrapper edges from the one asked about. */
export interface TransitiveHop {
  /**
   * How many links from the contract asked about: its own consumers are 1 (not listed here),
   * the consumers of what they wrap are 2, and so on.
   */
  depth: number;
  /** The contract ids from the one asked about to this one, both included. */
  via: string[];
  entry: ReverseIndexEntry;
}

export interface TransitiveWalk {
  hops: TransitiveHop[];
  /** A limit (depth excluded) stopped the walk before it ran out of edges. */
  truncated: boolean;
}

/**
 * Walks the edges of the transitive index (architecture: Central indexes): each consumer's
 * `wraps` names contracts of its own repo built on what it uses, and the consumers of those are
 * affected one link further away. Breadth first, so every contract is reached by its shortest
 * path, and each contract is visited once, which also ends cycles (two-way federation makes
 * them normal). Pure apart from `read`, which answers for a batch of contract ids from one
 * snapshot of the index. `follow` limits which of the start contract's own consumers lead
 * further: impact follows only the ones a change actually hits.
 */
export async function walkTransitive(
  start: ReverseIndexEntry,
  maxDepth: number,
  read: (contractIds: readonly string[]) => Promise<ReverseIndexEntry[]>,
  follow: (consumer: ReverseIndexConsumer) => boolean = () => true,
): Promise<TransitiveWalk> {
  const visited = new Set<string>([start.contractId]);
  const hops: TransitiveHop[] = [];
  let truncated = false;
  // Contracts to read the consumers of at the next depth, with the path that reached each.
  let frontier = wrapped([{ via: [start.contractId], entry: start }], visited, follow);

  for (let depth = 2; depth <= maxDepth && frontier.size > 0; depth += 1) {
    const ids = [...frontier.keys()];
    const budget = MAX_TRANSITIVE_CONTRACTS - (visited.size - 1);
    if (ids.length > budget) truncated = true;
    const entries: ReverseIndexEntry[] = [];
    const wanted = ids.slice(0, Math.max(0, budget));
    for (let i = 0; i < wanted.length; i += READ_BATCH)
      entries.push(...(await read(wanted.slice(i, i + READ_BATCH))));

    const reached = entries.map((entry) => ({ via: frontier.get(entry.contractId) ?? [], entry }));
    for (const { via, entry } of reached) hops.push({ depth, via, entry });
    for (const id of wanted) visited.add(id);
    // Edges that would go past the last depth are not read, so they do not count as truncation:
    // the depth limit is asked for, the other limits are not.
    frontier = depth < maxDepth ? wrapped(reached, visited) : new Map<string, string[]>();
  }
  return { hops, truncated };
}

/** The not yet visited contracts that the consumers of `reached` wrap, with the path to each. */
function wrapped(
  reached: readonly { via: string[]; entry: ReverseIndexEntry }[],
  visited: ReadonlySet<string>,
  follow: (consumer: ReverseIndexConsumer) => boolean = () => true,
): Map<string, string[]> {
  const next = new Map<string, string[]>();
  for (const { via, entry } of reached) {
    for (const consumer of entry.consumers) {
      if (!follow(consumer)) continue;
      for (const id of consumer.wraps ?? []) {
        if (!visited.has(id) && !next.has(id)) next.set(id, [...via, id]);
      }
    }
  }
  return new Map([...next].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

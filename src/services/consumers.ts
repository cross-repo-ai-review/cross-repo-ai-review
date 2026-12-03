import { InvalidCursorError } from '../lib/cursor.js';
import type { BrainVersionHeader, ReverseIndexConsumer } from '../brain/documents.js';
import type { RepoScan } from '../brain/provider-index.js';
import { assessCoverage, type CoverageReport } from '../brain/coverage.js';
import { resolveReference } from '../brain/linker.js';
import { walkTransitive, type TransitiveWalk } from '../brain/transitive.js';
import type { BrainStore } from '../brain/store.js';
import type { ContractKind } from '../extractors/contracts/contract.js';
import { compareText } from '../lib/hash.js';
import type { StoredExposedContract } from '../extractors/core/pipeline-types.js';
import { AppError } from '../lib/errors.js';

export class ContractNotFoundError extends AppError {
  constructor(message: string) {
    super('CONTRACT_NOT_FOUND', message, 404);
  }
}

export { InvalidCursorError };

/** Either a reference as written in an import, or a contract id. */
export type ConsumersQuery = (
  | { specifier: string; name?: string; kind?: ContractKind; contractId?: undefined }
  | { contractId: string; specifier?: undefined }
) & {
  limit: number;
  cursor?: string;
  /** Also follow the wrapper edges to consumers of consumers, up to this many links deep. */
  transitive?: { maxDepth: number };
};

export interface ConsumerUsage {
  path: string;
  line: number;
  snippet?: string;
  /** The extractors that found this use, as `name@version`. */
  foundBy: string[];
  /** What each extractor recorded about the use (props passed, fields read), by extractor name. */
  details?: Record<string, unknown>;
}

export interface Consumer {
  repo: string;
  packagePath: string;
  /** The consumer's brain version the links were built from. */
  version: number;
  inRange?: boolean;
  usages: ConsumerUsage[];
}

/** A consumer of something the contract asked about is wrapped by (architecture: Central indexes). */
export interface TransitiveConsumer extends Consumer {
  /** Links from the contract asked about: its own consumers are 1, so these start at 2. */
  depth: number;
  /** Contract ids from the one asked about to the one this consumer uses, both included. */
  via: string[];
}

/** The most consumers a transitive walk lists; past it the walk is cut and says so. */
export const MAX_TRANSITIVE_CONSUMERS = 500;

export interface TransitiveConsumers {
  maxDepth: number;
  /** A limit other than the depth stopped the walk, so there may be more. */
  truncated: boolean;
  consumers: TransitiveConsumer[];
}

export interface ConsumersPage extends CoverageReport {
  contract: Pick<
    StoredExposedContract,
    'contractId' | 'kind' | 'name' | 'location' | 'exposedVia' | 'confidence'
  > & { providerRepo: string; providerVersion: number };
  consumers: Consumer[];
  /** Only when asked for. Not paged: it is bounded by `MAX_TRANSITIVE_CONSUMERS`. */
  transitive?: TransitiveConsumers;
  /** Consumer repo packages in all pages. */
  totalConsumers: number;
  nextCursor: string | null;
  /** Brain version of every repo the reverse index was built from. */
  builtFromVersions: Record<string, number>;
}

export interface ConsumersService {
  find(query: ConsumersQuery): Promise<ConsumersPage>;
}

/**
 * "Who uses `host/ui` `Button`?" (architecture: Brain API). The reference is resolved with the
 * linker's rules against the latest brain versions, then answered from the reverse index.
 */
export function createConsumersService(getStore: () => Promise<BrainStore>): ConsumersService {
  return {
    async find(query) {
      const store = await getStore();
      // Who exposes what is all that finding the contract needs; the consumes of every repo are
      // not read, and coverage reads only headers and the index's link reports.
      const exposed = await store.currentSections(['exposes']);
      const scans = exposed.map((e) => ({ repoId: e.header.repoId, exposes: e.content.exposes }));
      const contractId = query.contractId ?? resolve(scans, query);
      const provider = findContract(exposed, contractId);
      if (provider === undefined)
        throw new ContractNotFoundError(`No tracked repo exposes ${contractId}`);

      // With a walk, the direct consumers are read from the same snapshot as the rest of it.
      const { doc, walk } =
        query.transitive === undefined
          ? { doc: await store.consumersOf(contractId), walk: undefined }
          : await readWithWalk(store, contractId, query.transitive.maxDepth);
      const all = groupConsumers(doc?.consumers ?? []);
      const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
      const rest = after === undefined ? all : all.filter((c) => compareText(keyOf(c), after) > 0);
      const page = rest.slice(0, query.limit);
      const last = page.at(-1);
      const { contract, version } = provider;
      const covered = assessCoverage(
        exposed.map((e) => e.header),
        version.repoId,
        await store.consumerReposOf(version.repoId),
        (await store.indexState())?.reports ?? {},
      );
      return {
        ...covered,
        contract: {
          contractId: contract.contractId,
          kind: contract.kind,
          name: contract.name,
          location: contract.location,
          ...(contract.exposedVia === undefined ? {} : { exposedVia: contract.exposedVia }),
          confidence: contract.confidence,
          providerRepo: version.repoId,
          providerVersion: version.version,
        },
        consumers: page,
        ...(query.transitive === undefined || walk === undefined
          ? {}
          : { transitive: transitiveConsumers(walk, query.transitive.maxDepth) }),
        totalConsumers: all.length,
        nextCursor:
          rest.length > page.length && last !== undefined ? encodeCursor(keyOf(last)) : null,
        builtFromVersions: (await store.indexBuiltFrom()) ?? {},
      };
    },
  };
}

async function readWithWalk(store: BrainStore, contractId: string, maxDepth: number) {
  return store.readIndexSnapshot(async (read) => {
    const [doc] = await read([contractId]);
    const walk: TransitiveWalk =
      doc === undefined
        ? { hops: [], truncated: false }
        : await walkTransitive(doc, maxDepth, read);
    return { doc, walk };
  });
}

function transitiveConsumers(walk: TransitiveWalk, maxDepth: number): TransitiveConsumers {
  const all = walk.hops.flatMap((hop) =>
    groupConsumers(hop.entry.consumers).map((c) => ({ ...c, depth: hop.depth, via: hop.via })),
  );
  all.sort(
    (a, b) =>
      a.depth - b.depth ||
      compareText(a.via.join('\u0000'), b.via.join('\u0000')) ||
      compareText(keyOf(a), keyOf(b)),
  );
  return {
    maxDepth,
    truncated: walk.truncated || all.length > MAX_TRANSITIVE_CONSUMERS,
    consumers: all.slice(0, MAX_TRANSITIVE_CONSUMERS),
  };
}

function resolve(
  versions: readonly RepoScan[],
  query: { specifier: string; name?: string; kind?: ContractKind },
): string {
  const resolution = resolveReference(versions, query);
  const what = query.name === undefined ? query.specifier : `${query.name} from ${query.specifier}`;
  if (resolution.link === 'external')
    throw new ContractNotFoundError(`No tracked repo provides ${query.specifier}`);
  if (resolution.link === 'missing')
    throw new ContractNotFoundError(
      `${resolution.providerRepo ?? 'The provider'} does not expose ${what}`,
    );
  if (resolution.target === undefined)
    throw new ContractNotFoundError(
      `${query.specifier} is a whole remote container; name one of its modules, e.g. ${query.specifier}/<module>`,
    );
  return resolution.target;
}

function findContract(
  exposed: readonly { header: BrainVersionHeader; content: { exposes: StoredExposedContract[] } }[],
  contractId: string,
): { version: BrainVersionHeader; contract: StoredExposedContract } | undefined {
  for (const { header, content } of exposed) {
    const contract = content.exposes.find((e) => e.contractId === contractId);
    if (contract !== undefined) return { version: header, contract };
  }
  return undefined;
}

/**
 * One entry per consumer repo package. Several extractors often see the same line (the JSX
 * element and the import binding it uses); those merge into one usage listing who found it.
 */
function groupConsumers(entries: readonly ReverseIndexConsumer[]): Consumer[] {
  const groups = new Map<string, { consumer: Consumer; usages: Map<string, ConsumerUsage> }>();
  for (const entry of entries) {
    const key = `${entry.repo}\u0000${entry.packagePath}`;
    const group = groups.get(key) ?? {
      consumer: {
        repo: entry.repo,
        packagePath: entry.packagePath,
        version: entry.version,
        usages: [],
      },
      usages: new Map<string, ConsumerUsage>(),
    };
    if (entry.inRange !== undefined)
      group.consumer.inRange = (group.consumer.inRange ?? true) && entry.inRange;
    const extractor = entry.producedBy.split('@')[0] ?? entry.producedBy;
    for (const use of entry.usages) {
      const at = `${use.location.path}\u0000${use.location.line}`;
      const usage = group.usages.get(at) ?? {
        path: use.location.path,
        line: use.location.line,
        ...(use.snippet === undefined ? {} : { snippet: use.snippet }),
        foundBy: [],
      };
      if (!usage.foundBy.includes(entry.producedBy))
        usage.foundBy = [...usage.foundBy, entry.producedBy].sort(compareText);
      if (use.details !== undefined) usage.details = { ...usage.details, [extractor]: use.details };
      group.usages.set(at, usage);
    }
    groups.set(key, group);
  }
  return [...groups.values()]
    .map(({ consumer, usages }) => ({
      ...consumer,
      usages: [...usages.values()].sort((a, b) => compareText(a.path, b.path) || a.line - b.line),
    }))
    .sort((a, b) => compareText(keyOf(a), keyOf(b)));
}

function keyOf(c: Pick<Consumer, 'repo' | 'packagePath'>): string {
  return `${c.repo}\u0000${c.packagePath}`;
}

// Opaque to clients: the key of the last consumer on the previous page.
function encodeCursor(key: string): string {
  return Buffer.from(key, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): string {
  const key = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!key.includes('\u0000') || encodeCursor(key) !== cursor) throw new InvalidCursorError();
  return key;
}

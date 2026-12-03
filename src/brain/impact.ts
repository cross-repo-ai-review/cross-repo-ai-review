import type { NonProductionClass } from '../extractors/contracts/file-class.js';
import { parseUsageDetails, type UsageDetails } from '../extractors/contracts/usage-details.js';
import { compareText } from '../lib/hash.js';
import type { RepoClassifier } from './file-classes.js';
import type { TransitiveWalk } from './transitive.js';
import type { ContractChange, SignatureChange } from './diff.js';
import type { ReverseIndexConsumer } from './documents.js';

/**
 * Architecture verdicts (Cross-repo impact): `breaks-now` for consumers that get the change on
 * their next deploy or install; `breaks-on-upgrade` for npm consumers whose declared range
 * excludes the provider's current version; `at-risk` when the scan cannot tell (spread props,
 * a type change, an unknown use of a hook's result). `breaks-tests` is a use in a test, a story
 * or an end-to-end suite that a change would break or put at risk: code that does not ship, so
 * it ranks below every production verdict (architecture: Stack detection and extractors).
 */
export const VERDICTS = [
  'breaks-now',
  'breaks-on-upgrade',
  'at-risk',
  'breaks-tests',
  'safe',
] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface ImpactedUsage {
  path: string;
  line: number;
  snippet?: string;
  verdict: Exclude<Verdict, 'safe'>;
  /** Set when the use is in a test, story or end-to-end file; absent for production code. */
  scope?: NonProductionClass;
  reasons: string[];
  /** Set when a compiler confirmed the break: which one, and its message. */
  verified?: { by: 'tsc' | 'mypy'; message: string };
}

export interface ImpactedConsumer {
  repo: string;
  packagePath: string;
  version: number;
  verdict: Exclude<Verdict, 'safe'>;
  usages: ImpactedUsage[];
  /** False when the consumer's declared range excludes the provider's version: a break reaches it on upgrade. */
  inRange?: boolean;
}

/**
 * A consumer that uses something built on the changed contract (architecture: Central indexes).
 * The scan cannot tell whether a wrapper passes the change through, so these are never
 * `breaks-now`: `at-risk`, or `breaks-tests` when the use is in a file that does not ship.
 */
export interface TransitiveImpactedConsumer extends ImpactedConsumer {
  /** Links from the changed contract; its own consumers are 1, so these start at 2. */
  depth: number;
  /** Contract ids from the changed contract to the one this consumer uses, both included. */
  via: string[];
}

export interface ChangeImpact extends ContractChange {
  consumers: ImpactedConsumer[];
  /** Only when asked for (see `withTransitiveImpact`). */
  transitive?: TransitiveImpactedConsumer[];
}

export interface ImpactReport {
  /** The worst verdict over every change; `safe` when no consumer is hit. */
  verdict: Verdict;
  /** Affected call sites per verdict; a site hit by several changes counts once, at its worst. */
  counts: Record<Exclude<Verdict, 'safe'>, number>;
  changes: ChangeImpact[];
  /** Present when consumers of consumers were looked for. */
  transitive?: { maxDepth: number; truncated: boolean };
}

const RANK: Record<Verdict, number> = {
  'breaks-now': 0,
  'breaks-on-upgrade': 1,
  'at-risk': 2,
  'breaks-tests': 3,
  safe: 4,
};

/**
 * `lines` is set when the break is not at the use itself but where it reads something, such as
 * the lines that read a field of a hook's items; each of those lines is then reported.
 */
type Found = { verdict: 'breaks' | 'at-risk'; reason: string; lines?: number[] } | undefined;
type Usage = ReverseIndexConsumer['usages'][number];

/**
 * Joins a provider's contract changes with the consumers that use those contracts, call site by
 * call site. Pure: `consumersOf` reads the reverse index built from the provider's base, and
 * `classify` says which file class a repo's path is in (every path is production when it is omitted).
 */
export function assessImpact(
  changes: readonly ContractChange[],
  consumersOf: (contractId: string) => readonly ReverseIndexConsumer[],
  classify: RepoClassifier = () => 'production',
): ImpactReport {
  const out: ChangeImpact[] = changes.map((change) => {
    const consumers =
      change.severity === 'safe' ? [] : affected(change, consumersOf(change.contractId), classify);
    return { ...change, consumers };
  });
  return { ...summariseImpact(out), changes: out };
}

/** The overall verdict and the call sites per verdict; a site hit by several changes counts once. */
export function summariseImpact(
  changes: readonly ChangeImpact[],
): Pick<ImpactReport, 'verdict' | 'counts'> {
  const sites = new Map<string, Exclude<Verdict, 'safe'>>();
  for (const change of changes) {
    for (const c of [...change.consumers, ...(change.transitive ?? [])]) {
      for (const u of c.usages) {
        const site = [c.repo, c.packagePath, u.path, u.line].join('\u0000');
        const seen = sites.get(site);
        sites.set(site, seen === undefined ? u.verdict : worseOf(seen, u.verdict));
      }
    }
  }
  const counts = { 'breaks-now': 0, 'breaks-on-upgrade': 0, 'at-risk': 0, 'breaks-tests': 0 };
  for (const v of sites.values()) counts[v] += 1;
  return { verdict: worst([...sites.values()]), counts };
}

/**
 * Adds the consumers of consumers to a report: for each change, the consumers found by walking
 * the wrapper edges from the direct consumers the change hits. Pure; the walks are read by the
 * caller from one snapshot of the index. Counts and the overall verdict include them.
 */
export function withTransitiveImpact(
  report: ImpactReport,
  walks: ReadonlyMap<string, TransitiveWalk>,
  maxDepth: number,
  classify: RepoClassifier = () => 'production',
): ImpactReport {
  const changes = report.changes.map((change): ChangeImpact => {
    const walk = walks.get(change.contractId);
    return walk === undefined
      ? { ...change, transitive: [] }
      : { ...change, transitive: transitiveConsumers(change, walk, classify) };
  });
  return {
    ...summariseImpact(changes),
    changes,
    transitive: {
      maxDepth,
      truncated: [...walks.values()].some((w) => w.truncated),
    },
  };
}

function transitiveConsumers(
  change: ContractChange,
  walk: TransitiveWalk,
  classify: RepoClassifier,
): TransitiveImpactedConsumer[] {
  const verb = change.change === 'removed' ? 'was removed' : 'changed';
  const out: TransitiveImpactedConsumer[] = [];
  for (const hop of walk.hops) {
    const wrapped = hop.via.at(-1) ?? change.contractId;
    const reason = `uses ${wrapped}, which is built on ${change.contractId}, and that ${verb}`;
    const groups = new Map<string, TransitiveImpactedConsumer>();
    for (const item of hop.entry.consumers) {
      const key = `${item.repo}\u0000${item.packagePath}`;
      const group = groups.get(key) ?? {
        repo: item.repo,
        packagePath: item.packagePath,
        version: item.version,
        verdict: 'at-risk' as const,
        usages: [],
        depth: hop.depth,
        via: hop.via,
      };
      for (const use of item.usages) {
        const fileClass = classify(item.repo, use.location.path);
        const verdict =
          fileClass === 'production' ? ('at-risk' as const) : ('breaks-tests' as const);
        if (group.usages.some((u) => u.path === use.location.path && u.line === use.location.line))
          continue;
        group.usages.push({
          path: use.location.path,
          line: use.location.line,
          ...(use.snippet === undefined ? {} : { snippet: use.snippet }),
          ...(fileClass === 'production' ? {} : { scope: fileClass }),
          verdict,
          reasons: [reason],
        });
      }
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      if (group.usages.length === 0) continue;
      group.usages.sort((a, b) => compareText(a.path, b.path) || a.line - b.line);
      group.verdict = worseOf(...group.usages.map((u) => u.verdict));
      out.push(group);
    }
  }
  return out.sort(
    (a, b) =>
      a.depth - b.depth ||
      compareText(a.via.join('\u0000'), b.via.join('\u0000')) ||
      compareText(a.repo, b.repo) ||
      compareText(a.packagePath, b.packagePath),
  );
}

function affected(
  change: ContractChange,
  entries: readonly ReverseIndexConsumer[],
  classify: RepoClassifier,
): ImpactedConsumer[] {
  const groups = new Map<
    string,
    { consumer: ImpactedConsumer; usages: Map<string, ImpactedUsage> }
  >();
  for (const entry of entries) {
    for (const usage of entry.usages) {
      for (const site of sitesOf(usage, assessUsage(change, entry, usage))) {
        const breaks = site.found.some((f) => f.verdict === 'breaks');
        const fileClass = classify(entry.repo, usage.location.path);
        // Package consumers pinned below the provider's version get the change only on upgrade.
        // A use in a test, story or end-to-end file keeps its reasons but ranks below production.
        const verdict: ImpactedUsage['verdict'] =
          fileClass !== 'production'
            ? 'breaks-tests'
            : breaks
              ? entry.inRange === false
                ? 'breaks-on-upgrade'
                : 'breaks-now'
              : 'at-risk';
        const key = `${entry.repo}\u0000${entry.packagePath}`;
        const group = groups.get(key) ?? {
          consumer: {
            repo: entry.repo,
            packagePath: entry.packagePath,
            version: entry.version,
            verdict,
            usages: [],
            ...(entry.inRange === undefined ? {} : { inRange: entry.inRange }),
          },
          usages: new Map<string, ImpactedUsage>(),
        };
        const at = `${usage.location.path}\u0000${site.line}`;
        const existing = group.usages.get(at);
        const reasons = [
          ...new Set([...(existing?.reasons ?? []), ...site.found.map((f) => f.reason)]),
        ];
        group.usages.set(at, {
          path: usage.location.path,
          line: site.line,
          ...(usage.snippet === undefined || site.line !== usage.location.line
            ? {}
            : { snippet: usage.snippet }),
          ...(fileClass === 'production' ? {} : { scope: fileClass }),
          verdict: existing === undefined ? verdict : worseOf(existing.verdict, verdict),
          reasons: reasons.sort(compareText),
        });
        groups.set(key, group);
      }
    }
  }
  return [...groups.values()]
    .map(({ consumer, usages }) => {
      const list = [...usages.values()].sort(
        (a, b) => compareText(a.path, b.path) || a.line - b.line,
      );
      return { ...consumer, verdict: worseOf(...list.map((u) => u.verdict)), usages: list };
    })
    .sort((a, b) => compareText(a.repo, b.repo) || compareText(a.packagePath, b.packagePath));
}

/**
 * Where the findings of one use are reported: at the use for most rules, and at each line a
 * rule names for the others (the reads of a field the change removed).
 */
function sitesOf(
  usage: Usage,
  found: readonly NonNullable<Found>[],
): { line: number; found: NonNullable<Found>[] }[] {
  const sites = new Map<number, NonNullable<Found>[]>();
  for (const f of found) {
    for (const line of f.lines ?? [usage.location.line]) {
      sites.set(line, [...(sites.get(line) ?? []), f]);
    }
  }
  return [...sites].sort(([a], [b]) => a - b).map(([line, list]) => ({ line, found: list }));
}

/** Why one use is hit by a change, if it is. */
function assessUsage(
  change: ContractChange,
  entry: ReverseIndexConsumer,
  usage: Usage,
): NonNullable<Found>[] {
  if (change.change === 'removed')
    return [{ verdict: 'breaks', reason: `${change.name} was removed` }];
  if (change.change !== 'changed') return [];
  const details = parseUsageDetails(usage.details);
  // The import still resolves when only the signature changed: the file's references to the name
  // are where it breaks. With no reference seen, the import is the only place to report.
  const importBesideUses =
    details.importStatement === true &&
    entry.usages.some(
      (u) =>
        u.location.path === usage.location.path &&
        parseUsageDetails(u.details).importStatement !== true,
    );
  return change.changes
    .filter((c) => c.severity !== 'safe')
    .filter((c) => !importBesideUses || c.part === 'export')
    .map((c) => rule(c, change, entry, details))
    .filter((f): f is NonNullable<Found> => f !== undefined);
}

function rule(
  c: SignatureChange,
  change: ContractChange,
  entry: ReverseIndexConsumer,
  details: UsageDetails,
): Found {
  const props = details.props ?? [];
  const spreads = details.spreadsProps === true;
  // A use that reports its props (a JSX element, a template tag) can be judged on them.
  const isJsx = details.props !== undefined;
  switch (c.part) {
    case 'prop':
      if (!isJsx) return undefined;
      if (c.change === 'removed') {
        if (props.includes(c.name)) return breaks(`passes prop ${c.name}, which was removed`);
        return spreads
          ? risk(`spreads props, which may include the removed prop ${c.name}`)
          : undefined;
      }
      if (c.change === 'added' || c.change === 'now-required') {
        if (props.includes(c.name)) return undefined;
        return spreads
          ? risk(`spreads props; the now-required prop ${c.name} may be missing`)
          : breaks(`does not pass prop ${c.name}, which is now required`);
      }
      if (c.field === 'default')
        return props.includes(c.name)
          ? undefined
          : risk(`relies on the default of ${c.name}, which changed`);
      return props.includes(c.name) || spreads
        ? risk(`passes prop ${c.name}, whose ${c.field ?? 'shape'} changed`)
        : undefined;
    case 'component':
      if (c.name === 'acceptsRef')
        return details.passesRef === true
          ? breaks('passes a ref, which is no longer accepted')
          : undefined;
      return spreads
        ? risk('spreads props, but the component no longer accepts extra props')
        : undefined;
    case 'emit': {
      // A use that reports no listeners (a React one) listens to nothing.
      const listens = (details.events ?? []).includes(c.name);
      if (c.change === 'removed') {
        if (listens) return breaks(`listens to ${c.name}, which is no longer emitted`);
        return details.spreadsEvents === true
          ? risk(`spreads listeners, which may include ${c.name}, no longer emitted`)
          : undefined;
      }
      return c.field === 'payload' && listens
        ? risk(`listens to ${c.name}, whose payload changed`)
        : undefined;
    }
    case 'slot': {
      // Unlike a listener, a slot can be required: a use that reports no slots cannot be judged.
      if (details.slots === undefined) return undefined;
      const filled = details.slots.includes(c.name);
      const computed = details.dynamicSlots === true;
      if (c.change === 'removed') {
        if (filled) return breaks(`fills slot ${c.name}, which was removed`);
        return computed
          ? risk(`fills slots by a computed name, which may be ${c.name}, removed`)
          : undefined;
      }
      // Only a slot that is now required has a severity above safe.
      if (filled) return undefined;
      return computed
        ? risk(`fills slots by a computed name; the now-required slot ${c.name} may be missing`)
        : breaks(`does not fill slot ${c.name}, which is now required`);
    }
    case 'slot-prop': {
      const at = c.name.lastIndexOf('#');
      const slot = c.name.slice(0, at);
      const prop = c.name.slice(at + 1);
      if (!(details.slotProps?.[slot] ?? []).includes(prop)) return undefined;
      return c.change === 'removed'
        ? breaks(`reads ${prop} from slot ${slot}, which no longer provides it`)
        : risk(`reads ${prop} from slot ${slot}, whose ${c.field ?? 'shape'} changed`);
    }
    case 'exposed':
      return (details.exposedUsed ?? []).includes(c.name)
        ? breaks(`calls ${c.name} through a ref, which the component no longer exposes`)
        : undefined;
    case 'return-element-field': {
      const at = c.name.indexOf('[].');
      const item = c.name.slice(at + 3);
      const read = details.elementReads?.[c.name.slice(0, at)]?.[item] ?? [];
      if (read.length === 0) return undefined;
      return {
        verdict: 'breaks',
        reason: `reads ${item} from each of ${c.name.slice(0, at)}, which no longer have it`,
        lines: read,
      };
    }
    case 'return-field': {
      if ((details.fieldsRead ?? []).includes(c.name))
        return breaks(`reads ${c.name}, which is no longer returned`);
      const unknown =
        details.readsAll === true ||
        (details.fieldsRead === undefined && details.destructuresArray === undefined);
      return unknown && entry.evidence === 'hook-call'
        ? risk(`uses the result in a way the scan cannot follow; ${c.name} is no longer returned`)
        : undefined;
    }
    case 'request-header': {
      // Only a rename is judged: a header nobody reads any more is harmless to a caller that
      // still sends it, and the header that replaces it is what the caller now lacks.
      const now = change.changes
        .filter((x) => x.part === 'request-header' && x.change === 'added')
        .map((x) => x.name);
      const lines = details.sendsHeaders?.[c.name] ?? [];
      if (c.change !== 'removed' || now.length === 0 || lines.length === 0) return undefined;
      return {
        verdict: 'breaks',
        reason: `sends header ${c.name}, which ${change.name} no longer reads (it reads ${now.join(', ')} now)`,
        lines,
      };
    }
    case 'response-field': {
      // A caller reads the field, or a field inside it, from the response.
      const read = Object.entries(details.readsFields ?? {}).filter(([path]) =>
        c.change === 'changed'
          ? path === c.name
          : path === c.name || path.startsWith(`${c.name}.`) || path.startsWith(`${c.name}[]`),
      );
      const lines = read.flatMap(([, at]) => at);
      if (lines.length === 0) return undefined;
      return {
        verdict: 'breaks',
        reason:
          c.change === 'changed'
            ? `reads ${c.name} from the response of ${change.name}, which is now ${String(c.after)}`
            : `reads ${c.name} from the response of ${change.name}, which no longer returns it`,
        lines,
      };
    }
    case 'state-field': {
      // A reader of shared state that reads the field; one that reads the whole value may use it.
      const read = details.fieldsRead;
      if (read === undefined)
        return entry.evidence === 'browser-state-use'
          ? risk(`reads ${change.name} whole; it no longer has ${c.name}`)
          : undefined;
      return read.some((f) => f === c.name || f.startsWith(`${c.name}.`))
        ? breaks(`reads ${c.name} of ${change.name}, which no longer has it`)
        : undefined;
    }
    case 'payload-field': {
      // A subscriber that reads the field, or something inside it, from the message.
      if (details.readsFields === undefined)
        return entry.evidence === 'event-subscription'
          ? risk(
              `subscribes to ${change.name}, which no longer carries ${c.name}; the scan cannot see what it reads`,
            )
          : undefined;
      const read = Object.entries(details.readsFields).filter(
        ([path]) =>
          path === c.name || path.startsWith(`${c.name}.`) || path.startsWith(`${c.name}[]`),
      );
      const lines = read.flatMap(([, at]) => at);
      return lines.length === 0
        ? undefined
        : {
            verdict: 'breaks',
            reason: `reads ${c.name} from ${change.name}, which no longer carries it`,
            lines,
          };
    }
    case 'request-field': {
      // A field the endpoint stopped reading is harmless to a caller that still sends it. It breaks
      // when the endpoint reads another field in its place (`unitPrice` to `unitPriceCents`) that
      // the caller does not send.
      // A field the endpoint now requires breaks a caller that does not send it.
      if (c.severity === 'breaking') {
        if (details.sendsFields === undefined)
          return risk(
            `calls ${change.name}, which now requires ${c.name}; the scan cannot see what it sends`,
          );
        return details.sendsFields[c.name] === undefined
          ? breaks(`does not send ${c.name}, which ${change.name} now requires`)
          : undefined;
      }
      const sent = details.sendsFields ?? {};
      const lines = sent[c.name] ?? [];
      const parent = c.name.slice(0, Math.max(0, c.name.lastIndexOf('.')));
      const instead = change.changes
        .filter((x) => x.part === 'request-field' && x.change === 'added')
        .filter((x) => x.name.slice(0, Math.max(0, x.name.lastIndexOf('.'))) === parent)
        .map((x) => x.name)
        .filter((n) => sent[n] === undefined);
      if (c.change !== 'removed' || lines.length === 0 || instead.length === 0) return undefined;
      return {
        verdict: 'breaks',
        reason: `sends ${c.name}, which ${change.name} no longer reads (it reads ${instead.join(', ')} now)`,
        lines,
      };
    }
    case 'query-param': {
      // A query parameter the route now requires breaks a caller whose query the scan read whole
      // and that does not send it. A caller that builds its query, or sends none the scan can
      // see (its URL may carry one), is at risk.
      if (c.severity !== 'breaking') return undefined;
      const sent = details.sendsQuery;
      if (sent?.[c.name] !== undefined) return undefined;
      if (sent === undefined || details.spreadsQuery === true)
        return risk(
          `calls ${change.name}, which now requires query parameter ${c.name}; the scan cannot see that it sends it`,
        );
      return breaks(`does not send query parameter ${c.name}, which ${change.name} now requires`);
    }
    case 'status': {
      const lines = details.statusChecks?.[c.name] ?? [];
      if (lines.length === 0) return undefined;
      return {
        verdict: 'at-risk',
        reason: `tells apart status ${c.name}, which ${change.name} no longer sends`,
        lines,
      };
    }
    case 'export':
      return exportRemoved(c.name, change, entry, details);
    case 'federation':
      return breaks(`loads container ${String(c.before)}, which is now named ${String(c.after)}`);
    case 'peer-dependency':
    case 'engine':
    case 'bin':
      return risk(`${c.part} ${c.name} ${c.change}`);
    default:
      // Parameters, members and unknown differences: the scan records no arguments to check.
      return isJsx
        ? undefined
        : risk(
            `uses ${change.name}; its ${c.part} ${c.name} ${c.change}${c.field === undefined ? '' : ` (${c.field})`}`,
          );
  }
}

/** A module export or package subpath removed: hits only the uses that name it. */
function exportRemoved(
  name: string,
  change: ContractChange,
  entry: ReverseIndexConsumer,
  details: UsageDetails,
): Found {
  if (change.kind === 'package') {
    const imported = entry.reference.specifier;
    const subpath = name === '.' ? '' : name.slice(1);
    return subpath !== '' && imported.endsWith(subpath)
      ? breaks(`imports ${imported}, whose subpath ${name} is no longer exported`)
      : undefined;
  }
  if (entry.reference.name === name || (details.members ?? []).includes(name))
    return breaks(`uses ${name}, which ${change.name} no longer exports`);
  return undefined;
}

const breaks = (reason: string): Found => ({ verdict: 'breaks', reason });
const risk = (reason: string): Found => ({ verdict: 'at-risk', reason });

function worseOf<V extends Verdict>(...verdicts: V[]): V {
  return verdicts.reduce((w, v) => (RANK[v] < RANK[w] ? v : w));
}

/** The worse of two verdicts. */
export function worseVerdict(a: Verdict, b: Verdict): Verdict {
  return worseOf(a, b);
}

function worst(verdicts: readonly Verdict[]): Verdict {
  return verdicts.length === 0 ? 'safe' : worseOf(...verdicts);
}

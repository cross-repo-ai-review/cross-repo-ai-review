import semver from 'semver';
import type { ContractKind } from '../extractors/contracts/contract.js';
import { SELECTOR_PREFIX } from '../extractors/contracts/selector.js';
import { compareText } from '../lib/hash.js';
import type {
  StoredConsumedContract,
  StoredExposedContract,
} from '../extractors/core/pipeline-types.js';
import { envBase, parseUrl, urlOfValue } from './http-match.js';
import { satisfiesPython } from './pep440.js';
import { ProviderIndex, type Provider, type RepoScan } from './provider-index.js';

/**
 * `linked`: a tracked repo exposes what is used. `missing`: the tracked provider is found but
 * no longer exposes that name, the raw signal for a break. `external`: no tracked repo
 * provides it (a third-party package or an untracked repo); kept and counted, never dropped.
 */
export const LINK_STATUSES = ['linked', 'missing', 'external'] as const;
export type LinkStatus = (typeof LINK_STATUSES)[number];

/** A consumed contract after linking (architecture: Linking consumers to providers). */
export interface LinkedConsumedContract extends StoredConsumedContract {
  link: LinkStatus;
  /** The provider's contract id; absent when only the repo is known (a whole remote container). */
  target?: string;
  providerRepo?: string;
  /**
   * Whether the consumer's declared range includes the provider's current version. False means
   * the consumer is pinned to an older release: a change breaks it only on upgrade.
   */
  inRange?: boolean;
  /** The range the consumer declares for the provider package; kept so a PR that changes the version can be judged again. */
  range?: string;
}

export interface LinkInput extends RepoScan {
  consumes: readonly StoredConsumedContract[];
}

export interface LinkProblem {
  repoId: string;
  specifier: string;
  message: string;
}

export interface LinkResult {
  repos: { repoId: string; consumes: LinkedConsumedContract[] }[];
  problems: LinkProblem[];
  counts: Record<LinkStatus, number>;
}

/**
 * Joins every repo's `consumes` to the `exposes` of the tracked repos. Pure and deterministic:
 * the same scans give the same links in any input order.
 */
export function linkRepos(scans: readonly LinkInput[]): LinkResult {
  const index = new ProviderIndex(scans);
  const problems: LinkProblem[] = [];
  const counts: Record<LinkStatus, number> = { linked: 0, missing: 0, external: 0 };
  const repos = [...scans]
    .sort((a, b) => compareText(a.repoId, b.repoId))
    .map((scan) => {
      const linker = new RepoLinker(scan, index, problems);
      const consumes = scan.consumes.map((c) => linker.link(c));
      for (const c of consumes) counts[c.link] += 1;
      return { repoId: scan.repoId, consumes };
    });
  return { repos, problems, counts };
}

/**
 * Links the consumed contracts of one repo, such as a PR's head that is not a brain version, to
 * the tracked repos' exposes. `providers` may include the asker's own repo (it is replaced by the
 * asker's exposes, so the PR's own changes count) and the result is in the order of `asker.consumes`.
 */
export function linkAgainst(
  asker: LinkInput,
  providers: readonly RepoScan[],
): LinkedConsumedContract[] {
  const index = new ProviderIndex([
    ...providers.filter((p) => p.repoId !== asker.repoId),
    { repoId: asker.repoId, exposes: asker.exposes },
  ]);
  const linker = new RepoLinker(asker, index, []);
  return asker.consumes.map((c) => linker.link(c));
}

/** A reference as a developer writes it in an import: `host/ui` `Button`, `@acme/ui/icons` `Star`. */
export interface ReferenceQuery {
  specifier: string;
  /** The export used; `*` (the default) means the module or package itself. */
  name?: string;
  /** Preferred kind when one name has several (a component that is also a function). */
  kind?: ContractKind;
}

export type Resolution = Pick<
  LinkedConsumedContract,
  'link' | 'target' | 'providerRepo' | 'inRange' | 'range'
>;
const EXTERNAL: Resolution = { link: 'external' };

// Never a repo id (ids are non-empty), so no tracked package is excluded as the asker's own.
const QUERY_REPO = '';

/**
 * Resolves a reference with the linker's own rules, as if a repo that loads every tracked
 * federation container under its own name had written that import. `external` means no
 * tracked repo provides it; `missing` means the provider no longer exposes the name.
 */
export function resolveReference(scans: readonly RepoScan[], query: ReferenceQuery): Resolution {
  const index = new ProviderIndex(scans);
  const remote = (container: string): StoredConsumedContract => ({
    kind: 'federation-module',
    reference: { specifier: container, name: '*' },
    usages: [{ location: { path: 'query', line: 1 }, details: { alias: container } }],
    confidence: 'high',
    evidence: 'query',
    packagePath: '.',
    producedBy: 'query',
  });
  const asker: LinkInput = {
    repoId: QUERY_REPO,
    exposes: [],
    consumes: index.containerNames().map(remote),
  };
  const linker = new RepoLinker(asker, index, [], query.kind === undefined);
  const { link, target, providerRepo, inRange, range } = linker.link({
    ...remote(query.specifier),
    kind: query.kind ?? 'value',
    reference: { specifier: query.specifier, name: query.name ?? '*' },
  });
  return {
    link,
    ...(target === undefined ? {} : { target }),
    ...(providerRepo === undefined ? {} : { providerRepo }),
    ...(inRange === undefined ? {} : { inRange }),
    ...(range === undefined ? {} : { range }),
  };
}

class RepoLinker {
  /** Per package path: remote alias as written in imports → the remote's container name. */
  private readonly aliases = new Map<string, Map<string, string>>();
  /** Per package path: npm dependency → declared range. */
  private readonly ranges = new Map<string, Map<string, string>>();
  private readonly reported = new Set<string>();
  /** Environment variable → the URL this repo's own files give it, from its `env-var` contracts. */
  private readonly envValues = new Map<string, string>();

  constructor(
    private readonly scan: LinkInput,
    private readonly index: ProviderIndex,
    private readonly problems: LinkProblem[],
    /** For queries without a kind: any kind matches, in the order of the contract kinds. */
    private readonly anyKind = false,
  ) {
    for (const e of scan.exposes) {
      if (e.kind !== 'env-var' || this.envValues.has(e.name)) continue;
      const value = firstUrlValue(e.signature);
      if (value !== undefined) this.envValues.set(e.name, value);
    }
    for (const c of scan.consumes) {
      const details = c.usages[0]?.details;
      if (c.kind === 'federation-module' && c.reference.name === '*') {
        const alias = stringField(details, 'alias');
        if (alias !== undefined)
          mapIn(this.aliases, c.packagePath).set(alias, c.reference.specifier);
      }
      if (c.kind === 'package') {
        const range = stringField(details, 'range');
        if (range !== undefined)
          mapIn(this.ranges, c.packagePath).set(c.reference.specifier, range);
      }
    }
  }

  link(consumed: StoredConsumedContract): LinkedConsumedContract {
    return { ...consumed, ...this.resolve(consumed) };
  }

  private resolve(c: StoredConsumedContract): Resolution {
    if (c.kind === 'federation-module') return this.federationModule(c);
    if (c.kind === 'package') return this.npmPackage(c);
    if (c.kind === 'micro-frontend-app') return this.microFrontendApp(c);
    if (c.kind === 'http-endpoint') return this.httpCall(c);
    // A variable is read from the environment, not provided by another repo's contract.
    if (c.kind === 'env-var') return EXTERNAL;
    if (c.kind === 'db-table' || c.kind === 'db-column') return this.dbUse(c);
    if (c.evidence === 'python-import') return this.pythonImport(c);
    if (c.kind === 'event') return this.eventUse(c);
    if (c.evidence === 'graphql-operation') return this.graphqlUse(c);
    if (c.evidence === 'trpc-call') return this.trpcUse(c);
    if (c.kind === 'browser-state') return this.browserStateUse(c);
    if (c.reference.specifier.startsWith(SELECTOR_PREFIX)) return this.selectorUse(c);
    const [alias, ...rest] = c.reference.specifier.split('/');
    const container = alias === undefined ? undefined : this.aliases.get(c.packagePath)?.get(alias);
    if (container !== undefined && rest.length > 0)
      return this.remoteExport(c, container, `./${rest.join('/')}`);
    return this.packageExport(c);
  }

  /** A declared remote (`*`) or a whole exposed module (`./Cart`). */
  private federationModule(c: StoredConsumedContract): Resolution {
    const provider = this.pick(c, this.index.containerProviders(c.reference.specifier));
    if (provider === undefined) return EXTERNAL;
    const base = { providerRepo: provider.repoId };
    if (c.reference.name === '*') return { link: 'linked', ...base };
    const via = `module-federation:${c.reference.specifier}`;
    const module = this.index.find(provider, via, c.reference.name, 'federation-module');
    return module === undefined
      ? { link: 'missing', ...base }
      : { link: 'linked', target: module.contractId, ...base };
  }

  /** `import { Button } from 'host/ui'`: the export `./ui#Button` of container `host`. */
  private remoteExport(c: StoredConsumedContract, container: string, key: string): Resolution {
    const provider = this.pick(c, this.index.containerProviders(container));
    if (provider === undefined) return EXTERNAL;
    const base = { providerRepo: provider.repoId };
    const via = `module-federation:${container}`;
    const module = this.index.find(provider, via, key, 'federation-module');
    if (module === undefined) return { link: 'missing', ...base };
    const name = c.reference.name;
    const exact =
      name === '*' ? undefined : this.index.find(provider, via, `${key}#${name}`, this.kindOf(c));
    if (exact !== undefined) return { link: 'linked', target: exact.contractId, ...base };
    // An export no extractor gave its own contract (a plain helper) still links to its module.
    return name === '*' || exportsOf(module).includes(name)
      ? { link: 'linked', target: module.contractId, ...base }
      : { link: 'missing', ...base };
  }

  /** `import { Star } from '@acme/ui/icons'`: the export `./icons#Star` of `@acme/ui`. */
  private packageExport(c: StoredConsumedContract): Resolution {
    const name = this.index.packageOf(c.reference.specifier);
    if (name === undefined) return EXTERNAL;
    const provider = this.pick(c, this.index.packageProviders(name));
    if (provider === undefined) return EXTERNAL;
    const base = { providerRepo: provider.repoId, ...this.inRange(c, name, provider.contract) };
    const subpath = c.reference.specifier.slice(name.length);
    const via = `package:${c.reference.specifier}`;
    const contractName = subpath === '' ? c.reference.name : `.${subpath}#${c.reference.name}`;
    const exact =
      c.reference.name === '*'
        ? undefined
        : this.index.find(provider, via, contractName, this.kindOf(c));
    if (exact !== undefined) return { link: 'linked', target: exact.contractId, ...base };
    // With no contracts read from that entry point there is nothing to check the name against.
    return c.reference.name === '*' || !this.index.hasVia(provider, via)
      ? { link: 'linked', target: provider.contract.contractId, ...base }
      : { link: 'missing', ...base };
  }

  /**
   * A component used by tag (Angular, custom elements): the component some tracked repo
   * registers under that tag. Several providers are narrowed to the ones whose
   * npm package the consumer declares as a dependency; what stays unclear is reported.
   */
  private selectorUse(c: StoredConsumedContract): Resolution {
    const tag = c.reference.specifier.slice(SELECTOR_PREFIX.length);
    const others = this.index
      .selectorProviders(tag)
      .filter((p) => p.repoId !== this.scan.repoId || p.packagePath !== c.packagePath);
    const declared = this.ranges.get(c.packagePath);
    const known = others.filter((p) => {
      const name = this.index.packageNameOf(p);
      return name !== undefined && declared?.has(name) === true;
    });
    const candidates = known.length > 0 ? known : others;
    const [provider] = candidates;
    if (provider === undefined) return EXTERNAL;
    if (candidates.length > 1 && !this.reported.has(c.reference.specifier)) {
      this.reported.add(c.reference.specifier);
      const repos = [...new Set(candidates.map((p) => p.repoId))].join(', ');
      this.problems.push({
        repoId: this.scan.repoId,
        specifier: c.reference.specifier,
        message: `<${tag}> is registered by several tracked repos (${repos}); linked to ${provider.repoId}`,
      });
    }
    const name = this.index.packageNameOf(provider);
    const pkg =
      name === undefined
        ? undefined
        : this.index
            .packageProviders(name)
            .find((p) => p.repoId === provider.repoId && p.packagePath === provider.packagePath);
    return {
      link: 'linked',
      target: provider.contract.contractId,
      providerRepo: provider.repoId,
      ...(name === undefined || pkg === undefined ? {} : this.inRange(c, name, pkg.contract)),
    };
  }

  /** `registerApplication({ name: '@org/navbar' })`: the application some tracked repo provides under that name. */
  private microFrontendApp(c: StoredConsumedContract): Resolution {
    const provider = this.pick(c, this.index.appProviders(c.reference.specifier));
    if (provider === undefined) return EXTERNAL;
    return {
      link: 'linked',
      target: provider.contract.contractId,
      providerRepo: provider.repoId,
    };
  }

  /**
   * An HTTP call: a tracked route with the same method and path (also under a spec's server
   * base path). Matching is by method, path and, when the URL has a literal host, the hosts a
   * spec declares. Several providers are reported and the first by repo id wins.
   */
  private httpCall(c: StoredConsumedContract): Resolution {
    const found = this.index
      .httpProviders(c.reference.name, this.withEnvValue(c.reference.specifier), this.reachedBy(c))
      .filter(
        (m) => m.provider.repoId !== this.scan.repoId || m.provider.packagePath !== c.packagePath,
      );
    // One candidate per repo package, so a code route and its spec do not look like two providers.
    const seen = new Set<string>();
    const unique = found.filter((m) => {
      const key = `${m.provider.repoId}\u0000${m.provider.packagePath}`;
      return seen.has(key) ? false : (seen.add(key), true);
    });
    const provider = this.pick(
      c,
      unique.map((m) => m.provider),
    );
    if (provider === undefined) return EXTERNAL;
    const match = unique.find((m) => m.provider === provider);
    const base = { providerRepo: provider.repoId };
    return match?.route === undefined
      ? { link: 'missing', ...base }
      : { link: 'linked', target: match.route.contractId, ...base };
  }

  /**
   * The repos the call is declared to reach (`identity`), if any: the variable its base is read
   * from is in a repo's `identity.envVars`, or its host (literal, or the value this repo gives the
   * variable) is on a repo's `identity.urls`. The variable's name wins over the host.
   */
  private reachedBy(c: StoredConsumedContract): ReadonlySet<string> | undefined {
    const specifier = c.reference.specifier;
    const variable = envBase(specifier);
    if (variable !== undefined) {
      const named = this.index.reposByEnvVar(variable);
      if (named.size > 0) return named;
    }
    const { host } = parseUrl(this.withEnvValue(specifier));
    if (host === undefined) return undefined;
    const declared = this.index.reposByHost(host);
    return declared.size > 0 ? declared : undefined;
  }

  /**
   * The call's URL with its leading `{env:X}` replaced by the value this repo's own files give
   * `X` (a `.env`, Compose or Dockerfile definition), when there is one.
   */
  private withEnvValue(specifier: string): string {
    const variable = envBase(specifier);
    const value = variable === undefined ? undefined : this.envValues.get(variable);
    return value === undefined
      ? specifier
      : `${value}${specifier.slice(`{env:${variable ?? ''}}`.length)}`;
  }

  /**
   * A table or column the code uses: the tracked repo that defines it. When the database this repo
   * connects to is known (the path of a connection URL in its own env files) and a repo declares it in
   * `identity.databases`, only that repo is looked at, and a table or column it no longer has is
   * `missing`. Otherwise a name only one other repo defines links to it, several are reported with
   * the first by repo id linked, and none is `external`: a table name alone is weak evidence.
   */
  private dbUse(c: StoredConsumedContract): Resolution {
    const name = c.reference.name;
    const table = c.kind === 'db-table' ? name : name.slice(0, Math.max(0, name.lastIndexOf('.')));
    const scope = new Set(this.databaseNames().flatMap((d) => [...this.index.reposByDatabase(d)]));
    const owners =
      scope.size > 0 ? [...scope].filter((r) => this.index.reposWithTables().has(r)) : [];
    const defined = this.index
      .dbProviders('db-table', table)
      .filter((p) => p.repoId !== this.scan.repoId || p.packagePath !== c.packagePath);
    // A table this package defines itself is its own, not another repo's: services that each keep
    // a `processed_events` table must not link to one another. A declared database owner still wins.
    const definesItself = this.index
      .dbProviders('db-table', table)
      .some((p) => p.repoId === this.scan.repoId && p.packagePath === c.packagePath);
    if (definesItself && owners.every((r) => r === this.scan.repoId)) return EXTERNAL;
    const candidates =
      owners.length > 0 ? defined.filter((p) => owners.includes(p.repoId)) : defined;
    // Keyed by table, so each ambiguous table is reported once, under its own name.
    const provider = this.pick(
      { ...c, reference: { specifier: table, name } },
      uniquePerRepo(candidates),
    );
    if (provider === undefined) {
      const owner = owners.find((r) => r !== this.scan.repoId);
      return owner === undefined ? EXTERNAL : { link: 'missing', providerRepo: owner };
    }
    const base = { providerRepo: provider.repoId };
    if (c.kind === 'db-table')
      return { link: 'linked', target: provider.contract.contractId, ...base };
    const column = this.index
      .dbProviders('db-column', name)
      .find((p) => p.repoId === provider.repoId && p.packagePath === provider.packagePath);
    return column === undefined
      ? { link: 'missing', ...base }
      : { link: 'linked', target: column.contract.contractId, ...base };
  }

  /** The database names this repo's own env files give: the path of a connection URL value. */
  private databaseNames(): string[] {
    return [...new Set([...this.envValues.values()].flatMap(databaseOf))];
  }

  /**
   * Something read from the page that other scripts share (a `window` global, a storage key, an event,
   * a channel, a message type): the tracked repo that writes the same name in the same family. Nobody
   * tracked writing it is `external`, since the page may get it from a host the hub does not scan.
   */
  private browserStateUse(c: StoredConsumedContract): Resolution {
    const key = `${c.reference.specifier}:${c.reference.name}`;
    const candidates = this.index
      .browserStateProviders(key)
      .filter((p) => p.repoId !== this.scan.repoId || p.packagePath !== c.packagePath);
    const provider = this.pick(
      { ...c, reference: { specifier: key, name: c.reference.name } },
      candidates,
    );
    return provider === undefined
      ? EXTERNAL
      : { link: 'linked', target: provider.contract.contractId, providerRepo: provider.repoId };
  }

  /** A client's call of a tRPC procedure: the tracked router that offers a procedure at that path. */
  private trpcUse(c: StoredConsumedContract): Resolution {
    const path = c.reference.name;
    const candidates = this.index
      .trpcProviders(path)
      .filter((p) => p.repoId !== this.scan.repoId || p.packagePath !== c.packagePath);
    const provider = this.pick(
      { ...c, reference: { specifier: `tRPC procedure ${path}`, name: path } },
      candidates,
    );
    return provider === undefined
      ? EXTERNAL
      : { link: 'linked', target: provider.contract.contractId, providerRepo: provider.repoId };
  }

  /**
   * An operation's use of a GraphQL type (`Query`, or an input type used as a variable): the tracked
   * schema that defines it. A type no tracked schema defines is `external`: the API may be a third
   * party's, such as GitHub's.
   */
  private graphqlUse(c: StoredConsumedContract): Resolution {
    const name = c.reference.name;
    const candidates = this.index
      .graphqlProviders(name)
      .filter((p) => p.repoId !== this.scan.repoId || p.packagePath !== c.packagePath);
    const provider = this.pick(
      { ...c, reference: { specifier: `GraphQL type ${name}`, name } },
      candidates,
    );
    return provider === undefined
      ? EXTERNAL
      : { link: 'linked', target: provider.contract.contractId, providerRepo: provider.repoId };
  }

  /**
   * A topic, queue or channel the code subscribes to (or a Celery task it calls): the tracked repo
   * that sends the same name over the same kind of broker. Nobody tracked sending it is `external`
   * (the producer may be outside the hub), never `missing`.
   */
  private eventUse(c: StoredConsumedContract): Resolution {
    const key = `${c.reference.specifier}:${c.reference.name}`;
    const candidates = this.index
      .eventProviders(key)
      .filter((p) => p.repoId !== this.scan.repoId || p.packagePath !== c.packagePath);
    const provider = this.pick(
      { ...c, reference: { specifier: key, name: c.reference.name } },
      candidates,
    );
    return provider === undefined
      ? EXTERNAL
      : { link: 'linked', target: provider.contract.contractId, providerRepo: provider.repoId };
  }

  /**
   * `from acme.utils import parse`: the name `parse` offered through the module `acme.utils` by some
   * tracked repo. A name that is not offered is `missing`. When the name is itself a module the repo
   * provides (`from acme import utils`), only the repo is known and the use is linked without a target.
   */
  private pythonImport(c: StoredConsumedContract): Resolution {
    const { specifier: module, name } = c.reference;
    const provider = this.pick(c, this.pythonCandidates(c, module));
    if (provider === undefined) return EXTERNAL;
    // The import name meets the distribution through the repo package that offers both, so the
    // range the consumer declares for it says whether the change reaches it now or on upgrade.
    const distribution = this.index.distributionOf(provider)?.contract;
    const via = distribution?.exposedVia;
    const base = {
      providerRepo: provider.repoId,
      ...(distribution === undefined || via === undefined
        ? {}
        : this.inRange(c, via, distribution)),
    };
    const exact = this.index.find(provider, `python:${module}`, name, this.kindOf(c));
    if (exact !== undefined) return { link: 'linked', target: exact.contractId, ...base };
    const submodule = this.index
      .pythonProviders(`${module}.${name}`)
      .some((p) => p.repoId === provider.repoId);
    return submodule ? { link: 'linked', ...base } : { link: 'missing', ...base };
  }

  /**
   * The repo packages that offer a module. When several do (two projects with a top-level `utils`),
   * the ones whose distribution the consumer declares as a dependency are the ones it means.
   */
  private pythonCandidates(c: StoredConsumedContract, module: string): readonly Provider[] {
    const all = this.index.pythonProviders(module);
    const declared = this.ranges.get(c.packagePath);
    const known = all.filter((p) => {
      const via = this.index.distributionOf(p)?.contract.exposedVia;
      return via !== undefined && declared?.has(via) === true;
    });
    return known.length > 0 ? known : all;
  }

  /** A dependency in a manifest: the package contract itself. */
  private npmPackage(c: StoredConsumedContract): Resolution {
    const provider = this.pick(c, this.index.packageProviders(c.reference.specifier));
    if (provider === undefined) return EXTERNAL;
    return {
      link: 'linked',
      target: provider.contract.contractId,
      providerRepo: provider.repoId,
      ...this.inRange(c, c.reference.specifier, provider.contract),
    };
  }

  private kindOf(c: StoredConsumedContract): ContractKind | undefined {
    return this.anyKind ? undefined : c.kind;
  }

  private inRange(
    c: StoredConsumedContract,
    dependency: string,
    pkg: StoredExposedContract,
  ): Pick<Resolution, 'inRange' | 'range'> {
    const range = this.ranges.get(c.packagePath)?.get(dependency);
    const version = stringField(pkg.signature, 'version');
    const result =
      range === undefined
        ? undefined
        : dependency.startsWith('pypi:')
          ? satisfiesPython(version, range)
          : satisfies(version, range);
    return result === undefined || range === undefined ? {} : { inRange: result, range };
  }

  /**
   * The provider a consumer means. Its own package is never its provider. With several
   * tracked repos claiming one name the first by repo id wins, and that is reported.
   */
  private pick(c: StoredConsumedContract, providers: readonly Provider[]): Provider | undefined {
    const others = providers.filter(
      (p) => p.repoId !== this.scan.repoId || p.packagePath !== c.packagePath,
    );
    const [first] = others;
    if (others.length > 1 && first !== undefined) {
      const specifier = c.reference.specifier;
      if (!this.reported.has(specifier)) {
        this.reported.add(specifier);
        const repos = [...new Set(others.map((p) => p.repoId))].join(', ');
        this.problems.push({
          repoId: this.scan.repoId,
          specifier,
          message: `${specifier} is provided by several tracked repos (${repos}); linked to ${first.repoId}`,
        });
      }
    }
    return first;
  }
}

/**
 * Whether `version` is in `range`. Workspace ranges always are (the workspace copy is used);
 * file, link, portal and `npm:` alias ranges, tags and unknown versions cannot be judged.
 */
export function satisfies(version: string | undefined, range: string): boolean | undefined {
  if (range.startsWith('workspace:')) return true;
  if (version === undefined || semver.valid(version) === null) return undefined;
  if (semver.validRange(range) === null) return undefined;
  return semver.satisfies(version, range, { includePrerelease: true });
}

function exportsOf(module: StoredExposedContract): string[] {
  const exports = objectOf(module.signature)?.exports;
  return Array.isArray(exports) ? exports.filter((e): e is string => typeof e === 'string') : [];
}

function uniquePerRepo(providers: readonly Provider[]): Provider[] {
  const seen = new Set<string>();
  return providers.filter((p) => (seen.has(p.repoId) ? false : (seen.add(p.repoId), true)));
}

/** `postgres://host:5432/shop` → `shop`; other URLs and a path with several parts give nothing. */
function databaseOf(url: string): string[] {
  const match = /^(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?):\/\/[^/]+\/([\w.-]+)$/i.exec(
    url,
  );
  return match?.[1] === undefined ? [] : [match[1]];
}

/** The first definition of an environment variable that has a stored URL or host:port value. */
function firstUrlValue(signature: unknown): string | undefined {
  const definitions = objectOf(signature)?.['definitions'];
  if (!Array.isArray(definitions)) return undefined;
  for (const d of definitions) {
    const value = stringField(d, 'value');
    const url = value === undefined ? undefined : urlOfValue(value);
    if (url !== undefined) return url;
  }
  return undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  const field = objectOf(value)?.[key];
  return typeof field === 'string' ? field : undefined;
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function mapIn<V>(maps: Map<string, Map<string, V>>, key: string): Map<string, V> {
  const existing = maps.get(key);
  if (existing !== undefined) return existing;
  const created = new Map<string, V>();
  maps.set(key, created);
  return created;
}

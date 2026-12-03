import { CONTRACT_KINDS, type ContractKind } from '../extractors/contracts/contract.js';
import { compareText } from '../lib/hash.js';
import type { StoredExposedContract } from '../extractors/core/pipeline-types.js';
import type { RepoIdentity } from '../extractors/contracts/identity.js';
import { hostsEqual, methodsMatch, parseServer, parseUrl, pathsMatch } from './http-match.js';

/** One repo's scan output, as the linker reads it. */
export interface RepoScan {
  repoId: string;
  exposes: readonly StoredExposedContract[];
  /** How the repo says others reach it; absent when it declares none or the caller has none. */
  identity?: RepoIdentity | undefined;
}

/** A tracked repo package that publishes something under a name other repos use. */
export interface Provider {
  repoId: string;
  packagePath: string;
  /** The `package` or `federation-module` contract that names it, when there is one. */
  contract: StoredExposedContract;
}

/** A route a tracked repo serves: a code route (`http-endpoint`) or a spec operation (`api-operation`). */
interface HttpRoute {
  provider: Provider;
  method: string;
  path: string;
  /** Hosts its spec declares as servers; empty for a route read from code, whose host is unknown. */
  hosts: ReadonlySet<string>;
  /** Base paths from the spec's servers (`/v1`), which may prefix `path` in a call. */
  prefixes: readonly string[];
}

/** What a call to a URL found among the tracked routes. */
export interface HttpMatch {
  /** The route's provider, or the provider that owns the host when no route matched. */
  provider: Provider;
  /** Absent when only the host identified the provider (the route is gone: `missing`). */
  route?: StoredExposedContract;
}

const KIND_ORDER = new Map<ContractKind, number>(CONTRACT_KINDS.map((k, i) => [k, i]));

/**
 * Everything every tracked repo exposes, indexed the ways consumers refer to it: npm package
 * names (`npm:<name>`), federation container names (`module-federation:<name>`, read from the
 * config, never the repo name) and `exposedVia` plus contract name.
 */
export class ProviderIndex {
  private readonly packages = new Map<string, Provider[]>();
  private readonly containers = new Map<string, Map<string, Provider>>();
  private readonly byName = new Map<string, StoredExposedContract[]>();
  private readonly vias = new Set<string>();
  private readonly selectors = new Map<string, Provider[]>();
  private readonly apps = new Map<string, Provider[]>();
  private readonly packageNames = new Map<string, string>();
  /** The Python distribution (`pypi:<name>`) each repo package publishes, by repo and package path. */
  private readonly distributions = new Map<string, Provider>();
  private readonly httpRoutes: HttpRoute[] = [];
  private readonly identities = new Map<string, RepoIdentity>();
  /** Tables and columns by name, as `db-table` / `db-column` contracts, in repo order. */
  private readonly dbContracts = new Map<string, Provider[]>();
  private tableRepos: Set<string> | undefined;
  /** Dotted Python module → the repo packages that offer public names from it. */
  private readonly pythonModules = new Map<string, Provider[]>();
  /** Events by `family:name`, one provider per repo package. */
  private readonly events = new Map<string, Provider[]>();
  /** GraphQL types by name, one provider per repo package. */
  private readonly graphqlTypes = new Map<string, Provider[]>();
  /** tRPC procedures by path, one provider per repo package. */
  private readonly trpcProcedures = new Map<string, Provider[]>();
  /** Shared browser state by `family:name`, one provider per repo package. */
  private readonly browserState = new Map<string, Provider[]>();

  constructor(scans: readonly RepoScan[]) {
    for (const scan of [...scans].sort((a, b) => compareText(a.repoId, b.repoId))) {
      for (const contract of scan.exposes) this.add(scan.repoId, contract);
      if (scan.identity !== undefined) this.identities.set(scan.repoId, scan.identity);
    }
    for (const list of this.byName.values()) list.sort(byKindThenId);
    for (const list of this.apps.values())
      list.sort(
        (a, b) => compareText(a.repoId, b.repoId) || compareText(a.packagePath, b.packagePath),
      );
    for (const list of this.selectors.values())
      list.sort((a, b) => compareText(a.contract.contractId, b.contract.contractId));
  }

  /**
   * The repos that declare they are reached through the environment variable `name`
   * (`identity.envVars`), sorted.
   */
  reposByEnvVar(name: string): ReadonlySet<string> {
    return new Set(
      [...this.identities].filter(([, i]) => i.envVars.includes(name)).map(([repoId]) => repoId),
    );
  }

  /** The repos that declare they own the database `name` (`identity.databases`). */
  reposByDatabase(name: string): ReadonlySet<string> {
    return new Set(
      [...this.identities]
        .filter(([, i]) => i.databases.some((d) => d.toLowerCase() === name.toLowerCase()))
        .map(([repoId]) => repoId),
    );
  }

  /** The repo packages that write the shared browser state `family:name`. */
  browserStateProviders(key: string): readonly Provider[] {
    return this.browserState.get(key) ?? [];
  }

  /** The repo packages whose tRPC routers offer the procedure `path`. */
  trpcProviders(path: string): readonly Provider[] {
    return this.trpcProcedures.get(path) ?? [];
  }

  /** The repo packages whose GraphQL schema defines the type `name`. */
  graphqlProviders(name: string): readonly Provider[] {
    return this.graphqlTypes.get(name) ?? [];
  }

  /** The repo packages that send the event `family:name`. */
  eventProviders(key: string): readonly Provider[] {
    return this.events.get(key) ?? [];
  }

  /** The repo packages that offer public names from the Python module `module`. */
  pythonProviders(module: string): readonly Provider[] {
    return this.pythonModules.get(module) ?? [];
  }

  /** The repo packages that expose the table or column `name`, one entry per package. */
  dbProviders(kind: 'db-table' | 'db-column', name: string): readonly Provider[] {
    return this.dbContracts.get(`${kind}\u0000${name}`) ?? [];
  }

  /** The repos that expose any table, which is what a database name can be checked against. */
  reposWithTables(): ReadonlySet<string> {
    this.tableRepos ??= new Set(
      [...this.dbContracts.entries()]
        .filter(([key]) => key.startsWith('db-table'))
        .flatMap(([, providers]) => providers.map((p) => p.repoId)),
    );
    return this.tableRepos;
  }

  /** The repos that declare a base URL (`identity.urls`) on `host`. */
  reposByHost(host: string): ReadonlySet<string> {
    return new Set(
      [...this.identities]
        .filter(([, i]) =>
          i.urls.some((u) => {
            const declared = parseUrl(u).host;
            return declared !== undefined && hostsEqual(declared, host);
          }),
        )
        .map(([repoId]) => repoId),
    );
  }

  /**
   * The routes a call to `url` can reach, one provider per repo package. With `scope`, only those
   * repos' routes are looked at and their code routes count: the repos declared that they are
   * reached there (`identity`). Without it, a call with a literal host only matches specs that
   * declare that host: a route read from code does not say where it is served, and linking it to
   * any URL would link third-party APIs to tracked repos. A call with an unknown base matches by
   * method and path alone. When the host names a provider whose spec has no such route, that
   * provider is returned without a route (the route is gone).
   */
  httpProviders(method: string, url: string, scope?: ReadonlySet<string>): HttpMatch[] {
    const { host, path } = parseUrl(url);
    const owners = this.httpRoutes.filter((r) =>
      scope !== undefined
        ? scope.has(r.provider.repoId)
        : host === undefined || [...r.hosts].some((h) => hostsEqual(h, host)),
    );
    const matches: HttpMatch[] = [];
    for (const r of owners) {
      const reached =
        methodsMatch(r.method, method) &&
        [
          r.path,
          ...r.prefixes.map((p) =>
            parseUrl(p).path === '/' ? r.path : `${parseUrl(p).path}${r.path}`,
          ),
        ].some((p) => pathsMatch(p, path));
      if (reached) matches.push({ provider: r.provider, route: r.provider.contract });
    }
    if (matches.length === 0 && (host !== undefined || scope !== undefined)) {
      const owner = owners[0];
      if (owner !== undefined) return [{ provider: owner.provider }];
    }
    return matches;
  }

  private addHttpRoute(
    at: { repoId: string; packagePath: string },
    contract: StoredExposedContract,
  ): void {
    if (contract.kind !== 'http-endpoint' && contract.kind !== 'api-operation') return;
    const sig = contract.signature;
    if (typeof sig !== 'object' || sig === null || Array.isArray(sig)) return;
    const { method, path, servers } = sig as Record<string, unknown>;
    if (typeof method !== 'string' || typeof path !== 'string') return;
    const parsed = (Array.isArray(servers) ? servers : []).flatMap((s) =>
      typeof s === 'string' ? [parseServer(s)] : [],
    );
    this.httpRoutes.push({
      provider: { ...at, contract },
      method,
      path: parseUrl(path).path,
      hosts: new Set(parsed.flatMap((p) => (p.host === undefined ? [] : [p.host]))),
      prefixes: parsed.map((p) => p.path),
    });
  }

  /**
   * Tracked components registered under the tag `selector`, one per repo package (a component
   * reachable through several public modules counts once, by its first contract id).
   */
  selectorProviders(selector: string): readonly Provider[] {
    const seen = new Set<string>();
    return (this.selectors.get(selector) ?? []).filter((p) => {
      const key = `${p.repoId}\u0000${p.packagePath}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** Repo packages that provide the micro-frontend application registered under `name`. */
  appProviders(name: string): readonly Provider[] {
    return this.apps.get(name) ?? [];
  }

  /**
   * The Python distribution a repo package publishes, when it publishes one: how an import name
   * (`acme_utils`) meets the dependency a consumer declares (`acme-utils>=1.2`).
   */
  distributionOf(at: { repoId: string; packagePath: string }): Provider | undefined {
    return this.distributions.get(`${at.repoId}\u0000${at.packagePath}`);
  }

  /** The npm package name a repo package publishes, when it publishes one. */
  packageNameOf(at: { repoId: string; packagePath: string }): string | undefined {
    return this.packageNames.get(`${at.repoId}\u0000${at.packagePath}`);
  }

  /** Repo packages that publish the npm package `name`. */
  packageProviders(name: string): readonly Provider[] {
    return this.packages.get(name) ?? [];
  }

  /**
   * The longest tracked npm package name that `specifier` imports from:
   * `@acme/ui/icons` → `@acme/ui`.
   */
  packageOf(specifier: string): string | undefined {
    const parts = specifier.split('/');
    for (let n = parts.length; n > 0; n -= 1) {
      const candidate = parts.slice(0, n).join('/');
      if (this.packages.has(candidate)) return candidate;
    }
    return undefined;
  }

  /** Every federation container name a tracked repo declares, sorted. */
  containerNames(): string[] {
    return [...this.containers.keys()].sort(compareText);
  }

  /** Repo packages whose federation config declares the container `name`. */
  containerProviders(name: string): readonly Provider[] {
    return [...(this.containers.get(name)?.values() ?? [])];
  }

  /**
   * The contract `name` reached through `exposedVia` in one repo package. With several
   * kinds under one name (a component that is also a function export), `kind` wins, then the
   * order of the contract kinds; without a `kind`, the order alone decides.
   */
  find(
    provider: Provider,
    exposedVia: string,
    name: string,
    kind: ContractKind | undefined,
  ): StoredExposedContract | undefined {
    const matches = this.byName.get(nameKey(provider, exposedVia, name)) ?? [];
    return matches.find((c) => c.kind === kind) ?? matches[0];
  }

  /** Whether the repo package exposes anything at all through `exposedVia`. */
  hasVia(provider: Provider, exposedVia: string): boolean {
    return this.vias.has(viaKey(provider, exposedVia));
  }

  private add(repoId: string, contract: StoredExposedContract): void {
    const at = { repoId, packagePath: contract.packagePath };
    this.addHttpRoute(at, contract);
    if (contract.kind === 'db-table' || contract.kind === 'db-column') {
      const key = `${contract.kind}\u0000${contract.name}`;
      this.dbContracts.set(key, [...(this.dbContracts.get(key) ?? []), { ...at, contract }]);
    }
    const via = contract.exposedVia;
    if (via === undefined) return;
    this.vias.add(viaKey(at, via));
    const key = nameKey(at, via, contract.name);
    this.byName.set(key, [...(this.byName.get(key) ?? []), contract]);

    if (contract.kind === 'package' && via.startsWith('npm:')) {
      const name = via.slice('npm:'.length);
      this.packages.set(name, [...(this.packages.get(name) ?? []), { ...at, contract }]);
      this.packageNames.set(`${repoId}\u0000${contract.packagePath}`, name);
    }
    if (contract.kind === 'browser-state' && via.startsWith('browser:')) {
      const list = this.browserState.get(contract.name) ?? [];
      if (!list.some((p) => p.repoId === repoId && p.packagePath === contract.packagePath))
        this.browserState.set(contract.name, [...list, { ...at, contract }]);
    }
    if (contract.kind === 'api-operation' && via === 'trpc') {
      const list = this.trpcProcedures.get(contract.name) ?? [];
      if (!list.some((p) => p.repoId === repoId && p.packagePath === contract.packagePath))
        this.trpcProcedures.set(contract.name, [...list, { ...at, contract }]);
    }
    if (contract.kind === 'type' && via === 'graphql') {
      const list = this.graphqlTypes.get(contract.name) ?? [];
      if (!list.some((p) => p.repoId === repoId && p.packagePath === contract.packagePath))
        this.graphqlTypes.set(contract.name, [...list, { ...at, contract }]);
    }
    if (contract.kind === 'event' && via.startsWith('event:')) {
      const list = this.events.get(contract.name) ?? [];
      if (!list.some((p) => p.repoId === repoId && p.packagePath === contract.packagePath))
        this.events.set(contract.name, [...list, { ...at, contract }]);
    }
    if (via.startsWith('python:')) {
      const module = via.slice('python:'.length);
      const list = this.pythonModules.get(module) ?? [];
      // One provider per repo package, however many names the module offers.
      if (!list.some((p) => p.repoId === repoId && p.packagePath === contract.packagePath))
        this.pythonModules.set(module, [...list, { ...at, contract }]);
    }
    // Python distributions are keyed by their whole `pypi:<name>`, so they never meet an npm name.
    if (contract.kind === 'package' && via.startsWith('pypi:')) {
      this.packages.set(via, [...(this.packages.get(via) ?? []), { ...at, contract }]);
      this.distributions.set(`${repoId}\u0000${contract.packagePath}`, { ...at, contract });
    }
    if (contract.kind === 'micro-frontend-app' && via.startsWith('single-spa:')) {
      const name = via.slice('single-spa:'.length);
      this.apps.set(name, [...(this.apps.get(name) ?? []), { ...at, contract }]);
    }
    const selector = contract.kind === 'component' ? stringSelector(contract.signature) : undefined;
    if (selector !== undefined)
      this.selectors.set(selector, [...(this.selectors.get(selector) ?? []), { ...at, contract }]);
    if (contract.kind === 'federation-module' && via.startsWith('module-federation:')) {
      const name = via.slice('module-federation:'.length);
      const byPackage = this.containers.get(name) ?? new Map<string, Provider>();
      const id = `${repoId}\u0000${contract.packagePath}`;
      // One provider per repo package; its first exposed module stands for the container.
      if (!byPackage.has(id)) byPackage.set(id, { ...at, contract });
      this.containers.set(name, byPackage);
    }
  }
}

function stringSelector(signature: unknown): string | undefined {
  if (typeof signature !== 'object' || signature === null || Array.isArray(signature))
    return undefined;
  const selector = (signature as Record<string, unknown>).selector;
  return typeof selector === 'string' && selector !== '' ? selector : undefined;
}

function viaKey(at: { repoId: string; packagePath: string }, via: string): string {
  return `${at.repoId}\u0000${at.packagePath}\u0000${via}`;
}

function nameKey(at: { repoId: string; packagePath: string }, via: string, name: string): string {
  return `${viaKey(at, via)}\u0000${name}`;
}

function byKindThenId(a: StoredExposedContract, b: StoredExposedContract): number {
  const order = (KIND_ORDER.get(a.kind) ?? 0) - (KIND_ORDER.get(b.kind) ?? 0);
  return order !== 0 ? order : compareText(a.contractId, b.contractId);
}

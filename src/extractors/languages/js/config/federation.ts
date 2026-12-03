import path from 'node:path';
import type { ImportResolver, ImportTarget } from '../parse/resolve.js';
import { asString, getPath, toJson, type StaticValue } from '../static/values.js';
import {
  isFederationCall,
  isRuntimeCall,
  type BundlerConfig,
  type ConfigMode,
} from './bundler-config.js';

/** A module a Module Federation container exposes, e.g. host's `./ui` → `src/ui/index.js`. */
export interface FederationExpose {
  /** The container's federation `name`, which consumers use as the remote name. */
  name: string;
  /** The exposed key, e.g. `./ui`; consumers import `<name>/ui`. */
  key: string;
  /** The exposed file as written, relative to the config file's directory. */
  target: string;
  /** Repo-relative config file the expose came from. */
  config: string;
}

/** A remote container this one loads, as configured. */
export interface FederationRemote {
  /** The name imports use, e.g. `cart` in `import('cart/Cart')`. */
  alias: string;
  /** The remote's own federation `name` (often the alias, but not always). */
  container: string;
  /** Entry URL per mode, when statically known. */
  entries: Partial<Record<ConfigMode, string>>;
  /** Why an entry is not known, per mode (e.g. an env var not set in the repo). */
  unknownEntries: Partial<Record<ConfigMode, string>>;
}

/** One federation container configured in one config file, merged across modes. */
export interface FederationContainer {
  config: string;
  line: number;
  name: string;
  /** The plugin call, e.g. `federation` from `@module-federation/vite`. */
  callee: string;
  importedFrom: string | undefined;
  modes: ConfigMode[];
  /** Exposed key → target as written. */
  exposes: Map<string, string>;
  remotes: Map<string, FederationRemote>;
  /** Shared dependency → its settings as JSON (`singleton`, `requiredVersion`, …). */
  shared: Map<string, unknown>;
}

/**
 * Every federation container in the repo's evaluated bundler configs. A container seen in
 * both modes is merged: exposes, remotes and shared are combined, entries kept per mode.
 */
export function federationContainers(configs: readonly BundlerConfig[]): FederationContainer[] {
  const found = new Map<string, FederationContainer>();
  for (const config of configs) {
    for (const call of federationCalls([config.value, ...config.pluginCalls])) {
      const runtime = isCallToRuntime(call);
      // `registerRemotes([...])` and `initFederation({ … })` take the remotes alone; the others
      // take `{ name, remotes, … }`.
      const options = runtime && REMOTES_ONLY.has(call.callee) ? remotesOnly(call) : call.args[0];
      const name =
        asString(getPath(options, 'name')) ?? (runtime ? `runtime:${config.file}` : undefined);
      if (name === undefined) continue;
      const key = `${config.file}\u0000${name}`;
      const container: FederationContainer = found.get(key) ?? {
        config: config.file,
        line: call.line,
        name,
        callee: call.callee,
        importedFrom: call.importedFrom,
        modes: [],
        exposes: new Map(),
        remotes: new Map(),
        shared: new Map(),
      };
      if (!container.modes.includes(config.mode)) container.modes.push(config.mode);
      readExposes(getPath(options, 'exposes'), container.exposes);
      readRemotes(getPath(options, 'remotes'), config.mode, container.remotes);
      readShared(getPath(options, 'shared'), container.shared);
      found.set(key, container);
    }
  }
  return [...found.values()].sort((a, b) => compare(a.config, b.config) || compare(a.name, b.name));
}

/** Every `exposes` entry, from either mode, without duplicates (used by the react extractor). */
export function federationExposes(configs: readonly BundlerConfig[]): FederationExpose[] {
  return federationContainers(configs)
    .flatMap((c) =>
      [...c.exposes].map(([key, target]) => ({ name: c.name, key, target, config: c.config })),
    )
    .sort((a, b) => compare(a.config, b.config) || compare(a.key, b.key));
}

/** The exposed file as a relative specifier, resolved against the config file by the resolver. */
export function exposeSpecifier(expose: Pick<FederationExpose, 'target'>): string {
  return expose.target.startsWith('.') ? expose.target : `./${expose.target}`;
}

/**
 * The file an expose points at. Paths are relative to the config file, except in Angular CLI
 * workspaces where `projects/mfe1/federation.config.js` writes `./projects/mfe1/src/…`, relative
 * to the workspace: when the config's own folder has no such file, the package root is tried.
 */
export function resolveExpose(
  resolver: ImportResolver,
  expose: Pick<FederationExpose, 'target' | 'config'>,
  packageDir: string,
): ImportTarget {
  const specifier = exposeSpecifier(expose);
  const own = resolver.resolve(specifier, expose.config);
  if (own.kind === 'file') return own;
  const fromRoot = resolver.resolve(specifier, path.posix.join(packageDir, 'federation.config'));
  return fromRoot.kind === 'file' ? fromRoot : own;
}

type CallValue = Extract<StaticValue, { type: 'call' }>;

function federationCalls(values: readonly StaticValue[]): CallValue[] {
  const found: CallValue[] = [];
  const visit = (v: StaticValue | undefined): void => {
    if (v === undefined) return;
    if (v.type === 'call') {
      const first = v.args[0]?.type;
      const takesOptions = first === 'object' || (isCallToRuntime(v) && first === 'array');
      if (isFederationCall(v.callee, v.importedFrom) && takesOptions && !found.includes(v))
        found.push(v);
      v.args.forEach(visit);
    } else if (v.type === 'array') v.items.forEach(visit);
    else if (v.type === 'object') for (const entry of v.entries.values()) visit(entry);
  };
  values.forEach(visit);
  return found;
}

// These runtime calls take the remotes alone, not `{ name, remotes }`.
const REMOTES_ONLY: ReadonlySet<string> = new Set(['registerRemotes', 'initFederation']);

/** A call into the Module Federation runtime, from application code (`init`, `registerRemotes`). */
function isCallToRuntime(call: CallValue): boolean {
  return isRuntimeCall(call.callee, call.importedFrom);
}

function remotesOnly(call: CallValue): StaticValue {
  return { type: 'object', entries: new Map([['remotes', call.args[0] as StaticValue]]) };
}

function readExposes(value: StaticValue | undefined, into: Map<string, string>): void {
  if (value?.type !== 'object') return;
  for (const [key, entry] of value.entries) {
    const target = asString(entry) ?? asString(getPath(entry, 'import'));
    if (target !== undefined) into.set(key, target);
  }
}

/**
 * `{ cart: { name: 'cart', entry: url } }` (Vite, Module Federation 2),
 * `{ app: 'app@url' }` and `{ app: { external: 'app@url' } }` (webpack), `{ remote: url }`.
 */
function readRemotes(
  value: StaticValue | undefined,
  mode: ConfigMode,
  into: Map<string, FederationRemote>,
): void {
  // The runtime takes a list: `[{ name: 'shop', entry: url, alias: 'store' }]`.
  const entries: [string, StaticValue][] =
    value?.type === 'array'
      ? value.items.flatMap((item): [string, StaticValue][] => {
          const alias = asString(getPath(item, 'alias')) ?? asString(getPath(item, 'name'));
          return alias === undefined ? [] : [[alias, item]];
        })
      : value?.type === 'object'
        ? [...value.entries]
        : [];
  for (const [alias, entry] of entries) {
    const remote = into.get(alias) ?? { alias, container: alias, entries: {}, unknownEntries: {} };
    const written = asString(entry) ?? asString(getPath(entry, 'external'));
    let url: StaticValue | undefined;
    if (written !== undefined) {
      const at = /^([\w$-]+)@(.+)$/.exec(written);
      if (at?.[1] !== undefined && at[2] !== undefined) {
        remote.container = at[1];
        url = { type: 'literal', value: at[2] };
      } else url = { type: 'literal', value: written };
    } else {
      remote.container = asString(getPath(entry, 'name')) ?? remote.container;
      // A whole entry the evaluator could not work out explains itself.
      url = entry.type === 'opaque' ? entry : getPath(entry, 'entry');
    }
    const known = asString(url);
    if (known !== undefined) remote.entries[mode] = known;
    else remote.unknownEntries[mode] = url?.type === 'opaque' ? url.reason : 'entry not set';
    into.set(alias, remote);
  }
}

/** `['react']` or `{ react: { singleton: true, requiredVersion: '^18.3.1' } }`. */
function readShared(value: StaticValue | undefined, into: Map<string, unknown>): void {
  if (value?.type === 'array') {
    for (const item of value.items) {
      const dep = asString(item);
      if (dep !== undefined && !into.has(dep)) into.set(dep, {});
    }
  } else if (value?.type === 'object') {
    for (const [dep, settings] of value.entries) {
      if (into.has(dep)) continue;
      const requiredVersion = asString(settings);
      into.set(dep, requiredVersion === undefined ? toJson(settings) : { requiredVersion });
    }
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

import semver from 'semver';
import type { ConsumedContract, ExposedContract } from '../../../../contracts/contract.js';
import { dialectForVersion, type DialectChoice } from '../../../../contracts/dialects.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import type { PackageProfile } from '../../../../contracts/profile.js';
import { defineExtractor, SDK_VERSION, type VersionSupport } from '../../../../contracts/sdk.js';
import {
  resolveExpose,
  federationContainers,
  type FederationContainer,
} from '../../config/federation.js';
import type { JsSession } from '../../session.js';
import { ExportAnalyzer } from '../modules/exports.js';
import { remoteImports } from './imports.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';

/**
 * Architecture, "Supported versions": webpack 5 and Module Federation 2 (`enhanced`, Rspack 1)
 * read as `webpack`; `@module-federation/vite`, `@originjs/vite-plugin-federation`, the Rsbuild
 * plugin, `nextjs-mf` and the Module Federation runtime (`init`, `registerRemotes`) as their
 * own dialects, and Native Federation (`withNativeFederation`, `federation.manifest.json`,
 * `initFederation`, `loadRemoteModule`) as `native-federation`.
 */
const SUPPORTS: readonly VersionSupport[] = [
  { framework: 'webpack', range: '>=5.0.0 <6.0.0', dialect: 'webpack' },
  { framework: '@module-federation/enhanced', range: '>=0.1.0 <3.0.0', dialect: 'webpack' },
  { framework: 'rspack', range: '>=1.0.0 <2.0.0', dialect: 'webpack' },
  { framework: '@module-federation/vite', range: '>=1.0.0 <2.0.0', dialect: 'vite-mf' },
  {
    framework: '@originjs/vite-plugin-federation',
    range: '>=1.0.0 <2.0.0',
    dialect: 'vite-originjs',
  },
  { framework: '@module-federation/rsbuild-plugin', range: '>=0.1.0 <3.0.0', dialect: 'rsbuild' },
  { framework: '@module-federation/nextjs-mf', range: '>=5.0.0 <9.0.0', dialect: 'nextjs-mf' },
  { framework: '@module-federation/runtime', range: '>=0.1.0 <3.0.0', dialect: 'mf-runtime' },
  {
    framework: '@angular-architects/native-federation',
    range: '>=16.0.0 <23.0.0',
    dialect: 'native-federation',
  },
  {
    framework: '@softarc/native-federation',
    range: '>=1.0.0 <5.0.0',
    dialect: 'native-federation',
  },
];

/**
 * `module-federation`: the modules and shared settings a container exposes, the remotes it
 * declares (with each mode's entry URL), and every import of a remote module.
 */
export const moduleFederation = defineExtractor<JsSession>({
  name: 'module-federation',
  version: '1.2.0',
  sdkVersion: SDK_VERSION,
  supports: SUPPORTS,
  detect: (pkg) => pkg.federation !== undefined,
  async extract(input, { session, signal }) {
    const problems: ScanProblem[] = [];
    const fromVersion = versionChoice(input.package);
    if (fromVersion?.note !== undefined)
      problems.push({ path: input.package.path, message: fromVersion.note });
    const inPackage = (file: string) =>
      input.package.path === '.' || file.startsWith(`${input.package.path}/`);
    const containers = federationContainers(session.configs).filter((c) => inPackage(c.config));
    const analyzer = new ExportAnalyzer(session);

    const exposes: ExposedContract[] = [];
    const consumes: ConsumedContract[] = [];
    for (const container of containers) {
      if (signal.aborted) break;
      const dialect = dialectOf(container, fromVersion, problems);
      exposes.push(
        ...(await exposedModules(
          container,
          dialect,
          session,
          analyzer,
          problems,
          input.package.path,
        )),
      );
      exposes.push(...sharedSettings(container, dialect));
      consumes.push(...declaredRemotes(container, dialect));
    }
    const dialects = new Map(containers.map((c) => [c, dialectOf(c, fromVersion, []).dialect]));
    consumes.push(
      ...(await remoteImports(
        input,
        session,
        containers,
        signal,
        (c) => dialects.get(c) ?? 'webpack',
      )),
    );
    return { exposes, consumes, problems };
  },
});

interface Dialect {
  dialect: string;
  confidence: 'high' | 'possible';
}

async function exposedModules(
  container: FederationContainer,
  dialect: Dialect,
  session: JsSession,
  analyzer: ExportAnalyzer,
  problems: ScanProblem[],
  packageDir: string,
): Promise<ExposedContract[]> {
  const out: ExposedContract[] = [];
  for (const [key, target] of [...container.exposes].sort(([a], [b]) => compare(a, b))) {
    const resolved = resolveExpose(
      session.resolver,
      { target, config: container.config },
      packageDir,
    );
    const file = resolved.kind === 'file' ? resolved.file : undefined;
    if (file === undefined) {
      problems.push({
        path: container.config,
        message: `Exposed module ${key} (${target}) could not be resolved`,
      });
    }
    const exports = file === undefined ? [] : [...(await analyzer.exportsOf(file)).keys()].sort();
    out.push({
      kind: 'federation-module',
      name: key,
      location: { path: container.config, line: container.line },
      signature: {
        container: container.name,
        exports,
        ...(file === undefined ? {} : { file }),
        modes: [...container.modes].sort(),
      },
      exposedVia: `module-federation:${container.name}`,
      confidence: file === undefined ? 'possible' : dialect.confidence,
      dialect: dialect.dialect,
    });
  }
  return out;
}

/** Shared dependency settings; hosts and remotes must agree on these at run time. */
function sharedSettings(container: FederationContainer, dialect: Dialect): ExposedContract[] {
  return [...container.shared]
    .sort(([a], [b]) => compare(a, b))
    .map(([dep, settings]) => ({
      kind: 'config-key' as const,
      name: `shared:${dep}`,
      location: { path: container.config, line: container.line },
      signature: { container: container.name, settings: settings as never },
      exposedVia: `module-federation:${container.name}`,
      confidence: JSON.stringify(settings).includes('"$opaque"')
        ? ('possible' as const)
        : dialect.confidence,
      dialect: dialect.dialect,
    }));
}

/** Each remote container this one loads, with its entry URL per mode. */
function declaredRemotes(container: FederationContainer, dialect: Dialect): ConsumedContract[] {
  return [...container.remotes.values()]
    .sort((a, b) => compare(a.alias, b.alias))
    .map((remote) => {
      const unknown = Object.keys(remote.unknownEntries).length > 0;
      return {
        kind: 'federation-module' as const,
        reference: { specifier: remote.container, name: '*' },
        usages: [
          {
            location: { path: container.config, line: container.line },
            details: {
              alias: remote.alias,
              entries: remote.entries,
              ...(unknown ? { unknownEntries: remote.unknownEntries } : {}),
            } satisfies UsageDetails,
          },
        ],
        confidence: unknown ? ('possible' as const) : dialect.confidence,
        evidence: 'config',
        dialect: dialect.dialect,
      };
    });
}

/** The plugin decides the dialect; the declared version only sets confidence and notes. */
function dialectOf(
  container: FederationContainer,
  fromVersion: DialectChoice | undefined,
  problems: ScanProblem[],
): Dialect {
  const from = container.importedFrom ?? '';
  let dialect: string | undefined;
  if (from.startsWith('@originjs/vite-plugin-federation')) dialect = 'vite-originjs';
  else if (from.startsWith('@module-federation/vite')) dialect = 'vite-mf';
  else if (from.startsWith('@module-federation/rsbuild-plugin')) dialect = 'rsbuild';
  else if (/^@(angular-architects|softarc)\/native-federation/.test(from))
    dialect = 'native-federation';
  else if (
    /NextFederationPlugin$/.test(container.callee) ||
    from.startsWith('@module-federation/nextjs-mf')
  )
    dialect = 'nextjs-mf';
  else if (/^@module-federation\/(runtime|enhanced\/runtime)$/.test(from)) dialect = 'mf-runtime';
  else if (/ModuleFederationPlugin$/.test(container.callee)) dialect = 'webpack';
  if (dialect === undefined) {
    problems.push({
      path: container.config,
      message: `Federation plugin ${container.callee} is not a known federation plugin; read with the webpack dialect`,
    });
    return { dialect: 'webpack', confidence: 'possible' };
  }
  const confident =
    fromVersion === undefined ||
    (fromVersion.dialect === dialect && fromVersion.confidence === 'high') ||
    // A runtime call says the dialect itself, whatever bundler plugin the package also declares.
    dialect === 'mf-runtime';
  return { dialect, confidence: confident ? 'high' : 'possible' };
}

/** `pkg.federation` is `label@version`, e.g. `@module-federation/vite@1.23.3` or `webpack@^5.97.1`. */
function versionChoice(pkg: PackageProfile): DialectChoice | undefined {
  const label = pkg.federation;
  if (label === undefined) return undefined;
  const at = label.lastIndexOf('@');
  if (at <= 0) return undefined;
  const framework = label.slice(0, at);
  const declared = label.slice(at + 1);
  let version: string | undefined;
  try {
    version = semver.valid(declared) ?? semver.minVersion(declared)?.version;
  } catch {
    // A tag or reference such as `latest`: the version is unknown, and the plugin decides.
    version = undefined;
  }
  return dialectForVersion(SUPPORTS, framework, version);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

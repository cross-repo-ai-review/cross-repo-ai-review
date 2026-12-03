import type { ConsumedContract, ExposedContract } from '../../../../contracts/contract.js';
import {
  dialectForFile,
  dialectForVersion,
  frameworkVersion,
  type DialectChoice,
} from '../../../../contracts/dialects.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import type { PackageProfile } from '../../../../contracts/profile.js';
import {
  defineExtractor,
  SDK_VERSION,
  type ExtractInput,
  type VersionSupport,
} from '../../../../contracts/sdk.js';
import { isJsFile } from '../../parse/parse.js';
import { isPackageName } from '../../parse/resolve.js';
import type { JsSession } from '../../session.js';
import { collectImports } from '../modules/imports.js';
import { ExportAnalyzer } from '../modules/exports.js';
import { packageEntries } from '../modules/entries.js';
import { analyseReactExport } from './components.js';
import { react19Syntax, reactUses, type ReactUse } from './consumers.js';
import { contractName, publicModules } from './public-modules.js';

/**
 * Architecture, "Supported versions": React 15+, hooks from 16.8, ref as a prop from 19.
 * The last range ends at the newest tested major, so React 20 is reported as untested.
 */
const SUPPORTS: readonly VersionSupport[] = [
  { framework: 'react', range: '>=15.0.0 <16.8.0', dialect: 'classic' },
  { framework: 'react', range: '>=16.8.0 <19.0.0', dialect: 'hooks' },
  { framework: 'react', range: '>=19.0.0 <20.0.0', dialect: 'react19' },
];
const MAX_USAGES = 500;
const MAX_SNIPPET = 200;

/**
 * `react`: components and hooks other repos can use (props, refs, hook return shapes) and
 * every use of another repo's components and hooks (props passed, fields read). The dialect
 * is chosen per file from its syntax, with the package's React version as the hint.
 */
export const react = defineExtractor<JsSession>({
  name: 'react',
  version: '1.2.0',
  sdkVersion: SDK_VERSION,
  supports: SUPPORTS,
  detect: (pkg) =>
    pkg.frameworks.some((f) => /^(react|preact|react-native)@/.test(f) || f === 'react'),
  async extract(input, { session, signal }) {
    const problems: ScanProblem[] = [];
    const fromVersion = versionChoice(input.package);
    if (fromVersion?.note !== undefined)
      problems.push({ path: input.package.path, message: fromVersion.note });

    const analyzer = new ExportAnalyzer(session);
    const exposes: ExposedContract[] = [];
    for (const module of await publicModules(input.package.path, session)) {
      if (signal.aborted) break;
      for (const [exportName, e] of await analyzer.exportsOf(module.file)) {
        const parsed = await session.sources.get(e.file);
        const found =
          parsed === undefined
            ? undefined
            : analyseReactExport(parsed.sourceFile, e.line, exportName);
        if (parsed === undefined || found === undefined) continue;
        const choice = dialectForFile(
          found.form === 'function'
            ? react19Syntax(parsed.sourceFile)
              ? 'react19'
              : undefined
            : 'classic',
          fromVersion,
          'hooks',
        );
        const signature = { ...found.signature };
        // A destructured `ref` is an ordinary prop only from React 19 on; before that React strips it.
        if (found.destructuresRef && choice.dialect === 'react19') signature.acceptsRef = true;
        exposes.push({
          kind: found.kind === 'hook' ? 'function' : 'component',
          name: contractName(module, exportName),
          location: { path: e.file, line: found.line },
          signature,
          exposedVia: module.exposedVia,
          confidence: module.exact && choice.confidence === 'high' ? 'high' : 'possible',
          dialect: choice.dialect,
        });
      }
    }
    const consumes = await consumedContracts(input, session, fromVersion, signal);
    return { exposes: dedupeExposes(exposes), consumes, problems };
  },
});

function versionChoice(pkg: PackageProfile): DialectChoice | undefined {
  const version = frameworkVersion(pkg, 'react');
  if (version !== undefined) return dialectForVersion(SUPPORTS, 'react', version);
  // Preact 10 and React Native follow the hooks-era component model.
  if (pkg.frameworks.some((f) => f.startsWith('preact@') || f.startsWith('react-native@'))) {
    return {
      dialect: 'hooks',
      confidence: 'possible',
      note: 'react version not declared; read as hooks',
    };
  }
  return undefined;
}

async function consumedContracts(
  input: ExtractInput,
  session: JsSession,
  fromVersion: DialectChoice | undefined,
  signal: AbortSignal,
): Promise<ConsumedContract[]> {
  const { name: ownName } = await packageEntries(input.package.path, session);
  const grouped = new Map<
    string,
    { use: ReactUse; dialect: string; usages: ConsumedContract['usages'] }
  >();
  for (const file of [...input.files].filter(isJsFile).sort()) {
    if (signal.aborted) break;
    const parsed = await session.sources.get(file);
    if (parsed === undefined) continue;
    const sf = parsed.sourceFile;
    const lines = sf.text.split(/\r?\n/);
    const external = (specifier: string) => {
      const target = session.resolver.resolve(specifier, file);
      return target.kind === 'package' && isPackageName(target.name) && target.name !== ownName;
    };
    const dialect = dialectForFile(
      react19Syntax(sf) ? 'react19' : undefined,
      fromVersion,
      'hooks',
    ).dialect;
    const bindings = collectImports(sf).bindings.filter((b) => external(b.specifier));
    for (const use of reactUses(sf, bindings, external)) {
      const key = `${use.specifier}\u0000${use.name}\u0000${use.kind}`;
      const group = grouped.get(key) ?? { use, dialect, usages: [] };
      const snippet = (lines[use.line - 1] ?? '').trim().slice(0, MAX_SNIPPET);
      group.usages.push({
        location: { path: file, line: use.line },
        ...(snippet === '' ? {} : { snippet }),
        details: use.details,
      });
      grouped.set(key, group);
    }
  }
  return [...grouped.values()]
    .sort((a, b) => compare(a.use.specifier, b.use.specifier) || compare(a.use.name, b.use.name))
    .map(({ use, dialect, usages }) => ({
      kind: use.kind,
      reference: { specifier: use.specifier, name: use.name },
      usages: usages.slice(0, MAX_USAGES),
      confidence: 'high' as const,
      evidence: use.evidence,
      dialect,
    }));
}

/** The same component can be reachable through several public modules; keep one per name. */
function dedupeExposes(exposes: ExposedContract[]): ExposedContract[] {
  const seen = new Set<string>();
  return exposes.filter((e) => {
    const key = `${e.kind}\u0000${e.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

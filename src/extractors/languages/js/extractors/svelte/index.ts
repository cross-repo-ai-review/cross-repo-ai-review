import type ts from 'typescript';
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
import { isPackageName } from '../../parse/resolve.js';
import { isSvelteFile, type ParsedSvelteFile } from '../../parse/svelte.js';
import type { JsSession } from '../../session.js';
import { packageEntries } from '../modules/entries.js';
import { ExportAnalyzer } from '../modules/exports.js';
import { collectImports } from '../modules/imports.js';
import { symbolsOf } from '../modules/symbols.js';
import { contractName, publicModules } from '../react/public-modules.js';
import { analyseSvelte, type SvelteComponent } from './component.js';
import { componentUses, type SvelteUse } from './consumers.js';

/**
 * Architecture, "Supported versions": Svelte 3 and 4 (`export let`, `<slot>`, `on:`) and
 * Svelte 5 (runes, snippets). The last range ends at the newest tested major, so Svelte 6 is
 * reported as untested.
 */
const SUPPORTS: readonly VersionSupport[] = [
  { framework: 'svelte', range: '>=3.0.0 <5.0.0', dialect: 'legacy' },
  { framework: 'svelte', range: '>=5.0.0 <6.0.0', dialect: 'runes' },
];
const MAX_USAGES = 500;
const MAX_SNIPPET = 200;

/**
 * `svelte`: components other repos can use (props, events, slots, exported members) and
 * every use of another repo's components (props, bindings, listeners, slots filled). Svelte
 * 5 files and Svelte 3 or 4 files are both read by the Svelte 5 parser; the dialect is chosen
 * per file from its syntax, with the declared version as the hint.
 */
export const svelte = defineExtractor<JsSession>({
  name: 'svelte',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: SUPPORTS,
  detect: (pkg) => pkg.frameworks.some((f) => /^svelte(@|$)/.test(f)),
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
        if (!isSvelteFile(e.file)) continue;
        const parsed = await session.sources.getSvelte(e.file);
        if (parsed === undefined) continue;
        const component = await analyse(parsed, e.file, session);
        const choice = dialectOf(component, fromVersion);
        exposes.push({
          kind: 'component',
          name: contractName(module, exportName),
          location: { path: e.file, line: component.line },
          signature: component.signature,
          exposedVia: module.exposedVia,
          confidence: module.exact && choice.confidence === 'high' ? 'high' : 'possible',
          dialect: choice.dialect,
        });
      }
    }
    const consumes = await consumedContracts(input, session, fromVersion, signal);
    const owned = new Set(input.files);
    problems.push(
      ...session.sources.problems.filter((p) => isSvelteFile(p.path) && owned.has(p.path)),
    );
    return { exposes: dedupeExposes(exposes), consumes, problems };
  },
});

function versionChoice(pkg: PackageProfile): DialectChoice | undefined {
  const version = frameworkVersion(pkg, 'svelte');
  return version === undefined ? undefined : dialectForVersion(SUPPORTS, 'svelte', version);
}

/** Syntax wins over the version hint: runes and snippets are Svelte 5, `export let` and `<slot>` are older. */
function dialectOf(
  component: Pick<SvelteComponent, 'runes' | 'legacy'>,
  hint: DialectChoice | undefined,
): DialectChoice {
  const syntax = component.runes ? 'runes' : component.legacy ? 'legacy' : undefined;
  return dialectForFile(syntax, hint, 'runes');
}

async function analyse(
  parsed: ParsedSvelteFile,
  file: string,
  session: JsSession,
): Promise<SvelteComponent> {
  const scripts = [parsed.instance, parsed.module].filter((s) => s !== undefined);
  return analyseSvelte(parsed, await symbolsOf(scripts, file, session));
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
    { use: SvelteUse; dialect: string; usages: ConsumedContract['usages'] }
  >();
  for (const file of [...input.files].filter(isSvelteFile).sort()) {
    if (signal.aborted) break;
    const parsed = await session.sources.getSvelte(file);
    if (parsed === undefined) continue;
    const external = (specifier: string) => {
      const target = session.resolver.resolve(specifier, file);
      return target.kind === 'package' && isPackageName(target.name) && target.name !== ownName;
    };
    const scripts: ts.SourceFile[] = [parsed.instance, parsed.module].filter(
      (s) => s !== undefined,
    );
    const bindings = scripts.flatMap((sf) =>
      collectImports(sf).bindings.filter((b) => external(b.specifier)),
    );
    const own = analyseSvelte(parsed);
    const lines = parsed.text.split(/\r?\n/);
    for (const use of componentUses(parsed, bindings)) {
      const dialect = dialectOf(
        { runes: own.runes || use.style === 'runes', legacy: own.legacy || use.style === 'legacy' },
        fromVersion,
      ).dialect;
      const key = `${use.specifier}\u0000${use.name}`;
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
      kind: 'component' as const,
      reference: { specifier: use.specifier, name: use.name },
      usages: usages.slice(0, MAX_USAGES),
      confidence: 'high' as const,
      evidence: 'template-usage',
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

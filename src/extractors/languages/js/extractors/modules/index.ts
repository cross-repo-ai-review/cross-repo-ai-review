import type ts from 'typescript';
import type {
  ConsumedContract,
  ContractKind,
  ExposedContract,
} from '../../../../contracts/contract.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import { defineExtractor, SDK_VERSION, type ExtractInput } from '../../../../contracts/sdk.js';
import { isJsFile } from '../../parse/parse.js';
import { isPackageName } from '../../parse/resolve.js';
import { isSvelteFile } from '../../parse/svelte.js';
import { isVueFile } from '../../parse/vue.js';
import type { JsSession } from '../../session.js';
import { packageEntries } from './entries.js';
import { dialectOf } from './declarations.js';
import { ExportAnalyzer } from './exports.js';
import { collectImports } from './imports.js';
import { findUsages } from './usages.js';

// More usages than this add nothing to a review and bloat the brain.
const MAX_USAGES = 500;
const MAX_SNIPPET = 200;
// When a name is used several ways, the most specific use decides its kind.
const KIND_PRIORITY: readonly ContractKind[] = ['component', 'class', 'function', 'type', 'value'];

/**
 * `js-modules`: a package's public exports (through its entry points, following re-exports)
 * and everything it imports from other packages or federation remotes, with every usage.
 * See docs/architecture/stack-detection-and-extractors.md, "Contract extractors" (code-level, JavaScript and TypeScript).
 */
export const jsModules = defineExtractor<JsSession>({
  name: 'js-modules',
  version: '1.4.0',
  sdkVersion: SDK_VERSION,
  // Chosen per file from its syntax, not from a version (architecture: Supported versions).
  supports: [
    { framework: 'esm', range: '*', dialect: 'esm' },
    { framework: 'commonjs', range: '*', dialect: 'commonjs' },
  ],
  detect: (pkg) => pkg.languages.includes('javascript') || pkg.languages.includes('typescript'),
  async extract(input, { session, signal }) {
    const analyzer = new ExportAnalyzer(session);
    const { name: ownName, entries } = await packageEntries(input.package.path, session);
    const exposes: ExposedContract[] = [];
    if (ownName !== undefined) {
      for (const entry of entries) {
        for (const [exportName, e] of await analyzer.exportsOf(entry.file)) {
          // A single-file component's contract is read by the `vue` or `svelte` extractor.
          if (isVueFile(e.file) || isSvelteFile(e.file)) continue;
          const certain =
            entry.exact && e.fromPackage === undefined && e.signature.unresolved === undefined;
          exposes.push({
            kind: e.kind,
            name: entry.subpath === '.' ? exportName : `${entry.subpath}#${exportName}`,
            location: { path: e.file, line: e.line },
            signature: e.signature,
            exposedVia: `package:${ownName}${entry.subpath === '.' ? '' : entry.subpath.slice(1)}`,
            confidence: certain ? 'high' : 'possible',
            dialect: e.dialect,
          });
        }
      }
    }
    const consumes = await consumedContracts(input, session, ownName, signal);
    const files = new Set(input.files);
    const problems = dedupe([
      ...session.sources.problems.filter((p) => files.has(p.path)),
      ...analyzer.problems,
    ]);
    return { exposes, consumes, problems };
  },
});

interface Accumulated {
  kind: ContractKind;
  evidence: string;
  confidence: 'high' | 'possible';
  dialect: string;
  /** Per place, whether it is only the import statement (no reference on that line). */
  lines: Map<string, { file: string; line: number; statement: boolean }>;
}

async function consumedContracts(
  input: ExtractInput,
  session: JsSession,
  ownName: string | undefined,
  signal: AbortSignal,
): Promise<ConsumedContract[]> {
  const found = new Map<string, Accumulated & { specifier: string; name: string }>();
  const texts = new Map<string, string[]>();
  const add = (
    file: string,
    specifier: string,
    name: string,
    use: {
      kind: ContractKind;
      evidence: string;
      confidence: 'high' | 'possible';
      dialect: string;
      line: number;
      /** The import statement itself, not a reference to the name. */
      statement?: boolean;
    },
  ) => {
    const key = `${specifier}\u0000${name}`;
    const entry: Accumulated & { specifier: string; name: string } = found.get(key) ?? {
      specifier,
      name,
      kind: use.kind,
      evidence: use.evidence,
      confidence: use.confidence,
      dialect: use.dialect,
      lines: new Map(),
    };
    if (KIND_PRIORITY.indexOf(use.kind) < KIND_PRIORITY.indexOf(entry.kind)) entry.kind = use.kind;
    if (use.confidence === 'high') entry.confidence = 'high';
    const at = `${file}:${use.line}`;
    // A line that also references the name is a use, not only the import.
    const statement = use.statement === true && entry.lines.get(at)?.statement !== false;
    entry.lines.set(at, { file, line: use.line, statement });
    found.set(key, entry);
  };

  const readable = [...input.files]
    .filter((f) => isJsFile(f) || isVueFile(f) || isSvelteFile(f))
    .sort();
  for (const file of readable) {
    if (signal.aborted) break;
    const source = await scriptsOf(file, session);
    if (source === undefined) continue;
    texts.set(file, source.text.split(/\r?\n/));
    for (const sf of source.scripts) readScript(file, sf);
  }

  function readScript(file: string, sf: ts.SourceFile): void {
    const dialect = dialectOf(sf);
    const external = (specifier: string) => {
      const target = session.resolver.resolve(specifier, file);
      return target.kind === 'package' && isPackageName(target.name) && target.name !== ownName;
    };
    const { bindings, direct } = collectImports(sf);
    const externalBindings = bindings.filter((b) => external(b.specifier));
    for (const b of externalBindings) {
      const name = b.namespace ? '*' : b.name;
      add(file, b.specifier, name, {
        kind: b.typeOnly ? 'type' : 'value',
        evidence: b.evidence,
        confidence: 'high',
        dialect,
        line: b.line,
        statement: true,
      });
    }
    for (const u of findUsages(sf, externalBindings)) {
      add(file, u.binding.specifier, u.name, {
        kind: u.kind,
        evidence: u.binding.evidence,
        confidence: 'high',
        dialect,
        line: u.line,
      });
    }
    for (const d of direct.filter((r) => external(r.specifier))) {
      const confidence = d.evidence === 'dynamic-import' && d.name === '*' ? 'possible' : 'high';
      add(file, d.specifier, d.name, {
        kind: 'value',
        evidence: d.evidence,
        confidence,
        dialect,
        line: d.line,
      });
    }
  }

  // A namespace import whose members are all known needs no separate `*` contract.
  for (const [key, entry] of found) {
    if (entry.name !== '*' || entry.evidence === 're-export') continue;
    const hasMembers = [...found.values()].some(
      (e) => e.specifier === entry.specifier && e.name !== '*',
    );
    if (hasMembers && entry.lines.size <= 1) found.delete(key);
  }

  return [...found.values()]
    .sort((a, b) => compare(a.specifier, b.specifier) || compare(a.name, b.name))
    .map((e) => ({
      kind: e.kind,
      reference: { specifier: e.specifier, name: e.name },
      usages: [...e.lines.values()]
        .sort((a, b) => compare(a.file, b.file) || a.line - b.line)
        .slice(0, MAX_USAGES)
        .map((l) => {
          const snippet = (texts.get(l.file)?.[l.line - 1] ?? '').trim().slice(0, MAX_SNIPPET);
          return {
            location: { path: l.file, line: l.line },
            ...(snippet === '' ? {} : { snippet }),
            ...(l.statement ? { details: { importStatement: true } } : {}),
          };
        }),
      confidence: e.confidence,
      evidence: e.evidence,
      dialect: e.dialect,
    }));
}

/**
 * The code of a file: the file itself for JS and TS, the script blocks for a Vue or Svelte
 * component (their line numbers are the file's), with the whole text for snippets.
 */
async function scriptsOf(
  file: string,
  session: JsSession,
): Promise<{ scripts: ts.SourceFile[]; text: string } | undefined> {
  if (isVueFile(file)) {
    const parsed = await session.sources.getVue(file);
    if (parsed === undefined) return undefined;
    return {
      scripts: [parsed.setup, parsed.script].filter((s) => s !== undefined),
      text: parsed.text,
    };
  }
  if (isSvelteFile(file)) {
    const parsed = await session.sources.getSvelte(file);
    if (parsed === undefined) return undefined;
    return {
      scripts: [parsed.instance, parsed.module].filter((s) => s !== undefined),
      text: parsed.text,
    };
  }
  const parsed = await session.sources.get(file);
  return parsed === undefined
    ? undefined
    : { scripts: [parsed.sourceFile], text: parsed.sourceFile.text };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function dedupe(problems: ScanProblem[]): ScanProblem[] {
  const seen = new Set<string>();
  return problems
    .filter((p) => {
      const key = `${p.path}\u0000${p.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => compare(a.path, b.path) || compare(a.message, b.message));
}

import ts from 'typescript';
import { SELECTOR_PREFIX } from '../../../../contracts/selector.js';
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
import type { JsSession } from '../../session.js';
import { packageEntries } from '../modules/entries.js';
import { ExportAnalyzer } from '../modules/exports.js';
import { declarationAt } from '../react/components.js';
import { contractName, publicModules } from '../react/public-modules.js';
import { analyseElement, definedTags, registeredTags, type Flavor } from './component.js';
import { elementsIn, elementUses, type ElementUse } from './consumers.js';

/**
 * Architecture, "Supported versions": custom elements, Lit 2 and 3, Stencil 2 and later. Plain
 * custom elements have no framework version, so they get the dialect from syntax alone. The
 * last ranges end at the newest tested major, so Lit 4 or Stencil 5 is reported as untested.
 */
const SUPPORTS: readonly VersionSupport[] = [
  { framework: 'custom-elements', range: '>=0.0.0', dialect: 'custom-elements' },
  { framework: 'lit', range: '>=2.0.0 <4.0.0', dialect: 'lit' },
  { framework: 'stencil', range: '>=2.0.0 <5.0.0', dialect: 'stencil' },
];
const MAX_USAGES = 500;
const MAX_SNIPPET = 200;

/**
 * `web-components`: custom elements other repos can use (properties, events, slots, methods,
 * tag name) written with Lit, Stencil or plain `customElements.define`, and the uses of other
 * packages' elements in `html` templates and JSX.
 */
export const webComponents = defineExtractor<JsSession>({
  name: 'web-components',
  version: '1.1.0',
  sdkVersion: SDK_VERSION,
  supports: SUPPORTS,
  detect: (pkg) => pkg.frameworks.some((f) => /^(?:lit|stencil)(@|$)/.test(f)),
  async extract(input, { session, signal }) {
    const problems: ScanProblem[] = [];
    const fromVersion = versionChoice(input.package);
    if (fromVersion?.note !== undefined)
      problems.push({ path: input.package.path, message: fromVersion.note });

    const analyzer = new ExportAnalyzer(session);
    const exposes: ExposedContract[] = [];
    // Registration can sit in another file than the class (`button.ts` defines what `button.component.ts` declares).
    const registered = new Map<string, string>();
    for (const file of [...input.files].filter(isJsFile).sort()) {
      const parsed = await session.sources.get(file);
      if (parsed !== undefined)
        for (const [k, v] of definedTags(parsed.sourceFile)) registered.set(k, v);
    }
    for (const module of await publicModules(input.package.path, session)) {
      if (signal.aborted) break;
      for (const [exportName, e] of await analyzer.exportsOf(module.file)) {
        if (!isJsFile(e.file)) continue;
        const parsed = await session.sources.get(e.file);
        const declared =
          parsed === undefined ? undefined : declarationAt(parsed.sourceFile, e.line);
        const node = declared?.node;
        if (parsed === undefined || node === undefined) continue;
        if (!isClass(node)) continue;
        const element = analyseElement(node, parsed.sourceFile, registered);
        if (element === undefined) continue;
        const choice = dialectOf(element.flavor, fromVersion);
        exposes.push({
          kind: 'component',
          name: contractName(module, exportName),
          location: { path: e.file, line: element.line },
          signature: element.signature,
          exposedVia: module.exposedVia,
          confidence: module.exact && choice.confidence === 'high' ? 'high' : 'possible',
          dialect: choice.dialect,
        });
      }
    }
    // Stencil registers every `@Component` of the project, whether or not an entry exports it.
    if (input.package.frameworks.some((f) => /^stencil(@|$)/.test(f)))
      exposes.push(...(await stencilComponents(input, session, fromVersion, signal, registered)));
    const consumes = await consumedContracts(input, session, fromVersion, signal);
    return { exposes: dedupeExposes(exposes), consumes, problems };
  },
});

function isClass(node: ts.Node): node is ts.ClassLikeDeclaration {
  return ts.isClassDeclaration(node) || ts.isClassExpression(node);
}

function versionChoice(pkg: PackageProfile): DialectChoice | undefined {
  const lit = frameworkVersion(pkg, 'lit');
  if (lit !== undefined) return dialectForVersion(SUPPORTS, 'lit', lit);
  const stencil = frameworkVersion(pkg, 'stencil');
  return stencil === undefined ? undefined : dialectForVersion(SUPPORTS, 'stencil', stencil);
}

/** Syntax wins over the version hint: `@Prop()` is Stencil, `@property()` and `LitElement` are Lit, a bare `HTMLElement` is a plain custom element. */
function dialectOf(flavor: Flavor, hint: DialectChoice | undefined): DialectChoice {
  return dialectForFile(flavor, hint, 'custom-elements');
}

async function stencilComponents(
  input: ExtractInput,
  session: JsSession,
  fromVersion: DialectChoice | undefined,
  signal: AbortSignal,
  registered: ReadonlyMap<string, string>,
): Promise<ExposedContract[]> {
  const { name } = await packageEntries(input.package.path, session);
  const out: ExposedContract[] = [];
  for (const file of [...input.files].filter(isJsFile).sort()) {
    if (signal.aborted) break;
    const parsed = await session.sources.get(file);
    if (parsed === undefined) continue;
    for (const statement of parsed.sourceFile.statements) {
      if (!ts.isClassDeclaration(statement) || statement.name === undefined) continue;
      const element = analyseElement(statement, parsed.sourceFile, registered);
      if (element?.flavor !== 'stencil') continue;
      out.push({
        kind: 'component',
        name: statement.name.text,
        location: { path: file, line: element.line },
        signature: element.signature,
        exposedVia: name === undefined ? `stencil:${element.tag}` : `package:${name}`,
        confidence: 'possible',
        dialect: dialectOf(element.flavor, fromVersion).dialect,
      });
    }
  }
  return out;
}

async function consumedContracts(
  input: ExtractInput,
  session: JsSession,
  fromVersion: DialectChoice | undefined,
  signal: AbortSignal,
): Promise<ConsumedContract[]> {
  const files = [...input.files].filter(isJsFile).sort();
  const local = new Set<string>();
  for (const file of files) {
    const parsed = await session.sources.get(file);
    if (parsed !== undefined) for (const tag of registeredTags(parsed.sourceFile)) local.add(tag);
  }
  const grouped = new Map<
    string,
    { use: ElementUse; dialect: string; usages: ConsumedContract['usages'] }
  >();
  for (const file of files) {
    if (signal.aborted) break;
    const parsed = await session.sources.get(file);
    if (parsed === undefined) continue;
    const sf = parsed.sourceFile;
    const lines = sf.text.split(/\r?\n/);
    const dialect = dialectForFile(undefined, fromVersion, 'custom-elements').dialect;
    for (const use of elementUses(elementsIn(sf), local)) {
      const group = grouped.get(use.tag) ?? { use, dialect, usages: [] };
      const snippet = (lines[use.line - 1] ?? '').trim().slice(0, MAX_SNIPPET);
      group.usages.push({
        location: { path: file, line: use.line },
        ...(snippet === '' ? {} : { snippet }),
        details: use.details,
      });
      grouped.set(use.tag, group);
    }
  }
  return [...grouped.values()]
    .sort((a, b) => compare(a.use.tag, b.use.tag))
    .map(({ use, dialect, usages }) => ({
      kind: 'component' as const,
      // Which element the tag is lives in the provider's repo; the linker finds it by selector.
      reference: { specifier: `${SELECTOR_PREFIX}${use.tag}`, name: '*' },
      usages: usages.slice(0, MAX_USAGES),
      confidence: 'high' as const,
      evidence: 'template-usage',
      dialect,
    }));
}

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

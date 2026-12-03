import path from 'node:path';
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
import { parseAngularTemplate, type AngularElement } from '../../parse/angular.js';
import { isJsFile } from '../../parse/parse.js';
import { syntaxProblem } from '../../parse/sources.js';
import type { JsSession } from '../../session.js';
import { ExportAnalyzer } from '../modules/exports.js';
import { declarationAt } from '../react/components.js';
import { contractName, publicModules } from '../react/public-modules.js';
import {
  analyseAngular,
  componentDecorator,
  declaredTags,
  type AngularComponent,
} from './component.js';
import { templateUses, type AngularUse } from './consumers.js';

/**
 * Architecture, "Supported versions": Angular 2 and later with decorators, 14+ standalone
 * components, 17.1+ signal `input()`, `output()` and `model()`. The last range ends at the
 * newest tested major, so Angular 23 is reported as untested.
 */
const SUPPORTS: readonly VersionSupport[] = [
  { framework: 'angular', range: '>=2.0.0 <14.0.0', dialect: 'decorators' },
  { framework: 'angular', range: '>=14.0.0 <17.1.0', dialect: 'standalone' },
  { framework: 'angular', range: '>=17.1.0 <23.0.0', dialect: 'signals' },
];
const MAX_USAGES = 500;
const MAX_SNIPPET = 200;
const MAX_TEMPLATE_BYTES = 1024 * 1024;

/** A component's template, parsed, with where it sits so line numbers can be mapped back. */
interface LoadedTemplate {
  nodes: AngularElement[];
  /** The file the template text is in: the component file, or the `.html` file. */
  path: string;
  /** Lines to add to a template line to get a line of `path`. */
  lineOffset: number;
  lines: string[];
}

/**
 * `angular`: components other repos can use (inputs, outputs, content projection slots,
 * selector) and the uses of other packages' standalone components in templates. Templates are
 * read with `@angular/compiler`, inline or from `templateUrl`.
 */
export const angular = defineExtractor<JsSession>({
  name: 'angular',
  version: '1.1.0',
  sdkVersion: SDK_VERSION,
  supports: SUPPORTS,
  detect: (pkg) => pkg.frameworks.some((f) => /^angular(@|$)/.test(f)),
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
        if (!isJsFile(e.file)) continue;
        const parsed = await session.sources.get(e.file);
        const declared =
          parsed === undefined ? undefined : declarationAt(parsed.sourceFile, e.line);
        if (parsed === undefined || declared === undefined) continue;
        const node = declared.node;
        if (!ts.isClassDeclaration(node) && !ts.isClassExpression(node)) continue;
        const options = componentDecorator(node);
        if (options === undefined) continue;
        const sf = parsed.sourceFile;
        // The template is read first: its `<ng-content>` tags are the component's slots.
        const probe = analyseAngular(node, options, sf, []);
        const template = await loadTemplate(probe, e.file, session, problems);
        const component = analyseAngular(node, options, sf, template?.nodes ?? []);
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
    const consumes = await consumedContracts(input, session, fromVersion, signal, problems);
    return { exposes: dedupeExposes(exposes), consumes, problems };
  },
});

function versionChoice(pkg: PackageProfile): DialectChoice | undefined {
  const version = frameworkVersion(pkg, 'angular');
  return version === undefined ? undefined : dialectForVersion(SUPPORTS, 'angular', version);
}

/** Syntax wins over the version hint: signal APIs are 17.1+, `standalone: true` is 14+. */
function dialectOf(
  component: Pick<AngularComponent, 'signals' | 'standalone'>,
  hint: DialectChoice | undefined,
): DialectChoice {
  const syntax = component.signals ? 'signals' : component.standalone ? 'standalone' : undefined;
  return dialectForFile(syntax, hint, 'standalone');
}

async function loadTemplate(
  component: Pick<AngularComponent, 'template'>,
  file: string,
  session: JsSession,
  problems: ScanProblem[],
): Promise<LoadedTemplate | undefined> {
  const source = component.template;
  if (source === undefined) return undefined;
  let text: string;
  let at: string;
  let lineOffset: number;
  if ('inline' in source) {
    text = source.inline;
    at = file;
    lineOffset = source.line - 1;
  } else {
    at = path.posix.normalize(path.posix.join(path.posix.dirname(file), source.url));
    const read = session.sources.files.has(at)
      ? await session.reader.text(at, MAX_TEMPLATE_BYTES)
      : undefined;
    if (read === undefined) {
      problems.push({ path: file, message: `Template ${source.url} could not be read` });
      return undefined;
    }
    text = read;
    lineOffset = 0;
  }
  const parsed = parseAngularTemplate(text, at);
  const syntax = syntaxProblem(at, parsed.syntaxIssues, lineOffset);
  if (syntax !== undefined) problems.push(syntax);
  return { nodes: parsed.nodes, path: at, lineOffset, lines: text.split(/\r?\n/) };
}

async function consumedContracts(
  input: ExtractInput,
  session: JsSession,
  fromVersion: DialectChoice | undefined,
  signal: AbortSignal,
  problems: ScanProblem[],
): Promise<ConsumedContract[]> {
  const files = [...input.files].filter(isJsFile).sort();
  const local = new Set<string>();
  for (const file of files) {
    const parsed = await session.sources.get(file);
    if (parsed !== undefined) for (const tag of declaredTags(parsed.sourceFile)) local.add(tag);
  }
  const grouped = new Map<
    string,
    { use: AngularUse; dialect: string; usages: ConsumedContract['usages'] }
  >();
  for (const file of files) {
    if (signal.aborted) break;
    const parsed = await session.sources.get(file);
    if (parsed === undefined) continue;
    const sf = parsed.sourceFile;
    for (const statement of sf.statements) {
      if (!ts.isClassDeclaration(statement)) continue;
      const options = componentDecorator(statement);
      if (options === undefined) continue;
      const component = analyseAngular(statement, options, sf, []);
      const template = await loadTemplate(component, file, session, problems);
      if (template === undefined) continue;
      const dialect = dialectOf(component, fromVersion).dialect;
      for (const use of templateUses(template.nodes, local)) {
        const group = grouped.get(use.tag) ?? { use, dialect, usages: [] };
        const snippet = (template.lines[use.line - 1] ?? '').trim().slice(0, MAX_SNIPPET);
        group.usages.push({
          location: { path: template.path, line: use.line + template.lineOffset },
          ...(snippet === '' ? {} : { snippet }),
          details: use.details,
        });
        grouped.set(use.tag, group);
      }
    }
  }
  return [...grouped.values()]
    .sort((a, b) => compare(a.use.tag, b.use.tag))
    .map(({ use, dialect, usages }) => ({
      kind: 'component' as const,
      // Which component the tag is lives in the provider's repo; the linker finds it by selector.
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

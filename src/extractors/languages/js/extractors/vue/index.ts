import ts from 'typescript';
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
import { isVueFile, type ParsedVueFile } from '../../parse/vue.js';
import type { JsSession } from '../../session.js';
import { collectImports, type ImportBinding } from '../modules/imports.js';
import { ExportAnalyzer } from '../modules/exports.js';
import { packageEntries } from '../modules/entries.js';
import { analyseReactExport, declarationAt } from '../react/components.js';
import { contractName, publicModules } from '../react/public-modules.js';
import { analyseOptionsComponent, analyseSfc, type VueComponent } from './component.js';
import { symbolsOf } from '../modules/symbols.js';
import {
  composableUses,
  globalRegistrations,
  templateIsVue2,
  templateUses,
  type VueUse,
} from './consumers.js';

/**
 * Architecture, "Supported versions": Vue 2.6 (Options API), 2.7 (adds `<script setup>`) and
 * Vue 3; Nuxt 2 runs on Vue 2, Nuxt 3 and 4 on Vue 3. Each range ends at the newest tested
 * major, so Vue 4 or Nuxt 5 is reported as untested.
 */
const SUPPORTS: readonly VersionSupport[] = [
  { framework: 'vue', range: '>=2.6.0 <2.7.0', dialect: 'vue2' },
  { framework: 'vue', range: '>=2.7.0 <3.0.0', dialect: 'vue2-7' },
  { framework: 'vue', range: '>=3.0.0 <4.0.0', dialect: 'vue3' },
  { framework: 'nuxt', range: '>=2.0.0 <3.0.0', dialect: 'vue2' },
  { framework: 'nuxt', range: '>=3.0.0 <5.0.0', dialect: 'vue3' },
];
const MAX_USAGES = 500;
const MAX_SNIPPET = 200;

/**
 * `vue`: components and composables other repos can use (props, events, slots, exposed
 * members, composable return shapes) and every use of another repo's components (props,
 * `v-model`, listeners, slots, template refs) and composables. Single-file components are
 * split with the Vue 3 parser; Vue 2 syntax it rejects is reported per file, never a crash.
 */
export const vue = defineExtractor<JsSession>({
  name: 'vue',
  version: '1.2.0',
  sdkVersion: SDK_VERSION,
  supports: SUPPORTS,
  detect: (pkg) => pkg.frameworks.some((f) => /^vue(@|$)/.test(f)),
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
        const found = await componentOf(e.file, e.line, exportName, session);
        if (found === undefined) continue;
        const choice = dialectOf(found.component, found.setup, fromVersion);
        exposes.push({
          kind: found.kind,
          name: contractName(module, exportName),
          location: { path: e.file, line: found.component.line },
          signature: found.component.signature,
          exposedVia: module.exposedVia,
          confidence: module.exact && choice.confidence === 'high' ? 'high' : 'possible',
          dialect: choice.dialect,
        });
      }
    }
    const consumes = await consumedContracts(input, session, fromVersion, signal);
    const owned = new Set(input.files);
    problems.push(
      ...session.sources.problems.filter((p) => isVueFile(p.path) && owned.has(p.path)),
    );
    return { exposes: dedupeExposes(exposes), consumes, problems };
  },
});

function versionChoice(pkg: PackageProfile): DialectChoice | undefined {
  const vueVersion = frameworkVersion(pkg, 'vue');
  if (vueVersion !== undefined) return dialectForVersion(SUPPORTS, 'vue', vueVersion);
  const nuxtVersion = frameworkVersion(pkg, 'nuxt');
  return nuxtVersion === undefined ? undefined : dialectForVersion(SUPPORTS, 'nuxt', nuxtVersion);
}

/** Syntax wins over the version hint: `defineModel` is Vue 3.4+, `Vue.extend` and `filters` are Vue 2. */
function dialectOf(
  component: VueComponent,
  usesScriptSetup: boolean,
  hint: DialectChoice | undefined,
): DialectChoice {
  if (component.vue3Only) return dialectForFile('vue3', hint, 'vue3');
  if (component.vue2Only) return vue2Choice(usesScriptSetup, hint);
  // `<script setup>` came to Vue 2 in 2.7.
  if (usesScriptSetup && hint?.dialect === 'vue2') return vue2Choice(true, hint);
  return dialectForFile(undefined, hint, 'vue3');
}

function vue2Choice(usesScriptSetup: boolean, hint: DialectChoice | undefined): DialectChoice {
  if (hint?.dialect.startsWith('vue2') === true && !(usesScriptSetup && hint.dialect === 'vue2'))
    return hint;
  return { dialect: usesScriptSetup ? 'vue2-7' : 'vue2', confidence: 'high' };
}

interface Found {
  kind: 'component' | 'function';
  component: VueComponent;
  /** The component uses `<script setup>`. */
  setup: boolean;
}

async function componentOf(
  file: string,
  line: number,
  exportName: string,
  session: JsSession,
): Promise<Found | undefined> {
  if (isVueFile(file)) {
    const parsed = await session.sources.getVue(file);
    if (parsed === undefined) return undefined;
    return sfcFound(parsed, file, session);
  }
  const parsed = await session.sources.get(file);
  if (parsed === undefined) return undefined;
  const sf = parsed.sourceFile;
  const declared = declarationAt(sf, line);
  if (declared === undefined) return undefined;
  const options = analyseOptionsComponent(sf, declared.node, await symbolsOf([sf], file, session));
  if (options !== undefined) return { kind: 'component', component: options, setup: false };
  const wrapped = await wrappedComponent(declared.node, file, sf, session);
  if (wrapped !== undefined) return wrapped;
  // A composable returns refs and functions, the same shape as a React hook's result.
  const hook = analyseReactExport(sf, line, exportName);
  if (hook?.kind !== 'hook') return undefined;
  return {
    kind: 'function',
    component: { signature: hook.signature, line: hook.line, vue3Only: false, vue2Only: false },
    setup: false,
  };
}

/**
 * `export const ElButton = withInstall(Button)` and `Object.assign(Button, { install })`: a call
 * that hands back the component it is given, whatever the wrapper is called.
 */
async function wrappedComponent(
  node: ts.Node,
  file: string,
  sf: ts.SourceFile,
  session: JsSession,
): Promise<Found | undefined> {
  if (!ts.isCallExpression(node)) return undefined;
  const [first] = node.arguments;
  if (first === undefined || !ts.isIdentifier(first)) return undefined;
  const binding = collectImports(sf).bindings.find((b) => b.local === first.text && !b.namespace);
  if (binding === undefined) return undefined;
  const target = session.resolver.resolve(binding.specifier, file);
  if (target.kind !== 'file' || !isVueFile(target.file)) return undefined;
  const parsed = await session.sources.getVue(target.file);
  return parsed === undefined ? undefined : sfcFound(parsed, target.file, session);
}

async function sfcFound(parsed: ParsedVueFile, file: string, session: JsSession): Promise<Found> {
  const scripts = [parsed.setup, parsed.script].filter((s) => s !== undefined);
  const lookup = await symbolsOf(scripts, file, session);
  return {
    kind: 'component',
    component: analyseSfc(parsed, lookup),
    setup: parsed.setup !== undefined,
  };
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
    { use: VueUse; dialect: string; usages: ConsumedContract['usages'] }
  >();
  const add = (use: VueUse, file: string, dialect: string, lines: string[]): void => {
    const key = `${use.specifier}\u0000${use.name}\u0000${use.kind}`;
    const group = grouped.get(key) ?? { use, dialect, usages: [] };
    const snippet = (lines[use.line - 1] ?? '').trim().slice(0, MAX_SNIPPET);
    group.usages.push({
      location: { path: file, line: use.line },
      ...(snippet === '' ? {} : { snippet }),
      details: use.details,
    });
    grouped.set(key, group);
  };
  const files = [...input.files].filter((f) => isVueFile(f) || isJsFile(f)).sort();
  const externalIn = (file: string) => (specifier: string) => {
    const target = session.resolver.resolve(specifier, file);
    return target.kind === 'package' && isPackageName(target.name) && target.name !== ownName;
  };
  // `app.component('x', X)` in one file lets every template of the package use `<x>` (the first
  // registration in file order wins, so the result does not depend on anything else).
  const globals = new Map<string, ImportBinding>();
  for (const file of files) {
    if (signal.aborted) break;
    const external = externalIn(file);
    const parsedVue = isVueFile(file) ? await session.sources.getVue(file) : undefined;
    const parsedJs = isVueFile(file) ? undefined : await session.sources.get(file);
    const scripts =
      parsedVue === undefined
        ? parsedJs === undefined
          ? []
          : [parsedJs.sourceFile]
        : [parsedVue.setup, parsedVue.script].filter((s) => s !== undefined);
    for (const sf of scripts) {
      const bindings = collectImports(sf).bindings.filter((b) => external(b.specifier));
      for (const [tag, binding] of globalRegistrations(sf, bindings))
        if (!globals.has(tag)) globals.set(tag, binding);
    }
  }
  for (const file of files) {
    if (signal.aborted) break;
    const external = externalIn(file);
    if (isVueFile(file)) {
      const parsed = await session.sources.getVue(file);
      if (parsed === undefined) continue;
      const scripts = [parsed.setup, parsed.script].filter((s) => s !== undefined);
      const bindings = scripts.flatMap((sf) =>
        collectImports(sf).bindings.filter((b) => external(b.specifier)),
      );
      const lines = parsed.text.split(/\r?\n/);
      const vue2 = templateIsVue2(parsed.template);
      const component = scripts.some((sf) => /\bVue\.extend\s*\(/.test(sf.text));
      const dialect = dialectForFile(
        vue2 || component ? vue2Choice(parsed.setup !== undefined, fromVersion).dialect : undefined,
        fromVersion,
        'vue3',
      ).dialect;
      for (const sf of scripts) {
        for (const use of composableUses(sf, bindings)) add(use, file, dialect, lines);
      }
      for (const use of templateUses(
        parsed,
        bindings,
        external,
        dialect.startsWith('vue2'),
        globals,
      ))
        add(use, file, dialect, lines);
    } else {
      const parsed = await session.sources.get(file);
      if (parsed === undefined) continue;
      const sf = parsed.sourceFile;
      const bindings = collectImports(sf).bindings.filter((b) => external(b.specifier));
      const dialect = dialectForFile(undefined, fromVersion, 'vue3').dialect;
      const lines = sf.text.split(/\r?\n/);
      for (const use of composableUses(sf, bindings)) add(use, file, dialect, lines);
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

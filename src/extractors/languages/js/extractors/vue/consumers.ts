import ts from 'typescript';
import type { ParsedVueFile, TemplateAttr, TemplateElement } from '../../parse/vue.js';
import { collectImports, thenMembers, type ImportBinding } from '../modules/imports.js';
import { findUsages } from '../modules/usages.js';
import { dynamicImportIn, hookDetails, isThenCall } from '../react/consumers.js';
import { camelize } from './component.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';

/** The template only parses under Vue 2 rules: `slot-scope`, `slot=`, `.sync`, `.native`. */
export function templateIsVue2(template: readonly TemplateElement[]): boolean {
  return template.some(
    (e) =>
      e.attrs.some(
        (a) =>
          (a.name === 'attr' && (a.arg === 'slot-scope' || a.arg === 'slot')) ||
          a.modifiers.includes('sync') ||
          a.modifiers.includes('native'),
      ) || templateIsVue2(e.children),
  );
}

/** One use of another repo's component or composable, with what it passes or reads. */
export interface VueUse {
  specifier: string;
  name: string;
  kind: 'component' | 'function';
  evidence: 'template-usage' | 'composable-call';
  line: number;
  details: UsageDetails;
}

const ASYNC_COMPONENT = /^defineAsyncComponent$/;
// Tags the template compiler or runtime handles itself; they never name another repo's component.
const BUILT_IN = new Set([
  'Template',
  'Slot',
  'Component',
  'Transition',
  'TransitionGroup',
  'KeepAlive',
  'Teleport',
  'Suspense',
]);
// Attributes that never reach a component as props.
const NOT_PROPS = new Set(['key', 'ref', 'is', 'slot', 'slot-scope', 'class', 'style']);

/**
 * Composable calls (`const { items } = useCart()`) in one script block: the fields read from
 * the result, as for React hooks.
 */
export function composableUses(sf: ts.SourceFile, bindings: readonly ImportBinding[]): VueUse[] {
  const uses: VueUse[] = [];
  for (const usage of findUsages(sf, bindings)) {
    if (usage.kind !== 'function' || !/^use[A-Z0-9]/.test(usage.name)) continue;
    const call = usage.node.parent;
    if (!ts.isCallExpression(call)) continue;
    uses.push({
      specifier: usage.binding.specifier,
      name: usage.name,
      kind: 'function',
      evidence: 'composable-call',
      line: usage.line,
      details: hookDetails(call, sf),
    });
  }
  return uses;
}

/**
 * App-level registrations, `app.component('multiselect', Multiselect)` (Vue 3) and
 * `Vue.component('multiselect', Multiselect)` (Vue 2): the PascalCase name a tag is looked up
 * by, and the import it stands for. Any template of the package may then use the tag without
 * importing the component, which is why the registration is read on its own.
 */
export function globalRegistrations(
  sf: ts.SourceFile,
  bindings: readonly ImportBinding[],
): Map<string, ImportBinding> {
  const byLocal = new Map(
    bindings.filter((b) => !b.namespace && !b.typeOnly).map((b) => [b.local, b]),
  );
  const found = new Map<string, ImportBinding>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'component'
    ) {
      const [name, component] = n.arguments;
      if (
        name !== undefined &&
        ts.isStringLiteralLike(name) &&
        component !== undefined &&
        ts.isIdentifier(component)
      ) {
        const binding = byLocal.get(component.text);
        if (binding !== undefined) found.set(pascal(name.text), binding);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/**
 * Template uses of imported components. A tag finds its component by PascalCase or kebab-case
 * name among the script's imports (`<script setup>` binds them automatically), the Options API
 * `components: { … }` registrations, `defineAsyncComponent(() => import('remote/x'))` and, last,
 * the components the app registers globally (`globals`); a component the file brings in itself
 * is never replaced by a global one of the same name.
 */
export function templateUses(
  parsed: ParsedVueFile,
  bindings: readonly ImportBinding[],
  external: (specifier: string) => boolean,
  vue2: boolean,
  globals: ReadonlyMap<string, ImportBinding> = new Map(),
): VueUse[] {
  const scripts = [parsed.setup, parsed.script].filter((s): s is ts.SourceFile => s !== undefined);
  const byTag = new Map<string, ImportBinding>();
  // A component the file brings in itself, from this package or another, hides a global one.
  const own = new Set<string>();
  for (const sf of scripts) {
    for (const b of collectImports(sf).bindings) own.add(pascal(b.local));
    for (const registered of registrations(sf).keys()) own.add(pascal(registered));
  }
  for (const [tag, binding] of globals) if (!own.has(tag)) byTag.set(tag, binding);
  const byLocal = new Map<string, ImportBinding>();
  for (const binding of [...bindings, ...scripts.flatMap((sf) => asyncBindings(sf, external))]) {
    byLocal.set(binding.local, binding);
    byTag.set(pascal(binding.local), binding);
  }
  for (const sf of scripts) {
    for (const [registered, local] of registrations(sf)) {
      const binding = byLocal.get(local);
      if (binding !== undefined) byTag.set(pascal(registered), binding);
    }
  }
  if (byTag.size === 0) return [];
  const uses: VueUse[] = [];
  const visit = (element: TemplateElement): void => {
    const target = lookup(element.tag, byTag, byLocal);
    if (target !== undefined && !BUILT_IN.has(pascal(element.tag))) {
      uses.push({
        specifier: target.binding.specifier,
        name: target.name,
        kind: 'component',
        evidence: 'template-usage',
        line: element.line,
        details: elementDetails(element, scripts, vue2),
      });
    }
    for (const child of element.children) visit(child);
  };
  for (const root of parsed.template) visit(root);
  return uses;
}

function lookup(
  tag: string,
  byTag: ReadonlyMap<string, ImportBinding>,
  byLocal: ReadonlyMap<string, ImportBinding>,
): { binding: ImportBinding; name: string } | undefined {
  // `<ui.Button>` reads `Button` from a namespace import `ui`.
  const dot = tag.indexOf('.');
  if (dot > 0) {
    const binding = byLocal.get(tag.slice(0, dot));
    return binding?.namespace === true ? { binding, name: tag.slice(dot + 1) } : undefined;
  }
  const binding = byTag.get(pascal(tag));
  if (binding === undefined || binding.typeOnly) return undefined;
  return { binding, name: binding.namespace ? '*' : binding.name };
}

function elementDetails(
  element: TemplateElement,
  scripts: readonly ts.SourceFile[],
  vue2: boolean,
): UsageDetails {
  const props = new Set<string>();
  const events = new Set<string>();
  let spreadsProps = false;
  let spreadsEvents = false;
  let refName: string | undefined;
  for (const attr of element.attrs) {
    const arg = attr.arg;
    if (attr.name === 'attr') {
      if (arg === 'ref') refName = attr.value;
      else if (arg !== undefined && !NOT_PROPS.has(arg)) props.add(camelize(arg));
    } else if (attr.name === 'bind') {
      if (arg === undefined) {
        spreadsProps = true;
        // In Vue 3 a listener is an attribute (`onSelect`), so an object spread may carry any
        // of them; in Vue 2 listeners travel apart (`$listeners`, `v-on`).
        if (!vue2) spreadsEvents = true;
      } else if (attr.dynamicArg) spreadsProps = true;
      else if (!NOT_PROPS.has(arg)) {
        props.add(camelize(arg));
        // Vue 2's `:title.sync="x"` listens to `update:title`.
        if (attr.modifiers.includes('sync')) addEvent(events, `update:${camelize(arg)}`);
      }
    } else if (attr.name === 'model') {
      const prop = attr.arg !== undefined ? camelize(attr.arg) : vue2 ? 'value' : 'modelValue';
      props.add(prop);
      addEvent(events, attr.arg !== undefined || !vue2 ? `update:${prop}` : 'input');
    } else if (attr.name === 'on') {
      // `@click.native` listens to the DOM element, not to the component.
      if (attr.modifiers.includes('native')) continue;
      if (arg === undefined || attr.dynamicArg) spreadsEvents = true;
      else addEvent(events, arg);
    }
  }
  const slots = slotsOf(element);
  const details: UsageDetails = {
    props: [...props].sort(),
    events: [...events].sort(),
    slots: [...slots.names].sort(),
  };
  if (spreadsProps) details.spreadsProps = true;
  if (spreadsEvents) details.spreadsEvents = true;
  if (slots.dynamic) details.dynamicSlots = true;
  if (Object.keys(slots.props).length > 0) details.slotProps = slots.props;
  if (refName !== undefined) details.exposedUsed = refMembers(scripts, refName);
  return details;
}

/** `@save-item` also listens to `saveItem`: both spellings reach the same emit. */
function addEvent(events: Set<string>, name: string): void {
  events.add(name);
  events.add(camelize(name));
}

interface FilledSlots {
  names: Set<string>;
  dynamic: boolean;
  props: { [slot: string]: string[] };
}

/** Slots a use fills: `<template #x>`, Vue 2's `slot="x"`, `v-slot` on the tag, and plain content. */
function slotsOf(element: TemplateElement): FilledSlots {
  const filled: FilledSlots = { names: new Set(), dynamic: false, props: {} };
  const fill = (attr: TemplateAttr | undefined, fallback: string, source?: string): void => {
    if (attr?.dynamicArg === true) {
      filled.dynamic = true;
      return;
    }
    const name = attr?.arg ?? fallback;
    filled.names.add(name);
    const read = slotScopeNames(source ?? attr?.value);
    if (read.length > 0)
      filled.props[name] = [...new Set([...(filled.props[name] ?? []), ...read])].sort();
  };
  const own = element.attrs.find((a) => a.name === 'slot');
  if (own !== undefined) fill(own, 'default');
  let content = element.hasText;
  for (const child of element.children) {
    const slotDirective = child.attrs.find((a) => a.name === 'slot');
    const oldSlot = child.attrs.find((a) => a.name === 'attr' && a.arg === 'slot');
    const scope = child.attrs.find((a) => a.name === 'attr' && a.arg === 'slot-scope');
    if (child.tag === 'template' && slotDirective !== undefined) fill(slotDirective, 'default');
    else if (child.tag === 'template' && oldSlot?.value !== undefined)
      fill({ ...oldSlot, name: 'slot', arg: oldSlot.value }, 'default', scope?.value);
    else if (oldSlot?.value !== undefined)
      fill({ ...oldSlot, name: 'slot', arg: oldSlot.value }, 'default', scope?.value);
    else content = true;
  }
  if (content && own === undefined) filled.names.add('default');
  return filled;
}

/** `{ item, index: i, ...rest }` → `item`, `index`. A single name (`props`) reads unknown fields. */
function slotScopeNames(source: string | undefined): string[] {
  if (source === undefined || source.trim() === '') return [];
  const sf = ts.createSourceFile('slot.ts', `(${source}) => 0`, ts.ScriptTarget.Latest, false);
  const statement = sf.statements[0];
  if (statement === undefined || !ts.isExpressionStatement(statement)) return [];
  const arrow = ts.isParenthesizedExpression(statement.expression)
    ? statement.expression.expression
    : statement.expression;
  if (!ts.isArrowFunction(arrow)) return [];
  const pattern = arrow.parameters[0]?.name;
  if (pattern === undefined || !ts.isObjectBindingPattern(pattern)) return [];
  return pattern.elements
    .filter((e) => e.dotDotDotToken === undefined)
    .map((e) => (e.propertyName ?? e.name).getText(sf));
}

/**
 * Members called or read through a template ref: `const dialog = ref(); dialog.value.open()`,
 * `useTemplateRef('dialog')`, or `this.$refs.dialog.open()`.
 */
function refMembers(scripts: readonly ts.SourceFile[], ref: string): string[] {
  const members = new Set<string>();
  for (const sf of scripts) {
    const variables = new Set([ref]);
    const collect = (n: ts.Node): void => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer !== undefined &&
        ts.isCallExpression(n.initializer) &&
        n.initializer.expression.getText(sf) === 'useTemplateRef'
      ) {
        const [first] = n.initializer.arguments;
        if (first !== undefined && ts.isStringLiteralLike(first) && first.text === ref)
          variables.add(n.name.text);
      }
      ts.forEachChild(n, collect);
    };
    collect(sf);
    const paths = new Set<string>([
      `this.$refs.${ref}`,
      `$refs.${ref}`,
      `this.$refs['${ref}']`,
      `this.$refs["${ref}"]`,
      ...[...variables].map((v) => `${v}.value`),
    ]);
    const visit = (n: ts.Node): void => {
      if (ts.isPropertyAccessExpression(n) && !n.name.text.startsWith('$')) {
        if (paths.has(n.expression.getText(sf).replace(/\?/g, ''))) members.add(n.name.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return [...members].sort();
}

/** Options API `components: { Card, 'my-btn': Btn }` → registered name → local name. */
function registrations(sf: ts.SourceFile): Map<string, string> {
  const found = new Map<string, string>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAssignment(n) &&
      (ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name)) &&
      n.name.text === 'components' &&
      ts.isObjectLiteralExpression(n.initializer)
    ) {
      for (const p of n.initializer.properties) {
        if (ts.isShorthandPropertyAssignment(p)) found.set(p.name.text, p.name.text);
        else if (
          ts.isPropertyAssignment(p) &&
          (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) &&
          ts.isIdentifier(p.initializer)
        )
          found.set(p.name.text, p.initializer.text);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** `const Panel = defineAsyncComponent(() => import('remote/Panel'))`. */
function asyncBindings(
  sf: ts.SourceFile,
  external: (specifier: string) => boolean,
): ImportBinding[] {
  const bindings: ImportBinding[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
      const call = n.initializer;
      if (ts.isCallExpression(call) && ASYNC_COMPONENT.test(call.expression.getText(sf))) {
        const found = dynamicImportIn(call.arguments[0]);
        if (found !== undefined && external(found.specifier)) {
          const members = thenMembers(found.call).filter((m) => m !== '*');
          bindings.push({
            local: n.name.text,
            specifier: found.specifier,
            name: isThenCall(found.call) ? (members[0] ?? 'default') : 'default',
            namespace: false,
            typeOnly: false,
            evidence: 'dynamic-import',
            line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            declaredAt: n.name.getStart(sf),
          });
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return bindings;
}

/** `my-btn`, `myBtn` and `MyBtn` are one component. */
function pascal(name: string): string {
  const camel = camelize(name);
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}

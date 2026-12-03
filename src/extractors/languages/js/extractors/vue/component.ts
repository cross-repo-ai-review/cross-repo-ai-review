import ts from 'typescript';
import type { ParsedVueFile, TemplateElement } from '../../parse/vue.js';
import { componentSignature } from '../modules/component-signature.js';
import type { Signature } from '../modules/signatures.js';
import { membersOf, merge, text, unwrap, type Prop } from '../react/props.js';
import { NO_SYMBOLS, type Symbols } from '../modules/symbols.js';
import { MAX_FOLLOW, typeGroups as groupsOf } from '../modules/type-groups.js';

/** What other repos can rely on in one Vue component, plus where it is declared. */
export interface VueComponent {
  signature: Signature;
  line: number;
  /** The component uses `<script setup>` macros only Vue 3.3+ or 2.7 know (`defineModel` is 3.4+). */
  vue3Only: boolean;
  vue2Only: boolean;
}

interface Emit {
  name: string;
  payload?: string;
}
interface SlotInfo {
  props: Map<string, string | undefined>;
}

class Collected {
  constructor(readonly symbols: Symbols) {}
  props = new Map<string, Prop>();
  emits = new Map<string, Emit>();
  slots = new Map<string, SlotInfo>();
  exposed = new Set<string>();
  acceptsMoreProps = false;
  line: number | undefined;
  vue3Only = false;
  vue2Only = false;

  seenAt(sf: ts.SourceFile, node: ts.Node): void {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    this.line = this.line === undefined ? line : Math.min(this.line, line);
  }

  emit(name: string, payload?: string): void {
    const current = this.emits.get(name);
    const kept = payload ?? current?.payload;
    this.emits.set(name, { name, ...(kept === undefined ? {} : { payload: kept }) });
  }

  slot(name: string): SlotInfo {
    let slot = this.slots.get(name);
    if (slot === undefined) {
      slot = { props: new Map() };
      this.slots.set(name, slot);
    }
    return slot;
  }
}

const VUE2_EXTEND = /\bVue\.extend\s*\(/;
const OPTIONS_WRAPPER = /^(?:defineComponent|Vue\.extend|defineNuxtComponent)$/;
const MACROS = new Set([
  'defineProps',
  'withDefaults',
  'defineEmits',
  'defineModel',
  'defineSlots',
  'defineExpose',
]);

/** A single-file component: `<script setup>` macros, the Options API, `$emit` calls and `<slot>` tags. */
export function analyseSfc(parsed: ParsedVueFile, symbols: Symbols = NO_SYMBOLS): VueComponent {
  const c = new Collected(symbols);
  if (parsed.setup !== undefined) readScriptSetup(parsed.setup, c);
  if (parsed.script !== undefined) {
    c.vue2Only ||= VUE2_EXTEND.test(parsed.script.text);
    const options = componentOptions(parsed.script);
    if (options !== undefined) readOptions(options, parsed.script, c);
    readEmitCalls(parsed.script, c);
  }
  if (parsed.setup !== undefined) readEmitCalls(parsed.setup, c);
  readTemplate(parsed.template, c);
  return finish(c);
}

/** `defineComponent({ props, emits, … })` exported from a script module. */
export function analyseOptionsComponent(
  sf: ts.SourceFile,
  node: ts.Node,
  symbols: Symbols = NO_SYMBOLS,
): VueComponent | undefined {
  if (!ts.isCallExpression(node) || !OPTIONS_WRAPPER.test(node.expression.getText(sf)))
    return undefined;
  const options = node.arguments[0];
  if (options === undefined) return undefined;
  const object = optionsObject(unwrap(options), sf);
  if (object === undefined) return undefined;
  const c = new Collected(symbols);
  c.seenAt(sf, node);
  c.vue2Only ||= VUE2_EXTEND.test(sf.text);
  readOptions(object, sf, c);
  readEmitCalls(sf, c);
  return finish(c);
}

function finish(c: Collected): VueComponent {
  return {
    signature: componentSignature(c),
    line: c.line ?? 1,
    vue3Only: c.vue3Only,
    vue2Only: c.vue2Only,
  };
}

// --- <script setup> ---------------------------------------------------------------------------

function readScriptSetup(sf: ts.SourceFile, c: Collected): void {
  const handled = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !handled.has(node)) {
      const name = node.expression.text;
      if (MACROS.has(name)) {
        c.seenAt(sf, node);
        macro(name, node, sf, c, handled);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function macro(
  name: string,
  call: ts.CallExpression,
  sf: ts.SourceFile,
  c: Collected,
  handled: Set<ts.Node>,
): void {
  switch (name) {
    case 'defineProps':
      definedProps(call, sf, c);
      return;
    case 'withDefaults': {
      const inner = call.arguments[0];
      if (inner !== undefined && ts.isCallExpression(inner)) {
        handled.add(inner);
        definedProps(inner, sf, c);
      }
      const defaults = call.arguments[1] === undefined ? undefined : unwrap(call.arguments[1]);
      if (defaults !== undefined && ts.isObjectLiteralExpression(defaults)) {
        for (const property of defaults.properties) {
          const key = propertyName(property, sf);
          if (key === undefined) continue;
          merge(c.props, {
            name: key,
            ...(ts.isPropertyAssignment(property)
              ? { default: text(property.initializer, sf) ?? '' }
              : {}),
          });
          // `merge` keeps the first `required`, so a default overrides it here.
          const prop = c.props.get(key);
          if (prop !== undefined) prop.required = false;
        }
      }
      return;
    }
    case 'defineEmits':
      definedEmits(call, sf, c);
      return;
    case 'defineModel':
      definedModel(call, sf, c);
      return;
    case 'defineSlots':
      definedSlots(call, sf, c);
      return;
    case 'defineExpose':
      definedExpose(call, sf, c);
      return;
  }
}

function definedProps(call: ts.CallExpression, sf: ts.SourceFile, c: Collected): void {
  const typeArg = call.typeArguments?.[0];
  if (typeArg !== undefined) {
    const { groups, complete } = groupsOf(typeArg, sf, c.symbols);
    for (const group of groups) {
      for (const member of membersOf(group.members, group.sf)) merge(c.props, member);
    }
    // A type that is generic, computed or not in the repo: the props cannot be listed.
    if (!complete) c.acceptsMoreProps = true;
  }
  if (call.arguments[0] !== undefined) runtimeProps(call.arguments[0], sf, c);
  // Vue 3.5 reactive destructure: `const { size = 'md' } = defineProps<…>()`.
  const declaration = call.parent;
  if (ts.isVariableDeclaration(declaration) && ts.isObjectBindingPattern(declaration.name)) {
    for (const element of declaration.name.elements) {
      if (element.dotDotDotToken !== undefined || element.initializer === undefined) continue;
      const key = (element.propertyName ?? element.name).getText(sf);
      merge(c.props, { name: key, default: text(element.initializer, sf) ?? '' });
      const prop = c.props.get(key);
      if (prop !== undefined) prop.required = false;
    }
  }
}

function definedEmits(call: ts.CallExpression, sf: ts.SourceFile, c: Collected): void {
  const typeArg = call.typeArguments?.[0];
  if (typeArg !== undefined) {
    for (const { members, sf: at } of groupsOf(typeArg, sf, c.symbols).groups) {
      for (const element of members) {
        if (ts.isCallSignatureDeclaration(element)) {
          const [first, ...rest] = element.parameters;
          const event = first?.type !== undefined ? literalText(first.type) : undefined;
          if (event === undefined) continue;
          c.emit(
            event,
            rest.length === 0 ? undefined : rest.map((p) => text(p, at) ?? '').join(', '),
          );
        } else if (ts.isPropertySignature(element) || ts.isMethodSignature(element)) {
          const event = nameText(element.name, at);
          if (event === undefined) continue;
          const type = ts.isPropertySignature(element) ? element.type : undefined;
          c.emit(event, type === undefined ? undefined : payloadOfTuple(type, at));
        }
      }
    }
  }
  const arg = call.arguments[0] === undefined ? undefined : unwrap(call.arguments[0]);
  if (arg !== undefined) emitNames(arg, sf, c);
}

function definedModel(call: ts.CallExpression, sf: ts.SourceFile, c: Collected): void {
  c.vue3Only = true;
  const [first, second] = call.arguments;
  const named = first !== undefined && ts.isStringLiteralLike(first);
  const name = named ? first.text : 'modelValue';
  const options = unwrap((named ? second : first) ?? ts.factory.createNull());
  const required =
    ts.isObjectLiteralExpression(options) &&
    options.properties.some(
      (p) =>
        ts.isPropertyAssignment(p) &&
        propertyName(p, sf) === 'required' &&
        p.initializer.kind === ts.SyntaxKind.TrueKeyword,
    );
  const type = text(call.typeArguments?.[0], sf);
  merge(c.props, { name, required, ...(type === undefined ? {} : { type }) });
  c.emit(`update:${name}`, type);
}

function definedSlots(call: ts.CallExpression, sf: ts.SourceFile, c: Collected): void {
  c.vue3Only = true;
  const typeArg = call.typeArguments?.[0];
  if (typeArg === undefined) return;
  for (const { members, sf: at } of groupsOf(typeArg, sf, c.symbols).groups) {
    for (const element of members) {
      const name =
        'name' in element && element.name !== undefined ? nameText(element.name, at) : undefined;
      if (name === undefined) continue;
      const slot = c.slot(name);
      const params = ts.isMethodSignature(element)
        ? element.parameters
        : ts.isPropertySignature(element) &&
            element.type !== undefined &&
            ts.isFunctionTypeNode(element.type)
          ? element.type.parameters
          : undefined;
      const propsType = params?.[0]?.type;
      if (propsType === undefined) continue;
      for (const group of groupsOf(propsType, at, c.symbols).groups) {
        for (const prop of membersOf(group.members, group.sf)) slot.props.set(prop.name, prop.type);
      }
    }
  }
}

function definedExpose(call: ts.CallExpression, sf: ts.SourceFile, c: Collected): void {
  const arg = call.arguments[0] === undefined ? undefined : unwrap(call.arguments[0]);
  if (arg === undefined || !ts.isObjectLiteralExpression(arg)) return;
  for (const property of arg.properties) {
    const key = propertyName(property, sf);
    if (key !== undefined) c.exposed.add(key);
  }
}

// --- Options API ------------------------------------------------------------------------------

/** The component's options object: `export default { … }`, `defineComponent({ … })`, `Vue.extend({ … })`. */
function componentOptions(sf: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
  for (const statement of sf.statements) {
    if (!ts.isExportAssignment(statement)) continue;
    return optionsObject(unwrap(statement.expression), sf);
  }
  return undefined;
}

function optionsObject(
  node: ts.Expression,
  sf: ts.SourceFile,
): ts.ObjectLiteralExpression | undefined {
  if (ts.isObjectLiteralExpression(node)) return node;
  if (ts.isCallExpression(node) && OPTIONS_WRAPPER.test(node.expression.getText(sf))) {
    const arg = node.arguments[0];
    return arg === undefined ? undefined : optionsObject(unwrap(arg), sf);
  }
  if (ts.isIdentifier(node)) {
    for (const statement of sf.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (
          ts.isIdentifier(declaration.name) &&
          declaration.name.text === node.text &&
          declaration.initializer !== undefined
        )
          return optionsObject(unwrap(declaration.initializer), sf);
      }
    }
  }
  return undefined;
}

function readOptions(options: ts.ObjectLiteralExpression, sf: ts.SourceFile, c: Collected): void {
  c.seenAt(sf, options);
  for (const property of options.properties) {
    const key = propertyName(property, sf);
    if (key === undefined) continue;
    // Mixins and `extends` bring props this file cannot list.
    if (key === 'extends') c.acceptsMoreProps = true;
    if (key === 'mixins' && !isEmptyArray(property)) c.acceptsMoreProps = true;
    if (key === 'filters') c.vue2Only = true;
    if (!ts.isPropertyAssignment(property)) continue;
    const value = unwrap(property.initializer);
    if (key === 'props') runtimeProps(value, sf, c);
    else if (key === 'emits') emitNames(value, sf, c);
    else if (key === 'expose' && ts.isArrayLiteralExpression(value)) {
      for (const item of value.elements) if (ts.isStringLiteralLike(item)) c.exposed.add(item.text);
    }
  }
}

function isEmptyArray(property: ts.ObjectLiteralElementLike): boolean {
  return (
    ts.isPropertyAssignment(property) &&
    ts.isArrayLiteralExpression(property.initializer) &&
    property.initializer.elements.length === 0
  );
}

/** `this.$emit('save', …)` calls: Vue 2 has no `emits` option, and Vue 3 components often omit it. */
function readEmitCalls(sf: ts.SourceFile, c: Collected): void {
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === '$emit'
    ) {
      const [first] = node.arguments;
      if (first !== undefined && ts.isStringLiteralLike(first)) c.emit(first.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

// --- Shared readers ---------------------------------------------------------------------------

/** Runtime props: `['a', 'b']` or `{ a: String, b: { type: Number, required: true, default: 1 } }`. */
function runtimeProps(node: ts.Expression, sf: ts.SourceFile, c: Collected, depth = 0): void {
  const value = unwrap(node);
  if (ts.isArrayLiteralExpression(value)) {
    for (const item of value.elements) {
      if (ts.isStringLiteralLike(item)) merge(c.props, { name: item.text, required: false });
    }
    return;
  }
  // `buildProps({ … })` and the like hand their argument back as the props.
  const wrapped = ts.isCallExpression(value) ? value.arguments[0] : undefined;
  if (wrapped !== undefined && ts.isObjectLiteralExpression(unwrap(wrapped))) {
    runtimeProps(wrapped, sf, c, depth);
    return;
  }
  if (!ts.isObjectLiteralExpression(value)) {
    const shared =
      ts.isIdentifier(value) && depth < MAX_FOLLOW ? c.symbols.constant(value.text) : undefined;
    if (shared === undefined) c.acceptsMoreProps = true;
    else runtimeProps(shared.expr, shared.sf, c, depth + 1);
    return;
  }
  for (const property of value.properties) {
    const key = propertyName(property, sf);
    if (key === undefined) {
      // `...sharedProps` merges in another object; anything else cannot be listed.
      const shared =
        ts.isSpreadAssignment(property) &&
        ts.isIdentifier(property.expression) &&
        depth < MAX_FOLLOW
          ? c.symbols.constant(property.expression.text)
          : undefined;
      if (shared === undefined) c.acceptsMoreProps = true;
      else runtimeProps(shared.expr, shared.sf, c, depth + 1);
      continue;
    }
    if (!ts.isPropertyAssignment(property)) {
      merge(c.props, { name: key, required: false });
      continue;
    }
    const spec = unwrap(property.initializer);
    if (!ts.isObjectLiteralExpression(spec)) {
      const type = propType(property.initializer, sf);
      merge(c.props, { name: key, required: false, ...(type === undefined ? {} : { type }) });
      continue;
    }
    let required = false;
    let type: string | undefined;
    let def: string | undefined;
    for (const field of spec.properties) {
      if (!ts.isPropertyAssignment(field)) continue;
      const fieldName = propertyName(field, sf);
      if (fieldName === 'required') required = field.initializer.kind === ts.SyntaxKind.TrueKeyword;
      else if (fieldName === 'type') type = propType(field.initializer, sf);
      else if (fieldName === 'default') def = text(field.initializer, sf);
    }
    merge(c.props, {
      name: key,
      required,
      ...(type === undefined ? {} : { type }),
      ...(def === undefined ? {} : { default: def }),
    });
  }
}

/** `String` → `String`, `[String, Number]` → `String | Number`, `Object as PropType<User>` → `User`. */
function propType(node: ts.Expression, sf: ts.SourceFile): string | undefined {
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    const type = node.type;
    if (ts.isTypeReferenceNode(type) && /PropType$/.test(type.typeName.getText(sf))) {
      return text(type.typeArguments?.[0], sf);
    }
  }
  const value = unwrap(node);
  if (ts.isArrayLiteralExpression(value))
    return value.elements.map((e) => text(e, sf) ?? '').join(' | ');
  return text(value, sf);
}

function emitNames(node: ts.Expression, sf: ts.SourceFile, c: Collected, depth = 0): void {
  if (ts.isArrayLiteralExpression(node)) {
    for (const item of node.elements) if (ts.isStringLiteralLike(item)) c.emit(item.text);
  } else if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      const key = propertyName(property, sf);
      if (key !== undefined) c.emit(key);
    }
  } else if (ts.isIdentifier(node) && depth < MAX_FOLLOW) {
    const shared = c.symbols.constant(node.text);
    if (shared !== undefined) emitNames(shared.expr, shared.sf, c, depth + 1);
  }
}

/** `[v: number, id: string]` → `v: number, id: string`; any other type is the payload as written. */
function payloadOfTuple(type: ts.TypeNode, sf: ts.SourceFile): string | undefined {
  if (ts.isTupleTypeNode(type)) {
    return type.elements.length === 0
      ? undefined
      : type.elements.map((e) => text(e, sf) ?? '').join(', ');
  }
  return text(type, sf);
}

function literalText(type: ts.TypeNode): string | undefined {
  return ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal)
    ? type.literal.text
    : undefined;
}

function nameText(name: ts.PropertyName, sf: ts.SourceFile): string | undefined {
  if (ts.isComputedPropertyName(name)) return undefined;
  return ts.isStringLiteralLike(name) ? name.text : name.getText(sf);
}

function propertyName(
  property: ts.ObjectLiteralElementLike,
  sf: ts.SourceFile,
): string | undefined {
  if (ts.isSpreadAssignment(property)) return undefined;
  return nameText(property.name, sf);
}

// --- <template> -------------------------------------------------------------------------------

/** `<slot name="x" :item="…">` in the template are the slots the component offers. */
function readTemplate(elements: readonly TemplateElement[], c: Collected): void {
  for (const element of elements) {
    for (const attr of element.attrs) {
      for (const match of (attr.value ?? '').matchAll(/\$emit\(\s*(['"`])([^'"`]+)\1/g)) {
        const event = match[2];
        if (event !== undefined) c.emit(event);
      }
    }
    if (element.tag === 'slot') {
      let name: string | undefined = 'default';
      const props: string[] = [];
      for (const attr of element.attrs) {
        if (attr.name === 'attr' && attr.arg === 'name') name = attr.value ?? 'default';
        else if (attr.name === 'bind' && attr.arg === 'name') name = undefined;
        else if (attr.name === 'attr' && attr.arg !== undefined) props.push(camelize(attr.arg));
        else if (attr.name === 'bind' && attr.arg !== undefined && !attr.dynamicArg)
          props.push(camelize(attr.arg));
      }
      // A computed slot name cannot be listed.
      if (name !== undefined) {
        const slot = c.slot(name);
        for (const prop of props) if (!slot.props.has(prop)) slot.props.set(prop, undefined);
      }
    }
    readTemplate(element.children, c);
  }
}

export function camelize(name: string): string {
  return name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
}

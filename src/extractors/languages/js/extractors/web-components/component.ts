import ts from 'typescript';
import { componentSignature } from '../modules/component-signature.js';
import type { Signature } from '../modules/signatures.js';
import { text, unwrap, type Prop } from '../react/props.js';

/** Which toolkit a custom element is written with; it decides the dialect. */
export type Flavor = 'lit' | 'stencil' | 'custom-elements';

export interface CustomElement {
  /** The tag name the element is registered under. */
  tag: string;
  signature: Signature;
  line: number;
  flavor: Flavor;
}

const KNOWN_BASES = new Set(['LitElement', 'ReactiveElement', 'HTMLElement']);

/**
 * A custom element class: its tag from `@customElement('x-y')` (Lit), `@Component({ tag })`
 * (Stencil) or `customElements.define('x-y', Class)`; properties from `@property()` / `@Prop()`,
 * `static properties` and `observedAttributes`; events from `@Event()` and dispatched
 * `CustomEvent`s; slots from `<slot>` in its templates; methods from Stencil's `@Method()`.
 */
export function analyseElement(
  node: ts.ClassLikeDeclaration,
  sf: ts.SourceFile,
  registered: ReadonlyMap<string, string> = definedTags(sf),
): CustomElement | undefined {
  const props = new Map<string, Prop>();
  const emits = new Map<string, { name: string; payload?: string }>();
  const slots = new Map<string, { props: Map<string, string | undefined> }>();
  const exposed = new Set<string>();
  let acceptsMoreProps = false;
  let flavor: Flavor = 'custom-elements';
  let tag = tagFromDecorators(node, sf);
  if (tag !== undefined) flavor = tag.flavor;
  const className = node.name?.text;
  const defined = className === undefined ? undefined : registered.get(className);
  tag ??= defined === undefined ? undefined : { name: defined, flavor: 'custom-elements' };
  if (tag === undefined) return undefined;

  for (const clause of node.heritageClauses ?? []) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    const base = clause.types[0]?.expression;
    // A mixin call or an unknown base brings members this file cannot list.
    if (base === undefined || !ts.isIdentifier(base) || !KNOWN_BASES.has(base.text))
      acceptsMoreProps = true;
    if (base !== undefined && ts.isIdentifier(base) && base.text === 'LitElement') flavor = 'lit';
  }
  const setProp = (next: Prop): void => {
    props.set(next.name, { ...props.get(next.name), ...next });
  };
  const setEmit = (name: string, payload: string | undefined): void => {
    // `EventEmitter<void>` carries nothing.
    const kept = payload === 'void' ? undefined : payload;
    emits.set(name, { name, ...(kept === undefined ? {} : { payload: kept }) });
  };

  for (const member of node.members) {
    if (
      ts.isPropertyDeclaration(member) &&
      member.name.getText(sf) === 'properties' &&
      member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) === true
    ) {
      readStaticProperties(member.initializer, sf, setProp);
      flavor = flavor === 'custom-elements' ? 'lit' : flavor;
      continue;
    }
    if (
      ts.isGetAccessorDeclaration(member) &&
      member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) === true
    ) {
      const name = member.name.getText(sf);
      if (name === 'observedAttributes') readObserved(member, setProp);
      if (name === 'properties') {
        readStaticProperties(returnedObject(member), sf, setProp);
        flavor = flavor === 'custom-elements' ? 'lit' : flavor;
      }
      continue;
    }
    if (ts.isComputedPropertyName(member.name ?? ts.factory.createIdentifier('x'))) continue;
    const memberName = member.name?.getText(sf);
    if (memberName === undefined) continue;
    for (const decorator of ts.getDecorators(member as ts.HasDecorators) ?? []) {
      const call = decorator.expression;
      const decorated = ts.isCallExpression(call) ? call.expression : call;
      if (!ts.isIdentifier(decorated)) continue;
      const config =
        ts.isCallExpression(call) && call.arguments[0] !== undefined
          ? unwrap(call.arguments[0])
          : undefined;
      const options =
        config !== undefined && ts.isObjectLiteralExpression(config) ? config : undefined;
      if (decorated.text === 'property' || decorated.text === 'Prop') {
        if (decorated.text === 'Prop') flavor = 'stencil';
        else if (flavor === 'custom-elements') flavor = 'lit';
        const type = ts.isPropertyDeclaration(member) ? text(member.type, sf) : undefined;
        const def = ts.isPropertyDeclaration(member) ? text(member.initializer, sf) : undefined;
        setProp({
          name: stringOption(options, 'attribute', sf) ?? memberName,
          required: false,
          ...(type === undefined ? {} : { type }),
          ...(def === undefined ? {} : { default: def }),
        });
      } else if (decorated.text === 'Event' && ts.isPropertyDeclaration(member)) {
        flavor = 'stencil';
        const init = member.type;
        const payload =
          init !== undefined && ts.isTypeReferenceNode(init)
            ? text(init.typeArguments?.[0], sf)
            : undefined;
        setEmit(stringOption(options, 'eventName', sf) ?? memberName, payload);
      } else if (decorated.text === 'Method') {
        flavor = 'stencil';
        exposed.add(memberName);
      }
    }
  }

  const visit = (n: ts.Node): void => {
    readDispatch(n, sf, setEmit);
    readSlotNode(n, sf, slots);
    ts.forEachChild(n, visit);
  };
  visit(node);

  const signature = componentSignature({ props, emits, slots, exposed, acceptsMoreProps });
  signature.selector = tag.name;
  return {
    tag: tag.name,
    signature,
    line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
    flavor,
  };
}

function tagFromDecorators(
  node: ts.ClassLikeDeclaration,
  sf: ts.SourceFile,
): { name: string; flavor: Flavor } | undefined {
  for (const decorator of ts.getDecorators(node) ?? []) {
    const call = decorator.expression;
    if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) continue;
    const [first] = call.arguments;
    if (
      call.expression.text === 'customElement' &&
      first !== undefined &&
      ts.isStringLiteralLike(first)
    )
      return { name: first.text, flavor: 'lit' };
    if (
      call.expression.text === 'Component' &&
      first !== undefined &&
      ts.isObjectLiteralExpression(first)
    ) {
      const tag = stringOption(first, 'tag', sf);
      if (tag !== undefined) return { name: tag, flavor: 'stencil' };
    }
  }
  return undefined;
}

/**
 * Every registration in a file, as class name → tag: `customElements.define('x-y', Class)` and
 * `Class.define('x-y')`, a static helper that registers the class itself.
 */
export function definedTags(sf: ts.SourceFile): Map<string, string> {
  const found = new Map<string, string>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'define'
    ) {
      const receiver = n.expression.expression.getText(sf);
      const [name, target] = n.arguments;
      if (name !== undefined && ts.isStringLiteralLike(name)) {
        if (/customElements$/.test(receiver)) {
          if (target !== undefined && ts.isIdentifier(target)) found.set(target.text, name.text);
        } else if (/^[A-Za-z_$][\w$]*$/.test(receiver)) {
          found.set(receiver, name.text);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

function stringOption(
  options: ts.ObjectLiteralExpression | undefined,
  key: string,
  sf: ts.SourceFile,
): string | undefined {
  for (const p of options?.properties ?? []) {
    if (
      ts.isPropertyAssignment(p) &&
      p.name.getText(sf) === key &&
      ts.isStringLiteralLike(p.initializer)
    )
      return p.initializer.text;
  }
  return undefined;
}

/** `static properties = { a: { type: String }, b: {} }` */
function readStaticProperties(
  init: ts.Expression | undefined,
  sf: ts.SourceFile,
  setProp: (p: Prop) => void,
): void {
  const object = init === undefined ? undefined : unwrap(init);
  if (object === undefined || !ts.isObjectLiteralExpression(object)) return;
  for (const p of object.properties) {
    if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) continue;
    const spec = ts.isPropertyAssignment(p) ? unwrap(p.initializer) : undefined;
    const options = spec !== undefined && ts.isObjectLiteralExpression(spec) ? spec : undefined;
    const type = options === undefined ? undefined : typeOption(options, sf);
    setProp({
      name: stringOption(options, 'attribute', sf) ?? p.name.getText(sf),
      required: false,
      ...(type === undefined ? {} : { type }),
    });
  }
}

function typeOption(options: ts.ObjectLiteralExpression, sf: ts.SourceFile): string | undefined {
  for (const p of options.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText(sf) === 'type') return text(p.initializer, sf);
  }
  return undefined;
}

function returnedObject(getter: ts.GetAccessorDeclaration): ts.Expression | undefined {
  for (const statement of getter.body?.statements ?? []) {
    if (ts.isReturnStatement(statement)) return statement.expression;
  }
  return undefined;
}

/** `static get observedAttributes() { return ['a', 'b']; }` */
function readObserved(getter: ts.GetAccessorDeclaration, setProp: (p: Prop) => void): void {
  const returned = returnedObject(getter);
  const list = returned === undefined ? undefined : unwrap(returned);
  if (list === undefined || !ts.isArrayLiteralExpression(list)) return;
  for (const item of list.elements)
    if (ts.isStringLiteralLike(item)) setProp({ name: item.text, required: false });
}

/** `this.dispatchEvent(new CustomEvent('saved', { detail }))` */
function readDispatch(
  n: ts.Node,
  sf: ts.SourceFile,
  setEmit: (name: string, payload: string | undefined) => void,
): void {
  if (!ts.isNewExpression(n) || !ts.isIdentifier(n.expression)) return;
  if (n.expression.text !== 'CustomEvent' && n.expression.text !== 'Event') return;
  const [first] = n.arguments ?? [];
  if (first === undefined || !ts.isStringLiteralLike(first)) return;
  if (!ts.isCallExpression(n.parent) || !n.parent.expression.getText(sf).endsWith('dispatchEvent'))
    return;
  setEmit(first.text, text(n.typeArguments?.[0], sf));
}

/** `<slot name="x">` in a template string, or `<slot name="x" />` in JSX. */
function readSlotNode(
  n: ts.Node,
  sf: ts.SourceFile,
  slots: Map<string, { props: Map<string, string | undefined> }>,
): void {
  const add = (name: string) => {
    if (!slots.has(name)) slots.set(name, { props: new Map() });
  };
  if (
    ts.isNoSubstitutionTemplateLiteral(n) ||
    ts.isStringLiteral(n) ||
    ts.isTemplateHead(n) ||
    ts.isTemplateMiddle(n) ||
    ts.isTemplateTail(n)
  ) {
    for (const match of n.text.matchAll(/<slot\b([^>]*)>/g)) {
      const name = /\bname\s*=\s*["']([^"']+)["']/.exec(match[1] ?? '')?.[1];
      add(name ?? 'default');
    }
  } else if (
    (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) &&
    n.tagName.getText(sf) === 'slot'
  ) {
    const name = n.attributes.properties.find(
      (a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText(sf) === 'name',
    );
    add(
      name?.initializer !== undefined && ts.isStringLiteral(name.initializer)
        ? name.initializer.text
        : 'default',
    );
  }
}

/** The tags a file registers: decorators on its classes and `define` calls. */
export function registeredTags(sf: ts.SourceFile): string[] {
  const tags = [...definedTags(sf).values()];
  for (const statement of sf.statements) {
    if (!ts.isClassDeclaration(statement)) continue;
    const found = tagFromDecorators(statement, sf);
    if (found !== undefined) tags.push(found.name);
  }
  return tags;
}

import ts from 'typescript';
import type { ParsedSvelteFile, SvelteElement, SvelteNode } from '../../parse/svelte.js';
import { componentSignature } from '../modules/component-signature.js';
import { NO_SYMBOLS, type Symbols } from '../modules/symbols.js';
import { typeGroups } from '../modules/type-groups.js';
import { membersOf, text, unwrap, type Prop } from '../react/props.js';
import type { Signature } from '../modules/signatures.js';

/** What other repos can rely on in one Svelte component, plus where it is declared. */
export interface SvelteComponent {
  signature: Signature;
  line: number;
  /** The file uses Svelte 5 runes, snippets or `{@render}`. */
  runes: boolean;
  /** The file uses `export let`, `$:`, `createEventDispatcher`, `<slot>` or `$$props`. */
  legacy: boolean;
}

class Collected {
  props = new Map<string, Prop>();
  emits = new Map<string, { name: string; payload?: string }>();
  slots = new Map<string, { props: Map<string, string | undefined> }>();
  exposed = new Set<string>();
  acceptsMoreProps = false;
  line: number | undefined;
  runes = false;
  legacy = false;

  constructor(readonly symbols: Symbols) {}

  seenAt(sf: ts.SourceFile, node: ts.Node): void {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    this.line = this.line === undefined ? line : Math.min(this.line, line);
  }

  emit(name: string, payload?: string): void {
    const kept = payload ?? this.emits.get(name)?.payload;
    this.emits.set(name, { name, ...(kept === undefined ? {} : { payload: kept }) });
  }

  slot(name: string): { props: Map<string, string | undefined> } {
    let slot = this.slots.get(name);
    if (slot === undefined) {
      slot = { props: new Map() };
      this.slots.set(name, slot);
    }
    return slot;
  }
}

const RUNES = new Set([
  '$props',
  '$state',
  '$derived',
  '$effect',
  '$bindable',
  '$host',
  '$inspect',
]);

/**
 * A Svelte component: props from `export let` or `$props()`, events from
 * `createEventDispatcher` and forwarded `on:` directives, slots from `<slot>` tags and
 * `{@render}` of snippet props, and members exported from the instance script.
 */
export function analyseSvelte(
  parsed: ParsedSvelteFile,
  symbols: Symbols = NO_SYMBOLS,
): SvelteComponent {
  const c = new Collected(symbols);
  if (parsed.instance !== undefined) readScript(parsed.instance, c);
  readTemplate(parsed.template, c);
  // `$$props` and `$$restProps` hand over props the file never names.
  if (/\$\$(?:rest)?[pP]rops/.test(parsed.text)) {
    c.acceptsMoreProps = true;
    c.legacy = true;
  }
  return {
    signature: componentSignature(c),
    line: c.line ?? 1,
    runes: c.runes,
    legacy: c.legacy,
  };
}

// --- <script> ---------------------------------------------------------------------------------

function readScript(sf: ts.SourceFile, c: Collected): void {
  const locals = new Map<string, 'let' | 'other'>();
  for (const statement of sf.statements) {
    if (ts.isVariableStatement(statement)) {
      const isLet = (statement.declarationList.flags & ts.NodeFlags.Let) !== 0;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name))
          locals.set(declaration.name.text, isLet ? 'let' : 'other');
      }
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name !== undefined
    ) {
      locals.set(statement.name.text, 'other');
    }
  }
  const dispatchers = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isLabeledStatement(node) && node.label.text === '$') c.legacy = true;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (RUNES.has(node.expression.text)) c.runes = true;
      if (node.expression.text === '$props') c.seenAt(sf, node);
      if (node.expression.text === 'createEventDispatcher') {
        c.legacy = true;
        c.seenAt(sf, node);
        readDispatcher(node, sf, c, dispatchers);
      } else if (dispatchers.has(node.expression.text)) {
        const [first] = node.arguments;
        if (first !== undefined && ts.isStringLiteralLike(first)) c.emit(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const statement of sf.statements) {
    if (ts.isVariableStatement(statement)) {
      readVariables(statement, sf, c);
    } else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
      if (isExported(statement) && statement.name !== undefined) {
        c.exposed.add(statement.name.text);
        c.seenAt(sf, statement);
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier === undefined &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    ) {
      // `export { a as b }`: a `let` becomes prop `b`, anything else is an exposed member.
      for (const specifier of statement.exportClause.elements) {
        const local = (specifier.propertyName ?? specifier.name).text;
        if (locals.get(local) === 'let') {
          c.legacy = true;
          merge(c, { name: specifier.name.text, required: true });
        } else {
          c.exposed.add(specifier.name.text);
        }
        c.seenAt(sf, statement);
      }
    }
  }
}

function isExported(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
  );
}

function readVariables(statement: ts.VariableStatement, sf: ts.SourceFile, c: Collected): void {
  const isLet = (statement.declarationList.flags & ts.NodeFlags.Let) !== 0;
  for (const declaration of statement.declarationList.declarations) {
    const init =
      declaration.initializer === undefined ? undefined : unwrap(declaration.initializer);
    if (
      init !== undefined &&
      ts.isCallExpression(init) &&
      init.expression.getText(sf) === '$props'
    ) {
      readRunesProps(declaration, init, sf, c);
    } else if (isExported(statement)) {
      c.seenAt(sf, statement);
      if (!ts.isIdentifier(declaration.name)) {
        c.acceptsMoreProps = true;
      } else if (isLet) {
        // Svelte 3 and 4: `export let a;` is required, `export let a = 1;` is not.
        c.legacy = true;
        const type = text(declaration.type, sf);
        const def =
          declaration.initializer === undefined ? undefined : text(declaration.initializer, sf);
        merge(c, {
          name: declaration.name.text,
          required: declaration.initializer === undefined,
          ...(type === undefined ? {} : { type }),
          ...(def === undefined ? {} : { default: def }),
        });
      } else {
        c.exposed.add(declaration.name.text);
      }
    }
  }
}

/** `let { a, b = 1, children, ...rest }: Props = $props();` */
function readRunesProps(
  declaration: ts.VariableDeclaration,
  call: ts.CallExpression,
  sf: ts.SourceFile,
  c: Collected,
): void {
  const typeNode = declaration.type ?? call.typeArguments?.[0];
  if (typeNode !== undefined) {
    const { groups, complete } = typeGroups(typeNode, sf, c.symbols);
    for (const group of groups) {
      for (const member of membersOf(group.members, group.sf)) {
        if (member.type !== undefined && /^(?:import\([^)]*\)\.)?Snippet\b/.test(member.type)) {
          c.slot(member.name === 'children' ? 'default' : member.name);
        } else {
          merge(c, member);
        }
      }
    }
    if (!complete) c.acceptsMoreProps = true;
  } else if (!ts.isObjectBindingPattern(declaration.name)) {
    c.acceptsMoreProps = true;
  }
  if (ts.isObjectBindingPattern(declaration.name)) {
    for (const element of declaration.name.elements) {
      if (element.dotDotDotToken !== undefined) {
        c.acceptsMoreProps = true;
        continue;
      }
      const name = (element.propertyName ?? element.name).getText(sf);
      const init = element.initializer;
      // `$bindable(0)` marks a prop the parent may bind; its argument is the default.
      const def =
        init === undefined
          ? undefined
          : ts.isCallExpression(init) && init.expression.getText(sf) === '$bindable'
            ? init.arguments[0] === undefined
              ? undefined
              : text(init.arguments[0], sf)
            : text(init, sf);
      const hasDefault =
        init !== undefined &&
        !(
          ts.isCallExpression(init) &&
          init.arguments.length === 0 &&
          init.expression.getText(sf) === '$bindable'
        );
      if (c.slots.has(name === 'children' ? 'default' : name)) continue;
      merge(c, {
        name,
        ...(hasDefault ? { required: false } : {}),
        ...(def === undefined ? {} : { default: def }),
      });
      const prop = c.props.get(name);
      if (prop !== undefined && hasDefault) prop.required = false;
    }
  }
  c.runes = true;
  c.seenAt(sf, declaration);
}

function merge(c: Collected, next: Prop): void {
  const current = c.props.get(next.name);
  c.props.set(next.name, {
    name: next.name,
    ...((current?.required ?? next.required) === undefined
      ? {}
      : { required: current?.required ?? next.required }),
    ...((current?.type ?? next.type) === undefined ? {} : { type: current?.type ?? next.type }),
    ...((current?.default ?? next.default) === undefined
      ? {}
      : { default: current?.default ?? next.default }),
  });
}

/** `const dispatch = createEventDispatcher<{ save: number; close: null }>();` */
function readDispatcher(
  call: ts.CallExpression,
  sf: ts.SourceFile,
  c: Collected,
  dispatchers: Set<string>,
): void {
  const declaration = call.parent;
  if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name))
    dispatchers.add(declaration.name.text);
  const typeArg = call.typeArguments?.[0];
  if (typeArg === undefined) return;
  for (const group of typeGroups(typeArg, sf, c.symbols).groups) {
    for (const member of group.members) {
      if (!ts.isPropertySignature(member) && !ts.isMethodSignature(member)) continue;
      if (ts.isComputedPropertyName(member.name)) continue;
      const name = ts.isStringLiteralLike(member.name)
        ? member.name.text
        : member.name.getText(group.sf);
      const type = ts.isPropertySignature(member) ? member.type : undefined;
      const payload = type === undefined ? undefined : text(type, group.sf);
      // `null`, `undefined` and `never` mean the event carries nothing.
      c.emit(
        name,
        payload === undefined || ['null', 'undefined', 'never', 'void'].includes(payload)
          ? undefined
          : payload,
      );
    }
  }
}

// --- template ---------------------------------------------------------------------------------

function readTemplate(nodes: readonly SvelteNode[], c: Collected): void {
  for (const node of nodes) {
    if ('render' in node) {
      readRender(node.render, c);
    } else if ('snippet' in node) {
      readTemplate(node.children, c);
    } else {
      readElement(node, c);
      readTemplate(node.children, c);
    }
  }
}

function readElement(element: SvelteElement, c: Collected): void {
  for (const attr of element.attrs) {
    // `<button on:click>` re-dispatches the DOM event to whoever listens to this component.
    if (attr.kind === 'on' && attr.value === undefined) {
      c.legacy = true;
      c.emit(attr.name);
    }
    if (attr.kind === 'let') c.legacy = true;
  }
  if (element.tag !== 'slot') return;
  c.legacy = true;
  let name = 'default';
  const props: string[] = [];
  for (const attr of element.attrs) {
    if (attr.kind !== 'attr') continue;
    if (attr.name === 'name') name = attr.value ?? 'default';
    else props.push(attr.name);
  }
  const slot = c.slot(name);
  for (const prop of props) if (!slot.props.has(prop)) slot.props.set(prop, undefined);
}

/** `{@render children()}` and `{@render header(item)}`: the snippet props a parent fills. */
function readRender(name: string, c: Collected): void {
  c.runes = true;
  if (name === '') return;
  const slot = name === 'children' ? 'default' : name;
  // A snippet prop is rendered, never read as a value: it is a slot, not a prop.
  if (name === 'children' || c.props.has(name) || c.slots.has(name)) {
    c.props.delete(name);
    c.slot(slot);
  }
}

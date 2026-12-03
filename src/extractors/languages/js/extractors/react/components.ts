import ts from 'typescript';
import { parameters, type Signature } from '../modules/signatures.js';
import { storeElementFields } from './element-fields.js';
import {
  defaultEntries,
  genericProps,
  merge,
  propReads,
  propTypeEntries,
  propTypesFor,
  text,
  thisPropReads,
  typeMembers,
  unwrap,
  type Prop,
} from './props.js';

export type ComponentForm = 'function' | 'class' | 'create-react-class';

export interface ReactExport {
  kind: 'component' | 'hook';
  form: ComponentForm;
  line: number;
  /** Props (components) or parameters and return shape (hooks), as stored JSON. */
  signature: Signature;
  /** A function component that destructures `ref`: a prop only from React 19 on. */
  destructuresRef: boolean;
}

const WRAPPER = /^(?:React\.)?(memo|forwardRef)$/;
const CREATE_CLASS = /^(?:React\.createClass|createReactClass)$/;
const COMPONENT_BASE = /^(?:React\.)?(?:Pure)?Component$/;

/**
 * Reads the React component or hook declared at `line`, if the export is one: function
 * components (also inside `memo` and `forwardRef`), class components and `createReactClass`,
 * and hooks (`use…` functions).
 */
export function analyseReactExport(
  sf: ts.SourceFile,
  line: number,
  exportName: string,
): ReactExport | undefined {
  const declared = declarationAt(sf, line);
  if (declared === undefined) return undefined;
  const name = exportName === 'default' ? (declared.name ?? 'default') : exportName;
  const wrappers: string[] = [];
  // `forwardRef<Element, Props>(…)` carries the props type on the call, not the parameter.
  let wrapperProps: ts.TypeNode | undefined;
  let node: ts.Node = declared.node;
  while (
    ts.isCallExpression(node) &&
    WRAPPER.test(node.expression.getText(sf)) &&
    node.arguments[0] !== undefined
  ) {
    const wrapper = WRAPPER.exec(node.expression.getText(sf))?.[1] ?? '';
    wrappers.push(wrapper);
    if (wrapper === 'forwardRef') wrapperProps ??= node.typeArguments?.[1];
    if (wrapper === 'memo') wrapperProps ??= node.typeArguments?.[0];
    node = unwrap(node.arguments[0]);
  }

  if (isFunctionNode(node)) {
    if (/^use[A-Z0-9]/.test(name)) return hook(node, sf, line);
    if (!/^[A-Z]/.test(name) || (wrappers.length === 0 && !rendersElements(node))) return undefined;
    return functionComponent(node, sf, line, wrappers, declared.typeHint, wrapperProps);
  }
  if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && extendsComponent(node, sf)) {
    return classComponent(node, sf, line);
  }
  if (ts.isCallExpression(node) && CREATE_CLASS.test(node.expression.getText(sf))) {
    const spec = node.arguments[0];
    if (spec !== undefined && ts.isObjectLiteralExpression(spec))
      return createClassComponent(spec, sf, line);
  }
  return undefined;
}

type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

function functionComponent(
  fn: FunctionNode,
  sf: ts.SourceFile,
  line: number,
  wrappers: string[],
  typeHint: ts.TypeNode | undefined,
  wrapperProps: ts.TypeNode | undefined,
): ReactExport {
  const props = new Map<string, Prop>();
  let acceptsMoreProps = false;
  let destructuresRef = false;
  const param = fn.parameters[0];
  // Declared types and PropTypes first: they decide `required` (see merge).
  if (param !== undefined) {
    for (const p of typeMembers(param.type ?? genericProps(typeHint) ?? wrapperProps, sf))
      merge(props, p);
  }
  for (const p of propTypesFor(sf, fnName(fn, sf))) merge(props, p);
  if (param !== undefined && ts.isObjectBindingPattern(param.name)) {
    for (const element of param.name.elements) {
      if (element.dotDotDotToken !== undefined) {
        acceptsMoreProps = true;
        continue;
      }
      const propName = (element.propertyName ?? element.name).getText(sf);
      if (propName === 'ref') {
        // `ref` is never a prop here: `acceptsRef` records it (React 19 passes it, earlier versions strip it).
        destructuresRef = true;
        continue;
      }
      merge(props, {
        name: propName,
        ...(element.initializer === undefined
          ? {}
          : { default: text(element.initializer, sf) ?? '', required: false }),
      });
    }
  } else if (param !== undefined && ts.isIdentifier(param.name)) {
    for (const read of propReads(fn.body, param.name.text, sf)) merge(props, { name: read });
  }
  props.delete('ref');
  return {
    kind: 'component',
    form: 'function',
    line,
    destructuresRef,
    signature: signature('function', props, {
      acceptsMoreProps,
      acceptsRef: wrappers.includes('forwardRef') && fn.parameters.length > 1,
      wrappers,
    }),
  };
}

function classComponent(
  node: ts.ClassLikeDeclaration,
  sf: ts.SourceFile,
  line: number,
): ReactExport {
  const props = new Map<string, Prop>();
  const heritage = node.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
    ?.types[0];
  for (const p of typeMembers(heritage?.typeArguments?.[0], sf)) merge(props, p);
  for (const member of node.members) {
    if (!ts.isPropertyDeclaration(member) || member.initializer === undefined) continue;
    const memberName = member.name.getText(sf);
    if (memberName === 'propTypes') {
      for (const p of propTypeEntries(member.initializer, sf)) merge(props, p);
    }
    if (memberName === 'defaultProps') {
      for (const p of defaultEntries(member.initializer, sf)) merge(props, p);
    }
  }
  if (node.name !== undefined) {
    for (const p of propTypesFor(sf, node.name.text)) merge(props, p);
  }
  for (const read of thisPropReads(node, sf)) merge(props, { name: read });
  return {
    kind: 'component',
    form: 'class',
    line,
    destructuresRef: false,
    signature: signature('class', props, {}),
  };
}

function createClassComponent(
  spec: ts.ObjectLiteralExpression,
  sf: ts.SourceFile,
  line: number,
): ReactExport {
  const props = new Map<string, Prop>();
  for (const prop of spec.properties) {
    if (!ts.isPropertyAssignment(prop) || prop.name.getText(sf) !== 'propTypes') continue;
    for (const p of propTypeEntries(prop.initializer, sf)) merge(props, p);
  }
  for (const read of thisPropReads(spec, sf)) merge(props, { name: read });
  return {
    kind: 'component',
    form: 'create-react-class',
    line,
    destructuresRef: false,
    signature: signature('create-react-class', props, {}),
  };
}

function hook(fn: FunctionNode, sf: ts.SourceFile, line: number): ReactExport {
  const fields = new Set<string>();
  // Returned field → the local variable that holds it, to follow lists back to their store.
  const locals = new Map<string, string>();
  let more = false;
  const returns: ts.Expression[] = [];
  if (fn.body !== undefined && !ts.isBlock(fn.body)) returns.push(fn.body);
  const visit = (n: ts.Node): void => {
    if (ts.isReturnStatement(n) && n.expression !== undefined) returns.push(n.expression);
    if (!isFunctionNode(n)) ts.forEachChild(n, visit);
  };
  if (fn.body !== undefined && ts.isBlock(fn.body)) ts.forEachChild(fn.body, visit);
  for (const expr of returns.map(unwrap)) {
    if (!ts.isObjectLiteralExpression(expr)) {
      more = true;
      continue;
    }
    for (const prop of expr.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const keys = ts.isIdentifier(prop.expression)
          ? objectKeysOf(sf, prop.expression.text)
          : undefined;
        if (keys === undefined) more = true;
        else for (const k of keys) fields.add(k);
      } else if (!ts.isComputedPropertyName(prop.name)) {
        const name = prop.name.getText(sf);
        fields.add(name);
        if (ts.isShorthandPropertyAssignment(prop)) locals.set(name, name);
        else if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.initializer))
          locals.set(name, prop.initializer.text);
      }
    }
  }
  const returnShape: Signature = { fields: [...fields].sort() };
  if (more) returnShape.more = true;
  const elementFields = storeElementFields(fn, locals, sf);
  if (Object.keys(elementFields).length > 0) returnShape.elementFields = elementFields;
  return {
    kind: 'hook',
    form: 'function',
    line,
    destructuresRef: false,
    signature: {
      hook: true,
      params: parameters(fn.parameters, sf),
      ...(returns.length === 0 ? {} : { returns: returnShape }),
    },
  };
}

function signature(
  form: ComponentForm,
  props: Map<string, Prop>,
  extra: { acceptsMoreProps?: boolean; acceptsRef?: boolean; wrappers?: string[] },
): Signature {
  const out: Signature = {
    component: form,
    props: [...props.values()]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((p) => {
        const entry: Signature = { name: p.name };
        if (p.required !== undefined) entry.required = p.required;
        if (p.type !== undefined) entry.type = p.type;
        if (p.default !== undefined) entry.default = p.default;
        return entry;
      }),
  };
  if (extra.acceptsMoreProps === true) out.acceptsMoreProps = true;
  if (extra.acceptsRef === true) out.acceptsRef = true;
  if (extra.wrappers !== undefined && extra.wrappers.length > 0) out.wrappers = extra.wrappers;
  return out;
}

export interface Declared {
  node: ts.Node;
  name: string | undefined;
  /** A variable's type annotation, e.g. `FC<Props>`, which carries the props type. */
  typeHint: ts.TypeNode | undefined;
}

/** The top-level declaration whose name (or default export) starts on `line`. */
export function declarationAt(sf: ts.SourceFile, line: number): Declared | undefined {
  const at = (node: ts.Node) =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 === line;
  for (const statement of sf.statements) {
    if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      at(statement.name ?? statement)
    ) {
      return { node: statement, name: statement.name?.text, typeHint: undefined };
    }
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && at(decl.name) && decl.initializer !== undefined) {
          return { node: unwrap(decl.initializer), name: decl.name.text, typeHint: decl.type };
        }
      }
    }
    if (ts.isExportAssignment(statement) && at(statement.expression)) {
      return { node: unwrap(statement.expression), name: undefined, typeHint: undefined };
    }
  }
  // Arrow and function expressions are exported at their own position (`export default () => …`).
  let found: Declared | undefined;
  const visit = (n: ts.Node): void => {
    if (found !== undefined) return;
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isClassExpression(n)) && at(n)) {
      found = { node: n, name: undefined, typeHint: undefined };
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

function isFunctionNode(node: ts.Node): node is FunctionNode {
  return (
    ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
  );
}

function fnName(fn: FunctionNode, sf: ts.SourceFile): string | undefined {
  if (!ts.isArrowFunction(fn) && fn.name !== undefined) return fn.name.text;
  const parent = fn.parent;
  return ts.isVariableDeclaration(parent) ? parent.name.getText(sf) : undefined;
}

/** True when the function returns JSX, `createElement(…)` or `null` (an empty component). */
function rendersElements(fn: FunctionNode): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) found = true;
    else if (ts.isCallExpression(n) && /(^|\.)createElement$/.test(n.expression.getText()))
      found = true;
    else if (ts.isReturnStatement(n) && n.expression?.kind === ts.SyntaxKind.NullKeyword)
      found = true;
    else ts.forEachChild(n, visit);
  };
  if (fn.body !== undefined) {
    if (!ts.isBlock(fn.body) && fn.body.kind === ts.SyntaxKind.NullKeyword) return true;
    visit(fn.body);
  }
  return found;
}

function extendsComponent(node: ts.ClassLikeDeclaration, sf: ts.SourceFile): boolean {
  const base = node.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
    ?.types[0];
  return base !== undefined && COMPONENT_BASE.test(base.expression.getText(sf));
}

/** Keys of a top-level `const name = { … }`, so `return { ...cart }` lists the cart's fields. */
function objectKeysOf(sf: ts.SourceFile, name: string): string[] | undefined {
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== name || decl.initializer === undefined)
        continue;
      const init = unwrap(decl.initializer);
      if (!ts.isObjectLiteralExpression(init)) return undefined;
      const keys: string[] = [];
      for (const p of init.properties) {
        if (ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name)) return undefined;
        keys.push(p.name.getText(sf));
      }
      return keys;
    }
  }
  return undefined;
}

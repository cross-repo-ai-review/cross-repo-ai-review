import ts from 'typescript';
import { thenMembers, type ImportBinding } from '../modules/imports.js';
import { findUsages } from '../modules/usages.js';
import { elementReads } from './element-fields.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';

/** One use of another repo's component or hook, with what it passes or reads. */
export interface ReactUse {
  specifier: string;
  name: string;
  kind: 'component' | 'function';
  evidence: 'jsx-usage' | 'hook-call';
  line: number;
  details: UsageDetails;
}

const LAZY = /^(?:React\.)?lazy$/;

/**
 * JSX uses of imported components (props passed, spread, children), hook calls (fields read
 * from the result) and components loaded with `lazy(() => import('remote/x').then(...))`.
 */
export function reactUses(
  sf: ts.SourceFile,
  bindings: readonly ImportBinding[],
  external: (specifier: string) => boolean,
): ReactUse[] {
  const all = [...bindings, ...lazyBindings(sf, external)];
  const uses: ReactUse[] = [];
  for (const usage of findUsages(sf, all)) {
    const { specifier } = usage.binding;
    if (usage.kind === 'component') {
      const element = usage.node.parent;
      if (ts.isJsxOpeningElement(element) || ts.isJsxSelfClosingElement(element)) {
        uses.push({
          specifier,
          name: usage.name,
          kind: 'component',
          evidence: 'jsx-usage',
          line: usage.line,
          details: jsxDetails(element, sf),
        });
      }
    } else if (usage.kind === 'function' && /^use[A-Z0-9]/.test(usage.name)) {
      const call = usage.node.parent;
      if (ts.isCallExpression(call)) {
        uses.push({
          specifier,
          name: usage.name,
          kind: 'function',
          evidence: 'hook-call',
          line: usage.line,
          details: reactHookDetails(call, sf),
        });
      }
    }
  }
  return uses;
}

function jsxDetails(
  element: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  sf: ts.SourceFile,
): UsageDetails {
  const props = new Set<string>();
  let spreadsProps = false;
  let passesRef = false;
  for (const attribute of element.attributes.properties) {
    if (ts.isJsxSpreadAttribute(attribute)) {
      spreadsProps = true;
      continue;
    }
    const name = attribute.name.getText(sf);
    // `key` never reaches the component; `ref` does only from React 19 on, so it is kept apart.
    if (name === 'key') continue;
    if (name === 'ref') passesRef = true;
    else props.add(name);
  }
  if (ts.isJsxOpeningElement(element) && ts.isJsxElement(element.parent)) {
    const hasChildren = element.parent.children.some(
      (c) => !ts.isJsxText(c) || c.text.trim() !== '',
    );
    if (hasChildren) props.add('children');
  }
  const details: UsageDetails = { props: [...props].sort() };
  if (spreadsProps) details.spreadsProps = true;
  if (passesRef) details.passesRef = true;
  return details;
}

/** The fields read from a hook's result, and the lines where each field of its list items is read. */
function reactHookDetails(call: ts.CallExpression, sf: ts.SourceFile): UsageDetails {
  const details = hookDetails(call, sf);
  const reads = elementReads(call, sf);
  return Object.keys(reads).length === 0 ? details : { ...details, elementReads: reads };
}

/** `const { items, add } = useCart()` → reads `items`, `add`; `const cart = useCart(); cart.total` → `total`. */
export function hookDetails(call: ts.CallExpression, sf: ts.SourceFile): UsageDetails {
  const decl = call.parent;
  if (!ts.isVariableDeclaration(decl)) return {};
  if (ts.isObjectBindingPattern(decl.name)) {
    const fields = decl.name.elements
      .filter((e) => e.dotDotDotToken === undefined)
      .map((e) => (e.propertyName ?? e.name).getText(sf));
    const details: UsageDetails = { fieldsRead: [...new Set(fields)].sort() };
    if (decl.name.elements.some((e) => e.dotDotDotToken !== undefined)) details.readsAll = true;
    return details;
  }
  if (ts.isArrayBindingPattern(decl.name))
    return { destructuresArray: true, items: decl.name.elements.length };
  const variable = decl.name.text;
  const scope = enclosingFunction(decl);
  const fields = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === variable
    )
      fields.add(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(scope);
  return { fieldsRead: [...fields].sort() };
}

function enclosingFunction(node: ts.Node): ts.Node {
  let current: ts.Node = node;
  while (!ts.isSourceFile(current) && !ts.isFunctionLike(current)) current = current.parent;
  return current;
}

/** `const Catalog = lazy(() => import('remote/Catalog').then((m) => ({ default: m.Page })))`. */
function lazyBindings(
  sf: ts.SourceFile,
  external: (specifier: string) => boolean,
): ImportBinding[] {
  const bindings: ImportBinding[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
      const call = n.initializer;
      if (ts.isCallExpression(call) && LAZY.test(call.expression.getText(sf))) {
        const found = dynamicImportIn(call.arguments[0]);
        if (found !== undefined && external(found.specifier)) {
          const members = thenMembers(found.call).filter((m) => m !== '*');
          bindings.push({
            local: n.name.text,
            specifier: found.specifier,
            // No `.then`: the module's default export is the component.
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

export function isThenCall(importCall: ts.CallExpression): boolean {
  return ts.isPropertyAccessExpression(importCall.parent) && importCall.parent.name.text === 'then';
}

export function dynamicImportIn(
  node: ts.Node | undefined,
): { call: ts.CallExpression; specifier: string } | undefined {
  let found: { call: ts.CallExpression; specifier: string } | undefined;
  const visit = (n: ts.Node): void => {
    if (found !== undefined) return;
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [arg] = n.arguments;
      if (arg !== undefined && ts.isStringLiteralLike(arg))
        found = { call: n, specifier: arg.text };
      return;
    }
    ts.forEachChild(n, visit);
  };
  if (node !== undefined) visit(node);
  return found;
}

/** React 19 APIs in a file mean it is written for React 19, whatever the declared version. */
export function react19Syntax(sf: ts.SourceFile): boolean {
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    if (!['react', 'react-dom'].includes(statement.moduleSpecifier.text)) continue;
    const named = statement.importClause?.namedBindings;
    if (named !== undefined && ts.isNamedImports(named)) {
      const names = named.elements.map((e) => (e.propertyName ?? e.name).getText(sf));
      if (
        names.some((n) => ['use', 'useActionState', 'useOptimistic', 'useFormStatus'].includes(n))
      )
        return true;
    }
  }
  return false;
}

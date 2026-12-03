import ts from 'typescript';
import type { ContractKind } from '../../../../contracts/contract.js';
import type { ImportBinding } from './imports.js';

/** One place an imported binding is used, and what the use says about its kind. */
export interface Usage {
  binding: ImportBinding;
  /** The export used; for namespace bindings, the member read (`ui.Button` → `Button`). */
  name: string;
  kind: ContractKind;
  line: number;
  /** The referencing identifier, or `ns.Member` for namespace members. */
  node: ts.Node;
}

/**
 * Finds every reference to the imported bindings, skipping places where a parameter or local
 * declaration with the same name shadows the import. The kind follows how a name is used:
 * JSX tag → component, `new` → class, call → function, type position → type, else value.
 */
export function findUsages(sf: ts.SourceFile, bindings: readonly ImportBinding[]): Usage[] {
  const byLocal = new Map(bindings.map((b) => [b.local, b]));
  if (byLocal.size === 0) return [];
  const usages: Usage[] = [];
  const line = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const visit = (node: ts.Node, shadowed: ReadonlySet<string>): void => {
    const inner = introducesScope(node) ? shadow(node, shadowed, byLocal) : shadowed;
    if (ts.isIdentifier(node) && !inner.has(node.text) && isReference(node)) {
      const binding = byLocal.get(node.text);
      if (binding !== undefined) {
        const member = binding.namespace ? memberOf(node) : undefined;
        const target: ts.Node = member ?? node;
        usages.push({
          binding,
          name: member?.name.text ?? binding.name,
          kind: binding.typeOnly ? 'type' : kindOfUse(target),
          line: line(node),
          node: target,
        });
      }
    }
    ts.forEachChild(node, (child) => {
      visit(child, inner);
    });
  };
  visit(sf, new Set());
  return usages;
}

function memberOf(node: ts.Identifier): ts.PropertyAccessExpression | undefined {
  const parent = node.parent;
  return ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent : undefined;
}

function kindOfUse(node: ts.Node): ContractKind {
  const parent = node.parent;
  if (
    (ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent)) &&
    parent.tagName === node
  ) {
    return 'component';
  }
  if (ts.isNewExpression(parent) && parent.expression === node) return 'class';
  if (ts.isCallExpression(parent) && parent.expression === node) return 'function';
  if (
    ts.isTypeReferenceNode(parent) ||
    ts.isTypeQueryNode(parent) ||
    ts.isExpressionWithTypeArguments(parent)
  ) {
    return ts.isExpressionWithTypeArguments(parent) &&
      ts.isHeritageClause(parent.parent) &&
      parent.parent.token === ts.SyntaxKind.ExtendsKeyword
      ? 'class'
      : 'type';
  }
  return 'value';
}

/** Identifiers that read a binding, as opposed to names of properties, keys or declarations. */
function isReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isImportClause(parent) || ts.isImportSpecifier(parent) || ts.isNamespaceImport(parent))
    return false;
  if (ts.isJsxClosingElement(parent)) return false; // counted once, at the opening tag
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessor(parent) ||
      ts.isSetAccessor(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (
    ts.isJsxAttribute(parent) ||
    ts.isLabeledStatement(parent) ||
    ts.isBreakOrContinueStatement(parent)
  )
    return false;
  if (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node))
    return false;
  if (ts.isExportSpecifier(parent) && parent.name === node && parent.propertyName !== undefined)
    return false;
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isTypeParameterDeclaration(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  return true;
}

function introducesScope(node: ts.Node): boolean {
  return (
    ts.isFunctionLike(node) ||
    ts.isBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node) ||
    ts.isClassExpression(node)
  );
}

/** The tracked names a scope re-declares, added to those already shadowed. */
function shadow(
  node: ts.Node,
  shadowed: ReadonlySet<string>,
  tracked: ReadonlyMap<string, ImportBinding>,
): ReadonlySet<string> {
  const declared = new Set<string>();
  const addBinding = (name: ts.BindingName | undefined): void => {
    if (name === undefined) return;
    // The `const` that creates a require/import binding does not shadow that binding.
    if (ts.isIdentifier(name)) {
      if (tracked.get(name.text)?.declaredAt !== name.getStart()) declared.add(name.text);
    } else
      for (const element of name.elements)
        if (!ts.isOmittedExpression(element)) addBinding(element.name);
  };
  if (ts.isFunctionLike(node)) {
    for (const p of node.parameters) addBinding(p.name);
    if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name !== undefined)
      declared.add(node.name.text);
  }
  if (ts.isClassExpression(node) && node.name !== undefined) declared.add(node.name.text);
  if (ts.isCatchClause(node)) addBinding(node.variableDeclaration?.name);
  if (
    (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    node.initializer !== undefined &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    for (const d of node.initializer.declarations) addBinding(d.name);
  }
  const statements = ts.isBlock(node)
    ? node.statements
    : ts.isCaseBlock(node)
      ? node.clauses.flatMap((c) => [...c.statements])
      : [];
  for (const statement of statements) {
    if (ts.isVariableStatement(statement))
      for (const d of statement.declarationList.declarations) addBinding(d.name);
    if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name !== undefined
    )
      declared.add(statement.name.text);
  }
  const added = [...declared].filter((n) => tracked.has(n) && !shadowed.has(n));
  return added.length === 0 ? shadowed : new Set([...shadowed, ...added]);
}

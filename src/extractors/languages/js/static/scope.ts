import ts from 'typescript';
import type { StaticValue } from './values.js';

export type FunctionLike = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;

/** What a name refers to. Expressions are evaluated lazily, once, when first read. */
export type Binding =
  | { kind: 'value'; value: StaticValue }
  | { kind: 'function'; node: FunctionLike; scope: Scope }
  | {
      kind: 'expression';
      node: ts.Expression;
      scope: Scope;
      state: 'idle' | 'busy' | 'done';
      value?: StaticValue;
    }
  /** `const { a } = expr`: property `key` of `node`. */
  | { kind: 'member'; node: ts.Expression; key: string; scope: Scope };

export class Scope {
  readonly bindings = new Map<string, Binding>();

  constructor(readonly parent?: Scope) {}

  lookup(name: string): Binding | undefined {
    return this.bindings.get(name) ?? this.parent?.lookup(name);
  }
}

/** Strips wrappers that do not change the value: parentheses and TypeScript-only syntax. */
export function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

export function isFunctionLike(node: ts.Node): node is FunctionLike {
  return (
    ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)
  );
}

/** Adds the `const`/`let`/`var` and function declarations of a block to `scope`. */
export function declare(statements: readonly ts.Statement[], scope: Scope): void {
  for (const statement of statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      scope.bindings.set(statement.name.text, { kind: 'function', node: statement, scope });
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (decl.initializer === undefined) continue;
      const init = unwrap(decl.initializer);
      if (ts.isIdentifier(decl.name)) {
        scope.bindings.set(
          decl.name.text,
          isFunctionLike(init)
            ? { kind: 'function', node: init, scope }
            : { kind: 'expression', node: init, scope, state: 'idle' },
        );
      } else if (ts.isObjectBindingPattern(decl.name)) {
        for (const element of decl.name.elements) {
          if (!ts.isIdentifier(element.name) || element.dotDotDotToken !== undefined) continue;
          const key =
            element.propertyName === undefined
              ? element.name.text
              : propertyNameText(element.propertyName);
          if (key !== undefined)
            scope.bindings.set(element.name.text, { kind: 'member', node: init, key, scope });
        }
      }
    }
  }
}

export function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))
    return name.text;
  if (ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return undefined;
}

/** Names imported from packages: `import x from 'p'`, `import { x } from 'p'`, `const x = require('p')`. */
export function collectImports(sourceFile: ts.SourceFile): Map<string, string> {
  const imports = new Map<string, string>();
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const source = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (clause?.name !== undefined) imports.set(clause.name.text, source);
      const bindings = clause?.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings))
        imports.set(bindings.name.text, source);
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) imports.set(element.name.text, source);
      }
    }
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        const source = requiredModule(decl.initializer);
        if (source === undefined) continue;
        if (ts.isIdentifier(decl.name)) imports.set(decl.name.text, source);
        if (ts.isObjectBindingPattern(decl.name)) {
          for (const element of decl.name.elements) {
            if (ts.isIdentifier(element.name)) imports.set(element.name.text, source);
          }
        }
      }
    }
  }
  return imports;
}

function requiredModule(init: ts.Expression | undefined): string | undefined {
  if (init === undefined) return undefined;
  let node = unwrap(init);
  // `require('webpack').container` still comes from 'webpack'.
  while (ts.isPropertyAccessExpression(node)) node = unwrap(node.expression);
  if (
    !ts.isCallExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    node.expression.text !== 'require'
  ) {
    return undefined;
  }
  const [arg] = node.arguments;
  return arg !== undefined && ts.isStringLiteral(arg) ? arg.text : undefined;
}

import ts from 'typescript';
import { requiredSpecifier } from './declarations.js';

/** A name brought into a module from somewhere else. */
export interface ImportBinding {
  local: string;
  specifier: string;
  /** Export used: a name, `default`, or `*` for a namespace whose members are read. */
  name: string;
  namespace: boolean;
  typeOnly: boolean;
  evidence: 'static-import' | 'require' | 'dynamic-import';
  line: number;
  /** Start of the declaring identifier when the binding is a `const` inside some scope. */
  declaredAt?: number;
}

/** A reference to another module that is not tied to a local name. */
export interface DirectReference {
  specifier: string;
  name: string;
  evidence: 'static-import' | 'require' | 'dynamic-import' | 're-export';
  line: number;
}

/** Every binding and direct reference to another module in one file. */
export function collectImports(sf: ts.SourceFile): {
  bindings: ImportBinding[];
  direct: DirectReference[];
} {
  const bindings: ImportBinding[] = [];
  const direct: DirectReference[] = [];
  const line = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (clause === undefined) {
        direct.push({ specifier, name: '*', evidence: 'static-import', line: line(statement) });
        continue;
      }
      const typeOnly = clause.phaseModifier === ts.SyntaxKind.TypeKeyword;
      const base = {
        specifier,
        typeOnly,
        evidence: 'static-import' as const,
        line: line(statement),
      };
      if (clause.name !== undefined)
        bindings.push({ ...base, local: clause.name.text, name: 'default', namespace: false });
      const named = clause.namedBindings;
      if (named !== undefined && ts.isNamespaceImport(named)) {
        bindings.push({ ...base, local: named.name.text, name: '*', namespace: true });
      } else if (named !== undefined) {
        for (const e of named.elements) {
          bindings.push({
            ...base,
            typeOnly: typeOnly || e.isTypeOnly,
            local: e.name.text,
            name: (e.propertyName ?? e.name).getText(sf),
            namespace: false,
          });
        }
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const specifier = statement.moduleSpecifier.text;
      const clause = statement.exportClause;
      const names =
        clause !== undefined && ts.isNamedExports(clause)
          ? clause.elements.map((e) => (e.propertyName ?? e.name).getText(sf))
          : ['*'];
      for (const name of names)
        direct.push({ specifier, name, evidence: 're-export', line: line(statement) });
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      const init = skipAwait(node.initializer);
      const specifier = requiredSpecifier(init) ?? dynamicSpecifier(init);
      if (specifier !== undefined) {
        const evidence =
          requiredSpecifier(init) === undefined
            ? ('dynamic-import' as const)
            : ('require' as const);
        bindPattern(node.name, specifier, evidence, line(node), bindings, sf);
        return;
      }
    }
    if (ts.isCallExpression(node)) {
      const dynamic = dynamicSpecifier(node);
      if (
        dynamic !== undefined &&
        !ts.isAwaitExpression(node.parent) &&
        !ts.isVariableDeclaration(node.parent)
      ) {
        for (const name of thenMembers(node))
          direct.push({ specifier: dynamic, name, evidence: 'dynamic-import', line: line(node) });
      }
      const required = requiredSpecifier(node);
      if (required !== undefined && !ts.isVariableDeclaration(node.parent)) {
        const member =
          ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node
            ? node.parent.name.text
            : '*';
        direct.push({ specifier: required, name: member, evidence: 'require', line: line(node) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { bindings, direct };
}

/** `const x = require('p')`, `const { a, b: c } = require('p')` and the same with `await import('p')`. */
function bindPattern(
  name: ts.BindingName,
  specifier: string,
  evidence: ImportBinding['evidence'],
  line: number,
  bindings: ImportBinding[],
  sf: ts.SourceFile,
): void {
  const base = { specifier, evidence, line, typeOnly: false };
  if (ts.isIdentifier(name)) {
    bindings.push({
      ...base,
      local: name.text,
      name: '*',
      namespace: true,
      declaredAt: name.getStart(sf),
    });
  } else if (ts.isObjectBindingPattern(name)) {
    for (const element of name.elements) {
      if (!ts.isIdentifier(element.name) || element.dotDotDotToken !== undefined) continue;
      bindings.push({
        ...base,
        local: element.name.text,
        name: (element.propertyName ?? element.name).getText(sf),
        namespace: false,
        declaredAt: element.name.getStart(sf),
      });
    }
  }
}

function skipAwait(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isAwaitExpression(current) || ts.isParenthesizedExpression(current))
    current = current.expression;
  return current;
}

function dynamicSpecifier(node: ts.Expression): string | undefined {
  if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword)
    return undefined;
  const [arg] = node.arguments;
  return arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : undefined;
}

/**
 * `import('remote/Catalog').then((module) => module.Page)`: the members read in the first
 * `.then` callback. Anything else uses the module as a whole (`*`).
 */
export function thenMembers(call: ts.CallExpression): string[] {
  const access = call.parent;
  if (!ts.isPropertyAccessExpression(access) || access.name.text !== 'then') return ['*'];
  const thenCall = access.parent;
  const callback = ts.isCallExpression(thenCall) ? thenCall.arguments[0] : undefined;
  if (
    callback === undefined ||
    !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
  )
    return ['*'];
  const param = callback.parameters[0]?.name;
  if (param === undefined) return ['*'];
  if (ts.isObjectBindingPattern(param)) {
    return param.elements.map((e) => (e.propertyName ?? e.name).getText());
  }
  if (!ts.isIdentifier(param)) return ['*'];
  const members = new Set<string>();
  // Typed as boolean: it is set inside the callback below, which narrowing cannot see.
  let wholeModule = false as boolean;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === param.text && node !== param) {
      if (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node)
        members.add(node.parent.name.text);
      else wholeModule = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(callback.body);
  return wholeModule || members.size === 0 ? [...members, '*'] : [...members];
}

import ts from 'typescript';
import type { ContractKind } from '../../../../contracts/contract.js';
import {
  classSignature,
  enumSignature,
  functionSignature,
  interfaceSignature,
  typeAliasSignature,
  valueSignature,
  type Signature,
} from './signatures.js';

export type ModuleDialect = 'esm' | 'commonjs';

export interface ModuleExport {
  kind: ContractKind;
  file: string;
  line: number;
  signature: Signature;
  dialect: ModuleDialect;
  /** Set for a re-export of another package, which this repo does not own. */
  fromPackage?: string;
}

/** What a top-level name refers to inside one module. */
export type Local =
  | { kind: 'declaration'; exported: Omit<ModuleExport, 'dialect'> }
  | { kind: 'import'; specifier: string; imported: string };

export function declaredExports(
  statement: ts.Statement,
  sf: ts.SourceFile,
): [string, Omit<ModuleExport, 'dialect'>][] {
  const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
  const named = (node: ts.Node & { name?: ts.Node }) =>
    isDefault ? 'default' : (node.name?.getText(sf) ?? 'default');
  const at = (node: ts.Node) => ({ file: sf.fileName, line: lineOf(node, sf) });
  if (ts.isFunctionDeclaration(statement)) {
    return [
      [
        named(statement),
        {
          kind: 'function',
          ...at(statement.name ?? statement),
          signature: functionSignature(statement, sf),
        },
      ],
    ];
  }
  if (ts.isClassDeclaration(statement)) {
    return [
      [
        named(statement),
        {
          kind: 'class',
          ...at(statement.name ?? statement),
          signature: classSignature(statement, sf),
        },
      ],
    ];
  }
  if (ts.isInterfaceDeclaration(statement)) {
    return [
      [
        statement.name.text,
        { kind: 'type', ...at(statement.name), signature: interfaceSignature(statement, sf) },
      ],
    ];
  }
  if (ts.isTypeAliasDeclaration(statement)) {
    return [
      [
        statement.name.text,
        { kind: 'type', ...at(statement.name), signature: typeAliasSignature(statement, sf) },
      ],
    ];
  }
  if (ts.isEnumDeclaration(statement)) {
    return [
      [
        statement.name.text,
        { kind: 'value', ...at(statement.name), signature: enumSignature(statement, sf) },
      ],
    ];
  }
  if (ts.isModuleDeclaration(statement)) {
    return [
      [
        statement.name.getText(sf),
        { kind: 'value', ...at(statement.name), signature: { namespace: true } },
      ],
    ];
  }
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap((decl) => variableExports(decl, sf));
  }
  return [];
}

function variableExports(
  decl: ts.VariableDeclaration,
  sf: ts.SourceFile,
): [string, Omit<ModuleExport, 'dialect'>][] {
  if (ts.isIdentifier(decl.name)) {
    const literal =
      decl.initializer === undefined ? undefined : literalExport(unwrap(decl.initializer), sf);
    return [
      [
        decl.name.text,
        literal === undefined
          ? {
              kind: 'value',
              file: sf.fileName,
              line: lineOf(decl.name, sf),
              signature: valueSignature(decl.type, sf),
            }
          : { ...literal, line: lineOf(decl.name, sf) },
      ],
    ];
  }
  // `export const { a, b } = obj`: each name is a value.
  const names: [string, Omit<ModuleExport, 'dialect'>][] = [];
  const visit = (pattern: ts.BindingName) => {
    if (ts.isIdentifier(pattern)) {
      names.push([
        pattern.text,
        { kind: 'value', file: sf.fileName, line: lineOf(pattern, sf), signature: {} },
      ]);
      return;
    }
    for (const element of pattern.elements)
      if (!ts.isOmittedExpression(element)) visit(element.name);
  };
  visit(decl.name);
  return names;
}

/** Functions and classes written inline as the exported value. */
export function literalExport(
  node: ts.Expression,
  sf: ts.SourceFile,
): Omit<ModuleExport, 'dialect'> | undefined {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    return {
      kind: 'function',
      file: sf.fileName,
      line: lineOf(node, sf),
      signature: functionSignature(node, sf),
    };
  }
  if (ts.isClassExpression(node)) {
    return {
      kind: 'class',
      file: sf.fileName,
      line: lineOf(node, sf),
      signature: classSignature(node, sf),
    };
  }
  return undefined;
}

export function collectLocals(sf: ts.SourceFile): Map<string, Local> {
  const locals = new Map<string, Local>();
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (clause?.name !== undefined)
        locals.set(clause.name.text, { kind: 'import', specifier, imported: 'default' });
      const bindings = clause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const e of bindings.elements) {
          locals.set(e.name.text, {
            kind: 'import',
            specifier,
            imported: (e.propertyName ?? e.name).getText(sf),
          });
        }
      }
      continue;
    }
    // Declarations count whether exported or not: `export { name }` may list any of them.
    for (const [name, exported] of declaredExports(statement, sf)) {
      if (name !== 'default') locals.set(name, { kind: 'declaration', exported });
    }
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        const specifier =
          decl.initializer === undefined ? undefined : requiredSpecifier(unwrap(decl.initializer));
        if (specifier !== undefined && ts.isIdentifier(decl.name)) {
          locals.set(decl.name.text, { kind: 'import', specifier, imported: 'default' });
        }
      }
    }
  }
  return locals;
}

export function dialectOf(sf: ts.SourceFile): ModuleDialect {
  const esm = sf.statements.some(
    (s) =>
      ts.isImportDeclaration(s) ||
      ts.isExportDeclaration(s) ||
      ts.isExportAssignment(s) ||
      isExported(s),
  );
  if (esm) return 'esm';
  return /\b(?:module\.exports|exports\.\w+|require\s*\()/.test(sf.text) ? 'commonjs' : 'esm';
}

export function isExported(statement: ts.Statement): boolean {
  return hasModifier(statement, ts.SyntaxKind.ExportKeyword);
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return (
    ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false)
  );
}

export function requiredSpecifier(node: ts.Expression): string | undefined {
  if (
    !ts.isCallExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    node.expression.text !== 'require'
  )
    return undefined;
  const [arg] = node.arguments;
  return arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : undefined;
}

export function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * `require('./x')` (or a default import of a CommonJS module) gives the module's whole
 * exports object when it has no `default`: a value whose members are its exports.
 */
export function memberOrModule(
  target: ReadonlyMap<string, ModuleExport>,
  imported: string,
  at: ts.Node,
  sf: ts.SourceFile,
): Omit<ModuleExport, 'dialect'> {
  const found = target.get(imported);
  if (found !== undefined) return found;
  if (imported !== 'default' || target.size === 0) return unknownExport(at, sf);
  return {
    kind: 'value',
    file: sf.fileName,
    line: lineOf(at, sf),
    signature: { members: [...target.keys()].sort() },
  };
}

export function packageReExport(
  specifier: string,
  at: ts.Node,
  sf: ts.SourceFile,
): Omit<ModuleExport, 'dialect'> {
  return {
    kind: 'value',
    file: sf.fileName,
    line: lineOf(at, sf),
    signature: { from: specifier },
    fromPackage: specifier,
  };
}

export function unknownExport(at: ts.Node, sf: ts.SourceFile): Omit<ModuleExport, 'dialect'> {
  return {
    kind: 'value',
    file: sf.fileName,
    line: lineOf(at, sf),
    signature: { unresolved: true },
  };
}

export function lineOf(node: ts.Node, sf: ts.SourceFile): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

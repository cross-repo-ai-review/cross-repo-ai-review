import ts from 'typescript';
import type { ScanProblem } from '../../../../contracts/problems.js';
import type { JsSession } from '../../session.js';
import {
  collectLocals,
  declaredExports,
  dialectOf,
  isExported,
  lineOf,
  literalExport,
  memberOrModule,
  packageReExport,
  requiredSpecifier,
  unknownExport,
  unwrap,
  type Local,
  type ModuleDialect,
  type ModuleExport,
} from './declarations.js';
import { isSvelteFile } from '../../parse/svelte.js';
import { isVueFile } from '../../parse/vue.js';
import { functionSignature } from './signatures.js';

export type { ModuleDialect, ModuleExport } from './declarations.js';

const MAX_REEXPORT_DEPTH = 32;

/**
 * Works out what each module exports, following re-exports and barrel files through the
 * resolver. Results are cached per file; import cycles end with whatever was found so far.
 */
export class ExportAnalyzer {
  readonly problems: ScanProblem[] = [];
  private readonly cache = new Map<string, Map<string, ModuleExport>>();

  constructor(private readonly session: JsSession) {}

  async exportsOf(file: string, stack: readonly string[] = []): Promise<Map<string, ModuleExport>> {
    const cached = this.cache.get(file);
    if (cached !== undefined) return cached;
    if (stack.includes(file) || stack.length >= MAX_REEXPORT_DEPTH) return new Map();
    // A single-file component is its default export; the Vue or Svelte extractor reads what is inside.
    if (isVueFile(file) || isSvelteFile(file)) {
      return new Map([
        ['default', { kind: 'component', file, line: 1, signature: {}, dialect: 'esm' }],
      ]);
    }
    const parsed = await this.session.sources.get(file);
    if (parsed === undefined) return new Map();
    const result = await this.analyse(parsed.sourceFile, [...stack, file]);
    this.cache.set(file, result);
    return result;
  }

  private async analyse(
    sf: ts.SourceFile,
    stack: readonly string[],
  ): Promise<Map<string, ModuleExport>> {
    const dialect = dialectOf(sf);
    const locals = collectLocals(sf);
    const out = new Map<string, ModuleExport>();
    const add = (
      name: string,
      value: Omit<ModuleExport, 'dialect'> & { dialect?: ModuleDialect },
    ) => out.set(name, { ...value, dialect: value.dialect ?? dialect });

    for (const statement of sf.statements) {
      if (isExported(statement)) {
        for (const [name, exported] of declaredExports(statement, sf)) add(name, exported);
      } else if (ts.isExportAssignment(statement)) {
        add('default', await this.valueOf(statement.expression, locals, sf, stack));
      } else if (ts.isExportDeclaration(statement)) {
        await this.reExports(statement, locals, sf, stack, add);
      } else if (ts.isExpressionStatement(statement)) {
        await this.commonJsExports(statement.expression, locals, sf, stack, add);
      }
    }
    return out;
  }

  private async reExports(
    node: ts.ExportDeclaration,
    locals: ReadonlyMap<string, Local>,
    sf: ts.SourceFile,
    stack: readonly string[],
    add: (name: string, value: Omit<ModuleExport, 'dialect'>) => void,
  ): Promise<void> {
    const clause = node.exportClause;
    if (node.moduleSpecifier === undefined || !ts.isStringLiteral(node.moduleSpecifier)) {
      // `export { a, b as c }` of local names or imported bindings.
      if (clause === undefined || !ts.isNamedExports(clause)) return;
      for (const element of clause.elements) {
        const local = (element.propertyName ?? element.name).getText(sf);
        add(element.name.getText(sf), await this.localExport(local, locals, element, sf, stack));
      }
      return;
    }
    const specifier = node.moduleSpecifier.text;
    if (clause !== undefined && ts.isNamespaceExport(clause)) {
      add(clause.name.getText(sf), {
        kind: 'value',
        file: sf.fileName,
        line: lineOf(clause, sf),
        signature: { namespace: specifier },
      });
      return;
    }
    const target = await this.followModule(specifier, sf, stack);
    if (clause === undefined) {
      // `export * from` never re-exports `default`.
      if (target === undefined) return;
      if (target instanceof Map) {
        for (const [name, value] of target) {
          if (name !== 'default') add(name, value);
        }
      } else {
        add('*', packageReExport(target, node, sf));
      }
      return;
    }
    if (!ts.isNamedExports(clause)) return;
    for (const element of clause.elements) {
      const imported = (element.propertyName ?? element.name).getText(sf);
      const value =
        target instanceof Map
          ? target.get(imported)
          : target === undefined
            ? undefined
            : packageReExport(target, element, sf);
      add(element.name.getText(sf), value ?? unknownExport(element, sf));
    }
  }

  /** `module.exports = …`, `module.exports.x = …` and `exports.x = …`. */
  private async commonJsExports(
    expr: ts.Expression,
    locals: ReadonlyMap<string, Local>,
    sf: ts.SourceFile,
    stack: readonly string[],
    add: (name: string, value: Omit<ModuleExport, 'dialect'> & { dialect?: ModuleDialect }) => void,
  ): Promise<void> {
    if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken)
      return;
    const target = expr.left.getText(sf).replace(/\s+/g, '');
    const named = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/.exec(target)?.[1];
    if (named !== undefined) {
      add(named, { ...(await this.valueOf(expr.right, locals, sf, stack)), dialect: 'commonjs' });
      return;
    }
    if (target !== 'module.exports') return;
    const right = unwrap(expr.right);
    if (ts.isObjectLiteralExpression(right)) {
      for (const prop of right.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          add(prop.name.text, {
            ...(await this.localExport(prop.name.text, locals, prop, sf, stack)),
            dialect: 'commonjs',
          });
        } else if (
          (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) &&
          !ts.isComputedPropertyName(prop.name)
        ) {
          const value = ts.isPropertyAssignment(prop)
            ? await this.valueOf(prop.initializer, locals, sf, stack)
            : {
                kind: 'function' as const,
                file: sf.fileName,
                line: lineOf(prop, sf),
                signature: functionSignature(prop, sf),
              };
          add(prop.name.getText(sf).replace(/^['"]|['"]$/g, ''), { ...value, dialect: 'commonjs' });
        }
      }
      return;
    }
    add('default', { ...(await this.valueOf(right, locals, sf, stack)), dialect: 'commonjs' });
  }

  /** The export a value expression stands for: a local, a re-export, or a literal function or class. */
  private async valueOf(
    expr: ts.Expression,
    locals: ReadonlyMap<string, Local>,
    sf: ts.SourceFile,
    stack: readonly string[],
  ): Promise<Omit<ModuleExport, 'dialect'>> {
    const node = unwrap(expr);
    if (ts.isIdentifier(node)) return this.localExport(node.text, locals, node, sf, stack);
    const required = requiredSpecifier(node);
    if (required !== undefined) {
      const target = await this.followModule(required, sf, stack);
      if (target instanceof Map) return memberOrModule(target, 'default', node, sf);
      if (target !== undefined) return packageReExport(target, node, sf);
    }
    return (
      literalExport(node, sf) ?? {
        kind: 'value',
        file: sf.fileName,
        line: lineOf(node, sf),
        signature: {},
      }
    );
  }

  private async localExport(
    name: string,
    locals: ReadonlyMap<string, Local>,
    at: ts.Node,
    sf: ts.SourceFile,
    stack: readonly string[],
  ): Promise<Omit<ModuleExport, 'dialect'>> {
    const local = locals.get(name);
    if (local === undefined) return unknownExport(at, sf);
    if (local.kind === 'declaration') return local.exported;
    const target = await this.followModule(local.specifier, sf, stack);
    if (target instanceof Map) return memberOrModule(target, local.imported, at, sf);
    return target === undefined ? unknownExport(at, sf) : packageReExport(target, at, sf);
  }

  /** A module's exports for a repo file, its package name for a package, `undefined` if unresolved. */
  private async followModule(
    specifier: string,
    sf: ts.SourceFile,
    stack: readonly string[],
  ): Promise<Map<string, ModuleExport> | string | undefined> {
    const target = this.session.resolver.resolve(specifier, sf.fileName);
    if (target.kind === 'file') return this.exportsOf(target.file, stack);
    if (target.kind === 'package') return specifier;
    if (target.kind === 'unresolved') {
      this.problems.push({
        path: sf.fileName,
        message: `Re-export from ${specifier} could not be resolved (${target.reason})`,
      });
    }
    return undefined;
  }
}

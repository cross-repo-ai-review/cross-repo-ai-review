import ts from 'typescript';
import {
  evaluateArray,
  evaluateObject,
  evaluateTemplate,
  staticKey,
  type ExpressionEvaluator,
} from './literals.js';
import { applyOperator, callValue } from './operators.js';
import { evaluateBuiltin, urlRelativeToConfig, type BuiltinContext } from './builtins.js';
import {
  collectImports,
  declare,
  isFunctionLike,
  propertyNameText,
  Scope,
  unwrap,
  type Binding,
  type FunctionLike,
} from './scope.js';
import { literal, objectOf, opaque, truthiness, type StaticValue } from './values.js';

// Configs are small; these limits only stop hostile or generated files from running forever.
const MAX_STEPS = 50_000;
const MAX_DEPTH = 64;
const CONFIG_WRAPPERS: ReadonlySet<string> = new Set(['defineConfig', 'defineProject']);

/**
 * Works out the value a config file exports for one mode, by reading its syntax tree.
 * Nothing in the file is executed. See docs/architecture/stack-detection-and-extractors.md.
 */
export class StaticEvaluator implements ExpressionEvaluator {
  private steps = 0;
  private depth = 0;
  private readonly imports: Map<string, string>;
  private readonly top = new Scope();

  constructor(
    private readonly sourceFile: ts.SourceFile,
    private readonly ctx: BuiltinContext,
  ) {
    this.imports = collectImports(sourceFile);
    declare(sourceFile.statements, this.top);
  }

  /** The module's export: `export default`, `export =` or `module.exports =`. */
  exported(): StaticValue {
    for (const statement of this.sourceFile.statements) {
      if (ts.isExportAssignment(statement)) return this.configValue(statement.expression, this.top);
      if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
        const { left, operatorToken, right } = statement.expression;
        if (
          operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          left.getText(this.sourceFile) === 'module.exports'
        ) {
          return this.configValue(right, this.top);
        }
      }
    }
    return opaque('no default export', 1);
  }

  /**
   * Calls and `new` expressions the predicate accepts, anywhere in the file, also inside the
   * functions of a config (Next.js adds its plugins in `webpack(config) { … }`). Each is
   * evaluated in the scope of the function body around it; nothing is executed.
   */
  pluginCalls(
    accept: (callee: string, importedFrom: string | undefined) => boolean,
  ): StaticValue[] {
    const found: StaticValue[] = [];
    const visit = (node: ts.Node, scope: Scope): void => {
      let inner = scope;
      // Methods (`webpack(config) { … }`) count too, which `isFunctionLike` leaves out.
      if (
        (isFunctionLike(node) || ts.isMethodDeclaration(node)) &&
        node.body !== undefined &&
        ts.isBlock(node.body)
      ) {
        inner = new Scope(scope);
        declare(node.body.statements, inner);
      }
      if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
        const callee = node.expression.getText(this.sourceFile).replace(/\s+/g, '');
        if (accept(callee, this.imports.get(callee.split('.')[0] ?? ''))) {
          found.push(this.evaluate(node, inner));
        }
      }
      ts.forEachChild(node, (child) => {
        visit(child, inner);
      });
    };
    visit(this.sourceFile, this.top);
    return found;
  }

  /** Configs may be a value, a function of the mode, or either wrapped in `defineConfig`. */
  private configValue(expr: ts.Expression, scope: Scope): StaticValue {
    const node = unwrap(expr);
    if (isFunctionLike(node)) return this.call(node, scope, this.configArgs());
    if (ts.isIdentifier(node)) {
      const binding = scope.lookup(node.text);
      if (binding?.kind === 'function')
        return this.call(binding.node, binding.scope, this.configArgs());
    }
    if (
      ts.isCallExpression(node) &&
      CONFIG_WRAPPERS.has(node.expression.getText(this.sourceFile))
    ) {
      const [arg] = node.arguments;
      return arg === undefined
        ? opaque('empty defineConfig', this.line(node))
        : this.configValue(arg, scope);
    }
    return this.evaluate(node, scope);
  }

  /** What Vite passes as `({ mode, command })` and webpack as `(env, argv)`. */
  private configArgs(): StaticValue[] {
    const production = this.ctx.mode === 'production';
    return [
      objectOf({
        mode: literal(this.ctx.mode),
        command: literal(production ? 'build' : 'serve'),
        production: literal(production),
        development: literal(!production),
        isSsrBuild: literal(false),
        isPreview: literal(false),
      }),
      objectOf({ mode: literal(this.ctx.mode) }),
    ];
  }

  evaluate(expr: ts.Expression, scope: Scope): StaticValue {
    if (++this.steps > MAX_STEPS || this.depth >= MAX_DEPTH)
      return opaque('config is too complex to evaluate', this.line(expr));
    this.depth++;
    try {
      return this.evaluateNode(unwrap(expr), scope);
    } finally {
      this.depth--;
    }
  }

  private evaluateNode(node: ts.Expression, scope: Scope): StaticValue {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      return literal(node.text);
    if (ts.isNumericLiteral(node)) return literal(Number(node.text));
    if (node.kind === ts.SyntaxKind.TrueKeyword) return literal(true);
    if (node.kind === ts.SyntaxKind.FalseKeyword) return literal(false);
    if (node.kind === ts.SyntaxKind.NullKeyword) return literal(null);
    if (ts.isIdentifier(node)) return this.identifier(node, scope);
    if (ts.isTemplateExpression(node)) return evaluateTemplate(node, scope, this);
    if (ts.isObjectLiteralExpression(node)) return evaluateObject(node, scope, this);
    if (ts.isArrayLiteralExpression(node)) return evaluateArray(node, scope, this);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      return this.member(node, scope);
    if (ts.isCallExpression(node)) return this.callExpression(node, scope);
    if (ts.isNewExpression(node)) return this.newExpression(node, scope);
    if (ts.isConditionalExpression(node)) {
      const test = truthiness(this.evaluate(node.condition, scope));
      if (test === undefined) return opaque('branch depends on a runtime value', this.line(node));
      return this.evaluate(test ? node.whenTrue : node.whenFalse, scope);
    }
    if (ts.isBinaryExpression(node)) return this.binary(node, scope);
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      const test = truthiness(this.evaluate(node.operand, scope));
      return test === undefined
        ? opaque('negation of a runtime value', this.line(node))
        : literal(!test);
    }
    if (isFunctionLike(node)) return opaque('function', this.line(node));
    return opaque(`unsupported syntax: ${ts.SyntaxKind[node.kind]}`, this.line(node));
  }

  identifier(node: ts.Identifier, scope: Scope): StaticValue {
    if (node.text === 'undefined') return literal(undefined);
    if (node.text === '__dirname') return { type: 'path', path: this.ctx.dir };
    const binding = scope.lookup(node.text);
    if (binding !== undefined) return this.read(binding, node);
    const source = this.imports.get(node.text);
    return opaque(
      source === undefined ? `unknown name ${node.text}` : `imported from ${source}`,
      this.line(node),
    );
  }

  private read(binding: Binding, at: ts.Node): StaticValue {
    switch (binding.kind) {
      case 'value':
        return binding.value;
      case 'function':
        return opaque('function', this.line(at));
      case 'member':
        return this.property(this.evaluate(binding.node, binding.scope), binding.key, at);
      case 'expression':
        if (binding.state === 'busy') return opaque('circular reference', this.line(at));
        if (binding.state === 'idle') {
          binding.state = 'busy';
          binding.value = this.evaluate(binding.node, binding.scope);
          binding.state = 'done';
        }
        return binding.value ?? opaque('unevaluated', this.line(at));
    }
  }

  private member(
    node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
    scope: Scope,
  ): StaticValue {
    const objectText = node.expression.getText(this.sourceFile);
    const key = ts.isPropertyAccessExpression(node)
      ? node.name.text
      : staticKey(this.evaluate(node.argumentExpression, scope));
    if (key === undefined) return opaque('computed property', this.line(node));
    if (objectText === 'process.env' || objectText === 'import.meta.env') {
      const value = this.ctx.env.get(key);
      return value === undefined
        ? opaque(`${key} is not set in the repo's .env files`, this.line(node))
        : literal(value);
    }
    if (objectText === 'import.meta' && key === 'dirname')
      return { type: 'path', path: this.ctx.dir };
    return this.property(this.evaluate(node.expression, scope), key, node);
  }

  private property(object: StaticValue, key: string, at: ts.Node): StaticValue {
    if (object.type !== 'object')
      return opaque(`property ${key} of a runtime value`, this.line(at));
    const value = object.entries.get(key);
    if (value !== undefined) return value;
    return object.open === true
      ? opaque(`${key} may be set outside the repo`, this.line(at))
      : literal(undefined);
  }

  private callExpression(node: ts.CallExpression, scope: Scope): StaticValue {
    const callee = node.expression.getText(this.sourceFile).replace(/\s+/g, '');
    if (CONFIG_WRAPPERS.has(callee)) return this.configValue(node, scope);
    const parts = callee.split('.');
    const local = ts.isIdentifier(node.expression) ? scope.lookup(node.expression.text) : undefined;
    const args = node.arguments.map((a) => this.evaluate(a, scope));
    if (local?.kind === 'function') return this.call(local.node, local.scope, args);
    const importedFrom = this.imports.get(parts[0] ?? '');
    const builtin = evaluateBuiltin({ parts, importedFrom, args, line: this.line(node) }, this.ctx);
    if (builtin !== undefined) return builtin;
    return callValue(callee, importedFrom, false, args, this.line(node));
  }

  private newExpression(node: ts.NewExpression, scope: Scope): StaticValue {
    const callee = node.expression.getText(this.sourceFile).replace(/\s+/g, '');
    const rawArgs = node.arguments ?? [];
    if (callee === 'URL' && rawArgs[1]?.getText(this.sourceFile) === 'import.meta.url') {
      const relative = rawArgs[0] === undefined ? undefined : this.evaluate(rawArgs[0], scope);
      return urlRelativeToConfig(relative, this.ctx, this.line(node));
    }
    const importedFrom = this.imports.get(callee.split('.')[0] ?? '');
    const args = rawArgs.map((a) => this.evaluate(a, scope));
    return callValue(callee, importedFrom, true, args, this.line(node));
  }

  /** Calls a function written in the config itself, such as a helper or the config function. */
  private call(fn: FunctionLike, outer: Scope, args: readonly StaticValue[]): StaticValue {
    const scope = new Scope(outer);
    fn.parameters.forEach((param, i) => {
      const arg = args[i] ?? literal(undefined);
      if (ts.isIdentifier(param.name))
        scope.bindings.set(param.name.text, { kind: 'value', value: arg });
      if (ts.isObjectBindingPattern(param.name)) {
        for (const element of param.name.elements) {
          if (!ts.isIdentifier(element.name)) continue;
          const key =
            element.propertyName === undefined
              ? element.name.text
              : propertyNameText(element.propertyName);
          const value =
            key === undefined
              ? opaque('computed parameter', this.line(element))
              : this.property(arg, key, element);
          scope.bindings.set(element.name.text, { kind: 'value', value });
        }
      }
    });
    if (fn.body === undefined) return opaque('function without a body', this.line(fn));
    if (!ts.isBlock(fn.body)) return this.evaluate(fn.body, scope);
    return this.run(fn.body.statements, scope) ?? literal(undefined);
  }

  /** Runs `const`, `if` and `return` statements; returns `undefined` if no `return` was reached. */
  private run(statements: readonly ts.Statement[], outer: Scope): StaticValue | undefined {
    const scope = new Scope(outer);
    declare(statements, scope);
    for (const statement of statements) {
      if (ts.isReturnStatement(statement)) {
        return statement.expression === undefined
          ? literal(undefined)
          : this.evaluate(statement.expression, scope);
      }
      if (ts.isBlock(statement)) {
        const result = this.run(statement.statements, scope);
        if (result !== undefined) return result;
      }
      if (ts.isIfStatement(statement)) {
        const test = truthiness(this.evaluate(statement.expression, scope));
        if (test === undefined)
          return opaque('branch depends on a runtime value', this.line(statement));
        const branch = test ? statement.thenStatement : statement.elseStatement;
        if (branch === undefined) continue;
        const result = this.run(ts.isBlock(branch) ? branch.statements : [branch], scope);
        if (result !== undefined) return result;
      }
    }
    return undefined;
  }

  private binary(node: ts.BinaryExpression, scope: Scope): StaticValue {
    const op = node.operatorToken.kind;
    const left = this.evaluate(node.left, scope);
    if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
      const test = truthiness(left);
      if (test === undefined)
        return opaque('condition depends on a runtime value', this.line(node));
      const useLeft = op === ts.SyntaxKind.AmpersandAmpersandToken ? !test : test;
      return useLeft ? left : this.evaluate(node.right, scope);
    }
    if (op === ts.SyntaxKind.QuestionQuestionToken) {
      // Objects, arrays, paths and calls are never nullish; an opaque left side stays unknown.
      if (left.type === 'opaque')
        return opaque('fallback depends on a runtime value', this.line(node));
      if (left.type !== 'literal') return left;
      return left.value === null || left.value === undefined
        ? this.evaluate(node.right, scope)
        : left;
    }
    return applyOperator(op, left, this.evaluate(node.right, scope), this.line(node));
  }

  line(node: ts.Node): number {
    return this.sourceFile.getLineAndCharacterOfPosition(node.getStart(this.sourceFile)).line + 1;
  }
}

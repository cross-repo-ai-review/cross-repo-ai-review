import ts from 'typescript';
import type { World } from './world.js';
import { MAX_HOPS, nameOf, type FunctionNode } from './world.js';

// The fields a request body is built with, from the expression the code sends: an object literal,
// the variable it was kept in, the parameter of a function (read from what its callers pass, up to
// MAX_HOPS calls away, also in another file), `JSON.stringify(x)`, and `x.map(cb)` whose callback
// builds the items. A field is where it is written (`file` and `line`), so a break can be pointed
// at the line that sends it, even when that is not where the request is made.

export interface Field {
  file: string;
  line: number;
  shape?: Shape | undefined;
}
export interface Shape {
  fields: Map<string, Field>;
  /** What the elements of an array are. */
  items?: Shape | undefined;
}
export interface Sent {
  path: string;
  file: string;
  line: number;
}

type Env = ReadonlyMap<string, Shape | undefined>;
const PASS_THROUGH = new Set(['filter', 'slice', 'concat', 'reverse', 'flat', 'sort']);
const MAX_STEPS = 400;

/** Every field of a body, as `lines[].unitPrice`, with where it is written. */
export function flatten(shape: Shape, prefix = ''): Sent[] {
  const out: Sent[] = [];
  if (shape.items !== undefined) out.push(...flatten(shape.items, `${prefix}[]`));
  for (const [name, field] of shape.fields) {
    const path = prefix === '' ? name : `${prefix}.${name}`;
    out.push({ path, file: field.file, line: field.line });
    if (field.shape !== undefined) out.push(...flatten(field.shape, path));
  }
  return out;
}

function merge(a: Shape | undefined, b: Shape | undefined): Shape | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const fields = new Map(a.fields);
  for (const [name, field] of b.fields) {
    const mine = fields.get(name);
    fields.set(
      name,
      mine === undefined ? field : { ...mine, shape: merge(mine.shape, field.shape) },
    );
  }
  return { fields, items: merge(a.items, b.items) };
}

export class BodyShapes {
  private steps = 0;

  constructor(readonly world: World) {}

  /** The shape of the body `expr` written in `file`, or `undefined` when it cannot be followed. Each body has its own step budget. */
  bodyOf(expr: ts.Node, file: string): Shape | undefined {
    return this.bodyWith(expr, file, new Map());
  }

  /** As `bodyOf`, inside a function whose parameters stand for the shapes in `env`. */
  bodyWith(expr: ts.Node, file: string, env: Env): Shape | undefined {
    this.steps = 0;
    return this.shapeOf(expr, file, 0, env);
  }

  /** The parameters of `fn` bound to the shapes of `args`, as a call written in `file` passes them. */
  argsFor(fn: FunctionNode, args: readonly ts.Expression[], file: string, env: Env): Env {
    const inner = new Map<string, Shape | undefined>();
    args.forEach((arg, i) => {
      const param = fn.parameters[i];
      if (param !== undefined) this.bindParam(param.name, this.shapeOf(arg, file, 0, env), inner);
    });
    return inner;
  }

  private shapeOf(expr: ts.Node, file: string, hops = 0, env: Env = new Map()): Shape | undefined {
    if (++this.steps > MAX_STEPS) return undefined;
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAwaitExpression(expr) ||
      ts.isNonNullExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isSatisfiesExpression(expr)
    )
      return this.shapeOf(expr.expression, file, hops, env);
    if (ts.isObjectLiteralExpression(expr)) return this.object(expr, file, hops, env);
    if (ts.isArrayLiteralExpression(expr))
      return {
        fields: new Map(),
        items: expr.elements
          .map((e) => this.shapeOf(e, file, hops, env))
          .reduce<Shape | undefined>(merge, undefined),
      };
    if (ts.isIdentifier(expr)) return this.name(expr, file, hops, env);
    if (ts.isPropertyAccessExpression(expr))
      return this.shapeOf(expr.expression, file, hops, env)?.fields.get(expr.name.text)?.shape;
    if (ts.isBinaryExpression(expr))
      return merge(
        this.shapeOf(expr.left, file, hops, env),
        this.shapeOf(expr.right, file, hops, env),
      );
    if (ts.isConditionalExpression(expr))
      return merge(
        this.shapeOf(expr.whenTrue, file, hops, env),
        this.shapeOf(expr.whenFalse, file, hops, env),
      );
    if (ts.isCallExpression(expr)) return this.call(expr, file, hops, env);
    return undefined;
  }

  private object(expr: ts.ObjectLiteralExpression, file: string, hops: number, env: Env): Shape {
    const fields = new Map<string, Field>();
    const line = (n: ts.Node) =>
      expr.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1;
    let merged: Shape = { fields };
    for (const p of expr.properties) {
      if (ts.isSpreadAssignment(p)) {
        merged = merge(merged, this.shapeOf(p.expression, file, hops, env)) ?? merged;
        continue;
      }
      const key = p.name;
      if (!(ts.isIdentifier(key) || ts.isStringLiteralLike(key))) continue;
      const shape = ts.isPropertyAssignment(p)
        ? this.shapeOf(p.initializer, file, hops, env)
        : ts.isShorthandPropertyAssignment(p)
          ? this.name(p.name, file, hops, env)
          : undefined;
      merged.fields.set(key.text, { file, line: line(p), shape });
    }
    return merged;
  }

  private call(expr: ts.CallExpression, file: string, hops: number, env: Env): Shape | undefined {
    const callee = expr.expression;
    const [first] = expr.arguments;
    // `JSON.stringify(x)`.
    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === 'JSON' &&
      callee.name.text === 'stringify' &&
      first !== undefined
    )
      return this.shapeOf(first, file, hops, env);
    // A function of the package: what it returns, with its parameters standing for the arguments.
    const target = this.world.functionFor(file, callee);
    if (target !== undefined) {
      if (hops >= MAX_HOPS) return undefined;
      const inner = new Map<string, Shape | undefined>();
      expr.arguments.forEach((arg, i) => {
        const param = target.fn.parameters[i];
        if (param !== undefined)
          this.bindParam(param.name, this.shapeOf(arg, file, hops, env), inner);
      });
      return this.returned(target.fn, target.file, hops + 1, inner);
    }
    if (!ts.isPropertyAccessExpression(callee)) return undefined;
    const receiver = (): Shape | undefined => this.shapeOf(callee.expression, file, hops, env);
    if (PASS_THROUGH.has(callee.name.text)) return receiver();
    if (callee.name.text !== 'map' || first === undefined) return undefined;
    // The callback builds the elements; what it is given matters only for what it passes on.
    const given = receiver()?.items;
    if (ts.isArrowFunction(first) || ts.isFunctionExpression(first)) {
      const inner = new Map(env);
      const [param] = first.parameters;
      if (param !== undefined) this.bindParam(param.name, given, inner);
      return { fields: new Map(), items: this.returned(first, file, hops, inner) };
    }
    // `rows.map(toDto)`: a function of the package named as the callback.
    const named = this.world.functionFor(file, first);
    if (named === undefined || hops >= MAX_HOPS) return undefined;
    const inner = new Map<string, Shape | undefined>();
    const [param] = named.fn.parameters;
    if (param !== undefined) this.bindParam(param.name, given, inner);
    return { fields: new Map(), items: this.returned(named.fn, named.file, hops + 1, inner) };
  }

  /** What a function returns: the shapes of its return expressions, together. */
  private returned(fn: FunctionNode, file: string, hops: number, env: Env): Shape | undefined {
    const body = fn.body;
    if (body === undefined) return undefined;
    const results = ts.isBlock(body)
      ? returnsOf(body).map((r) => this.shapeOf(r, file, hops, env))
      : [this.shapeOf(body, file, hops, env)];
    return results.reduce<Shape | undefined>(merge, undefined);
  }

  /** A callback parameter: a name stands for the shape, a pattern for its fields (and the rest). */
  private bindParam(
    name: ts.BindingName,
    shape: Shape | undefined,
    env: Map<string, Shape | undefined>,
  ): void {
    if (ts.isIdentifier(name)) {
      env.set(name.text, shape);
      return;
    }
    if (!ts.isObjectBindingPattern(name)) return;
    const taken = new Set<string>();
    for (const element of name.elements) {
      if (element.dotDotDotToken !== undefined) {
        const rest = new Map(shape?.fields ?? []);
        for (const key of taken) rest.delete(key);
        this.bindParam(element.name, shape === undefined ? undefined : { fields: rest }, env);
        continue;
      }
      const key = element.propertyName ?? element.name;
      if (!(ts.isIdentifier(key) || ts.isStringLiteralLike(key))) continue;
      taken.add(key.text);
      this.bindParam(element.name, shape?.fields.get(key.text)?.shape, env);
    }
  }

  /** A variable: what a callback was given, what it was set to, or what the callers of its function pass. */
  private name(id: ts.Identifier, file: string, hops: number, env: Env): Shape | undefined {
    if (env.has(id.text)) return env.get(id.text);
    for (let scope: ts.Node = id.parent; ; scope = scope.parent) {
      if (
        ts.isFunctionDeclaration(scope) ||
        ts.isArrowFunction(scope) ||
        ts.isFunctionExpression(scope)
      ) {
        const found = this.parameter(scope, id.text, file, hops);
        if (found !== 'no') return found;
      }
      const statements = ts.isSourceFile(scope)
        ? scope.statements
        : ts.isBlock(scope)
          ? scope.statements
          : undefined;
      for (const statement of statements ?? []) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const d of statement.declarationList.declarations) {
          const got = this.declared(d, id.text, file, hops, env);
          if (got === 'no') continue;
          // `const out = { id }; out.total = t;`: fields set on it later in the same block count too.
          return ts.isIdentifier(d.name)
            ? this.assignedTo(id.text, statements ?? [], got, file, hops, env)
            : got;
        }
      }
      // The top of the file: nothing declares the name.
      if (ts.isSourceFile(scope)) return undefined;
    }
  }

  /** `shape`, with the fields `name.field = value` (or `name['field'] = value`) sets in `statements`. */
  private assignedTo(
    name: string,
    statements: readonly ts.Statement[],
    shape: Shape | undefined,
    file: string,
    hops: number,
    env: Env,
  ): Shape | undefined {
    let out = shape;
    for (const statement of statements) {
      if (!ts.isExpressionStatement(statement)) continue;
      const e = statement.expression;
      if (!ts.isBinaryExpression(e) || e.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
      const target = e.left;
      const key = ts.isPropertyAccessExpression(target)
        ? target.name.text
        : ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression)
          ? target.argumentExpression.text
          : undefined;
      if (
        key === undefined ||
        !ts.isIdentifier(
          (target as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression,
        ) ||
        (target as ts.PropertyAccessExpression).expression.getText() !== name
      )
        continue;
      const line =
        statement.getSourceFile().getLineAndCharacterOfPosition(statement.getStart()).line + 1;
      out = merge(out ?? { fields: new Map() }, {
        fields: new Map([[key, { file, line, shape: this.shapeOf(e.right, file, hops, env) }]]),
      });
    }
    return out;
  }

  private declared(
    d: ts.VariableDeclaration,
    name: string,
    file: string,
    hops: number,
    env: Env,
  ): Shape | undefined | 'no' {
    if (d.initializer === undefined)
      return ts.isIdentifier(d.name) && d.name.text === name ? undefined : 'no';
    if (ts.isIdentifier(d.name))
      return d.name.text === name ? this.shapeOf(d.initializer, file, hops, env) : 'no';
    const inner = new Map<string, Shape | undefined>();
    this.bindParam(d.name, this.shapeOf(d.initializer, file, hops, env), inner);
    return inner.has(name) ? inner.get(name) : 'no';
  }

  /** The parameter `name` of `fn`: what its callers pass for it. */
  private parameter(
    fn: FunctionNode,
    name: string,
    file: string,
    hops: number,
  ): Shape | undefined | 'no' {
    for (const [index, param] of fn.parameters.entries()) {
      const bound = new Map<string, Shape | undefined>();
      const probe = ts.isIdentifier(param.name)
        ? param.name.text === name
        : this.patternHas(param.name, name);
      if (!probe) continue;
      const fnName = nameOf(fn);
      if (fnName === undefined || hops >= MAX_HOPS) return undefined;
      let passed: Shape | undefined;
      for (const caller of this.world.callersOf(file, fnName, fn)) {
        const arg = caller.call.arguments[index];
        if (arg !== undefined) passed = merge(passed, this.shapeOf(arg, caller.file, hops + 1));
      }
      this.bindParam(param.name, passed, bound);
      return bound.get(name);
    }
    return 'no';
  }

  private patternHas(pattern: ts.BindingName, name: string): boolean {
    if (ts.isIdentifier(pattern)) return pattern.text === name;
    return (
      ts.isObjectBindingPattern(pattern) &&
      pattern.elements.some((e) => this.patternHas(e.name, name))
    );
  }
}

function returnsOf(block: ts.Block): ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression !== undefined) found.push(node.expression);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(block, visit);
  return found;
}

import ts from 'typescript';

/** One call in a chain such as `text('email').notNull().unique()`, in source order. */
export interface ChainCall {
  name: string;
  args: readonly ts.Expression[];
}

/**
 * The calls of a builder chain: `root` is the first call (`text`), `calls` the methods after it.
 * `undefined` when the expression is not a chain that starts with a plain function call.
 */
export function chainOf(expr: ts.Expression): { root: ChainCall; calls: ChainCall[] } | undefined {
  const calls: ChainCall[] = [];
  let current: ts.Expression = expr;
  while (ts.isCallExpression(current)) {
    const callee = current.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      calls.unshift({ name: callee.name.text, args: current.arguments });
      current = callee.expression;
    } else if (ts.isIdentifier(callee)) {
      return { root: { name: callee.text, args: current.arguments }, calls };
    } else {
      return undefined;
    }
  }
  return undefined;
}

export const stringOf = (node: ts.Node | undefined): string | undefined =>
  node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined;

/** The value of `key` in an object literal, whether written `key: v`, `'key': v` or shorthand. */
export function propertyOf(obj: ts.Node | undefined, key: string): ts.Expression | undefined {
  if (obj === undefined || !ts.isObjectLiteralExpression(obj)) return undefined;
  for (const p of obj.properties) {
    const name =
      p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        ? p.name.text
        : undefined;
    if (name !== key) continue;
    if (ts.isPropertyAssignment(p)) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p)) return p.name;
  }
  return undefined;
}

/** The properties of an object literal as `[key, value]`, skipping spreads and computed keys. */
export function entriesOf(obj: ts.Node | undefined): [string, ts.Expression, ts.Node][] {
  if (obj === undefined || !ts.isObjectLiteralExpression(obj)) return [];
  return obj.properties.flatMap((p) => {
    const name =
      p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        ? p.name.text
        : undefined;
    if (name === undefined) return [];
    if (ts.isPropertyAssignment(p))
      return [[name, p.initializer, p] as [string, ts.Expression, ts.Node]];
    if (ts.isShorthandPropertyAssignment(p))
      return [[name, p.name, p] as [string, ts.Expression, ts.Node]];
    return [];
  });
}

export const lineOf = (sf: ts.SourceFile, node: ts.Node): number =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

/** An arrow function or function expression's returned object, or the object itself. */
export function objectOf(node: ts.Expression | undefined): ts.ObjectLiteralExpression | undefined {
  if (node === undefined) return undefined;
  if (ts.isObjectLiteralExpression(node)) return node;
  if (ts.isParenthesizedExpression(node)) return objectOf(node.expression);
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    if (!ts.isBlock(node.body)) return objectOf(node.body);
    const ret = node.body.statements.find(ts.isReturnStatement);
    return objectOf(ret?.expression);
  }
  return undefined;
}

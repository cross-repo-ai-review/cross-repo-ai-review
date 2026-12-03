import ts from 'typescript';

export interface SchemaField {
  name: string;
  type: string;
  optional: boolean;
}

export interface SchemaShape {
  type: string;
  fields?: SchemaField[];
}

const OPTIONAL = new Set(['optional', 'nullish', 'default', 'catch']);

/** The method chain of a zod expression: `z.string().min(1).optional()` → root `string`, calls `min`, `optional`. */
function chain(
  expr: ts.Expression,
): { kind: string; args: readonly ts.Expression[]; calls: string[] } | undefined {
  const calls: string[] = [];
  let current: ts.Expression = expr;
  while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
    const target = current.expression.expression;
    if (ts.isIdentifier(target) && (target.text === 'z' || target.text === 'zod'))
      return { kind: current.expression.name.text, args: current.arguments, calls };
    calls.unshift(current.expression.name.text);
    current = target;
  }
  return undefined;
}

/** What a zod schema accepts: its kind, and for `z.object({...})` its fields. Anything else is `unknown`. */
export function zodShape(expr: ts.Expression | undefined): SchemaShape | undefined {
  if (expr === undefined) return undefined;
  const c = chain(expr);
  if (c === undefined) return { type: 'unknown' };
  if (c.kind !== 'object') return { type: c.kind };
  const obj = c.args[0];
  if (obj === undefined || !ts.isObjectLiteralExpression(obj)) return { type: 'object' };
  const fields: SchemaField[] = [];
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)))
      continue;
    const inner = chain(p.initializer);
    fields.push({
      name: p.name.text,
      type: inner?.kind ?? 'unknown',
      optional: inner?.calls.some((m) => OPTIONAL.has(m)) ?? false,
    });
  }
  return { type: 'object', fields: fields.sort((a, b) => a.name.localeCompare(b.name)) };
}

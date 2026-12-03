import ts from 'typescript';
import {
  columnNameOf,
  parsePrisma,
  tableNameOf,
  type PrismaModel,
} from '../../../../contracts/prisma-schema.js';
import type { SqlAction, SqlUses } from '../../../../contracts/sql-uses.js';

/** What each Prisma client operation does to the table. */
const OPERATIONS: Readonly<Record<string, readonly SqlAction[]>> = {
  findMany: ['select'],
  findUnique: ['select'],
  findUniqueOrThrow: ['select'],
  findFirst: ['select'],
  findFirstOrThrow: ['select'],
  count: ['select'],
  aggregate: ['select'],
  groupBy: ['select'],
  create: ['insert'],
  createMany: ['insert'],
  createManyAndReturn: ['insert'],
  update: ['update'],
  updateMany: ['update'],
  upsert: ['insert', 'update'],
  delete: ['delete'],
  deleteMany: ['delete'],
};
// Which action each argument key means for the fields named inside it.
const ARGUMENTS: Readonly<Record<string, SqlAction | 'operation'>> = {
  where: 'select',
  select: 'select',
  orderBy: 'select',
  by: 'select',
  cursor: 'select',
  data: 'operation',
  create: 'insert',
  update: 'update',
};

export interface PrismaModels {
  /** The client's accessor (`user` for `User`) to its model. */
  byAccessor: ReadonlyMap<string, PrismaModel>;
  byName: ReadonlyMap<string, PrismaModel>;
}

export function prismaModels(schemas: readonly { file: string; text: string }[]): PrismaModels {
  const models = parsePrisma(schemas).models;
  return {
    // The client lower-cases the first letter of the model's name, and only that.
    byAccessor: new Map(models.map((m) => [m.name.charAt(0).toLowerCase() + m.name.slice(1), m])),
    byName: new Map(models.map((m) => [m.name, m])),
  };
}

// Names that are a Prisma client by convention, for one received as a parameter or a class member.
const CLIENT_NAME = /prisma|^db$|^tx$|^client$|^orm$/i;

/** A receiver is a client when it was made with `new PrismaClient(…)` here, or is named like one. */
function isClient(node: ts.Expression, clients: ReadonlySet<string>): boolean {
  const name = ts.isIdentifier(node)
    ? node.text
    : ts.isPropertyAccessExpression(node)
      ? node.name.text
      : undefined;
  return name !== undefined && (clients.has(name) || CLIENT_NAME.test(name));
}

/** Names bound to `new PrismaClient(…)` (or a subclass such as `new PrismaService()`), also extended. */
export function findClients(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      let init: ts.Expression = node.initializer;
      // `new PrismaClient().$extends(…)`
      while (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression))
        init = init.expression.expression;
      if (ts.isNewExpression(init) && /Prisma\w*$/.test(init.expression.getText(sf)))
        names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/**
 * The tables and columns one call uses, when it has the shape `<client>.<model>.<operation>(args)`
 * and `<model>` is a model of the schema. Fields are read from the literal keys of `where`,
 * `select`, `orderBy`, `data`, `create` and `update`. Relations are not followed into.
 */
export function prismaCallUses(
  call: ts.CallExpression,
  models: PrismaModels,
  clients: ReadonlySet<string>,
): SqlUses | undefined {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee)) return undefined;
  const actions = OPERATIONS[callee.name.text];
  const delegate = callee.expression;
  if (actions === undefined || !ts.isPropertyAccessExpression(delegate)) return undefined;
  const model = models.byAccessor.get(delegate.name.text);
  if (model === undefined || !isClient(delegate.expression, clients)) return undefined;

  const table = tableNameOf(model);
  const uses: SqlUses = { tables: new Map([[table, new Set(actions)]]), columns: new Map() };
  const fields = new Set(model.fields.filter((f) => !models.byName.has(f.type)).map((f) => f.name));
  const args = call.arguments[0];
  if (args === undefined || !ts.isObjectLiteralExpression(args)) return uses;
  for (const property of args.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) continue;
    const meaning = ARGUMENTS[property.name.text];
    if (meaning === undefined) continue;
    const read = meaning === 'operation' ? actions : [meaning];
    for (const field of fieldKeys(property.initializer)) {
      if (!fields.has(field)) continue;
      const key = `${table}.${columnNameOf(model, field)}`;
      const seen = uses.columns.get(key) ?? new Set<SqlAction>();
      for (const a of read) seen.add(a);
      uses.columns.set(key, seen);
    }
  }
  return uses;
}

/** The field names an argument names: object keys (not into nested objects) and array elements. */
function fieldKeys(node: ts.Expression): string[] {
  if (ts.isObjectLiteralExpression(node))
    return node.properties.flatMap((p) =>
      (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name)
        ? [p.name.text]
        : [],
    );
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(fieldKeys);
  if (ts.isStringLiteralLike(node)) return [node.text];
  return [];
}

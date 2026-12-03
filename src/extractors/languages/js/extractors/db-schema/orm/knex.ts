import ts from 'typescript';
import type { ColumnDefinition } from '../../../../../contracts/db-tables.js';
import { lineOf, stringOf } from './ast.js';

/** What a migration's `up` does to the schema, in the order the calls appear. */
export type KnexOp =
  | { op: 'create'; table: string; columns: ColumnDefinition[]; line: number }
  | { op: 'add'; table: string; columns: ColumnDefinition[] }
  | { op: 'drop-column'; table: string; name: string }
  | { op: 'rename-column'; table: string; from: string; to: string }
  | { op: 'drop-table'; table: string }
  | { op: 'rename-table'; from: string; to: string };

const BUILDERS_WITH_DEFAULT = new Set(['increments', 'bigincrements']);
const SKIPPED = new Set([
  'index',
  'foreign',
  'primary',
  'unique',
  'dropindex',
  'dropforeign',
  'dropprimary',
  'dropunique',
  'comment',
  'engine',
  'charset',
  'collate',
]);

/** Knex migrations: `knex.schema.createTable`, `alterTable`, `dropTable`, only inside `up`. */
export function readKnexMigration(sf: ts.SourceFile): KnexOp[] {
  const ops: KnexOp[] = [];
  const up = upFunction(sf);
  if (up === undefined) return ops;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      // A chain `schema.createTable(a).createTable(b)` is read from its first call on.
      visit(node.expression.expression);
      const method = node.expression.name.text;
      const [name, callback] = node.arguments;
      const table = stringOf(name);
      if ((method === 'createTable' || method === 'createTableIfNotExists') && table !== undefined)
        ops.push({
          op: 'create',
          table,
          columns: builders(sf, callback, ops, table, false),
          line: lineOf(sf, node),
        });
      else if (
        (method === 'alterTable' || method === 'table') &&
        table !== undefined &&
        callback !== undefined &&
        isSchema(node.expression.expression)
      )
        builders(sf, callback, ops, table, true);
      else if ((method === 'dropTable' || method === 'dropTableIfExists') && table !== undefined)
        ops.push({ op: 'drop-table', table });
      else if (method === 'renameTable' && table !== undefined && stringOf(callback) !== undefined)
        ops.push({ op: 'rename-table', from: table, to: stringOf(callback) ?? table });
      else for (const arg of node.arguments) visit(arg);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(up);
  return ops;
}

const isSchema = (e: ts.Expression): boolean => /(?:^|\.)schema$/.test(e.getText());

/** The body of `up`, however the file exports it. */
function upFunction(sf: ts.SourceFile): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (found !== undefined) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'up') found = node.body;
    else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'up'
    )
      found = node.initializer;
    else if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'up')
      found = node.initializer;
    else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      /(?:^|\.)exports\.up$/.test(node.left.getText())
    )
      found = node.right;
    else ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The column builders called on the callback's table argument; changes to a table go to `ops`. */
function builders(
  sf: ts.SourceFile,
  callback: ts.Expression | undefined,
  ops: KnexOp[],
  table: string,
  alter: boolean,
): ColumnDefinition[] {
  const columns: ColumnDefinition[] = [];
  if (
    callback === undefined ||
    !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
  )
    return columns;
  const param = callback.parameters[0]?.name;
  const t = param !== undefined && ts.isIdentifier(param) ? param.text : 't';
  const body = ts.isBlock(callback.body) ? [...callback.body.statements] : [callback.body];
  for (const statement of body) {
    const expr = ts.isExpressionStatement(statement)
      ? statement.expression
      : ts.isExpression(statement)
        ? statement
        : undefined;
    const chain = expr === undefined ? undefined : receiverChain(expr, t);
    if (chain === undefined || expr === undefined) continue;
    const { root, calls } = chain;
    const name = root.name.toLowerCase();
    if (SKIPPED.has(name)) continue;
    if (name === 'dropcolumn' || name === 'dropcolumns') {
      for (const a of root.args)
        if (stringOf(a) !== undefined)
          ops.push({ op: 'drop-column', table, name: stringOf(a) ?? '' });
      continue;
    }
    if (name === 'renamecolumn') {
      const [from, to] = root.args.map(stringOf);
      if (from !== undefined && to !== undefined)
        ops.push({ op: 'rename-column', table, from, to });
      continue;
    }
    const made = columnsOf(sf, root, calls, expr);
    if (alter) ops.push({ op: 'add', table, columns: made });
    else columns.push(...made);
  }
  return columns;
}

/** `t.string('email').notNullable()` as its root (`string('email')`) and the calls after it. */
function receiverChain(
  expr: ts.Expression,
  t: string,
):
  | {
      root: { name: string; args: readonly ts.Expression[] };
      calls: { name: string; args: readonly ts.Expression[] }[];
    }
  | undefined {
  const calls: { name: string; args: readonly ts.Expression[] }[] = [];
  let current: ts.Expression = expr;
  while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
    const target = current.expression.expression;
    if (ts.isIdentifier(target) && target.text === t)
      return { root: { name: current.expression.name.text, args: current.arguments }, calls };
    calls.unshift({ name: current.expression.name.text, args: current.arguments });
    current = target;
  }
  return undefined;
}

function columnsOf(
  sf: ts.SourceFile,
  root: { name: string; args: readonly ts.Expression[] },
  calls: { name: string; args: readonly ts.Expression[] }[],
  at: ts.Node,
): ColumnDefinition[] {
  const type = root.name.toLowerCase();
  if (type === 'timestamps') {
    const line = lineOf(sf, at);
    return ['created_at', 'updated_at'].map((name) => ({
      name,
      type: 'timestamp',
      nullable: true,
      hasDefault: false,
      line,
    }));
  }
  const name = stringOf(root.args[0]) ?? (BUILDERS_WITH_DEFAULT.has(type) ? 'id' : undefined);
  if (name === undefined) return [];
  const length =
    root.args[1] !== undefined && ts.isNumericLiteral(root.args[1]) ? `(${root.args[1].text})` : '';
  const column: ColumnDefinition = {
    name,
    type: `${type}${length}`,
    nullable: true,
    hasDefault: BUILDERS_WITH_DEFAULT.has(type),
    line: lineOf(sf, at),
  };
  if (BUILDERS_WITH_DEFAULT.has(type)) Object.assign(column, { primaryKey: true, nullable: false });
  let target: string | undefined;
  for (const call of calls) {
    const method = call.name.toLowerCase();
    if (method === 'notnullable') column.nullable = false;
    else if (method === 'nullable') column.nullable = true;
    else if (method === 'primary') Object.assign(column, { primaryKey: true, nullable: false });
    else if (method === 'unique') column.unique = true;
    else if (method === 'defaultto') column.hasDefault = true;
    else if (method === 'references') {
      // `.references('id').inTable('users')` or `.references('users.id')`
      const ref = stringOf(call.args[0]);
      if (ref?.includes('.') === true) column.references = ref;
      else target = ref;
    } else if (method === 'intable' && target !== undefined)
      column.references = `${stringOf(call.args[0]) ?? ''}.${target}`;
  }
  return [column];
}

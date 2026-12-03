import ts from 'typescript';
import type { ColumnDefinition, TableDef } from '../../../../../contracts/db-tables.js';
import { chainOf, entriesOf, lineOf, objectOf, propertyOf, stringOf } from './ast.js';

const TABLE_FUNCTIONS = new Set(['pgTable', 'mysqlTable', 'sqliteTable', 'singlestoreTable']);
const IMPLICIT_DEFAULT = new Set(['serial', 'bigserial', 'smallserial']);
const DEFAULTS = new Set([
  'default',
  '$default',
  '$defaultFn',
  'defaultNow',
  'defaultRandom',
  'generatedAlwaysAsIdentity',
  'generatedByDefaultAsIdentity',
  'generatedAlwaysAs',
  'autoincrement',
]);

interface Pending {
  table: TableDef;
  variable: string;
  /** Column key → `variable.key` it points at, resolved once every table is known. */
  references: Map<string, string>;
  keys: Map<string, string>;
}

/** `pgTable('users', { id: serial('id').primaryKey() })` and the MySQL and SQLite forms. */
export function readDrizzle(sf: ts.SourceFile, file: string): TableDef[] {
  const pending: Pending[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      const call = node.initializer;
      if (
        ts.isCallExpression(call) &&
        ts.isIdentifier(call.expression) &&
        TABLE_FUNCTIONS.has(call.expression.text)
      ) {
        const name = stringOf(call.arguments[0]);
        const columns = objectOf(call.arguments[1]);
        if (name !== undefined && columns !== undefined)
          pending.push(readTable(sf, file, node.name.text, name, columns, node));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return resolve(pending);
}

function readTable(
  sf: ts.SourceFile,
  file: string,
  variable: string,
  name: string,
  object: ts.ObjectLiteralExpression,
  node: ts.Node,
): Pending {
  const table: TableDef = { name, file, line: lineOf(sf, node), columns: [] };
  const references = new Map<string, string>();
  const keys = new Map<string, string>();
  for (const [key, value, property] of entriesOf(object)) {
    const chain = chainOf(value);
    if (chain === undefined) continue;
    const type = chain.root.name.toLowerCase();
    const named = stringOf(chain.root.args[0]);
    const options = chain.root.args.find((a) => ts.isObjectLiteralExpression(a));
    const length = propertyOf(options, 'length');
    const column: ColumnDefinition = {
      name: named ?? key,
      type: length !== undefined && ts.isNumericLiteral(length) ? `${type}(${length.text})` : type,
      nullable: true,
      hasDefault: IMPLICIT_DEFAULT.has(type),
      line: lineOf(sf, property),
    };
    for (const call of chain.calls) {
      if (call.name === 'notNull') column.nullable = false;
      else if (call.name === 'primaryKey')
        Object.assign(column, { primaryKey: true, nullable: false });
      else if (call.name === 'unique') column.unique = true;
      else if (DEFAULTS.has(call.name)) column.hasDefault = true;
      else if (call.name === 'references') {
        // `.references(() => users.id)`
        const target = objectReference(call.args[0]);
        if (target !== undefined) references.set(key, target);
      }
    }
    if (IMPLICIT_DEFAULT.has(type)) column.nullable = false;
    keys.set(key, column.name);
    table.columns.push(column);
  }
  return { table, variable, references, keys };
}

// `() => users.id` → `users.id`
function objectReference(node: ts.Expression | undefined): string | undefined {
  if (node === undefined || !(ts.isArrowFunction(node) || ts.isFunctionExpression(node)))
    return undefined;
  const body = ts.isBlock(node.body)
    ? node.body.statements.find(ts.isReturnStatement)?.expression
    : node.body;
  return body !== undefined &&
    ts.isPropertyAccessExpression(body) &&
    ts.isIdentifier(body.expression)
    ? `${body.expression.text}.${body.name.text}`
    : undefined;
}

/** Foreign keys name the other table's variable and column key; they become table and column names. */
function resolve(pending: readonly Pending[]): TableDef[] {
  const byVariable = new Map(pending.map((p) => [p.variable, p]));
  for (const p of pending) {
    for (const [key, target] of p.references) {
      const [variable, targetKey] = target.split('.');
      const other = variable === undefined ? undefined : byVariable.get(variable);
      const column = p.table.columns.find((c) => c.name === p.keys.get(key));
      if (other !== undefined && column !== undefined && targetKey !== undefined)
        column.references = `${other.table.name}.${other.keys.get(targetKey) ?? targetKey}`;
    }
  }
  return pending.map((p) => p.table);
}

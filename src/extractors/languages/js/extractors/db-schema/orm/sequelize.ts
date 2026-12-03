import ts from 'typescript';
import {
  pluralize,
  type ColumnDefinition,
  type TableDef,
} from '../../../../../contracts/db-tables.js';
import { entriesOf, lineOf, propertyOf, stringOf } from './ast.js';

const isTrue = (n: ts.Node | undefined) => n?.kind === ts.SyntaxKind.TrueKeyword;
const isFalse = (n: ts.Node | undefined) => n?.kind === ts.SyntaxKind.FalseKeyword;

/**
 * `sequelize.define('User', { … }, { tableName })` and `User.init({ … }, { sequelize, tableName })`.
 * Sequelize adds `id`, `createdAt` and `updatedAt` unless told not to, and names the table by
 * pluralizing the model, so a table named that way is `possible`.
 */
export function readSequelize(sf: ts.SourceFile, file: string): TableDef[] {
  const tables: TableDef[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const [a, b, c] = node.arguments;
      if (method === 'define' && stringOf(a) !== undefined && b !== undefined)
        tables.push(build(sf, file, stringOf(a) ?? '', b, c, node));
      else if (
        method === 'init' &&
        a !== undefined &&
        ts.isObjectLiteralExpression(a) &&
        b !== undefined &&
        ts.isObjectLiteralExpression(b)
      ) {
        const model =
          stringOf(propertyOf(b, 'modelName')) ??
          (ts.isIdentifier(node.expression.expression)
            ? node.expression.expression.text
            : undefined);
        if (model !== undefined && propertyOf(b, 'sequelize') !== undefined)
          tables.push(build(sf, file, model, a, b, node));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return tables;
}

function build(
  sf: ts.SourceFile,
  file: string,
  model: string,
  attributes: ts.Expression,
  options: ts.Expression | undefined,
  node: ts.Node,
): TableDef {
  const written = stringOf(propertyOf(options, 'tableName'));
  const table: TableDef = {
    name: written ?? pluralize(model),
    file,
    line: lineOf(sf, node),
    columns: [],
    ...(written === undefined ? { confidence: 'possible' as const } : {}),
  };
  for (const [key, value, property] of entriesOf(attributes)) {
    const column = columnOf(sf, key, value, property);
    table.columns.push(column);
  }
  if (!table.columns.some((c) => c.primaryKey === true))
    table.columns.unshift({
      name: 'id',
      type: 'integer',
      nullable: false,
      hasDefault: true,
      primaryKey: true,
      line: table.line,
    });
  if (!isFalse(propertyOf(options, 'timestamps'))) {
    for (const name of ['createdAt', 'updatedAt'])
      if (!table.columns.some((c) => c.name === name))
        table.columns.push({
          name,
          type: 'date',
          nullable: false,
          hasDefault: false,
          line: table.line,
        });
  }
  return table;
}

function columnOf(
  sf: ts.SourceFile,
  key: string,
  value: ts.Expression,
  property: ts.Node,
): ColumnDefinition {
  // `email: DataTypes.STRING` is a column with only a type.
  const config = ts.isObjectLiteralExpression(value) ? value : undefined;
  const typeNode = config === undefined ? value : propertyOf(config, 'type');
  const primaryKey = isTrue(propertyOf(config, 'primaryKey'));
  const references = propertyOf(config, 'references');
  const target = references === undefined ? undefined : stringOf(propertyOf(references, 'model'));
  const targetKey =
    references === undefined ? undefined : (stringOf(propertyOf(references, 'key')) ?? 'id');
  return {
    name: stringOf(propertyOf(config, 'field')) ?? key,
    type: typeNode === undefined ? 'unknown' : typeName(typeNode, sf),
    nullable: !primaryKey && !isFalse(propertyOf(config, 'allowNull')),
    hasDefault:
      propertyOf(config, 'defaultValue') !== undefined ||
      isTrue(propertyOf(config, 'autoIncrement')),
    ...(primaryKey ? { primaryKey: true } : {}),
    ...(isTrue(propertyOf(config, 'unique')) ? { unique: true } : {}),
    ...(target === undefined ? {} : { references: `${target}.${targetKey ?? 'id'}` }),
    line: lineOf(sf, property),
  };
}

/** `DataTypes.STRING(255)` → `string(255)`; `Sequelize.INTEGER` → `integer`. */
function typeName(node: ts.Expression, sf: ts.SourceFile): string {
  const callee = ts.isCallExpression(node) ? node.expression : node;
  const base = ts.isPropertyAccessExpression(callee)
    ? callee.name.text
    : ts.isIdentifier(callee)
      ? callee.text
      : node.getText(sf);
  const length =
    ts.isCallExpression(node) &&
    node.arguments[0] !== undefined &&
    ts.isNumericLiteral(node.arguments[0])
      ? `(${node.arguments[0].text})`
      : '';
  return `${base.toLowerCase()}${length}`;
}

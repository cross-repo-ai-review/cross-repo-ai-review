import ts from 'typescript';
import {
  pluralize,
  type ColumnDefinition,
  type TableDef,
} from '../../../../../contracts/db-tables.js';
import { entriesOf, lineOf, propertyOf, stringOf } from './ast.js';

/**
 * `new Schema({ name: String, age: { type: Number, required: true } })` named by
 * `mongoose.model('User', schema)`. A collection is a table here. It is named by the `collection`
 * option or the lower-cased, pluralized model name (`possible`), and always has `_id`.
 */
export function readMongoose(sf: ts.SourceFile, file: string): TableDef[] {
  const schemas = new Map<
    string,
    { fields: ts.Expression; options: ts.Expression | undefined; node: ts.Node }
  >();
  const models: { model: string; schema: string | ts.NewExpression; node: ts.Node }[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      isSchema(node.initializer)
    ) {
      const [fields, options] = node.initializer.arguments ?? [];
      if (fields !== undefined) schemas.set(node.name.text, { fields, options, node });
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'model'
    ) {
      const [name, schema] = node.arguments;
      const model = stringOf(name);
      if (model !== undefined && schema !== undefined) {
        if (ts.isIdentifier(schema)) models.push({ model, schema: schema.text, node });
        else if (isSchema(schema)) models.push({ model, schema, node });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return models.flatMap(({ model, schema, node }) => {
    const found =
      typeof schema === 'string'
        ? schemas.get(schema)
        : { fields: schema.arguments?.[0], options: schema.arguments?.[1], node };
    if (found?.fields === undefined) return [];
    const written = stringOf(propertyOf(found.options, 'collection'));
    const columns: ColumnDefinition[] = [
      {
        name: '_id',
        type: 'objectid',
        nullable: false,
        hasDefault: true,
        primaryKey: true,
        line: lineOf(sf, node),
      },
    ];
    for (const [key, value, property] of entriesOf(found.fields))
      columns.push(fieldOf(sf, key, value, property));
    return [
      {
        name: written ?? pluralize(model.toLowerCase()),
        file,
        line: lineOf(sf, node),
        columns,
        ...(written === undefined ? { confidence: 'possible' as const } : {}),
      },
    ];
  });
}

function isSchema(node: ts.Expression): node is ts.NewExpression {
  return ts.isNewExpression(node) && /(?:^|\.)Schema$/.test(node.expression.getText());
}

function fieldOf(
  sf: ts.SourceFile,
  key: string,
  value: ts.Expression,
  property: ts.Node,
): ColumnDefinition {
  const config = ts.isObjectLiteralExpression(value) ? value : undefined;
  const type = config === undefined ? value : propertyOf(config, 'type');
  const required = propertyOf(config, 'required');
  return {
    name: key,
    type: typeText(type, sf),
    nullable:
      required?.kind !== ts.SyntaxKind.TrueKeyword &&
      !(required !== undefined && ts.isArrayLiteralExpression(required)),
    hasDefault: propertyOf(config, 'default') !== undefined,
    ...(propertyOf(config, 'unique')?.kind === ts.SyntaxKind.TrueKeyword ? { unique: true } : {}),
    line: lineOf(sf, property),
  };
}

function typeText(node: ts.Expression | undefined, sf: ts.SourceFile): string {
  if (node === undefined) return 'unknown';
  if (ts.isArrayLiteralExpression(node)) return 'array';
  if (ts.isObjectLiteralExpression(node)) return 'object';
  return node
    .getText(sf)
    .replace(/^(?:mongoose\.)?(?:Schema\.)?(?:Types\.)?/, '')
    .toLowerCase();
}

import ts from 'typescript';
import {
  snakeCase,
  type ColumnDefinition,
  type TableDef,
} from '../../../../../contracts/db-tables.js';
import { lineOf, propertyOf, stringOf } from './ast.js';

const COLUMN_DECORATORS = new Set([
  'Column',
  'PrimaryColumn',
  'PrimaryGeneratedColumn',
  'CreateDateColumn',
  'UpdateDateColumn',
  'DeleteDateColumn',
  'VersionColumn',
  'ObjectIdColumn',
  'PrimaryKey',
  'Property',
  'SerializedPrimaryKey',
]);
const PRIMARY = new Set([
  'PrimaryColumn',
  'PrimaryGeneratedColumn',
  'ObjectIdColumn',
  'PrimaryKey',
  'SerializedPrimaryKey',
]);
const GENERATED = new Set([
  'PrimaryGeneratedColumn',
  'CreateDateColumn',
  'UpdateDateColumn',
  'DeleteDateColumn',
  'VersionColumn',
]);

type Orm = 'typeorm' | 'mikro-orm';

interface Pending {
  table: TableDef;
  className: string;
  /** Foreign-key columns waiting for the class they point at: column → target class. */
  targets: Map<ColumnDefinition, string>;
}

const decoratorsOf = (node: ts.Node): ts.Decorator[] =>
  ts.canHaveDecorators(node) ? [...(ts.getDecorators(node) ?? [])] : [];

/** A decorator as its name and arguments; a bare `@Entity` has none. */
interface Deco {
  name: string;
  args: readonly ts.Expression[];
}

function decorator(node: ts.Node, ...names: string[]): Deco | undefined {
  for (const d of decoratorsOf(node)) {
    const e = d.expression;
    const callee = ts.isCallExpression(e) ? e.expression : e;
    if (ts.isIdentifier(callee) && names.includes(callee.text))
      return { name: callee.text, args: ts.isCallExpression(e) ? [...e.arguments] : [] };
  }
  return undefined;
}

/** `@Entity() class User { @Column() name: string }` for TypeORM and MikroORM. */
export function readEntities(sf: ts.SourceFile, file: string): TableDef[] {
  const orm = ormOf(sf);
  if (orm === undefined) return [];
  const pending: Pending[] = [];
  for (const statement of sf.statements) {
    if (!ts.isClassDeclaration(statement) || statement.name === undefined) continue;
    const entity = decorator(statement, 'Entity');
    if (entity === undefined) continue;
    pending.push(readClass(sf, file, orm, statement, statement.name.text, entity));
  }
  const byClass = new Map(pending.map((p) => [p.className, p.table]));
  for (const p of pending)
    for (const [column, target] of p.targets) {
      const other = byClass.get(target);
      const key = other?.columns.find((c) => c.primaryKey === true) ?? other?.columns[0];
      if (other !== undefined && key !== undefined) column.references = `${other.name}.${key.name}`;
    }
  return pending.map((p) => p.table);
}

function ormOf(sf: ts.SourceFile): Orm | undefined {
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue;
    const from = s.moduleSpecifier.text;
    if (from === 'typeorm') return 'typeorm';
    if (from.startsWith('@mikro-orm/')) return 'mikro-orm';
  }
  return undefined;
}

function readClass(
  sf: ts.SourceFile,
  file: string,
  orm: Orm,
  cls: ts.ClassDeclaration,
  className: string,
  entity: Deco,
): Pending {
  const first = entity.args[0];
  const options = first !== undefined && ts.isObjectLiteralExpression(first) ? first : undefined;
  const written =
    stringOf(first) ??
    stringOf(propertyOf(options, 'name')) ??
    stringOf(propertyOf(options, 'tableName'));
  const table: TableDef = {
    name: written ?? snakeCase(className),
    file,
    line: lineOf(sf, cls),
    columns: [],
    ...(written === undefined ? { confidence: 'possible' as const } : {}),
  };
  const targets = new Map<ColumnDefinition, string>();
  for (const member of cls.members) {
    if (!ts.isPropertyDeclaration(member) || !ts.isIdentifier(member.name)) continue;
    const property = member.name.text;
    const column = decorator(member, ...COLUMN_DECORATORS);
    if (column !== undefined) {
      table.columns.push(columnOf(sf, orm, member, property, column));
      continue;
    }
    // The owning side of a many-to-one is a foreign key column.
    const relation = decorator(member, 'ManyToOne', 'OneToOne');
    const join = decorator(member, 'JoinColumn');
    if (
      relation === undefined ||
      (orm === 'typeorm' && relation.name === 'OneToOne' && join === undefined)
    )
      continue;
    const joinName =
      stringOf(propertyOf(join?.args[0], 'name')) ??
      stringOf(propertyOf(relation.args[1], 'joinColumn'));
    const foreign: ColumnDefinition = {
      name: joinName ?? (orm === 'typeorm' ? `${property}Id` : `${snakeCase(property)}_id`),
      type: 'reference',
      nullable:
        member.questionToken !== undefined ||
        propertyOf(relation.args[1] ?? relation.args[0], 'nullable')?.kind ===
          ts.SyntaxKind.TrueKeyword,
      hasDefault: false,
      line: lineOf(sf, member),
    };
    table.columns.push(foreign);
    const target = targetClass(relation);
    if (target !== undefined) targets.set(foreign, target);
  }
  return { table, className, targets };
}

// `@ManyToOne(() => Org)` and `@ManyToOne({ entity: () => Org })`
function targetClass(relation: Deco): string | undefined {
  const arg = relation.args[0];
  const fn =
    arg !== undefined && ts.isObjectLiteralExpression(arg) ? propertyOf(arg, 'entity') : arg;
  if (fn === undefined || !ts.isArrowFunction(fn)) return undefined;
  return ts.isIdentifier(fn.body) ? fn.body.text : undefined;
}

function columnOf(
  sf: ts.SourceFile,
  orm: Orm,
  member: ts.PropertyDeclaration,
  property: string,
  call: Deco,
): ColumnDefinition {
  const kind = call.name;
  const args = call.args;
  const options = args.find((a) => ts.isObjectLiteralExpression(a));
  const written =
    stringOf(propertyOf(options, 'name')) ?? stringOf(propertyOf(options, 'fieldName'));
  const declared = stringOf(args[0]) ?? stringOf(propertyOf(options, 'type'));
  const typeNode = member.type;
  const nullableType =
    typeNode !== undefined &&
    ts.isUnionTypeNode(typeNode) &&
    typeNode.types.some(
      (t) =>
        t.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword),
    );
  const nullableOption = propertyOf(options, 'nullable')?.kind === ts.SyntaxKind.TrueKeyword;
  const primary =
    PRIMARY.has(kind) || propertyOf(options, 'primary')?.kind === ts.SyntaxKind.TrueKeyword;
  const length = propertyOf(options, 'length');
  const base = (declared ?? typeNode?.getText(sf) ?? 'unknown')
    .replace(/\s*\|\s*null$/, '')
    .toLowerCase();
  return {
    name: written ?? (orm === 'typeorm' ? property : snakeCase(property)),
    type: length !== undefined && ts.isNumericLiteral(length) ? `${base}(${length.text})` : base,
    nullable: !primary && (member.questionToken !== undefined || nullableType || nullableOption),
    hasDefault:
      GENERATED.has(kind) ||
      propertyOf(options, 'default') !== undefined ||
      propertyOf(options, 'defaultRaw') !== undefined,
    ...(primary ? { primaryKey: true } : {}),
    ...(propertyOf(options, 'unique')?.kind === ts.SyntaxKind.TrueKeyword ? { unique: true } : {}),
    line: lineOf(sf, member),
  };
}

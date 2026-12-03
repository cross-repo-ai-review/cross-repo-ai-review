import ts from 'typescript';
import { pluralize, snakeCase } from '../../../../../contracts/db-tables.js';
import { chainOf, entriesOf, propertyOf, stringOf } from './ast.js';

/**
 * What a query needs to know about a model: the table it is, and the column each of its
 * properties is called (`createdAt` → `created_at`). The names the models are known by in code are
 * the keys of `OrmModels`: a Drizzle table's variable, a Sequelize model's identifier, a TypeORM
 * entity's class. A name worked out by convention rather than written is `possible`.
 */
export interface ModelInfo {
  table: string;
  keys: ReadonlyMap<string, string>;
  possible: boolean;
}

const TABLE_FUNCTIONS = new Set(['pgTable', 'mysqlTable', 'sqliteTable', 'singlestoreTable']);
const ENTITY_COLUMNS = new Set([
  'Column',
  'PrimaryColumn',
  'PrimaryGeneratedColumn',
  'CreateDateColumn',
  'UpdateDateColumn',
  'DeleteDateColumn',
  'VersionColumn',
  'ObjectIdColumn',
]);

export class OrmModels {
  readonly drizzle = new Map<string, ModelInfo>();
  readonly sequelize = new Map<string, ModelInfo>();
  readonly typeorm = new Map<string, ModelInfo>();

  add(sf: ts.SourceFile): void {
    const text = sf.text;
    if (/drizzle-orm/.test(text)) this.addDrizzle(sf);
    if (/sequelize/i.test(text)) this.addSequelize(sf);
    if (/typeorm/.test(text)) this.addTypeorm(sf);
  }

  /** `export const users = pgTable('users', { createdAt: timestamp('created_at') })` */
  private addDrizzle(sf: ts.SourceFile): void {
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const call = node.initializer;
        if (
          ts.isCallExpression(call) &&
          ts.isIdentifier(call.expression) &&
          TABLE_FUNCTIONS.has(call.expression.text)
        ) {
          const table = stringOf(call.arguments[0]);
          if (table !== undefined) {
            const keys = new Map<string, string>();
            for (const [key, value] of entriesOf(call.arguments[1])) {
              const chain = chainOf(value);
              keys.set(key, stringOf(chain?.root.args[0]) ?? key);
            }
            this.drizzle.set(node.name.text, { table, keys, possible: false });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  /** `sequelize.define('User', {...}, { tableName })` and `User.init({...}, { sequelize, tableName })` */
  private addSequelize(sf: ts.SourceFile): void {
    const read = (
      identifier: string,
      model: string,
      attributes: ts.Expression,
      options: ts.Expression | undefined,
    ) => {
      const written = stringOf(propertyOf(options, 'tableName'));
      const keys = new Map<string, string>();
      for (const [key, value] of entriesOf(attributes))
        keys.set(key, stringOf(propertyOf(value, 'field')) ?? key);
      this.sequelize.set(identifier, {
        table: written ?? pluralize(model),
        keys,
        possible: written === undefined,
      });
    };
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const [a, b, c] = node.arguments;
        const holder = node.parent;
        if (method === 'define' && stringOf(a) !== undefined && b !== undefined) {
          const identifier =
            ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)
              ? holder.name.text
              : stringOf(a);
          if (identifier !== undefined) read(identifier, stringOf(a) ?? identifier, b, c);
        } else if (
          method === 'init' &&
          a !== undefined &&
          b !== undefined &&
          ts.isObjectLiteralExpression(a) &&
          ts.isObjectLiteralExpression(b) &&
          propertyOf(b, 'sequelize') !== undefined &&
          ts.isIdentifier(node.expression.expression)
        ) {
          const identifier = node.expression.expression.text;
          read(identifier, stringOf(propertyOf(b, 'modelName')) ?? identifier, a, b);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  /** `@Entity('users') class User { @Column({ name: 'email_addr' }) email: string }` */
  private addTypeorm(sf: ts.SourceFile): void {
    for (const st of sf.statements) {
      if (!ts.isClassDeclaration(st) || st.name === undefined) continue;
      const entity = decoratorOf(st, 'Entity');
      if (entity === undefined) continue;
      const first = entity[0];
      const options =
        first !== undefined && ts.isObjectLiteralExpression(first) ? first : undefined;
      const written = stringOf(first) ?? stringOf(propertyOf(options, 'name'));
      const keys = new Map<string, string>();
      for (const member of st.members) {
        if (!ts.isPropertyDeclaration(member) || !ts.isIdentifier(member.name)) continue;
        const column = decoratorOf(member, ...ENTITY_COLUMNS);
        if (column === undefined) continue;
        const opts = column.find((a) => ts.isObjectLiteralExpression(a));
        keys.set(member.name.text, stringOf(propertyOf(opts, 'name')) ?? member.name.text);
      }
      this.typeorm.set(st.name.text, {
        table: written ?? snakeCase(st.name.text),
        keys,
        possible: written === undefined,
      });
    }
  }
}

/** The arguments of the first of these decorators on a node, `undefined` when it has none of them. */
function decoratorOf(node: ts.Node, ...names: string[]): readonly ts.Expression[] | undefined {
  for (const d of ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : []) {
    const e = d.expression;
    const callee = ts.isCallExpression(e) ? e.expression : e;
    if (ts.isIdentifier(callee) && names.includes(callee.text))
      return ts.isCallExpression(e) ? e.arguments : [];
  }
  return undefined;
}

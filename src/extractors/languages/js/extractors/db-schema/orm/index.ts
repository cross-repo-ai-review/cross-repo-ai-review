import type ts from 'typescript';
import type { ColumnDefinition, TableDef } from '../../../../../contracts/db-tables.js';
import { readEntities } from './decorators.js';
import { readDrizzle } from './drizzle.js';
import { readKnexMigration, type KnexOp } from './knex.js';
import { readKysely } from './kysely.js';
import { readMongoose } from './mongoose.js';
import { readSequelize } from './sequelize.js';

/**
 * The tables ORM models and migrations define, gathered across a package's files. Models are
 * definitions, so a later file replaces an earlier table of the same name. Knex migrations are
 * changes, so they are replayed in the order the files are given (the caller sorts them).
 */
export class OrmTables {
  private readonly tables = new Map<string, TableDef>();

  add(sf: ts.SourceFile, file: string): void {
    const text = sf.text;
    const found: TableDef[] = [];
    if (/drizzle-orm/.test(text)) found.push(...readDrizzle(sf, file));
    if (/typeorm|@mikro-orm/.test(text)) found.push(...readEntities(sf, file));
    if (/sequelize/i.test(text)) found.push(...readSequelize(sf, file));
    if (/mongoose/.test(text)) found.push(...readMongoose(sf, file));
    if (/kysely/i.test(text)) found.push(...readKysely(sf, file));
    for (const table of found) this.tables.set(table.name, table);
    if (/\.schema\b|createTable|alterTable/.test(text))
      for (const op of readKnexMigration(sf)) this.apply(op, file);
  }

  all(): TableDef[] {
    return [...this.tables.values()];
  }

  private apply(op: KnexOp, file: string): void {
    switch (op.op) {
      case 'create':
        this.tables.set(op.table, {
          name: op.table,
          file,
          line: op.line,
          columns: withFile(op.columns, file),
        });
        return;
      case 'add':
        this.tables.get(op.table)?.columns.push(...withFile(op.columns, file));
        return;
      case 'drop-column': {
        const table = this.tables.get(op.table);
        if (table !== undefined) table.columns = table.columns.filter((c) => c.name !== op.name);
        return;
      }
      case 'rename-column': {
        const column = this.tables.get(op.table)?.columns.find((c) => c.name === op.from);
        if (column !== undefined) column.name = op.to;
        return;
      }
      case 'drop-table':
        this.tables.delete(op.table);
        return;
      case 'rename-table': {
        const table = this.tables.get(op.from);
        if (table === undefined) return;
        this.tables.delete(op.from);
        this.tables.set(op.to, { ...table, name: op.to });
      }
    }
  }
}

const withFile = (columns: ColumnDefinition[], file: string): ColumnDefinition[] =>
  columns.map((c) => ({ ...c, file }));

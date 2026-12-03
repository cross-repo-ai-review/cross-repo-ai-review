import type { Confidence, ExposedContract } from './contract.js';

/**
 * A table as a model or migration defines it, whatever language or ORM it was read from. Packs
 * build these and `dbTableContracts` turns them into the `db-table` and `db-column` contracts, so
 * every pack writes the same shapes (the neutral pack's SQL and Prisma readers write the same ones).
 */
export interface TableDef {
  name: string;
  file: string;
  line: number;
  columns: ColumnDefinition[];
  /** `possible` when the table's name was worked out by a naming convention rather than written. */
  confidence?: Confidence;
}

export interface ColumnDefinition {
  name: string;
  type: string;
  nullable: boolean;
  hasDefault: boolean;
  primaryKey?: boolean;
  unique?: boolean;
  /** `table.column` of the column it refers to. */
  references?: string;
  line: number;
  file?: string;
}

export function dbTableContracts(tables: Iterable<TableDef>, dialect: string): ExposedContract[] {
  const out: ExposedContract[] = [];
  for (const table of [...tables].sort((a, b) => a.name.localeCompare(b.name))) {
    const confidence = table.confidence ?? 'high';
    out.push({
      kind: 'db-table',
      name: table.name,
      location: { path: table.file, line: table.line },
      signature: {
        primaryKey: table.columns.filter((c) => c.primaryKey === true).map((c) => c.name),
      },
      confidence,
      dialect,
    });
    for (const column of table.columns) {
      out.push({
        kind: 'db-column',
        name: `${table.name}.${column.name}`,
        location: { path: column.file ?? table.file, line: column.line },
        signature: {
          table: table.name,
          type: column.type,
          nullable: column.nullable,
          hasDefault: column.hasDefault,
          ...(column.primaryKey === true ? { primaryKey: true } : {}),
          ...(column.unique === true ? { unique: true } : {}),
          ...(column.references === undefined ? {} : { references: column.references }),
        },
        confidence,
        dialect,
      });
    }
  }
  return out;
}

/** `UserProfile` → `user_profile`, as TypeORM and MikroORM name tables and columns by default. */
export function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

/** English plurals the way Sequelize and Mongoose name tables and collections: `user` → `users`. */
export function pluralize(word: string): string {
  if (/(?:s|x|z|ch|sh)$/i.test(word)) return `${word}es`;
  if (/[^aeiou]y$/i.test(word)) return `${word.slice(0, -1)}ies`;
  return `${word}s`;
}

/** Tables as definitions and migrations change them, applied in the order the caller gives them. */
export class DbTableSet {
  private readonly tables = new Map<string, TableDef>();

  /** A model or `CREATE TABLE`: replaces a table of the same name. */
  define(table: TableDef): void {
    this.tables.set(table.name, table);
  }

  addColumns(table: string, columns: ColumnDefinition[], file: string): void {
    this.tables.get(table)?.columns.push(...columns.map((c) => ({ ...c, file })));
  }

  dropColumn(table: string, name: string): void {
    const t = this.tables.get(table);
    if (t !== undefined) t.columns = t.columns.filter((c) => c.name !== name);
  }

  alterColumn(table: string, name: string, change: Partial<ColumnDefinition>): void {
    const column = this.tables.get(table)?.columns.find((c) => c.name === name);
    if (column !== undefined) Object.assign(column, change);
  }

  dropTable(table: string): void {
    this.tables.delete(table);
  }

  renameTable(from: string, to: string): void {
    const t = this.tables.get(from);
    if (t === undefined) return;
    this.tables.delete(from);
    this.tables.set(to, { ...t, name: to });
  }

  all(): TableDef[] {
    return [...this.tables.values()];
  }
}

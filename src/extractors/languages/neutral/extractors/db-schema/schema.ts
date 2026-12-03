import type { ColumnDef, ForeignKey, Op } from './ddl.js';

export interface TableState {
  name: string;
  file: string;
  line: number;
  dialect: string;
  primaryKey: string[];
  columns: Map<string, ColumnState>;
}

export interface ColumnState extends Omit<ColumnDef, 'line'> {
  file: string;
  line: number;
  dialect: string;
}

/** The schema migrations leave behind, built by applying their operations in order. */
export class Schema {
  readonly tables = new Map<string, TableState>();

  apply(op: Op, file: string, dialect: string, line: number): void {
    switch (op.op) {
      case 'createTable': {
        const columns = new Map<string, ColumnState>();
        for (const c of op.columns) columns.set(c.name, { ...c, file, dialect });
        for (const fk of op.foreignKeys) this.link(columns, fk);
        this.tables.set(op.table, {
          name: op.table,
          file,
          line: op.line,
          dialect,
          primaryKey: op.primaryKey,
          columns,
        });
        return;
      }
      case 'dropTable':
        this.tables.delete(op.table);
        return;
      case 'renameTable': {
        const table = this.tables.get(op.from);
        if (table === undefined) return;
        this.tables.delete(op.from);
        this.tables.set(op.to, { ...table, name: op.to });
        return;
      }
      case 'addColumn':
        this.tables.get(op.table)?.columns.set(op.column.name, { ...op.column, file, dialect });
        return;
      case 'dropColumn': {
        const table = this.tables.get(op.table);
        table?.columns.delete(op.name);
        if (table !== undefined) table.primaryKey = table.primaryKey.filter((c) => c !== op.name);
        return;
      }
      case 'renameColumn':
        this.rename(op.table, op.from, op.to);
        return;
      case 'alterColumn': {
        const column = this.tables.get(op.table)?.columns.get(op.name);
        if (column !== undefined) Object.assign(column, op.change, { file, line, dialect });
        return;
      }
      case 'replaceColumn': {
        const table = this.tables.get(op.table);
        if (table === undefined) return;
        if (op.name !== op.column.name) this.rename(op.table, op.name, op.column.name);
        table.columns.set(op.column.name, { ...op.column, file, dialect });
        return;
      }
      case 'addPrimaryKey': {
        const table = this.tables.get(op.table);
        if (table === undefined) return;
        table.primaryKey = op.columns;
        for (const name of op.columns) {
          const column = table.columns.get(name);
          if (column !== undefined) Object.assign(column, { primaryKey: true, nullable: false });
        }
        return;
      }
      case 'addForeignKey': {
        const table = this.tables.get(op.table);
        if (table !== undefined) this.link(table.columns, op.foreignKey);
      }
    }
  }

  // A key over several columns references one column each, in order; only a one-column key says which.
  private link(columns: Map<string, ColumnState>, fk: ForeignKey): void {
    if (fk.columns.length !== 1) return;
    const column = columns.get(fk.columns[0] ?? '');
    if (column !== undefined) column.references = fk.references;
  }

  private rename(table: string, from: string, to: string): void {
    const t = this.tables.get(table);
    const column = t?.columns.get(from);
    if (t === undefined || column === undefined) return;
    // Rebuilt so the column keeps its place in the order.
    t.columns = new Map(
      [...t.columns].map(([k, v]) => (k === from ? [to, { ...v, name: to }] : [k, v])),
    );
    t.primaryKey = t.primaryKey.map((c) => (c === from ? to : c));
  }
}

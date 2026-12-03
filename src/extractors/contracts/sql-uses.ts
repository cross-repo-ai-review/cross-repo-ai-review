import sqlParser from 'node-sql-parser';

/**
 * The tables and columns a SQL string uses (architecture: Stack detection and extractors,
 * `db-schema`). Shared by every language pack's `db-schema`, which find the strings in their own
 * syntax and hand them here. The parser is `node-sql-parser`; each string is tried as PostgreSQL,
 * then MySQL, then SQLite, and a string that is not SQL in any of them gives `undefined`.
 */
export type SqlAction = 'select' | 'insert' | 'update' | 'delete';

export interface SqlUses {
  /** Table name → what is done to it. Names follow the `db-schema` contracts: `schema.table` outside `public`. */
  tables: Map<string, Set<SqlAction>>;
  /** `table.column` → what is done with it. Columns with no table, in a query over several, are left out. */
  columns: Map<string, Set<SqlAction>>;
}

const MAX_SQL_LENGTH = 20_000;
// Which one parsed a string says nothing once placeholders are `?`, so it is not recorded.
const DIALECTS = ['PostgresQL', 'MySQL', 'SQLite'] as const;
const ACTIONS = new Set<string>(['select', 'insert', 'update', 'delete']);

const { Parser } = sqlParser as unknown as { Parser: new () => ParserLike };
interface ParserLike {
  tableList(sql: string, options: { database: string }): string[];
  columnList(sql: string, options: { database: string }): string[];
  astify(sql: string, options: { database: string }): unknown;
}
const parser = new Parser();
const cache = new Map<string, SqlUses | null>();

/**
 * True when a string starts like a statement and has the parts of one. Prose such as "Select an
 * option from the list" starts like a query too, so a select list that is only plain words is not.
 */
export function looksLikeSql(text: string): boolean {
  if (text.length > MAX_SQL_LENGTH) return false;
  const sql = text.trimStart();
  if (/^insert\s+(?:or\s+\w+\s+)?into\s+\S/i.test(sql)) return true;
  if (/^update\s+\S+\s+set\s/i.test(sql)) return true;
  if (/^delete\s+from\s+\S/i.test(sql)) return true;
  const select = /^(?:with\s[\s\S]*?\)\s*)?select\s+([\s\S]*?)\sfrom\s+\S/i.exec(sql);
  if (select === null) return false;
  const list = (select[1] ?? '').trim().replace(/^(?:distinct|all)\s+/i, '');
  return (
    !/^[\w$]+(?:\s+[\w$]+)+$/.test(list) ||
    /\bas\b/i.test(list) ||
    /\bcount|sum|max|min\b/i.test(list)
  );
}

/** The placeholders of drivers and templates become `?`, which every dialect accepts. */
function normalise(sql: string): string {
  return sql
    .replace(/%\(\w+\)s/g, '?')
    .replace(/%s/g, '?')
    .replace(/(?<![:\w]):[A-Za-z_]\w*/g, '?');
}

export function readSql(text: string): SqlUses | undefined {
  if (!looksLikeSql(text)) return undefined;
  const sql = normalise(text);
  const cached = cache.get(sql);
  if (cached !== undefined) return cached ?? undefined;
  const found = parseAs(sql);
  if (cache.size > 5_000) cache.clear();
  cache.set(sql, found ?? null);
  return found;
}

function parseAs(sql: string): SqlUses | undefined {
  for (const database of DIALECTS) {
    try {
      const tables = parser.tableList(sql, { database });
      const columns = parser.columnList(sql, { database });
      return collect(sql, tables, columns, ctesOf(sql, database));
    } catch {
      // Not valid in this dialect: try the next.
    }
  }
  return undefined;
}

// `WITH t AS (…)` names a query, not a table.
function ctesOf(sql: string, database: string): Set<string> {
  const names = new Set<string>();
  if (!/^\s*with\b/i.test(sql)) return names;
  try {
    const ast = parser.astify(sql, { database });
    for (const statement of Array.isArray(ast) ? ast : [ast]) {
      const withs = (statement as { with?: { name?: { value?: string } }[] } | null)?.with ?? [];
      for (const w of withs)
        if (typeof w.name?.value === 'string') names.add(w.name.value.toLowerCase());
    }
  } catch {
    // The lists parsed, so the names are best effort.
  }
  return names;
}

function collect(
  sql: string,
  tableList: readonly string[],
  columnList: readonly string[],
  ctes: ReadonlySet<string>,
): SqlUses {
  // A name is lower case unless the query quoted it, as the database would fold it.
  const fold = (name: string) =>
    /["`[]/.test(sql) &&
    new RegExp(`["\`\\[]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["\`\\]]`).test(sql)
      ? name
      : name.toLowerCase();
  const qualify = (schema: string | undefined, table: string) =>
    schema === undefined || schema === 'null' || schema === 'public' || schema === 'dbo'
      ? fold(table)
      : `${fold(schema)}.${fold(table)}`;
  const uses: SqlUses = { tables: new Map(), columns: new Map() };
  const add = (map: Map<string, Set<SqlAction>>, key: string, action: string) => {
    if (!ACTIONS.has(action)) return;
    const set = map.get(key) ?? new Set<SqlAction>();
    set.add(action as SqlAction);
    map.set(key, set);
  };
  const real = new Map<string, string>();
  for (const entry of tableList) {
    const [action = '', schema, table] = entry.split('::');
    if (table === undefined || ctes.has(table.toLowerCase())) continue;
    const name = qualify(schema, table);
    real.set(table.toLowerCase(), name);
    add(uses.tables, name, action);
  }
  for (const entry of columnList) {
    const [action = '', table, column] = entry.split('::');
    if (column === undefined || column.includes('(.*)') || column === '*') continue;
    // A column with no table can only be placed when the query reads a single table.
    const owner =
      table === 'null'
        ? uses.tables.size === 1
          ? [...uses.tables.keys()][0]
          : undefined
        : real.get((table ?? '').toLowerCase());
    if (owner !== undefined) add(uses.columns, `${owner}.${fold(column)}`, action);
  }
  return uses;
}

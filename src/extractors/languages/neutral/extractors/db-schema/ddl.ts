import { isWord, type Token } from './tokens.js';

export interface ColumnDef {
  name: string;
  type: string;
  nullable: boolean;
  hasDefault: boolean;
  primaryKey: boolean;
  unique: boolean;
  /** `table.column`, or `table` when the column is not named. */
  references?: string;
  line: number;
}

/** What one DDL statement does to the schema, in the order a database would do it. */
export type Op =
  | {
      op: 'createTable';
      table: string;
      columns: ColumnDef[];
      primaryKey: string[];
      foreignKeys: ForeignKey[];
      line: number;
    }
  | { op: 'dropTable'; table: string }
  | { op: 'renameTable'; from: string; to: string }
  | { op: 'addColumn'; table: string; column: ColumnDef }
  | { op: 'dropColumn'; table: string; name: string }
  | { op: 'renameColumn'; table: string; from: string; to: string }
  | {
      op: 'alterColumn';
      table: string;
      name: string;
      change: Partial<Pick<ColumnDef, 'type' | 'nullable' | 'hasDefault'>>;
    }
  | { op: 'replaceColumn'; table: string; name: string; column: ColumnDef }
  | { op: 'addPrimaryKey'; table: string; columns: string[] }
  | { op: 'addForeignKey'; table: string; foreignKey: ForeignKey };

export interface ForeignKey {
  columns: string[];
  references: string;
}

// Words that end a column's type and start its constraints and options.
const TYPE_END = new Set([
  'NOT',
  'NULL',
  'DEFAULT',
  'PRIMARY',
  'UNIQUE',
  'REFERENCES',
  'CHECK',
  'CONSTRAINT',
  'COLLATE',
  'GENERATED',
  'AUTO_INCREMENT',
  'AUTOINCREMENT',
  'COMMENT',
  'ON',
  'AS',
  'IDENTITY',
  'KEY',
  'VISIBLE',
  'INVISIBLE',
  'ENCODE',
]);

const name = (t: Token | undefined): string | undefined =>
  t === undefined
    ? undefined
    : t.kind === 'id'
      ? t.text
      : t.kind === 'word'
        ? t.text.toLowerCase()
        : undefined;

/** The ops of one statement; statements that are not DDL for tables give none. */
export function readStatement(tokens: readonly Token[]): Op[] {
  const first = tokens[0];
  if (isWord(first, 'CREATE')) return readCreate(tokens);
  if (isWord(first, 'ALTER') && isWord(tokens[1], 'TABLE')) return readAlter(tokens);
  if (isWord(first, 'DROP') && isWord(tokens[1], 'TABLE')) return readDrop(tokens);
  if (isWord(first, 'RENAME') && isWord(tokens[1], 'TABLE')) return readRename(tokens);
  return [];
}

/** `a`, `s.a` or `d.s.a` from `from`; schemas other than `public` and `dbo` stay in the name. */
function qualified(
  tokens: readonly Token[],
  from: number,
): { table: string; next: number } | undefined {
  const parts: string[] = [];
  let i = from;
  for (;;) {
    const part = name(tokens[i]);
    if (part === undefined) return undefined;
    parts.push(part);
    i += 1;
    if (tokens[i]?.kind === 'sym' && tokens[i]?.text === '.') i += 1;
    else break;
  }
  const table = parts.at(-1) ?? '';
  const schema = parts.at(-2);
  return {
    table:
      schema === undefined || schema === 'public' || schema === 'dbo'
        ? table
        : `${schema}.${table}`,
    next: i,
  };
}

function readCreate(tokens: readonly Token[]): Op[] {
  let i = 1;
  while (i < tokens.length && !isWord(tokens[i], 'TABLE')) {
    // Only plain tables: views, indexes, functions and temporary tables are not the schema.
    if (
      isWord(
        tokens[i],
        'TEMP',
        'TEMPORARY',
        'VIEW',
        'INDEX',
        'FUNCTION',
        'TRIGGER',
        'TYPE',
        'SEQUENCE',
      )
    )
      return [];
    i += 1;
  }
  i += 1;
  if (isWord(tokens[i], 'IF')) i += 3;
  const target = qualified(tokens, i);
  if (
    target === undefined ||
    !(tokens[target.next]?.kind === 'sym' && tokens[target.next]?.text === '(')
  )
    return [];
  const body = group(tokens, target.next);
  const columns: ColumnDef[] = [];
  const foreignKeys: ForeignKey[] = [];
  let primaryKey: string[] = [];
  for (const item of splitTop(body.inner)) {
    const constraint = readTableConstraint(item);
    if (constraint === 'ignored') continue;
    if (constraint === undefined) {
      const column = readColumn(item);
      if (column !== undefined) columns.push(column);
    } else if (constraint.kind === 'pk') primaryKey = constraint.columns;
    else if (constraint.kind === 'fk') foreignKeys.push(constraint.foreignKey);
  }
  for (const c of columns)
    if (primaryKey.includes(c.name)) {
      c.primaryKey = true;
      c.nullable = false;
    }
  return [
    {
      op: 'createTable',
      table: target.table,
      columns,
      primaryKey:
        primaryKey.length > 0 ? primaryKey : columns.filter((c) => c.primaryKey).map((c) => c.name),
      foreignKeys,
      line: tokens[0]?.line ?? 1,
    },
  ];
}

type TableConstraint =
  { kind: 'pk'; columns: string[] } | { kind: 'fk'; foreignKey: ForeignKey } | { kind: 'other' };

/** `undefined` when the item is a column, `'ignored'` for checks, indexes and the like. */
function readTableConstraint(item: readonly Token[]): TableConstraint | 'ignored' | undefined {
  let i = 0;
  if (isWord(item[0], 'CONSTRAINT')) i = 2;
  const head = item[i];
  if (isWord(head, 'PRIMARY') && isWord(item[i + 1], 'KEY'))
    return { kind: 'pk', columns: columnsAfter(item, i + 2) };
  if (isWord(head, 'FOREIGN') && isWord(item[i + 1], 'KEY')) {
    const fk = foreignKeyOf(item, i + 2);
    return fk === undefined ? 'ignored' : { kind: 'fk', foreignKey: fk };
  }
  // Checks, exclusions and `LIKE other` are never columns. UNIQUE, INDEX, KEY and the full-text
  // forms are constraints when a column list follows (`KEY name (a)`), else a column called `key`.
  if (i > 0 || isWord(head, 'CHECK', 'EXCLUDE', 'LIKE')) return 'ignored';
  if (isWord(head, 'UNIQUE', 'INDEX', 'KEY', 'FULLTEXT', 'SPATIAL')) {
    const listed =
      item[1]?.text === '(' || item[2]?.text === '(' || isWord(item[1], 'KEY', 'INDEX');
    if (listed) return 'ignored';
  }
  return undefined;
}

function columnsAfter(item: readonly Token[], from: number): string[] {
  const open = item.findIndex((t, idx) => idx >= from && t.kind === 'sym' && t.text === '(');
  if (open === -1) return [];
  return splitTop(group(item, open).inner).flatMap((c) => {
    const n = name(c[0]);
    return n === undefined ? [] : [n];
  });
}

function foreignKeyOf(item: readonly Token[], from: number): ForeignKey | undefined {
  const columns = columnsAfter(item, from);
  const ref = item.findIndex((t, idx) => idx >= from && isWord(t, 'REFERENCES'));
  if (ref === -1) return undefined;
  const target = qualified(item, ref + 1);
  if (target === undefined) return undefined;
  const refColumns = columnsAfter(item, target.next);
  return {
    columns,
    references: refColumns[0] === undefined ? target.table : `${target.table}.${refColumns[0]}`,
  };
}

/** One column definition: `name type [constraints…]`. */
function readColumn(item: readonly Token[]): ColumnDef | undefined {
  const column = name(item[0]);
  if (column === undefined || item[0] === undefined) return undefined;
  let end = 1;
  let depth = 0;
  while (end < item.length) {
    const t = item[end] as Token;
    if (t.kind === 'sym' && t.text === '(') depth += 1;
    else if (t.kind === 'sym' && t.text === ')') depth -= 1;
    else if (depth === 0 && t.kind === 'word' && TYPE_END.has(t.text.toUpperCase())) break;
    end += 1;
  }
  const typeTokens = item.slice(1, end);
  const type = typeTokens.length === 0 ? '' : typeText(typeTokens);
  const serial = /serial/i.test(type) || /^(?:smallserial|bigserial)$/i.test(type);
  const rest = item.slice(end);
  const has = (...words: string[]) => rest.some((t) => isWord(t, ...words));
  const primaryKey = rest.some((t, i) => isWord(t, 'PRIMARY') && isWord(rest[i + 1], 'KEY'));
  const notNull = rest.some((t, i) => isWord(t, 'NOT') && isWord(rest[i + 1], 'NULL'));
  const ref = rest.findIndex((t) => isWord(t, 'REFERENCES'));
  let references: string | undefined;
  if (ref !== -1) {
    const target = qualified(rest, ref + 1);
    const col = target === undefined ? [] : columnsAfter(rest, target.next);
    if (target !== undefined)
      references = col[0] === undefined ? target.table : `${target.table}.${col[0]}`;
  }
  return {
    name: column,
    type,
    nullable: !(notNull || primaryKey || serial),
    hasDefault:
      has('DEFAULT', 'AUTO_INCREMENT', 'AUTOINCREMENT', 'GENERATED', 'IDENTITY') || serial,
    primaryKey,
    unique: has('UNIQUE'),
    ...(references === undefined ? {} : { references }),
    line: item[0].line,
  };
}

// The type as written, in lower case with single spaces, from the tokens' own text.
function typeText(tokens: readonly Token[]): string {
  let out = '';
  for (const t of tokens) {
    const text = t.kind === 'string' ? `'${t.text}'` : t.text;
    const glue =
      out === '' ||
      text === '(' ||
      text === ')' ||
      text === ',' ||
      text === '[' ||
      text === ']' ||
      out.endsWith('(') ||
      out.endsWith('[');
    out += glue ? text : ` ${text}`;
  }
  return out.toLowerCase();
}

function readAlter(tokens: readonly Token[]): Op[] {
  let i = 2;
  if (isWord(tokens[i], 'IF')) i += 2;
  if (isWord(tokens[i], 'ONLY')) i += 1;
  const target = qualified(tokens, i);
  if (target === undefined) return [];
  const ops: Op[] = [];
  for (const action of splitTop(tokens.slice(target.next)))
    ops.push(...readAction(target.table, action));
  return ops;
}

function readAction(table: string, a: readonly Token[]): Op[] {
  const skip = (from: number, ...words: string[]) => {
    let i = from;
    while (i < a.length && isWord(a[i], ...words)) i += 1;
    return i;
  };
  if (isWord(a[0], 'ADD')) {
    let i = 1;
    if (isWord(a[i], 'CONSTRAINT')) i += 2;
    const constraint = readTableConstraint(a.slice(i));
    if (constraint !== undefined && constraint !== 'ignored' && constraint.kind === 'pk')
      return [{ op: 'addPrimaryKey', table, columns: constraint.columns }];
    if (constraint !== undefined && constraint !== 'ignored' && constraint.kind === 'fk')
      return [{ op: 'addForeignKey', table, foreignKey: constraint.foreignKey }];
    if (
      constraint !== undefined ||
      isWord(a[i], 'UNIQUE', 'INDEX', 'KEY', 'CHECK', 'PRIMARY', 'FOREIGN')
    )
      return [];
    i = skip(i, 'COLUMN');
    if (isWord(a[i], 'IF')) i += 3;
    const column = readColumn(a.slice(i));
    return column === undefined ? [] : [{ op: 'addColumn', table, column }];
  }
  if (isWord(a[0], 'DROP')) {
    let i = skip(1, 'COLUMN');
    if (isWord(a[i], 'CONSTRAINT', 'INDEX', 'KEY', 'PRIMARY', 'FOREIGN', 'CHECK')) return [];
    if (isWord(a[i], 'IF')) i += 2;
    const dropped = name(a[i]);
    return dropped === undefined ? [] : [{ op: 'dropColumn', table, name: dropped }];
  }
  if (isWord(a[0], 'RENAME')) {
    if (isWord(a[1], 'TO', 'AS')) {
      const to = qualified(a, 2);
      return to === undefined ? [] : [{ op: 'renameTable', from: table, to: to.table }];
    }
    const i = skip(1, 'COLUMN');
    const from = name(a[i]);
    const to = isWord(a[i + 1], 'TO') ? name(a[i + 2]) : undefined;
    return from === undefined || to === undefined ? [] : [{ op: 'renameColumn', table, from, to }];
  }
  if (isWord(a[0], 'MODIFY')) {
    const column = readColumn(a.slice(skip(1, 'COLUMN')));
    return column === undefined ? [] : [{ op: 'replaceColumn', table, name: column.name, column }];
  }
  if (isWord(a[0], 'CHANGE')) {
    const i = skip(1, 'COLUMN');
    const old = name(a[i]);
    const column = readColumn(a.slice(i + 1));
    return old === undefined || column === undefined
      ? []
      : [{ op: 'replaceColumn', table, name: old, column }];
  }
  if (isWord(a[0], 'ALTER')) return readAlterColumn(table, a, skip(1, 'COLUMN'));
  return [];
}

function readAlterColumn(table: string, a: readonly Token[], at: number): Op[] {
  const column = name(a[at]);
  if (column === undefined) return [];
  const rest = a.slice(at + 1);
  const change = (c: Partial<Pick<ColumnDef, 'type' | 'nullable' | 'hasDefault'>>): Op[] => [
    { op: 'alterColumn', table, name: column, change: c },
  ];
  if (isWord(rest[0], 'SET') && isWord(rest[1], 'NOT') && isWord(rest[2], 'NULL'))
    return change({ nullable: false });
  if (isWord(rest[0], 'DROP') && isWord(rest[1], 'NOT') && isWord(rest[2], 'NULL'))
    return change({ nullable: true });
  if (isWord(rest[0], 'SET') && isWord(rest[1], 'DEFAULT')) return change({ hasDefault: true });
  if (isWord(rest[0], 'DROP') && isWord(rest[1], 'DEFAULT')) return change({ hasDefault: false });
  let t = 0;
  if (isWord(rest[0], 'SET') && isWord(rest[1], 'DATA')) t = 2;
  else if (isWord(rest[0], 'SET')) return [];
  if (!isWord(rest[t], 'TYPE')) return [];
  const type = readColumn([a[at] as Token, ...rest.slice(t + 1)]);
  return type === undefined ? [] : change({ type: type.type });
}

function readDrop(tokens: readonly Token[]): Op[] {
  let i = 2;
  if (isWord(tokens[i], 'IF')) i += 2;
  const ops: Op[] = [];
  for (const part of splitTop(tokens.slice(i))) {
    const target = qualified(part, 0);
    if (target !== undefined) ops.push({ op: 'dropTable', table: target.table });
  }
  return ops;
}

function readRename(tokens: readonly Token[]): Op[] {
  const ops: Op[] = [];
  for (const part of splitTop(tokens.slice(2))) {
    const from = qualified(part, 0);
    const to =
      from === undefined || !isWord(part[from.next], 'TO')
        ? undefined
        : qualified(part, from.next + 1);
    if (from !== undefined && to !== undefined)
      ops.push({ op: 'renameTable', from: from.table, to: to.table });
  }
  return ops;
}

/** The tokens inside the parentheses that open at `open`, and the index after the closing one. */
function group(tokens: readonly Token[], open: number): { inner: Token[]; next: number } {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    const t = tokens[i] as Token;
    if (t.kind !== 'sym') continue;
    if (t.text === '(') depth += 1;
    else if (t.text === ')') {
      depth -= 1;
      if (depth === 0) return { inner: tokens.slice(open + 1, i), next: i + 1 };
    }
  }
  return { inner: tokens.slice(open + 1), next: tokens.length };
}

/** Splits on commas that are not inside parentheses. */
function splitTop(tokens: readonly Token[]): Token[][] {
  const out: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  for (const t of tokens) {
    if (t.kind === 'sym' && t.text === '(') depth += 1;
    else if (t.kind === 'sym' && t.text === ')') depth -= 1;
    else if (t.kind === 'sym' && t.text === ',' && depth === 0) {
      out.push(current);
      current = [];
      continue;
    }
    current.push(t);
  }
  if (current.length > 0) out.push(current);
  return out;
}

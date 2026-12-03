import {
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../../contracts/python-tree.js';
import type { ColumnDefinition, DbTableSet } from '../../../../../contracts/db-tables.js';
import { isFalse, isTrue, keyword, lastName, positional, stringOf } from '../../../call-args.js';

export interface Migration {
  file: string;
  tree: PyNode;
  revision: string | undefined;
  downRevision: string | undefined;
}

/** The ids a migration file declares: `revision = 'a1'` and `down_revision = 'a0'` (or `None`). */
export function revisionsOf(tree: PyNode): Pick<Migration, 'revision' | 'downRevision'> {
  const found: Record<string, string | undefined> = {};
  const body = Array.isArray(tree['body']) ? tree['body'].filter(isPyNode) : [];
  for (const s of body) {
    const t = s._ === 'Assign' && Array.isArray(s['targets']) ? s['targets'][0] : s['target'];
    if ((s._ === 'Assign' || s._ === 'AnnAssign') && isPyNode(t) && typeof t['id'] === 'string')
      found[t['id']] = stringOf(s['value']);
  }
  return { revision: found['revision'], downRevision: found['down_revision'] };
}

/**
 * Migration files in the order Alembic applies them: from the one with no `down_revision`, each
 * next the one that names it. Files outside a chain (or branches) follow, by file name.
 */
export function inAlembicOrder(migrations: readonly Migration[]): Migration[] {
  const sorted = [...migrations].sort((a, b) => a.file.localeCompare(b.file));
  const byParent = new Map<string | undefined, Migration[]>();
  for (const m of sorted)
    byParent.set(m.downRevision, [...(byParent.get(m.downRevision) ?? []), m]);
  const ordered: Migration[] = [];
  const seen = new Set<Migration>();
  const walk = (parent: string | undefined): void => {
    for (const m of byParent.get(parent) ?? []) {
      if (seen.has(m)) continue;
      seen.add(m);
      ordered.push(m);
      if (m.revision !== undefined) walk(m.revision);
    }
  };
  walk(undefined);
  return [...ordered, ...sorted.filter((m) => !seen.has(m))];
}

/** Applies `upgrade()` of a migration to the tables: `op.create_table`, `add_column` and so on. */
export function applyUpgrade(migration: Migration, tables: DbTableSet): void {
  const upgrade = nodesOfType(migration.tree, 'FunctionDef').find((f) => f['name'] === 'upgrade');
  if (upgrade === undefined) return;
  for (const call of nodesOfType(upgrade, 'Call')) {
    const func = call['func'];
    if (!isPyNode(func) || func._ !== 'Attribute' || lastName(func['value']) !== 'op') continue;
    const method = typeof func['attr'] === 'string' ? func['attr'] : '';
    const [a, b] = positional(call);
    const table = stringOf(a);
    const file = migration.file;
    const line = call.line ?? 1;
    if (method === 'create_table' && table !== undefined)
      tables.define({
        name: table,
        file,
        line,
        columns: positional(call)
          .slice(1)
          .flatMap((x) => (isPyNode(x) && lastName(x) === 'Column' ? [column(x, file)] : []))
          .map((col) => withPrimaryKeys(col, call)),
      });
    else if (method === 'add_column' && table !== undefined && isPyNode(b))
      tables.addColumns(table, [column(b, file)], file);
    else if (method === 'drop_column' && table !== undefined && stringOf(b) !== undefined)
      tables.dropColumn(table, stringOf(b) ?? '');
    else if (method === 'drop_table' && table !== undefined) tables.dropTable(table);
    else if (method === 'rename_table' && table !== undefined && stringOf(b) !== undefined)
      tables.renameTable(table, stringOf(b) ?? table);
    else if (method === 'alter_column' && table !== undefined && stringOf(b) !== undefined) {
      const change: Partial<ColumnDefinition> = {};
      if (isFalse(keyword(call, 'nullable'))) change.nullable = false;
      if (isTrue(keyword(call, 'nullable'))) change.nullable = true;
      const type = typeText(keyword(call, 'type_'));
      if (type !== undefined) change.type = type;
      const renamed = stringOf(keyword(call, 'new_column_name'));
      if (renamed !== undefined) change.name = renamed;
      tables.alterColumn(table, stringOf(b) ?? '', change);
    }
  }
}

/** `PrimaryKeyConstraint('id')` among the arguments of `create_table` marks those columns. */
function withPrimaryKeys(col: ColumnDefinition, call: PyNode): ColumnDefinition {
  const keys = positional(call).flatMap((x) =>
    isPyNode(x) && lastName(x) === 'PrimaryKeyConstraint' ? positional(x).map(stringOf) : [],
  );
  return keys.includes(col.name) ? { ...col, primaryKey: true, nullable: false } : col;
}

function column(call: PyNode, file: string): ColumnDefinition {
  const args = positional(call);
  const name = stringOf(args[0]) ?? 'unknown';
  const typeArg =
    args.slice(1).find((a) => isPyNode(a) && a._ === 'Call' && lastName(a) !== 'ForeignKey') ??
    args[1];
  const fk = args
    .slice(1)
    .find((a) => isPyNode(a) && a._ === 'Call' && lastName(a) === 'ForeignKey');
  const target = isPyNode(fk) ? stringOf(positional(fk)[0]) : undefined;
  const primaryKey = isTrue(keyword(call, 'primary_key'));
  return {
    name,
    type: typeText(typeArg) ?? 'unknown',
    nullable: primaryKey ? false : !isFalse(keyword(call, 'nullable')),
    hasDefault:
      keyword(call, 'server_default') !== undefined || isTrue(keyword(call, 'autoincrement')),
    ...(primaryKey ? { primaryKey: true } : {}),
    ...(isTrue(keyword(call, 'unique')) ? { unique: true } : {}),
    ...(target === undefined ? {} : { references: target }),
    line: call.line ?? 1,
    file,
  };
}

function typeText(node: PyValue | undefined): string | undefined {
  if (!isPyNode(node)) return undefined;
  const name = lastName(node)?.toLowerCase();
  if (name === undefined) return undefined;
  const first = node._ === 'Call' ? positional(node)[0] : undefined;
  return isPyNode(first) && typeof first['value'] === 'number'
    ? `${name}(${String(first['value'])})`
    : name;
}

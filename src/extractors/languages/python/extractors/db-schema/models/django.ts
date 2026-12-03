import path from 'node:path';
import { isPyNode, nodesOfType, type PyNode } from '../../../../../contracts/python-tree.js';
import type { ColumnDefinition, TableDef } from '../../../../../contracts/db-tables.js';
import { isTrue, keyword, lastName, positional, stringOf } from '../../../call-args.js';

const SKIPPED_FIELDS = new Set(['ManyToManyField', 'GenericForeignKey', 'GenericRelation']);
const WITH_DEFAULT = new Set(['AutoField', 'BigAutoField', 'SmallAutoField']);

/** The app a models file belongs to: `shop/models.py` and `shop/models/book.py` are both `shop`. */
function appLabel(file: string): string | undefined {
  const dir = path.posix.dirname(file);
  if (path.posix.basename(file) === 'models.py') return path.posix.basename(dir);
  if (path.posix.basename(dir) === 'models') return path.posix.basename(path.posix.dirname(dir));
  return undefined;
}

interface Pending {
  table: TableDef;
  model: string;
  /** Foreign keys waiting for the model they point at: column → target as written. */
  targets: Map<ColumnDefinition, string>;
}

/**
 * Django models: `class Book(models.Model)` with field attributes. The table is `<app>_<model>` in
 * lower case unless `Meta.db_table` says otherwise, a missing primary key is an implicit `id`, and a
 * `ForeignKey` named `author` is the column `author_id`. Many-to-many tables and abstract models
 * are left out.
 */
export function readDjango(tree: PyNode, file: string): TableDef[] {
  const app = appLabel(file);
  if (app === undefined) return [];
  const pending: Pending[] = [];
  for (const cls of nodesOfType(tree, 'ClassDef')) {
    const bases = Array.isArray(cls['bases']) ? cls['bases'] : [];
    if (!bases.some((b) => lastName(b) === 'Model')) continue;
    const body = Array.isArray(cls['body']) ? cls['body'].filter(isPyNode) : [];
    const meta = body.find((s) => s._ === 'ClassDef' && s['name'] === 'Meta');
    const metaValues = metaOf(meta);
    if (metaValues.abstract) continue;
    const model = typeof cls['name'] === 'string' ? cls['name'] : 'Model';
    const table: TableDef = {
      name: metaValues.dbTable ?? `${app}_${model.toLowerCase()}`,
      file,
      line: cls.line ?? 1,
      columns: [],
    };
    const targets = new Map<ColumnDefinition, string>();
    for (const statement of body) {
      const field = fieldOf(statement);
      if (field === undefined) continue;
      table.columns.push(field.column);
      if (field.target !== undefined) targets.set(field.column, field.target);
    }
    if (!table.columns.some((c) => c.primaryKey === true))
      table.columns.unshift({
        name: 'id',
        type: 'bigautofield',
        nullable: false,
        hasDefault: true,
        primaryKey: true,
        line: table.line,
      });
    pending.push({ table, model, targets });
  }
  const byModel = new Map(pending.map((p) => [`${app}.${p.model}`, p.table]));
  for (const p of pending)
    for (const [column, target] of p.targets) {
      // `Author`, `'Author'` and `'shop.Author'` all name a model of this app; others are not known here.
      const other = byModel.get(target.includes('.') ? target : `${app}.${target}`);
      const key = other?.columns.find((c) => c.primaryKey === true);
      if (other !== undefined && key !== undefined) column.references = `${other.name}.${key.name}`;
    }
  return pending.map((p) => p.table);
}

function metaOf(meta: PyNode | undefined): { dbTable?: string; abstract: boolean } {
  const body =
    meta !== undefined && Array.isArray(meta['body']) ? meta['body'].filter(isPyNode) : [];
  let dbTable: string | undefined;
  let abstract = false;
  for (const s of body) {
    const t = Array.isArray(s['targets']) ? s['targets'][0] : undefined;
    if (s._ !== 'Assign' || !isPyNode(t)) continue;
    if (t['id'] === 'db_table') dbTable = stringOf(s['value']);
    if (t['id'] === 'abstract') abstract = isTrue(s['value']);
  }
  return { ...(dbTable === undefined ? {} : { dbTable }), abstract };
}

function fieldOf(statement: PyNode): { column: ColumnDefinition; target?: string } | undefined {
  if (statement._ !== 'Assign' && statement._ !== 'AnnAssign') return undefined;
  const value = statement['value'];
  const kind = isPyNode(value) && value._ === 'Call' ? lastName(value['func']) : undefined;
  if (
    !isPyNode(value) ||
    kind === undefined ||
    (!kind.endsWith('Field') && kind !== 'ForeignKey' && kind !== 'OneToOneField')
  )
    return undefined;
  if (SKIPPED_FIELDS.has(kind)) return undefined;
  const target =
    statement._ === 'Assign' && Array.isArray(statement['targets'])
      ? statement['targets'][0]
      : statement['target'];
  if (!isPyNode(target) || typeof target['id'] !== 'string') return undefined;
  const relation = kind === 'ForeignKey' || kind === 'OneToOneField';
  const primaryKey = isTrue(keyword(value, 'primary_key'));
  const length = keyword(value, 'max_length');
  const first = positional(value)[0];
  const rel = relation ? (stringOf(first) ?? lastName(first)) : undefined;
  return {
    column: {
      name:
        stringOf(keyword(value, 'db_column')) ?? (relation ? `${target['id']}_id` : target['id']),
      type: `${relation ? 'foreignkey' : kind.toLowerCase()}${isPyNode(length) && typeof length['value'] === 'number' ? `(${String(length['value'])})` : ''}`,
      nullable: !primaryKey && isTrue(keyword(value, 'null')),
      hasDefault:
        WITH_DEFAULT.has(kind) ||
        keyword(value, 'default') !== undefined ||
        isTrue(keyword(value, 'auto_now')) ||
        isTrue(keyword(value, 'auto_now_add')),
      ...(primaryKey || (kind === 'OneToOneField' && isTrue(keyword(value, 'primary_key')))
        ? { primaryKey: true }
        : {}),
      ...(isTrue(keyword(value, 'unique')) || kind === 'OneToOneField' ? { unique: true } : {}),
      line: statement.line ?? 1,
    },
    ...(rel === undefined ? {} : { target: rel }),
  };
}

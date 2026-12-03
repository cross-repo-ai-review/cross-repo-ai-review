import ts from 'typescript';
import type { Confidence } from '../../../../../contracts/contract.js';
import type { SqlAction, SqlUses } from '../../../../../contracts/sql-uses.js';
import { collectImports } from '../../modules/imports.js';
import { entriesOf, propertyOf, stringOf } from './ast.js';
import type { ModelInfo, OrmModels } from './models.js';

/**
 * The tables and columns the queries of an ORM or a query builder use (plan M5, "ORM queries other
 * than Prisma"): Knex and Kysely, which name the table in a string; Drizzle, which names it by the
 * variable of its table; and Sequelize and TypeORM, which name it by a model. A call is one use of
 * a table, with what is done to it (select, insert, update, delete) and the columns it names, read
 * from the literal keys and strings of its arguments. A column or table that is not written out
 * is not guessed.
 */
export interface OrmUse {
  uses: SqlUses;
  node: ts.Node;
  confidence: Confidence;
}

const newUses = (): SqlUses => ({ tables: new Map(), columns: new Map() });
function addTable(u: SqlUses, table: string, action: SqlAction): void {
  const s = u.tables.get(table) ?? new Set<SqlAction>();
  s.add(action);
  u.tables.set(table, s);
}
function addColumn(u: SqlUses, table: string, column: string, action: SqlAction): void {
  const key = `${table}.${column}`;
  const s = u.columns.get(key) ?? new Set<SqlAction>();
  s.add(action);
  u.columns.set(key, s);
}

interface Link {
  name: string;
  args: readonly ts.Expression[];
  node: ts.CallExpression;
}

/** The calls of a chain `a(…).b(…).c(…)` in order, and what the first is called on. */
function chain(call: ts.CallExpression): { links: Link[]; base: ts.Expression } {
  const links: Link[] = [];
  let cur: ts.Expression = call;
  while (ts.isCallExpression(cur)) {
    const callee: ts.Expression = cur.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      links.unshift({ name: callee.name.text, args: cur.arguments, node: cur });
      cur = callee.expression;
    } else {
      links.unshift({ name: '', args: cur.arguments, node: cur });
      cur = callee;
      break;
    }
  }
  return { links, base: cur };
}

/** A call that is not itself called on or the start of a longer chain: the whole query. */
const outermost = (call: ts.CallExpression): boolean => {
  let p: ts.Node = call.parent;
  while (ts.isParenthesizedExpression(p) || ts.isAwaitExpression(p)) p = p.parent;
  return !(
    ts.isPropertyAccessExpression(p) &&
    ts.isCallExpression(p.parent) &&
    p.parent.expression === p
  );
};

const nameOf = (e: ts.Expression): string | undefined =>
  ts.isIdentifier(e)
    ? e.text
    : ts.isPropertyAccessExpression(e) && e.expression.kind === ts.SyntaxKind.ThisKeyword
      ? e.name.text
      : undefined;

/** `users as u` and `users u` → the table and its alias. */
function splitAs(spec: string): { table: string; alias?: string } {
  const m = /^\s*([\w."-]+)\s+(?:as\s+)?(\w+)\s*$/i.exec(spec);
  return m?.[1] !== undefined && m[2] !== undefined
    ? { table: m[1], alias: m[2] }
    : { table: spec.trim() };
}

/** `u.email as e` → `{ qualifier: 'u', column: 'email' }`; `*` and anything that is not a name give nothing. */
function columnRef(text: string): { qualifier?: string; column: string } | undefined {
  const bare = text.replace(/\s+as\s+\w+\s*$/i, '').trim();
  const m = /^(?:([\w"-]+)\.)?([\w-]+)$/.exec(bare);
  return m?.[2] === undefined || m[2] === '*'
    ? undefined
    : { ...(m[1] ? { qualifier: m[1] } : {}), column: m[2] };
}

const strings = (e: ts.Expression | undefined): string[] =>
  e === undefined
    ? []
    : ts.isStringLiteralLike(e)
      ? [e.text]
      : ts.isArrayLiteralExpression(e)
        ? e.elements.flatMap((x) => strings(x))
        : [];

// ---- Knex and Kysely ---------------------------------------------------------------------------

const SELECTS = new Set([
  'select',
  'first',
  'pluck',
  'distinct',
  'column',
  'columns',
  'min',
  'max',
  'count',
  'sum',
  'avg',
  'countDistinct',
  'returning',
  'orderBy',
  'groupBy',
  'having',
  'on',
  'andOn',
  'orOn',
]);
const FILTERS = new Set([
  'where',
  'andWhere',
  'orWhere',
  'whereNot',
  'orWhereNot',
  'whereIn',
  'whereNotIn',
  'whereNull',
  'whereNotNull',
  'whereBetween',
  'whereNotBetween',
  'whereLike',
  'whereILike',
  'whereRef',
]);
/** Calls whose every argument is a column. */
const ALL_ARGUMENTS = new Set([
  'select',
  'first',
  'pluck',
  'distinct',
  'column',
  'columns',
  'groupBy',
  'returning',
]);
const JOINS = new Set([
  'join',
  'innerJoin',
  'leftJoin',
  'rightJoin',
  'leftOuterJoin',
  'rightOuterJoin',
  'fullOuterJoin',
  'fullJoin',
  'crossJoin',
]);
const INSERTS = new Set(['insert', 'values']);
const UPDATES = new Set(['update', 'set', 'merge']);
const COLUMN_UPDATES = new Set(['increment', 'decrement']);
const DELETES = new Set(['del', 'delete', 'truncate']);

/** Knex clients of a file: what `knex(...)` is bound to, transactions of it, and `this.<name>`. */
function knexClients(sf: ts.SourceFile): Set<string> {
  const fns = new Set(
    collectImports(sf)
      .bindings.filter((b) => b.specifier === 'knex')
      .map((b) => b.local),
  );
  const clients = new Set<string>();
  const isMaker = (e: ts.Expression): boolean =>
    (ts.isIdentifier(e) && fns.has(e.text)) ||
    (ts.isCallExpression(e) &&
      ts.isIdentifier(e.expression) &&
      e.expression.text === 'require' &&
      stringOf(e.arguments[0]) === 'knex');
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      let init: ts.Expression = node.initializer;
      if (ts.isAwaitExpression(init)) init = init.expression;
      if (ts.isCallExpression(init) && isMaker(init.expression)) clients.add(node.name.text);
      // `const trx = await db.transaction()`
      if (
        ts.isCallExpression(init) &&
        ts.isPropertyAccessExpression(init.expression) &&
        init.expression.name.text === 'transaction' &&
        init.arguments.length === 0
      ) {
        const receiver = nameOf(init.expression.expression);
        if (receiver !== undefined && clients.has(receiver)) clients.add(node.name.text);
      }
    }
    // `db.transaction(async (trx) => ...)`
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'transaction'
    ) {
      const receiver = nameOf(node.expression.expression);
      const fn = node.arguments[0];
      const param =
        fn !== undefined && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
          ? fn.parameters[0]?.name
          : undefined;
      if (
        receiver !== undefined &&
        clients.has(receiver) &&
        param !== undefined &&
        ts.isIdentifier(param)
      )
        clients.add(param.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return clients;
}

/** Everything the links of a Knex or Kysely chain say, once the table is known. */
function builderUses(
  links: readonly Link[],
  rootAction: SqlAction | undefined,
): SqlUses | undefined {
  const uses = newUses();
  const aliases = new Map<string, string>();
  const tables: string[] = [];
  const own = (spec: string): string => {
    const { table, alias } = splitAs(spec);
    tables.push(table);
    if (alias !== undefined) aliases.set(alias, table);
    return table;
  };
  // 1. The tables: the root, `from`/`into`/`table`, and the joins.
  for (const [i, link] of links.entries()) {
    const first = link.args[0];
    const spec = stringOf(first);
    if (spec === undefined) continue;
    if (
      i === 0 &&
      (link.name === '' ||
        ['selectFrom', 'insertInto', 'updateTable', 'deleteFrom'].includes(link.name))
    )
      own(spec);
    else if (['from', 'into', 'table'].includes(link.name)) own(spec);
    else if (JOINS.has(link.name)) own(spec);
  }
  const main = tables[0];
  if (main === undefined) return undefined;
  // 2. What is done to them.
  const actions = new Set<SqlAction>();
  if (rootAction !== undefined) actions.add(rootAction);
  for (const link of links) {
    if (INSERTS.has(link.name)) actions.add('insert');
    else if (UPDATES.has(link.name) || COLUMN_UPDATES.has(link.name)) actions.add('update');
    else if (DELETES.has(link.name)) actions.add('delete');
  }
  if (actions.size === 0) actions.add('select');
  const verbs = [...actions];
  for (const t of tables)
    for (const a of t === main ? verbs : (['select'] as SqlAction[])) addTable(uses, t, a);
  // 3. The columns.
  const tableOf = (qualifier: string | undefined): string | undefined =>
    qualifier === undefined
      ? main
      : (aliases.get(qualifier) ?? (tables.includes(qualifier) ? qualifier : undefined));
  const column = (text: string, action: SqlAction) => {
    const ref = columnRef(text);
    const table = ref === undefined ? undefined : tableOf(ref.qualifier);
    if (ref !== undefined && table !== undefined) addColumn(uses, table, ref.column, action);
  };
  const keysOf = (e: ts.Expression | undefined): string[] =>
    e === undefined
      ? []
      : ts.isArrayLiteralExpression(e)
        ? e.elements.flatMap((x) => keysOf(x))
        : entriesOf(e).map(([k]) => k);
  for (const link of links) {
    const [a, b, c] = link.args;
    if (SELECTS.has(link.name) || FILTERS.has(link.name)) {
      // `where('a', '=', v)`, `where({ a: 1 })`, `select(['a', 'b'])`, `orderBy([{ column: 'a' }])`.
      // `select('a', 'b')` names several columns; `where('a', '=', v)` names one, then an operator.
      const wanted = ALL_ARGUMENTS.has(link.name) ? link.args : a === undefined ? [] : [a];
      for (const arg of wanted) for (const s of strings(arg)) column(s, 'select');
      if (a !== undefined && !ts.isStringLiteralLike(a) && !ts.isArrayLiteralExpression(a))
        for (const k of keysOf(a)) if (FILTERS.has(link.name)) column(k, 'select');
      if (a !== undefined && ts.isArrayLiteralExpression(a))
        for (const e of a.elements) {
          const col = propertyOf(e, 'column');
          if (col !== undefined) for (const s of strings(col)) column(s, 'select');
        }
      if (
        link.name === 'whereRef' ||
        link.name === 'on' ||
        link.name === 'andOn' ||
        link.name === 'orOn'
      )
        for (const s of strings(c)) column(s, 'select');
      if (link.name === 'on' || link.name === 'andOn' || link.name === 'orOn')
        for (const s of strings(b)) column(s, 'select');
    }
    // Join conditions: `join('orders', 'users.id', 'orders.user_id')`
    if (JOINS.has(link.name)) for (const s of [...strings(b), ...strings(c)]) column(s, 'select');
    // Written values: `insert({ a })`, `values({ a })`, `update({ a })`, `set({ a })`, `merge({ a })`.
    if (INSERTS.has(link.name)) for (const k of keysOf(a)) column(k, 'insert');
    if (UPDATES.has(link.name)) {
      if (a !== undefined && ts.isStringLiteralLike(a)) column(a.text, 'update');
      else for (const k of keysOf(a)) column(k, 'update');
    }
    if (COLUMN_UPDATES.has(link.name)) for (const s of strings(a)) column(s, 'update');
  }
  return uses;
}

export function knexUses(sf: ts.SourceFile): OrmUse[] {
  if (!/knex/.test(sf.text)) return [];
  const clients = knexClients(sf);
  if (clients.size === 0) return [];
  const out: OrmUse[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && outermost(node)) {
      const { links, base } = chain(node);
      const client = nameOf(base);
      if (client !== undefined && clients.has(client)) {
        const first = links[0];
        // `db('users')…` or `db.table('users')…`, `db.select(…).from('users')…`, `db.insert(…).into('users')`
        const starts = first !== undefined && first.name === '';
        const methods =
          first !== undefined &&
          ['table', 'from', 'select', 'insert', 'update', 'del', 'delete', 'withSchema'].includes(
            first.name,
          );
        if (starts || methods) {
          const uses = builderUses(links, undefined);
          if (uses !== undefined) out.push({ uses, node, confidence: 'high' });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export function kyselyUses(sf: ts.SourceFile): OrmUse[] {
  if (!/kysely/i.test(sf.text)) return [];
  const roots: Record<string, SqlAction> = {
    selectFrom: 'select',
    insertInto: 'insert',
    updateTable: 'update',
    deleteFrom: 'delete',
  };
  const out: OrmUse[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && outermost(node)) {
      const { links } = chain(node);
      const first = links[0];
      const action = first === undefined ? undefined : roots[first.name];
      if (action !== undefined) {
        const uses = builderUses(links, action);
        if (uses !== undefined) out.push({ uses, node, confidence: 'high' });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

// ---- Drizzle -----------------------------------------------------------------------------------

export function drizzleUses(sf: ts.SourceFile, models: OrmModels): OrmUse[] {
  if (!/drizzle-orm/.test(sf.text) || models.drizzle.size === 0) return [];
  const out: OrmUse[] = [];
  const verbs: Record<string, SqlAction> = {
    select: 'select',
    selectDistinct: 'select',
    insert: 'insert',
    update: 'update',
    delete: 'delete',
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && outermost(node)) {
      const { links } = chain(node);
      const first = links[0];
      const verb = first === undefined ? undefined : verbs[first.name];
      if (first !== undefined && verb !== undefined) {
        const uses = newUses();
        let possible = false;
        const tables = new Map<string, ModelInfo>();
        const own = (e: ts.Expression | undefined, action: SqlAction): void => {
          const name = e === undefined ? undefined : nameOf(e);
          const model = name === undefined ? undefined : models.drizzle.get(name);
          if (name === undefined || model === undefined) return;
          tables.set(name, model);
          addTable(uses, model.table, action);
        };
        // The table of the verb, `from`, and the joins.
        if (verb !== 'select') own(first.args[0], verb);
        for (const link of links) {
          if (link.name === 'from') own(link.args[0], 'select');
          if (JOINS.has(link.name)) own(link.args[0], 'select');
        }
        if (tables.size === 0) {
          ts.forEachChild(node, visit);
          return;
        }
        const main =
          verb === 'select'
            ? undefined
            : first.args[0] === undefined
              ? undefined
              : nameOf(first.args[0]);
        const columnOf = (variable: string, key: string, action: SqlAction) => {
          const model = tables.get(variable);
          const column = model?.keys.get(key);
          if (model !== undefined && column !== undefined)
            addColumn(uses, model.table, column, action);
        };
        // `users.email` anywhere in an argument is a column read; keys of `.values({})` and `.set({})` are written.
        const reads = (e: ts.Node): void => {
          if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression))
            columnOf(e.expression.text, e.name.text, 'select');
          ts.forEachChild(e, reads);
        };
        for (const link of links) {
          const written =
            link.name === 'values' ? 'insert' : link.name === 'set' ? 'update' : undefined;
          for (const arg of link.args) {
            if (written !== undefined && main !== undefined)
              for (const e of ts.isArrayLiteralExpression(arg) ? arg.elements : [arg])
                for (const [key] of entriesOf(e)) columnOf(main, key, written);
            else reads(arg);
          }
        }
        for (const t of tables.values()) if (t.possible) possible = true;
        out.push({ uses, node, confidence: possible ? 'possible' : 'high' });
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

// ---- Sequelize and TypeORM ---------------------------------------------------------------------

const SEQUELIZE: Readonly<Record<string, readonly SqlAction[]>> = {
  findAll: ['select'],
  findOne: ['select'],
  findByPk: ['select'],
  findAndCountAll: ['select'],
  findOrCreate: ['select', 'insert'],
  count: ['select'],
  max: ['select'],
  min: ['select'],
  sum: ['select'],
  create: ['insert'],
  bulkCreate: ['insert'],
  upsert: ['insert', 'update'],
  update: ['update'],
  increment: ['update'],
  decrement: ['update'],
  restore: ['update'],
  destroy: ['delete'],
  truncate: ['delete'],
};
const TYPEORM: Readonly<Record<string, readonly SqlAction[]>> = {
  find: ['select'],
  findBy: ['select'],
  findOne: ['select'],
  findOneBy: ['select'],
  findOneOrFail: ['select'],
  findOneByOrFail: ['select'],
  findAndCount: ['select'],
  findAndCountBy: ['select'],
  count: ['select'],
  countBy: ['select'],
  exist: ['select'],
  exists: ['select'],
  existsBy: ['select'],
  sum: ['select'],
  average: ['select'],
  minimum: ['select'],
  maximum: ['select'],
  save: ['insert', 'update'],
  insert: ['insert'],
  update: ['update'],
  upsert: ['insert', 'update'],
  increment: ['update'],
  decrement: ['update'],
  delete: ['delete'],
  remove: ['delete'],
  softDelete: ['delete'],
  softRemove: ['delete'],
  clear: ['delete'],
};

/** The keys of an object literal, looking into arrays and into `[Op.or]: [{ a }]` style nesting. */
function whereKeys(e: ts.Expression | undefined, depth = 0): string[] {
  if (e === undefined || depth > 4) return [];
  if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap((x) => whereKeys(x, depth + 1));
  if (!ts.isObjectLiteralExpression(e)) return [];
  return e.properties.flatMap((p) => {
    if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
      if (ts.isComputedPropertyName(p.name))
        return ts.isPropertyAssignment(p) ? whereKeys(p.initializer, depth + 1) : [];
      const key = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : undefined;
      return key === undefined ? [] : [key];
    }
    return [];
  });
}

/** `[['createdAt', 'DESC']]`, `['name']`, `{ name: 'ASC' }`: the columns an order or a group names. */
function orderKeys(e: ts.Expression | undefined): string[] {
  if (e === undefined) return [];
  if (ts.isStringLiteralLike(e)) return [e.text];
  if (ts.isArrayLiteralExpression(e)) {
    // A pair `['createdAt', 'DESC']` names one column; a list of them names each.
    const [head] = e.elements;
    if (head !== undefined && ts.isStringLiteralLike(head)) return [head.text];
    return e.elements.flatMap((x) => orderKeys(x));
  }
  return entriesOf(e).map(([k]) => k);
}

function modelUses(
  model: ModelInfo,
  method: string,
  actions: readonly SqlAction[],
  args: readonly ts.Expression[],
  orm: 'sequelize' | 'typeorm',
): SqlUses {
  const uses = newUses();
  for (const a of actions) addTable(uses, model.table, a);
  const column = (key: string, action: SqlAction) => {
    const name = model.keys.get(key);
    if (name !== undefined) addColumn(uses, model.table, name, action);
  };
  const [a, b] = args;
  const written = actions.includes('insert') ? 'insert' : 'update';
  // The option bags: `{ where, attributes / select, order, group }`.
  const options = (bag: ts.Expression | undefined) => {
    for (const k of whereKeys(propertyOf(bag, 'where'))) column(k, 'select');
    for (const k of [
      ...orderKeys(propertyOf(bag, 'attributes')),
      ...orderKeys(propertyOf(bag, 'order')),
      ...orderKeys(propertyOf(bag, 'group')),
    ])
      column(k, 'select');
    const select = propertyOf(bag, 'select');
    if (select !== undefined)
      for (const k of ts.isArrayLiteralExpression(select)
        ? strings(select)
        : entriesOf(select).map(([key]) => key))
        column(k, 'select');
  };
  if (orm === 'sequelize') {
    if (['create', 'upsert', 'findOrCreate'].includes(method)) {
      for (const [k] of entriesOf(a)) column(k, written);
      if (method === 'findOrCreate') options(a);
    } else if (method === 'bulkCreate') {
      if (a !== undefined && ts.isArrayLiteralExpression(a))
        for (const e of a.elements) for (const [k] of entriesOf(e)) column(k, 'insert');
    } else if (method === 'update') {
      // `Model.update({ values }, { where })`
      for (const [k] of entriesOf(a)) column(k, 'update');
      options(b);
    } else if (['increment', 'decrement'].includes(method)) {
      for (const k of orderKeys(a)) column(k, 'update');
      options(b);
    } else options(a);
    return uses;
  }
  // TypeORM
  if (
    ['find', 'findOne', 'findOneOrFail', 'findAndCount', 'count', 'exist', 'exists'].includes(
      method,
    )
  )
    options(a);
  else if (
    ['findBy', 'findOneBy', 'findOneByOrFail', 'findAndCountBy', 'countBy', 'existsBy'].includes(
      method,
    )
  )
    for (const k of whereKeys(a)) column(k, 'select');
  else if (method === 'insert' || method === 'save' || method === 'upsert')
    for (const e of a !== undefined && ts.isArrayLiteralExpression(a) ? a.elements : [a])
      for (const [k] of entriesOf(e)) column(k, 'insert');
  else if (method === 'update') {
    for (const k of whereKeys(a)) column(k, 'select');
    for (const [k] of entriesOf(b)) column(k, 'update');
  } else if (['delete', 'softDelete'].includes(method))
    for (const k of whereKeys(a)) column(k, 'select');
  else if (['increment', 'decrement'].includes(method)) {
    for (const k of whereKeys(a)) column(k, 'select');
    if (b !== undefined && ts.isStringLiteralLike(b)) column(b.text, 'update');
  } else if (['sum', 'average', 'minimum', 'maximum'].includes(method)) {
    if (a !== undefined && ts.isStringLiteralLike(a)) column(a.text, 'select');
    for (const k of whereKeys(b)) column(k, 'select');
  }
  return uses;
}

export function sequelizeUses(sf: ts.SourceFile, models: OrmModels): OrmUse[] {
  if (models.sequelize.size === 0 || !/sequelize/i.test(sf.text)) return [];
  const out: OrmUse[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const actions = SEQUELIZE[method];
      // `User.findAll(…)`, `models.User.findAll(…)`, `db.User.findAll(…)`
      const target = node.expression.expression;
      const name = ts.isIdentifier(target)
        ? target.text
        : ts.isPropertyAccessExpression(target)
          ? target.name.text
          : undefined;
      const model = name === undefined ? undefined : models.sequelize.get(name);
      if (actions !== undefined && model !== undefined)
        out.push({
          uses: modelUses(model, method, actions, node.arguments, 'sequelize'),
          node,
          confidence: model.possible ? 'possible' : 'high',
        });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** The repository names of a file: `getRepository(User)`, `@InjectRepository(User)`, `Repository<User>`. */
function typeormRepositories(sf: ts.SourceFile, models: OrmModels): Map<string, string> {
  const repos = new Map<string, string>();
  const entityOf = (e: ts.Node | undefined): string | undefined =>
    e !== undefined && ts.isIdentifier(e) && models.typeorm.has(e.text) ? e.text : undefined;
  // `Repository<User>`: the entity is a type argument, a reference to the class by name.
  const typed = (t: ts.TypeNode | undefined): string | undefined => {
    if (
      t === undefined ||
      !ts.isTypeReferenceNode(t) ||
      !/Repository$/.test(t.typeName.getText(sf))
    )
      return undefined;
    const arg = t.typeArguments?.[0];
    return arg !== undefined &&
      ts.isTypeReferenceNode(arg) &&
      ts.isIdentifier(arg.typeName) &&
      models.typeorm.has(arg.typeName.text)
      ? arg.typeName.text
      : undefined;
  };
  const injected = (n: ts.Node): string | undefined => {
    for (const d of ts.canHaveDecorators(n) ? (ts.getDecorators(n) ?? []) : []) {
      const e = d.expression;
      if (
        ts.isCallExpression(e) &&
        ts.isIdentifier(e.expression) &&
        e.expression.text === 'InjectRepository'
      )
        return entityOf(e.arguments[0]);
    }
    return undefined;
  };
  const visit = (node: ts.Node): void => {
    if (
      (ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) &&
      ts.isIdentifier(node.name)
    ) {
      const init = 'initializer' in node ? node.initializer : undefined;
      const fromCall =
        init !== undefined &&
        ts.isCallExpression(init) &&
        /getRepository$|getTreeRepository$/.test(init.expression.getText(sf))
          ? entityOf(init.arguments[0])
          : undefined;
      const entity = typed(node.type) ?? injected(node) ?? fromCall;
      if (entity !== undefined) repos.set(node.name.text, entity);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return repos;
}

/** Names declared as an `EntityManager`, however they are called. */
function typeormManagers(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      (ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) &&
      ts.isIdentifier(node.name) &&
      node.type !== undefined &&
      ts.isTypeReferenceNode(node.type) &&
      /EntityManager$/.test(node.type.typeName.getText(sf))
    )
      names.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

export function typeormUses(sf: ts.SourceFile, models: OrmModels): OrmUse[] {
  if (models.typeorm.size === 0 || !/typeorm/.test(sf.text)) return [];
  const repos = typeormRepositories(sf, models);
  const managers = typeormManagers(sf);
  const out: OrmUse[] = [];
  const add = (model: ModelInfo, method: string, args: readonly ts.Expression[], node: ts.Node) => {
    const actions = TYPEORM[method];
    if (actions !== undefined)
      out.push({
        uses: modelUses(model, method, actions, args, 'typeorm'),
        node,
        confidence: model.possible ? 'possible' : 'high',
      });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = node.expression.expression;
      const name = nameOf(receiver);
      // `User.find(…)` on an entity that extends `BaseEntity`
      const entity = ts.isIdentifier(receiver) ? models.typeorm.get(receiver.text) : undefined;
      // `this.users.find(…)`, `repo.find(…)`
      const viaRepo = name === undefined ? undefined : models.typeorm.get(repos.get(name) ?? '');
      // `getRepository(User).find(…)`, `dataSource.getRepository(User).find(…)`
      const inline =
        ts.isCallExpression(receiver) && /getRepository$/.test(receiver.expression.getText(sf))
          ? models.typeorm.get(
              ts.isIdentifier(receiver.arguments[0] as ts.Node)
                ? (receiver.arguments[0] as ts.Identifier).text
                : '',
            )
          : undefined;
      // `manager.find(User, {…})`
      const first = node.arguments[0];
      const viaManager =
        first !== undefined && ts.isIdentifier(first) ? models.typeorm.get(first.text) : undefined;
      const model = entity ?? viaRepo ?? inline;
      if (model !== undefined) add(model, method, node.arguments, node);
      else if (
        viaManager !== undefined &&
        name !== undefined &&
        (managers.has(name) || /manager|^em$/i.test(name))
      )
        add(viaManager, method, node.arguments.slice(1), node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

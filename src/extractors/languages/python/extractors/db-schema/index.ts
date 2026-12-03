import {
  constantOf,
  isPyNode,
  nodesOfType,
  type PyNode,
} from '../../../../contracts/python-tree.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import { SqlUseCollector } from '../../../../contracts/sql-collector.js';
import { readSql } from '../../../../contracts/sql-uses.js';
import { DbTableSet, dbTableContracts } from '../../../../contracts/db-tables.js';
import type { PythonSession } from '../../session.js';
import { applyUpgrade, inAlembicOrder, revisionsOf, type Migration } from './models/alembic.js';
import { readDjango } from './models/django.js';
import { PyModels } from './models/registry.js';
import { djangoUses, sqlalchemyUses } from './queries.js';
import { readSqlAlchemy } from './models/sqlalchemy.js';

const MAX_STRINGS_PER_FILE = 2_000;

/**
 * `db-schema` in Python. Models: SQLAlchemy and Django, and Alembic migrations (`upgrade()` only, in
 * revision order) become `db-table` and `db-column` contracts. Queries: the tables and columns that SQL in string literals and
 * f-strings uses, as `db-table` and `db-column` uses with what is done to them (`cursor.execute`,
 * `session.execute(text(…))`, asyncpg and the like all take plain strings). An f-string has its
 * values taken out and is `possible`. The queries of Django's ORM and SQLAlchemy (`orm-queries`, `queries.ts`) are read as uses of the tables and columns they name.
 */
export const pythonDbSchema = defineExtractor<PythonSession>({
  name: 'db-schema',
  version: '1.1.0',
  sdkVersion: SDK_VERSION,
  supports: [
    { framework: 'sql-strings', range: '*', dialect: 'sql-strings' },
    { framework: 'orm-models', range: '*', dialect: 'orm-models' },
    { framework: 'orm-queries', range: '*', dialect: 'orm-queries' },
  ],
  detect: () => true,
  async extract(input, { session, signal }) {
    const collector = new SqlUseCollector();
    const tables = new DbTableSet();
    const migrations: Migration[] = [];
    const models: { file: string; tree: Awaited<ReturnType<typeof session.sources.get>> }[] = [];
    for (const file of [...input.files].filter((f) => f.endsWith('.py')).sort()) {
      if (signal.aborted) break;
      const tree = await session.sources.get(file);
      if (tree === undefined) continue;
      models.push({ file, tree });
      if (
        /(?:^|\/)versions\//.test(file) ||
        /\bdef upgrade\b/.test((await session.sources.text(file)) ?? '')
      )
        migrations.push({ file, tree, ...revisionsOf(tree) });
      let strings = 0;
      for (const node of nodesOfType(tree, 'Constant', 'JoinedStr')) {
        if (strings >= MAX_STRINGS_PER_FILE) break;
        const text = sqlText(node);
        if (text === undefined) continue;
        strings += 1;
        const uses = readSql(text.sql);
        if (uses !== undefined)
          collector.add(
            uses,
            { path: file, line: node.line ?? 1, snippet: text.sql },
            text.substituted ? 'possible' : 'high',
          );
      }
    }
    // The queries of Django's ORM and SQLAlchemy, once every model of the package is known.
    const queries = new SqlUseCollector('orm-query', 'orm-queries');
    const registry = new PyModels();
    for (const { file, tree } of models) if (tree !== undefined) registry.add(tree, file);
    if (registry.size > 0)
      for (const { file, tree } of models) {
        if (tree === undefined) continue;
        for (const use of [...djangoUses(tree, registry), ...sqlalchemyUses(tree, registry)])
          queries.add(
            use.uses,
            {
              path: file,
              line: use.node.line ?? 1,
              snippet: `${file}:${String(use.node.line ?? 1)}`,
            },
            use.confidence,
          );
      }
    // Migrations first, in Alembic's order, then the models, which are what the code says.
    for (const migration of inAlembicOrder(migrations)) applyUpgrade(migration, tables);
    for (const { file, tree } of models) {
      if (tree === undefined) continue;
      for (const table of [...readSqlAlchemy(tree, file), ...readDjango(tree, file)])
        tables.define(table);
    }
    return {
      exposes: dbTableContracts(tables.all(), 'orm-models'),
      consumes: [...collector.consumes(), ...queries.consumes()],
      problems: [],
    };
  },
});

function sqlText(node: PyNode): { sql: string; substituted: boolean } | undefined {
  if (node._ === 'Constant') {
    const value = constantOf(node);
    return typeof value === 'string' ? { sql: value, substituted: false } : undefined;
  }
  const values = Array.isArray(node['values']) ? node['values'] : [];
  const sql = values
    .map((v) => {
      if (!isPyNode(v)) return '';
      const literal = constantOf(v);
      return typeof literal === 'string' ? literal : '?';
    })
    .join('');
  return { sql, substituted: true };
}

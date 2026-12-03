import ts from 'typescript';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import { SqlUseCollector } from '../../../../contracts/sql-collector.js';
import { readSql } from '../../../../contracts/sql-uses.js';
import { isJsFile } from '../../parse/parse.js';
import type { JsSession } from '../../session.js';
import { dbTableContracts } from '../../../../contracts/db-tables.js';
import { OrmTables } from './orm/index.js';
import { OrmModels } from './orm/models.js';
import { drizzleUses, knexUses, kyselyUses, sequelizeUses, typeormUses } from './orm/uses.js';
import { findClients, prismaCallUses, prismaModels } from './prisma-client.js';

const MAX_STRINGS_PER_FILE = 2_000;

/**
 * `db-schema`, queries in JavaScript and TypeScript: the tables and columns that SQL in string
 * literals, template literals and tagged templates (sql`…`) uses, as `db-table` and `db-column`
 * uses with what is done to them. Only strings that read as a statement are parsed. A template
 * with `${…}` in it is read with the values taken out and is `possible`: a table name that is
 * itself a value makes the query unreadable, and is skipped. Prisma client calls (`prisma-client`) and the queries of Knex, Kysely, Drizzle, Sequelize and TypeORM (`orm-queries`, `orm/uses.ts`) are read as uses of the tables and columns they name.
 */
export const jsDbSchema = defineExtractor<JsSession>({
  name: 'db-schema',
  version: '1.1.0',
  sdkVersion: SDK_VERSION,
  supports: [
    { framework: 'sql-strings', range: '*', dialect: 'sql-strings' },
    { framework: 'prisma-client', range: '*', dialect: 'prisma-client' },
    { framework: 'orm-models', range: '*', dialect: 'orm-models' },
    { framework: 'orm-queries', range: '*', dialect: 'orm-queries' },
  ],
  detect: () => true,
  async extract(input, { session, signal }) {
    const collector = new SqlUseCollector();
    const prisma = new SqlUseCollector('prisma-client', 'prisma-client');
    const models = await modelsOf(input.package.path, session);
    const orm = new OrmTables();
    const queries = new SqlUseCollector('orm-query', 'orm-queries');
    const ormModels = new OrmModels();
    // Every file's models first: a query names a model that may be defined in another file.
    const sources = new Map<string, ts.SourceFile>();
    for (const file of [...input.files].filter(isJsFile).sort()) {
      if (signal.aborted) break;
      const parsed = await session.sources.get(file);
      if (parsed === undefined) continue;
      sources.set(file, parsed.sourceFile);
      orm.add(parsed.sourceFile, file);
      ormModels.add(parsed.sourceFile);
    }
    for (const [file, sf] of sources) {
      if (signal.aborted) break;
      for (const use of [
        ...knexUses(sf),
        ...kyselyUses(sf),
        ...drizzleUses(sf, ormModels),
        ...sequelizeUses(sf, ormModels),
        ...typeormUses(sf, ormModels),
      ])
        queries.add(
          use.uses,
          {
            path: file,
            line: sf.getLineAndCharacterOfPosition(use.node.getStart(sf)).line + 1,
            snippet: use.node.getText(sf).split('\n')[0] ?? '',
          },
          use.confidence,
        );
    }
    for (const [file, sf] of sources) {
      const clients = models === undefined ? new Set<string>() : findClients(sf);
      let strings = 0;
      const visit = (node: ts.Node): void => {
        if (strings >= MAX_STRINGS_PER_FILE) return;
        if (models !== undefined && ts.isCallExpression(node)) {
          const used = prismaCallUses(node, models, clients);
          if (used !== undefined)
            prisma.add(
              used,
              {
                path: file,
                line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
                snippet: node.getText(sf).split('\n')[0] ?? '',
              },
              'high',
            );
        }
        const text = sqlText(node);
        if (text !== undefined) {
          strings += 1;
          const uses = readSql(text.sql);
          if (uses !== undefined)
            collector.add(
              uses,
              {
                path: file,
                line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
                snippet: text.sql,
              },
              text.substituted ? 'possible' : 'high',
            );
          // A template's pieces are not queries of their own.
          if (ts.isTemplateExpression(node)) return;
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    return {
      exposes: dbTableContracts(orm.all(), 'orm-models'),
      consumes: [...collector.consumes(), ...prisma.consumes(), ...queries.consumes()],
      problems: [],
    };
  },
});

function sqlText(node: ts.Node): { sql: string; substituted: boolean } | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    return { sql: node.text, substituted: false };
  if (ts.isTemplateExpression(node))
    return {
      sql: node.head.text + node.templateSpans.map((s) => `?${s.literal.text}`).join(''),
      substituted: true,
    };
  return undefined;
}

/** The models of the package's Prisma schema files, when it has any. */
async function modelsOf(packagePath: string, session: JsSession) {
  const prefix = packagePath === '.' ? '' : `${packagePath}/`;
  const files = [...session.sources.files]
    .filter((f) => f.startsWith(prefix) && f.toLowerCase().endsWith('.prisma'))
    .sort();
  const schemas: { file: string; text: string }[] = [];
  for (const file of files) {
    const text = await session.reader.text(file);
    if (text !== undefined) schemas.push({ file, text });
  }
  return schemas.length === 0 ? undefined : prismaModels(schemas);
}

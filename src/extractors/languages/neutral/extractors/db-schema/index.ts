import type { ExposedContract } from '../../../../contracts/contract.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import type { NeutralSession } from '../../session.js';
import { readStatement } from './ddl.js';
import { parsePrisma, prismaOps } from './prisma.js';
import { Schema } from './schema.js';
import { statements, tokenize } from './tokens.js';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const DIALECTS = ['postgres', 'mysql', 'sqlite', 'standard', 'prisma'] as const;

// A migration tool's "undo" half is not the schema: reading stops at its marker.
const DOWN_MARKER = /^\s*--\s*(?:\+goose\s+down|\+migrate\s+down|migrate:down|@undo)\b/im;

/** Numbers inside names count by value (`V2__x` before `V10__x`), the rest by text. */
export function naturalCompare(a: string, b: string): number {
  const left = a.split(/(\d+)/);
  const right = b.split(/(\d+)/);
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    const x = left[i] ?? '';
    const y = right[i] ?? '';
    if (x === y) continue;
    if (i % 2 === 1) return Number(x) - Number(y) || (x < y ? -1 : 1);
    return x < y ? -1 : 1;
  }
  return left.length - right.length;
}

/** The syntax a file uses decides its dialect; a file with none of the markers is `standard`. */
export function dialectOf(sql: string): (typeof DIALECTS)[number] {
  if (/`|\bENGINE\s*=|\bAUTO_INCREMENT\b|\bUNSIGNED\b/i.test(sql)) return 'mysql';
  if (/\bAUTOINCREMENT\b|\bWITHOUT\s+ROWID\b|\bPRAGMA\b/i.test(sql)) return 'sqlite';
  if (
    /::|\b(?:BIG|SMALL)?SERIAL\b|\bCREATE\s+EXTENSION\b|\bTIMESTAMPTZ\b|\bJSONB\b|\$\$/i.test(sql)
  )
    return 'postgres';
  return 'standard';
}

/**
 * `db-schema`, SQL migrations and Prisma schemas: the tables and columns the `.sql` files leave behind once they are
 * applied in order (natural file order, so `V2__` runs before `V10__`), as `db-table` and
 * `db-column` contracts. Names are lower case unless quoted, `schema.table` outside `public`.
 * Contracts say where a table was created and where a column was last defined or changed. Only
 * table DDL is read: views, indexes, functions and data are ignored, and a migration's "down"
 * half is skipped. `.prisma` files are read after the SQL and replace the tables they define (table
 * `@@map` and column `@map` names, relation fields are not columns, a relation's key fields point at
 * the table they reference). Other ORMs come in later PRs.
 */
export const dbSchemaSql = defineExtractor<NeutralSession>({
  name: 'db-schema',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: DIALECTS.map((dialect) => ({ framework: 'sql', range: dialect, dialect })),
  detect: () => true,
  async extract(input, { session, signal }) {
    const problems: ScanProblem[] = [];
    const schema = new Schema();
    for (const file of input.files
      .filter((f) => f.toLowerCase().endsWith('.sql'))
      .sort(naturalCompare)) {
      if (signal.aborted) break;
      const text = await session.reader.text(file, MAX_FILE_BYTES);
      if (text === undefined) continue;
      const sql = text.split(DOWN_MARKER)[0] ?? '';
      const dialect = dialectOf(sql);
      for (const statement of statements(tokenize(sql))) {
        const line = statement[0]?.line ?? 1;
        for (const op of readStatement(statement)) schema.apply(op, file, dialect, line);
      }
    }
    // A Prisma schema is the source of truth for its tables: applied last, it replaces what the
    // migrations it generated left.
    const prismaFiles = input.files
      .filter((f) => f.toLowerCase().endsWith('.prisma'))
      .sort(naturalCompare);
    const prismaTexts: { file: string; text: string }[] = [];
    for (const file of prismaFiles) {
      const text = await session.reader.text(file, MAX_FILE_BYTES);
      if (text !== undefined) prismaTexts.push({ file, text });
    }
    if (prismaTexts.length > 0) {
      const parsed = parsePrisma(prismaTexts);
      for (const { op, file, line } of prismaOps(parsed)) schema.apply(op, file, 'prisma', line);
    }
    problems.push(...session.reader.problems.filter((p) => input.files.includes(p.path)));

    const exposes: ExposedContract[] = [];
    for (const table of [...schema.tables.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      exposes.push({
        kind: 'db-table',
        name: table.name,
        location: { path: table.file, line: table.line },
        signature: { primaryKey: table.primaryKey },
        confidence: 'high',
        dialect: table.dialect,
      });
      for (const column of table.columns.values()) {
        exposes.push({
          kind: 'db-column',
          name: `${table.name}.${column.name}`,
          location: { path: column.file, line: column.line },
          signature: {
            table: table.name,
            type: column.type,
            nullable: column.nullable,
            hasDefault: column.hasDefault,
            ...(column.primaryKey ? { primaryKey: true } : {}),
            ...(column.unique ? { unique: true } : {}),
            ...(column.references === undefined ? {} : { references: column.references }),
          },
          confidence: 'high',
          dialect: column.dialect,
        });
      }
    }
    return { exposes, consumes: [], problems };
  },
});

import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { neutralPack } from '../../../../../src/extractors/languages/neutral/pack.js';
import {
  dialectOf,
  naturalCompare,
} from '../../../../../src/extractors/languages/neutral/extractors/db-schema/index.js';
import {
  statements,
  tokenize,
} from '../../../../../src/extractors/languages/neutral/extractors/db-schema/tokens.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = new PackRegistry().register(neutralPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['db-schema']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
const names = (r: Awaited<ReturnType<typeof scan>>) => r.exposes.map((e) => e.name).sort();

describe('SQL tokens', () => {
  it('keeps semicolons, parentheses and comments inside strings and comments out of the way', () => {
    const sql = "SELECT 'a;b(' ; -- c;\n/* d; */ INSERT $x$ ; ( $x$ ; SELECT 1";
    expect(statements(tokenize(sql)).map((s) => s.map((t) => t.kind))).toEqual([
      ['word', 'string'],
      ['word', 'string'],
      ['word', 'number'],
    ]);
  });

  it('reads doubled quotes and an unterminated quote without throwing', () => {
    expect(tokenize('"a""b" \'it\'\'s\'').map((t) => t.text)).toEqual(['a"b', "it's"]);
    expect(() => tokenize("SELECT 'never closed")).not.toThrow();
  });

  it('numbers the lines', () => {
    expect(tokenize('a\n\nb /* x\ny */ c').map((t) => [t.text, t.line])).toEqual([
      ['a', 1],
      ['b', 3],
      ['c', 4],
    ]);
  });
});

describe('db-schema', () => {
  it('orders files by the numbers in their names', () => {
    expect(['V10__b.sql', 'V2__a.sql', 'V1__z.sql'].sort(naturalCompare)).toEqual([
      'V1__z.sql',
      'V2__a.sql',
      'V10__b.sql',
    ]);
  });

  it('applies later migrations on top of earlier ones, in that order', async () => {
    const result = await scan({
      'm/V10__drop.sql': 'ALTER TABLE t DROP COLUMN b;',
      'm/V2__add.sql': 'ALTER TABLE t ADD b int;',
      'm/V1__make.sql': 'CREATE TABLE t (a int);',
    });
    expect(names(result)).toEqual(['t', 't.a']);
  });

  it('ignores views, indexes, temp tables, CREATE TABLE AS, data and unknown statements', async () => {
    const result = await scan({
      'a.sql': `CREATE VIEW v AS SELECT 1;
CREATE INDEX i ON t (a);
CREATE TEMPORARY TABLE tmp (x int);
CREATE TABLE copy AS SELECT * FROM t;
INSERT INTO t VALUES (1);
VACUUM;
CREATE TABLE real (id int);`,
    });
    expect(names(result)).toEqual(['real', 'real.id']);
  });

  it('keeps case only for quoted names, and the schema only outside public', async () => {
    const result = await scan({
      'a.sql': 'CREATE TABLE Public.Users (Id int); CREATE TABLE audit."Log" ("Msg" text);',
    });
    expect(names(result)).toEqual(['audit.Log', 'audit.Log.Msg', 'users', 'users.id']);
  });

  it('reads table-level keys, foreign keys and column options', async () => {
    const result = await scan({
      'a.sql': `CREATE TABLE a (id int, b_id int, n int NOT NULL DEFAULT 1, PRIMARY KEY (id, b_id),
  FOREIGN KEY (b_id) REFERENCES b (id), CHECK (n > 0), UNIQUE (n));`,
    });
    const column = (name: string) => result.exposes.find((e) => e.name === name)?.signature;
    expect(result.exposes.find((e) => e.name === 'a')?.signature).toEqual({
      primaryKey: ['id', 'b_id'],
    });
    expect(column('a.b_id')).toMatchObject({
      primaryKey: true,
      nullable: false,
      references: 'b.id',
    });
    expect(column('a.n')).toMatchObject({ nullable: false, hasDefault: true });
    expect(names(result)).toEqual(['a', 'a.b_id', 'a.id', 'a.n']);
  });

  it('follows renames of tables and columns', async () => {
    const result = await scan({
      'a.sql': `CREATE TABLE old (a int, b int);
ALTER TABLE old RENAME COLUMN a TO c;
ALTER TABLE old RENAME TO fresh;`,
    });
    expect(names(result)).toEqual(['fresh', 'fresh.b', 'fresh.c']);
  });

  it('stops reading a migration at its down section', async () => {
    const result = await scan({
      'a.sql': '-- migrate:up\nCREATE TABLE t (a int);\n-- migrate:down\nDROP TABLE t;',
    });
    expect(names(result)).toEqual(['t', 't.a']);
  });

  it('takes a statement it cannot read as no change and keeps the rest', async () => {
    const result = await scan({
      'a.sql': 'CREATE TABLE (;\nALTER TABLE ;\nCREATE TABLE ok (a int);',
    });
    expect(result.runs[0]?.status).toBe('ok');
    expect(names(result)).toEqual(['ok', 'ok.a']);
  });

  it('chooses the dialect from the syntax', () => {
    expect(dialectOf('CREATE TABLE `t` (a INT)')).toBe('mysql');
    expect(dialectOf('a INTEGER PRIMARY KEY AUTOINCREMENT')).toBe('sqlite');
    expect(dialectOf("SELECT '1'::int")).toBe('postgres');
    expect(dialectOf('CREATE TABLE t (a int)')).toBe('standard');
  });
});

describe('db-schema (Prisma)', () => {
  const column = (r: Awaited<ReturnType<typeof scan>>, name: string) =>
    r.exposes.find((e) => e.name === name)?.signature;

  it('uses @@map and @map names, and leaves relation fields out', async () => {
    const result = await scan({
      'schema.prisma': `model User {
  id    Int    @id
  posts Post[]
  full  String @map("full_name")
  @@map("people")
}
model Post {
  id       Int  @id
  authorId Int  @map("author_id")
  author   User @relation(fields: [authorId], references: [id])
}`,
    });
    expect(names(result)).toEqual([
      'Post',
      'Post.author_id',
      'Post.id',
      'people',
      'people.full_name',
      'people.id',
    ]);
    expect(column(result, 'Post.author_id')).toMatchObject({ references: 'people.id' });
  });

  it('reads optional, list, default, unique and composite keys', async () => {
    const result = await scan({
      'schema.prisma': `model M {
  a Int
  b Int
  c String?   @unique
  d String[]  @default([])
  e DateTime  @updatedAt
  @@id([a, b])
}`,
    });
    expect(column(result, 'M.a')).toMatchObject({ primaryKey: true, nullable: false });
    expect(column(result, 'M.c')).toMatchObject({ nullable: true, unique: true });
    expect(column(result, 'M.d')).toMatchObject({ type: 'String[]', hasDefault: true });
    expect(column(result, 'M.e')).toMatchObject({ hasDefault: true });
  });

  it('replaces the table its migrations left, and keeps tables the schema does not mention', async () => {
    const result = await scan({
      'prisma/migrations/1/migration.sql':
        'CREATE TABLE t (a int, gone int); CREATE TABLE other (x int);',
      'prisma/schema.prisma': 'model t {\n  a Int @id\n}',
    });
    expect(names(result)).toEqual(['other', 'other.x', 't', 't.a']);
  });

  it('reads models split over several files, and survives odd input', async () => {
    const result = await scan({
      'prisma/schema/a.prisma':
        'model A {\n  id Int @id\n  b B @relation(fields: [id], references: [id])\n}',
      'prisma/schema/b.prisma': 'model B {\n  id Int @id\n}\nthis is {{ not prisma',
    });
    expect(result.runs[0]?.status).toBe('ok');
    expect(column(result, 'A.id')).toMatchObject({ references: 'B.id' });
  });
});

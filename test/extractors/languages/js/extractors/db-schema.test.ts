import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(
    new Map(
      Object.entries({
        'package.json': '{ "name": "api", "dependencies": { "pg": "8.13.0" } }',
        ...files,
      }),
    ),
  );
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['db-schema']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
const uses = (r: Awaited<ReturnType<typeof scan>>) =>
  r.consumes.map((c) => `${c.kind} ${c.reference.name} ${c.confidence}`);

describe('db-schema (JS queries)', () => {
  it('reads plain strings, templates and tagged templates', async () => {
    const result = await scan({
      'a.ts':
        'db.query("SELECT id FROM users"); db.query(`DELETE FROM sessions`); sql`UPDATE t SET a = ${v}`;',
    });
    expect(uses(result).sort()).toEqual([
      'db-column t.a possible',
      'db-column users.id high',
      'db-table sessions high',
      'db-table t possible',
      'db-table users high',
    ]);
  });

  it('skips a table that is itself a value, prose and non-SQL strings', async () => {
    const result = await scan({
      'a.ts':
        'q(`SELECT id FROM ${table}`); const m = "Select an option from the list"; const n = "hello";',
    });
    expect(result.consumes).toEqual([]);
  });

  it('keeps the uses of one table together, with every line', async () => {
    const result = await scan({
      'a.ts': 'q("SELECT a FROM t");\n\nq("INSERT INTO t (a) VALUES (1)");',
    });
    const table = result.consumes.find((c) => c.kind === 'db-table');
    expect(table?.usages.map((u) => [u.location.line, u.details])).toEqual([
      [1, { actions: ['select'] }],
      [3, { actions: ['insert'] }],
    ]);
  });
});

describe('db-schema (Prisma client)', () => {
  const SCHEMA = `model User {
  id    Int    @id
  email String @unique
  full  String @map("full_name")
  posts Post[]
  @@map("people")
}
model Post {
  id       Int  @id
  authorId Int
  author   User @relation(fields: [authorId], references: [id])
}
model UserProfile {
  id Int @id
}`;
  const scanPrisma = (code: string) =>
    scan({ 'prisma/schema.prisma': SCHEMA, 'src/a.ts': code }).then((r) =>
      r.consumes
        .map((c) => `${c.kind} ${c.reference.name} ${JSON.stringify(c.usages[0]?.details)}`)
        .sort(),
    );

  it('maps a model call to its table and mapped columns, with what is done to them', async () => {
    expect(
      await scanPrisma(
        "const prisma = new PrismaClient();\nprisma.user.update({ where: { id: 1 }, data: { full: 'x' } });",
      ),
    ).toEqual([
      'db-column people.full_name {"actions":["update"]}',
      'db-column people.id {"actions":["select"]}',
      'db-table people {"actions":["update"]}',
    ]);
  });

  it('turns an accessor into its model: first letter lower case, nothing else', async () => {
    expect(await scanPrisma('prisma.userProfile.findMany();')).toEqual([
      'db-table UserProfile {"actions":["select"]}',
    ]);
  });

  it('records upsert as insert and update, and does not follow relations', async () => {
    const uses = await scanPrisma(
      'prisma.post.upsert({ where: { id: 1 }, create: { authorId: 2 }, update: { author: { connect: { id: 3 } } } });',
    );
    expect(uses).toContain('db-table Post {"actions":["insert","update"]}');
    expect(uses).toContain('db-column Post.authorId {"actions":["insert"]}');
    expect(uses.some((u) => u.includes('Post.author '))).toBe(false);
  });

  it('needs a receiver that looks like a client, a model of the schema and a real operation', async () => {
    expect(
      await scanPrisma(
        'cache.user.findMany(); prisma.nothing.findMany(); prisma.user.somethingElse(); user.findMany();',
      ),
    ).toEqual([]);
    const own = await scanPrisma(
      'const orm = new PrismaClient();\nconst x = new Other();\norm.user.count(); x.user.count();',
    );
    expect(own).toEqual(['db-table people {"actions":["select"]}']);
  });

  it('does nothing without a Prisma schema in the package', async () => {
    const result = await scan({ 'src/a.ts': 'prisma.user.findMany();' });
    expect(result.consumes).toEqual([]);
  });
});

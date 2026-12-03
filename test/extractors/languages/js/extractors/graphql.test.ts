import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';
import { neutralPack } from '../../../../../src/extractors/languages/neutral/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(
    new Map(
      Object.entries({
        'package.json': '{ "name": "web", "dependencies": { "graphql": "16.0.0" } }',
        ...files,
      }),
    ),
  );
  const registry = new PackRegistry().register(jsPack).register(neutralPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['graphql']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
const fields = (r: Awaited<ReturnType<typeof scan>>) =>
  r.consumes.flatMap((c) =>
    c.usages.map(
      (u) =>
        [
          c.reference.name,
          (u.details as { fieldsRead?: string[] } | undefined)?.fieldsRead ?? [],
          u.location.line,
        ] as const,
    ),
  );

describe('graphql', () => {
  it('reads a gql tag with operations, with the right line numbers', async () => {
    const result = await scan({
      'a.ts':
        "import { gql } from 'graphql-tag';\n\nconst Q = gql`\n  query {\n    me { id }\n  }\n`;",
    });
    expect(fields(result)).toEqual([['Query', ['me', 'me.id'], 4]]);
  });

  it('reads typeDefs in a gql tag as a schema, and gql() with a string', async () => {
    const result = await scan({
      'a.ts':
        "const typeDefs = gql`type Product { id: ID! }\ntype Query { p: Product }`;\nconst Q = gql('{ viewer { login } }');",
    });
    expect(result.exposes.map((e) => e.name)).toEqual(['Product', 'Query']);
    expect(fields(result).map(([n, f]) => [n, f])).toEqual([['Query', ['viewer', 'viewer.login']]]);
  });

  it('marks a document with a spliced fragment possible', async () => {
    const result = await scan({ 'a.ts': 'const Q = gql`query { a { ...F } } ${F}`;' });
    expect(result.consumes[0]?.confidence).toBe('possible');
  });

  it('ignores template literals that are not tagged gql, and files that never mention graphql', async () => {
    const result = await scan({
      'a.ts': 'const q = sql`query { a }`; const x = `type A { b: Int }`;',
      'b.ts': 'const y = 1;',
    });
    expect(result.exposes).toEqual([]);
    expect(result.consumes).toEqual([]);
  });

  it('reads .graphql files of the package and keeps files separate from tags', async () => {
    const result = await scan({
      'schema.graphql': 'type Query { a: Int }',
      'ops.gql': 'query { a }',
      'c.ts': 'const Q = gql`query { b }`;',
    });
    expect(result.exposes.map((e) => e.name)).toEqual(['Query']);
    expect(result.consumes.flatMap((c) => c.usages.map((u) => u.location.path)).sort()).toEqual([
      'c.ts',
      'ops.gql',
    ]);
  });
});

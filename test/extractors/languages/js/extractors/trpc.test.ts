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
        'package.json': '{ "name": "app", "dependencies": { "@trpc/server": "11.0.0" } }',
        ...files,
      }),
    ),
  );
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['trpc']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
type Result = Awaited<ReturnType<typeof scan>>;
const procedures = (r: Result) =>
  r.exposes.map((e) => `${e.name}:${(e.signature as { type: string }).type}`).sort();
const calls = (r: Result) => r.consumes.map((c) => c.reference.name).sort();

describe('trpc', () => {
  it('names a procedure by its full path through nested and imported routers, and only roots count', async () => {
    const result = await scan({
      'a.ts': `import { sub } from './b';
const inner = router({ leaf: p.query(() => 1) });
export const app = router({ x: inner, y: sub, top: p.mutation(() => 1), deep: router({ more: router({ z: p.subscription(() => 1) }) }) });`,
      'b.ts': 'export const sub = router({ s: p.query(() => 2) });',
    });
    expect(procedures(result)).toEqual([
      'deep.more.z:subscription',
      'top:mutation',
      'x.leaf:query',
      'y.s:query',
    ]);
  });

  it('reads zod inputs and outputs: object fields, optional markers and other kinds', async () => {
    const result = await scan({
      'a.ts': `export const r = router({
  a: p.input(z.object({ id: z.string(), n: z.number().optional(), m: z.number().nullish(), d: z.string().default("x"), o: z.object({}) })).output(z.array(z.string())).query(() => []),
  b: p.input(someSchema).query(() => 1),
});`,
    });
    const sig = (name: string) => result.exposes.find((e) => e.name === name)?.signature;
    expect(sig('a')).toEqual({
      type: 'query',
      input: {
        type: 'object',
        fields: [
          { name: 'd', optional: true, type: 'string' },
          { name: 'id', optional: false, type: 'string' },
          { name: 'm', optional: true, type: 'number' },
          { name: 'n', optional: true, type: 'number' },
          { name: 'o', optional: false, type: 'object' },
        ],
      },
      output: { type: 'array' },
    });
    expect(sig('b')).toEqual({ type: 'query', input: { type: 'unknown' } });
  });

  it('survives routers that mount each other', async () => {
    const result = await scan({
      'a.ts':
        'const a = router({ b: bRouter, q: p.query(() => 1) });\nconst bRouter = router({ a: a });',
    });
    expect(result.runs[0]?.status).toBe('ok');
  });

  it('reads client calls: hooks, the plain client, utils and a top level procedure', async () => {
    const result = await scan({
      'c.tsx': `import { createTRPCReact } from '@trpc/react-query';
const trpc = createTRPCReact<AppRouter>();
const client = createTRPCProxyClient<AppRouter>({});
trpc.user.get.useQuery({ id });
trpc.user.create.useMutation();
const utils = trpc.useUtils();
utils.user.get.invalidate();
client.post.comments.list.query({ postId: 1, extra: 2 });
client.health.query();`,
    });
    expect(calls(result)).toEqual(['health', 'post.comments.list', 'user.create', 'user.get']);
    expect(
      result.consumes.find((c) => c.reference.name === 'post.comments.list')?.usages[0]?.details,
    ).toEqual({ props: ['extra', 'postId'] });
    expect(result.consumes.find((c) => c.reference.name === 'user.get')?.usages).toHaveLength(2);
  });

  it('does not take other objects for clients, and is less sure of a generic name in a file that does not import @trpc', async () => {
    const result = await scan({
      'c.ts': `cache.user.get.query(); api.fetch(); api.users.fetch(); other.a.b.useQuery(); trpc.useUtils(); api.a.b.useQuery();`,
    });
    // `api.users.fetch()` has one segment, which a generic name does not get away with.
    expect(calls(result)).toEqual(['a.b']);
    expect(result.consumes[0]?.confidence).toBe('possible');
  });
});

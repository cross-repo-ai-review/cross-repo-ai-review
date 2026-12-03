import { describe, expect, it } from 'vitest';
import { runTypeCheck } from '../../../src/review/type-check/run.js';
import type { TypeCheckInput } from '../../../src/review/type-check/typescript.js';

const ui = (sizes: string) => `export function Button(p: { size: ${sizes} }) { return null; }`;
const input = (consumer: string): TypeCheckInput => ({
  consumer: { files: { 'src/a.tsx': consumer }, packageDir: '.' },
  provider: {
    names: ['@acme/ui'],
    packageDir: 'ui',
    base: { 'ui/index.ts': ui(`'s' | 'lg'`) },
    head: { 'ui/index.ts': ui(`'s'`) },
  },
  uses: [{ path: 'src/a.tsx', line: 2 }],
});

describe('a type-check in a thread of its own', () => {
  it('gives the outcome the check gives', async () => {
    const result = await runTypeCheck(
      input(`import { Button } from '@acme/ui';\nexport const A = () => <Button size="lg" />;\n`),
      { timeoutMs: 60_000, memoryMb: 512 },
    );
    expect(result.map((r) => r.outcome)).toEqual(['breaks']);
  });

  it('stops a check that runs past its time, and says why, without failing', async () => {
    // A type the checker spends a long time on.
    const slow = `import { Button } from '@acme/ui';
export const A = () => <Button size="lg" />;
type Grow<T, N extends unknown[] = []> = N['length'] extends 40 ? T : Grow<[T, T], [...N, 0]>;
export const g: Grow<string> = null as never;
`;
    const result = await runTypeCheck(input(slow), { timeoutMs: 50, memoryMb: 512 });
    expect(result).toEqual([
      {
        path: 'src/a.tsx',
        line: 2,
        outcome: 'not-checked',
        reason: 'the type-check took longer than 1 s',
      },
    ]);
  });
});

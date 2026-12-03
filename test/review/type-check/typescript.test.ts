import { describe, expect, it } from 'vitest';
import { checkTypes, type TypeCheckInput } from '../../../src/review/type-check/typescript.js';

const button = (sizes: string) => `export interface ButtonProps { size?: ${sizes}; label: string }
export function Button(props: ButtonProps) { return null; }
export function format(value: number, opts?: { currency: string }): string { return String(value); }
`;
const input = (
  consumer: Record<string, string>,
  baseUi: string,
  headUi: string,
  uses: { path: string; line: number }[],
  extra: Partial<TypeCheckInput['consumer']> = {},
): TypeCheckInput => ({
  consumer: { files: consumer, packageDir: '.', ...extra },
  provider: {
    names: ['@acme/ui'],
    packageDir: 'packages/ui',
    base: {
      'packages/ui/package.json': '{ "name": "@acme/ui", "main": "dist/index.js" }',
      'packages/ui/src/index.tsx': baseUi,
    },
    head: {
      'packages/ui/package.json': '{ "name": "@acme/ui", "main": "dist/index.js" }',
      'packages/ui/src/index.tsx': headUi,
    },
  },
  uses,
});
const outcomes = (i: TypeCheckInput) =>
  checkTypes(i).map(
    (o) =>
      `${o.path}:${String(o.line)} ${o.outcome}${o.outcome === 'breaks' ? ` ${o.message}` : ''}`,
  );

describe('type-checks of a consumer against the provider before and after a PR', () => {
  it('confirms a JSX prop whose type no longer takes the value passed, and clears one that still fits', () => {
    const page = `import { Button } from '@acme/ui';
export const A = () => <Button size="lg" label="Buy" />;
export const B = () => <Button size="s" label="Ok" />;
`;
    expect(
      outcomes(
        input({ 'src/page.tsx': page }, button(`'s' | 'm' | 'lg'`), button(`'s' | 'm'`), [
          { path: 'src/page.tsx', line: 2 },
          { path: 'src/page.tsx', line: 3 },
        ]),
      ),
    ).toEqual([
      `src/page.tsx:2 breaks TS2322: Type '"lg"' is not assignable to type '"s" | "m"'.`,
      'src/page.tsx:3 clean',
    ]);
  });

  it("ignores the consumer's own errors, present before the PR as well", () => {
    const page = `import { format } from '@acme/ui';
const n: number = format(1, { currency: 'EUR' });
`;
    expect(
      outcomes(
        input({ 'src/a.ts': page }, button(`'s'`), button(`'s' | 'm'`), [
          { path: 'src/a.ts', line: 2 },
        ]),
      ),
    ).toEqual(['src/a.ts:2 clean']);
  });

  it('confirms a call across several lines, and treats unknown imports as any', () => {
    const page = `import { format } from '@acme/ui';
import { money } from 'some-lib';
export const s = format(
  money(3),
  { currency: 'EUR' },
);
`;
    const head = button(`'s'`).replace('opts?: { currency: string }', 'opts?: { code: string }');
    const result = outcomes(
      input({ 'src/a.ts': page }, button(`'s'`), head, [{ path: 'src/a.ts', line: 3 }]),
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatch(
      /^src\/a\.ts:3 breaks TS2353: Object literal may only specify known properties/,
    );
  });

  it('reads the strict options of the consumer, and nothing that loads code', () => {
    const page = `import { Button } from '@acme/ui';
export const A = () => <Button label={maybe()} />;
declare function maybe(): string | undefined;
`;
    const base = button(`'s'`).replace('label: string', 'label?: string');
    const strict =
      '{ "compilerOptions": { "strict": true, "plugins": [{ "name": "evil-plugin" }] } }';
    expect(
      outcomes(
        input({ 'src/p.tsx': page }, base, button(`'s'`), [{ path: 'src/p.tsx', line: 2 }], {
          tsconfig: strict,
        }),
      ),
    ).toEqual([
      `src/p.tsx:2 breaks TS2322: Type 'string | undefined' is not assignable to type 'string'. Type 'undefined' is not assignable to type 'string'.`,
    ]);
    expect(
      outcomes(input({ 'src/p.tsx': page }, base, button(`'s'`), [{ path: 'src/p.tsx', line: 2 }])),
    ).toEqual(['src/p.tsx:2 clean']);
  });

  it('says not checked for a file it cannot read and when there are too many files', () => {
    const many = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `src/f${String(i)}.ts`,
        `export const x${String(i)} = ${String(i)};`,
      ]),
    );
    const page = `${Object.keys(many)
      .map((f, i) => `import { x${String(i)} } from './${f.slice(4, -3)}';`)
      .join('\n')}
import { format } from '@acme/ui';
format(1);
`;
    const i = {
      ...input({ ...many, 'src/a.ts': page }, button(`'s'`), button(`'s'`), [
        { path: 'src/a.ts', line: 22 },
        { path: 'src/a.py', line: 1 },
      ]),
      maxFiles: 5,
    };
    expect(checkTypes(i).map((o) => `${o.path} ${o.outcome}`)).toEqual([
      'src/a.py not-checked',
      'src/a.ts not-checked',
    ]);
    // A use whose file the consumer's checkout no longer has cannot be judged.
    expect(checkTypes({ ...i, uses: [{ path: 'src/moved.ts', line: 3 }] })).toEqual([
      {
        path: 'src/moved.ts',
        line: 3,
        outcome: 'not-checked',
        reason: "the file is not in the consumer's checkout",
      },
    ]);
  });
});

import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { ImportResolver } from '../../../../../src/extractors/languages/js/parse/resolve.js';
import { Constants } from '../../../../../src/extractors/languages/js/extractors/shapes/constants.js';
import { World } from '../../../../../src/extractors/languages/js/extractors/shapes/world.js';

/** Files of a package; `./x` resolves to `x.ts`. The value asked for is the initializer of `probe`. */
function valueOf(files: Record<string, string>, entry = 'a.ts') {
  const sources = new Map(
    Object.entries(files).map(([f, t]) => [
      f,
      ts.createSourceFile(f, t, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
    ]),
  );
  const resolver = {
    resolve: (spec: string) => {
      const file = `${spec.replace(/^\.\//, '')}.ts`;
      return sources.has(file) ? { kind: 'file', file } : { kind: 'unresolved' };
    },
  } as unknown as ImportResolver;
  const consts = new Constants(new World(sources, resolver));
  let probe: ts.Expression | undefined;
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && n.name.getText() === 'probe') probe = n.initializer;
    ts.forEachChild(n, visit);
  };
  const sf = sources.get(entry);
  if (sf !== undefined) visit(sf);
  return consts.value(probe);
}

describe('the constants a route path, prefix or status is written with', () => {
  it('reads literals, templates and + of consts in the same or an enclosing scope', () => {
    expect(valueOf({ 'a.ts': `const A = '/api'; const probe = \`\${A}/orders\`;` })).toBe(
      '/api/orders',
    );
    expect(valueOf({ 'a.ts': `const A = 2; const probe = A + 1;` })).toBe(3);
    expect(valueOf({ 'a.ts': `const A = '/v'; function f() { const probe = A + 2; }` })).toBe(
      '/v2',
    );
    expect(valueOf({ 'a.ts': `const probe = -1;` })).toBe(-1);
  });

  it('reads a property of a const object, also nested, frozen or `as const`', () => {
    expect(
      valueOf({ 'a.ts': `const c = { http: { prefix: '/api' } }; const probe = c.http.prefix;` }),
    ).toBe('/api');
    expect(valueOf({ 'a.ts': `const c = Object.freeze({ p: '/x' }); const probe = c['p'];` })).toBe(
      '/x',
    );
    expect(valueOf({ 'a.ts': `const c = { p: '/y' } as const; const probe = c.p;` })).toBe('/y');
  });

  it('reads enum members, with and without initializers', () => {
    const e = `enum S { A = 200, B, C = 404 }`;
    expect(valueOf({ 'a.ts': `${e} const probe = S.A;` })).toBe(200);
    expect(valueOf({ 'a.ts': `${e} const probe = S.B;` })).toBe(201);
    expect(valueOf({ 'a.ts': `enum T { X, Y } const probe = T.Y;` })).toBe(1);
  });

  it('follows named, renamed and namespace imports of another file of the package', () => {
    const lib = {
      'lib.ts': `const local = '/api'; export { local as BASE }; export const CREATED = 201; export enum E { Gone = 410 }`,
    };
    expect(valueOf({ ...lib, 'a.ts': `import { BASE } from './lib'; const probe = BASE;` })).toBe(
      '/api',
    );
    expect(
      valueOf({ ...lib, 'a.ts': `import { CREATED as C } from './lib'; const probe = C;` }),
    ).toBe(201);
    expect(
      valueOf({ ...lib, 'a.ts': `import * as L from './lib'; const probe = L.CREATED;` }),
    ).toBe(201);
    expect(valueOf({ ...lib, 'a.ts': `import { E } from './lib'; const probe = E.Gone;` })).toBe(
      410,
    );
    expect(valueOf({ ...lib, 'a.ts': `import * as L from './lib'; const probe = L.E.Gone;` })).toBe(
      410,
    );
  });

  it('does not guess: a let, a parameter, an env value, a call, or an import from outside is unknown', () => {
    expect(valueOf({ 'a.ts': `let A = '/a'; const probe = A;` })).toBeUndefined();
    expect(
      valueOf({ 'a.ts': `const A = '/a'; function f(A: string) { const probe = A; }` }),
    ).toBeUndefined();
    expect(valueOf({ 'a.ts': `const probe = process.env.BASE;` })).toBeUndefined();
    expect(valueOf({ 'a.ts': `const probe = makePath();` })).toBeUndefined();
    expect(valueOf({ 'a.ts': `import { X } from 'pkg'; const probe = X;` })).toBeUndefined();
    expect(valueOf({ 'a.ts': `const A = '/a'; const probe = \`\${A}/\${id}\`;` })).toBeUndefined();
  });

  it('stops on a cycle', () => {
    expect(
      valueOf({ 'a.ts': `const A: string = B; const B: string = A; const probe = A;` }),
    ).toBeUndefined();
    expect(
      valueOf({
        'a.ts': `import { B } from './b'; export const A = B; const probe = A;`,
        'b.ts': `import { A } from './a'; export const B = A;`,
      }),
    ).toBeUndefined();
  });
});

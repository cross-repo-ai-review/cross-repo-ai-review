import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { ImportResolver } from '../../../../../src/extractors/languages/js/parse/resolve.js';
import { memberFunction } from '../../../../../src/extractors/languages/js/extractors/shapes/members.js';
import { World } from '../../../../../src/extractors/languages/js/extractors/shapes/world.js';

/**
 * Resolves the `x.m` written as `probe(x.m)` in `a.ts`; `./x` imports resolve to `x.ts`. Gives
 * the file and the text of the function's first statement, so a test can tell functions apart.
 */
function resolve(files: Record<string, string>): string | undefined {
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
  const world = new World(sources, resolver);
  let access: ts.PropertyAccessExpression | undefined;
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'probe' &&
      n.arguments[0] !== undefined &&
      ts.isPropertyAccessExpression(n.arguments[0])
    )
      access = n.arguments[0];
    ts.forEachChild(n, visit);
  };
  const sf = sources.get('a.ts');
  if (sf !== undefined) visit(sf);
  if (access === undefined) throw new Error('no probe');
  const found = memberFunction(world, 'a.ts', access);
  if (found === undefined) return undefined;
  const body = found.fn.body;
  const first = body !== undefined && ts.isBlock(body) ? body.statements[0] : body;
  return `${found.file}: ${first?.getText() ?? ''}`;
}

describe('the function `x.m` names', () => {
  it('reads a method, an arrow property or a named function of a const object', () => {
    expect(resolve({ 'a.ts': `const o = { m() { one; } }; probe(o.m);` })).toBe('a.ts: one;');
    expect(resolve({ 'a.ts': `const o = { m: (req) => { two; } }; probe(o.m);` })).toBe(
      'a.ts: two;',
    );
    expect(resolve({ 'a.ts': `function m() { three; } const o = { m }; probe(o.m);` })).toBe(
      'a.ts: three;',
    );
  });

  it('reads a method of an instance made with new, of the class itself (static), or of this', () => {
    const cls = `class C { m() { inst; } static s() { stat; } h = () => { field; } }`;
    expect(resolve({ 'a.ts': `${cls} const c = new C(); probe(c.m);` })).toBe('a.ts: inst;');
    expect(resolve({ 'a.ts': `${cls} probe(C.s);` })).toBe('a.ts: stat;');
    expect(resolve({ 'a.ts': `${cls} const c = new C(); probe(c.h);` })).toBe('a.ts: field;');
    expect(resolve({ 'a.ts': `class D { m() { mine; } run() { probe(this.m); } }` })).toBe(
      'a.ts: mine;',
    );
    // A static method is not an instance's, and an instance method is not the class's.
    expect(resolve({ 'a.ts': `${cls} const c = new C(); probe(c.s);` })).toBeUndefined();
    expect(resolve({ 'a.ts': `${cls} probe(C.m);` })).toBeUndefined();
  });

  it('follows a class it extends', () => {
    expect(
      resolve({
        'a.ts': `class B { m() { base; } } class C extends B {} const c = new C(); probe(c.m);`,
      }),
    ).toBe('a.ts: base;');
  });

  it('follows named and default imports of objects, instances and classes', () => {
    expect(
      resolve({
        'svc.ts': `class Svc { find() { found; } }\nexport const service = new Svc();`,
        'a.ts': `import { service } from './svc'; probe(service.find);`,
      }),
    ).toBe('svc.ts: found;');
    expect(
      resolve({
        'ctl.ts': `export default { get(req, res) { got; } };`,
        'a.ts': `import ctl from './ctl'; probe(ctl.get);`,
      }),
    ).toBe('ctl.ts: got;');
    expect(
      resolve({
        'ctl.ts': `export class Orders { get() { cls; } }`,
        'a.ts': `import { Orders } from './ctl'; const o = new Orders(); probe(o.get);`,
      }),
    ).toBe('ctl.ts: cls;');
  });

  it('does not guess: a let, a parameter, a call result, or an outside module', () => {
    expect(resolve({ 'a.ts': `class C { m() {} } let c = new C(); probe(c.m);` })).toBeUndefined();
    expect(resolve({ 'a.ts': `class C { m() {} } function f(c) { probe(c.m); }` })).toBeUndefined();
    expect(resolve({ 'a.ts': `const c = make(); probe(c.m);` })).toBeUndefined();
    expect(resolve({ 'a.ts': `import { c } from 'pkg'; probe(c.m);` })).toBeUndefined();
    // A function expression has its own `this`.
    expect(
      resolve({ 'a.ts': `class D { m() {} run() { (function () { probe(this.m); })(); } }` }),
    ).toBeUndefined();
  });
});

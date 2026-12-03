import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { ImportResolver } from '../../../../../src/extractors/languages/js/parse/resolve.js';
import { bodyFieldsOf } from '../../../../../src/extractors/languages/js/extractors/shapes/reads.js';
import {
  BodyShapes,
  flatten,
} from '../../../../../src/extractors/languages/js/extractors/shapes/send.js';
import {
  responseFieldsOf,
  responseReads,
} from '../../../../../src/extractors/languages/js/extractors/shapes/responses.js';
import { World } from '../../../../../src/extractors/languages/js/extractors/shapes/world.js';

// One file at a time: imports are not resolved here, so a call is followed only inside its file.
const world = (text: string) => {
  const sf = ts.createSourceFile('a.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const resolver = { resolve: () => ({ kind: 'unresolved' }) } as unknown as ImportResolver;
  return { sf, world: new World(new Map([['a.js', sf]]), resolver) };
};

const handler = (text: string, name = 'handler') => {
  const w = world(text);
  const fn = w.world.functionsOf('a.js').get(name);
  if (fn === undefined) throw new Error(`no ${name}`);
  return bodyFieldsOf(fn, 'a.js', w.world);
};

describe('the fields of a request body a handler reads', () => {
  it('reads destructuring, member access and element access on req.body', () => {
    expect(
      handler(`
        function handler(req, res) {
          const { a, b: { c }, 'd-e': d } = req.body;
          const f = req.body.f;
          const g = req.body['g'];
        }`),
    ).toEqual(['a', 'b', 'b.c', 'd-e', 'f', 'g']);
  });

  it('reads the fields of the items of an array, in a loop and in map and forEach', () => {
    expect(
      handler(`
        function handler(req, res) {
          const { lines } = req.body;
          for (const l of lines) l.sku;
          lines.map(({ qty }) => qty);
          lines.forEach((l) => l.price);
        }`),
    ).toEqual(['lines', 'lines[].price', 'lines[].qty', 'lines[].sku']);
  });

  it('follows a call that passes the body on, and stops after five functions', () => {
    // handler -> one -> … -> five is five calls, so `six` is never read.
    expect(
      handler(`
        function handler(req, res) { one(req.body); }
        function one(b) { two(b); b.first; }
        function two(b) { three(b); b.second; }
        function three(b) { four(b); b.third; }
        function four(b) { five(b); b.fourth; }
        function five(b) { six(b); b.fifth; }
        function six(b) { b.sixth; }`),
    ).toEqual(['fifth', 'first', 'fourth', 'second', 'third']);
  });

  it('does not take a method or length for a field, and reads nothing from other requests', () => {
    expect(
      handler(`
        function handler(req, res) {
          const { items } = req.body;
          items.length; items.map((i) => i);
          req.query.page; other.body.x;
        }`),
    ).toEqual(['items']);
  });

  it('passes req itself on', () => {
    expect(
      handler(`
        function handler(req, res) { check(req); }
        function check(r) { return r.body.token; }`),
    ).toEqual(['token']);
  });
});

describe('the fields a request body is built with', () => {
  const shape = (text: string, expr = 'body') => {
    const w = world(text);
    const decl = [...w.sf.statements]
      .flatMap((s) => (ts.isVariableStatement(s) ? [...s.declarationList.declarations] : []))
      .find((d) => ts.isIdentifier(d.name) && d.name.text === expr);
    if (decl?.initializer === undefined) throw new Error('no body');
    const shapes = new BodyShapes(w.world);
    const found = shapes.bodyOf(decl.initializer, 'a.js');
    return found === undefined ? undefined : flatten(found).map((f) => `${f.path}@${f.line}`);
  };

  it('reads an object literal, a stringified one, and nested objects and arrays', () => {
    expect(
      shape(`const body = JSON.stringify({
        a: 1,
        user: { id: 2 },
        lines: [{ sku: 'x' }],
      });`),
    ).toEqual(['a@2', 'user@3', 'user.id@3', 'lines@4', 'lines[].sku@4']);
  });

  it('follows a variable and a spread, and drops what a rest pattern leaves out', () => {
    expect(
      shape(`
        const rows = [{ id: 1, sku: 's' }];
        const lines = rows.map(({ id: _id, ...line }) => ({ ...line, price: 2 }));
        const body = { lines };`),
    ).toEqual(['lines@4', 'lines[].sku@2', 'lines[].price@3']);
  });

  it('reads what the callers of a function pass for a parameter', () => {
    const text = `
      function make(owner, lines) { return post({ owner, lines }); }
      function post(payload) { return fetch('/x', { body: JSON.stringify(payload) }); }
      make('o', [{ qty: 1 }]);`;
    const w = world(text);
    const fetchBody = (() => {
      let found: ts.Node | undefined;
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && n.expression.getText() === 'JSON.stringify') found = n;
        ts.forEachChild(n, visit);
      };
      visit(w.sf);
      return found;
    })();
    if (fetchBody === undefined) throw new Error('no stringify');
    const out = flatten(new BodyShapes(w.world).bodyOf(fetchBody, 'a.js') ?? { fields: new Map() });
    expect(out.map((f) => f.path)).toEqual(['owner', 'lines', 'lines[].qty']);
  });

  it('gives every body its own step budget', () => {
    const w = world(`const body = { a: { b: { c: 1 } } };`);
    const decl = w.sf.statements.flatMap((st) =>
      ts.isVariableStatement(st) ? [...st.declarationList.declarations] : [],
    )[0];
    if (decl?.initializer === undefined) throw new Error('no body');
    const shapes = new BodyShapes(w.world);
    for (let i = 0; i < 300; i += 1) shapes.bodyOf(decl.initializer, 'a.js');
    expect(flatten(shapes.bodyOf(decl.initializer, 'a.js') ?? { fields: new Map() })).toHaveLength(
      3,
    );
  });

  it('says nothing about a body it cannot follow', () => {
    expect(shape(`const body = JSON.stringify(compute());`)).toBeUndefined();
  });
});

describe('the fields of a response', () => {
  const provider = (text: string, name = 'handler') => {
    const w = world(text);
    const fn = w.world.functionsOf('a.js').get(name);
    if (fn === undefined) throw new Error(`no ${name}`);
    return responseFieldsOf(fn, 'a.js', new BodyShapes(w.world));
  };

  it('reads what a handler sends for a success, through the function that builds it', () => {
    expect(
      provider(`
        function dto(row) { return { id: row.id, price: { amount: 1 }, ...(row.n && { note: 1 }) }; }
        function handler(req, res) {
          if (!req.params.id) return res.status(404).json({ error: 'no' });
          if (req.bad) return res.status(500).send({ reason: 'x' });
          res.status(201).json(dto({}));
        }`),
    ).toEqual(['id', 'note', 'price', 'price.amount']);
  });

  it('adds the fields set on the sent object later in the block, but not those set on another one', () => {
    expect(
      provider(`
        function handler(req, res) {
          const out = { id: 1 };
          const other = {};
          out.total = 2;
          out['note'] = 'x';
          other.secret = 3;
          res.json(out);
        }`),
    ).toEqual(['id', 'note', 'total']);
  });

  it('follows res into a helper, with its other parameters standing for what was passed, and skips its error bodies', () => {
    expect(
      provider(`
        function ok(r, data) { r.json({ data }); }
        function fail(r, why) { r.status(500).json({ why }); }
        function handler(req, res) {
          if (req.bad) return fail(res, 'x');
          ok(res, { id: 1, total: 2 });
        }`),
    ).toEqual(['data', 'data.id', 'data.total']);
  });

  it('reads the elements of a list built with map and a named function', () => {
    expect(
      provider(`
        const toItem = (r) => ({ sku: r.sku, qty: r.qty });
        function handler(req, res) { res.json({ items: rows.map(toItem), total: 1 }); }`),
    ).toEqual(['items', 'items[].qty', 'items[].sku', 'total']);
  });

  it('says nothing about a body it cannot see into', () => {
    expect(provider(`function handler(req, res) { res.json(rows); res.send('ok'); }`)).toEqual([]);
  });

  const consumer = (text: string, family = 'fetch') => {
    const w = world(text);
    let call: ts.CallExpression | undefined;
    const visit = (n: ts.Node): void => {
      if (
        call === undefined &&
        ts.isCallExpression(n) &&
        /^(fetch|axios\.get|\$fetch)/.test(n.expression.getText())
      )
        call = n;
      ts.forEachChild(n, visit);
    };
    visit(w.sf);
    if (call === undefined) throw new Error('no call');
    return responseReads(call, family, 'a.js', w.world).map((r) => `${r.path}@${r.line}`);
  };

  it('reads the fields used from the parsed body, in the function that asks and in its callers', () => {
    expect(
      consumer(`
        async function getUser(id) {
          const res = await fetch('/u/' + id);
          return res.json();
        }
        async function page() {
          const user = await getUser(1).catch(() => null);
          const { email, address: { city } } = user ?? {};
          return [user.name, email, city];
        }`),
    ).toEqual(['email@8', 'address@8', 'address.city@8', 'name@9']);
  });

  it('reads axios data, ofetch results and the members of a body read straight off the call', () => {
    expect(
      consumer(
        `async function a() { const { data } = await axios.get('/x'); return data.k; }`,
        'axios',
      ),
    ).toEqual(['k@1']);
    expect(
      consumer(`async function b() { const body = await $fetch('/x'); return body.v; }`, 'ofetch'),
    ).toEqual(['v@1']);
    expect(consumer(`async function c() { return (await (await fetch('/x')).json()).w; }`)).toEqual(
      ['w@1'],
    );
  });
});

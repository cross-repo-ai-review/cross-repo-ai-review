import { describe, expect, it } from 'vitest';
import { GraphqlCollector } from '../../../src/extractors/contracts/graphql-contracts.js';
import { parseGraphql } from '../../../src/extractors/contracts/graphql.js';

const schema = (sdl: string) => {
  const c = new GraphqlCollector('t');
  c.addSchema(parseGraphql(sdl), 'a.graphql');
  return c.exposes();
};
const operation = (text: string) => {
  const c = new GraphqlCollector('t');
  c.addOperations(parseGraphql(text), 'a.graphql');
  return c
    .consumes()
    .map(
      (x) =>
        [
          x.reference.name,
          x.usages.flatMap(
            (u) => (u.details as { fieldsRead?: string[] } | undefined)?.fieldsRead ?? [],
          ),
        ] as const,
    );
};

describe('GraphQL schemas', () => {
  it('reads objects with arguments, descriptions, directives and defaults', () => {
    const [user] = schema(`"""A user"""
type User implements Node @key(fields: "id") {
  "the id"
  id: ID!
  posts(first: Int = 10, after: String!): [Post!]! @deprecated
}`);
    expect(user?.signature).toEqual({
      kind: 'object',
      implements: ['Node'],
      fields: [
        { name: 'id', type: 'ID!' },
        {
          name: 'posts',
          type: '[Post!]!',
          args: [
            { name: 'first', type: 'Int', required: false },
            { name: 'after', type: 'String!', required: true },
          ],
        },
      ],
    });
  });

  it('reads input requirements, enums, unions, scalars and interfaces', () => {
    const byName = Object.fromEntries(
      schema(`
input In { a: String! b: Int = 1 c: [ID!] }
enum E { X Y @deprecated }
union U = | A | B
scalar Date
interface I { id: ID! }`).map((e) => [e.name, e.signature]),
    );
    expect(byName['In']).toEqual({
      kind: 'input',
      fields: [
        { name: 'a', type: 'String', list: false, required: true },
        { name: 'b', type: 'Int', list: false, required: false },
        { name: 'c', type: 'ID', list: true, required: false },
      ],
    });
    expect(byName['E']).toEqual({ kind: 'enum', values: ['X', 'Y'] });
    expect(byName['U']).toEqual({ kind: 'union', members: ['A', 'B'] });
    expect(byName['Date']).toEqual({ kind: 'scalar' });
    expect(byName['I']).toMatchObject({ kind: 'interface' });
  });

  it('merges extend into the type, and skips directive definitions and introspection types', () => {
    const types = schema(`type Query { a: Int }
extend type Query { b: Int }
directive @x(a: Int) repeatable on FIELD | OBJECT
type __Hidden { x: Int }`);
    expect(types.map((t) => t.name)).toEqual(['Query']);
    expect(
      (types[0]?.signature as { fields: { name: string }[] }).fields.map((f) => f.name),
    ).toEqual(['a', 'b']);
  });

  it('keeps reading after a definition it cannot read', () => {
    const names = schema('type A { x: Int }\ntype { broken\ntype C { y: Int }').map((t) => t.name);
    expect(names).toContain('A');
    expect(names).toContain('C');
  });

  it('never throws on arbitrary text', () => {
    for (const text of [
      '',
      '{',
      '}}}',
      'query',
      'type',
      '"""',
      'query ($',
      '...',
      'fragment',
      'type A { x(: }',
      '\u0000\u0001',
    ])
      expect(() => parseGraphql(text)).not.toThrow();
  });
});

describe('GraphQL operations', () => {
  it('records the paths a query selects under its root type, with aliases and __typename', () => {
    expect(
      operation('query { user(id: 1) { id mine: email __typename posts { title } } }'),
    ).toEqual([['Query', ['user', 'user.email', 'user.id', 'user.posts', 'user.posts.title']]]);
  });

  it('uses the root names a schema gives, and the mutation and subscription roots', () => {
    expect(
      operation('schema { query: Root } query { a } mutation { b } subscription { c }').map(
        ([n]) => n,
      ),
    ).toEqual(['Mutation', 'Root', 'Subscription']);
  });

  it('expands fragments in the same document and inline fragments, and survives a cycle', () => {
    expect(
      operation(
        'query { u { ...A } } fragment A on U { x ...B } fragment B on U { y ...A } query Q { v { ... on V { z } } }',
      ),
    ).toEqual([['Query', ['u', 'u.x', 'u.y', 'v', 'v.z']]]);
  });

  it('does not take fields called type, input or query for the start of a definition', () => {
    expect(
      operation(`query {
  item {
    type
    input
    query
    name
  }
}`),
    ).toEqual([['Query', ['item', 'item.input', 'item.name', 'item.query', 'item.type']]]);
  });

  it('records input types used as variables, not the built in scalars', () => {
    expect(
      operation('mutation M($i: NewUser!, $n: [Int!], $c: [Filter!]!) { m(i: $i) }').map(
        ([n]) => n,
      ),
    ).toEqual(['Filter', 'Mutation', 'NewUser']);
  });
});

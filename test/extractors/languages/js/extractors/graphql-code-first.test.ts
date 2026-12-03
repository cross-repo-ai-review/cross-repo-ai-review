import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>, dependency = '@nestjs/graphql') {
  const repo = memoryRepo(
    new Map(
      Object.entries({
        'package.json': `{ "name": "api", "dependencies": { "${dependency}": "12.0.0", "graphql": "16.0.0" } }`,
        ...files,
      }),
    ),
  );
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['graphql']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
type Result = Awaited<ReturnType<typeof scan>>;
/** `Type.field: GraphQL type` for every field of every type. */
const fields = (r: Result) =>
  r.exposes.flatMap((e) =>
    ((e.signature as { fields?: { name: string; type: string }[] }).fields ?? []).map(
      (f) => `${e.name}.${f.name}: ${f.type}`,
    ),
  );

describe('graphql (JS): code-first schemas', () => {
  it('reads names, nullability, inherited fields, getters and resolver return types', async () => {
    const result = await scan({
      'm.ts': `import { Field, ObjectType, Query, Resolver } from '@nestjs/graphql';
abstract class Base {
  @Field() createdAt: Date;
}
@ObjectType()
export class Account extends Base {
  @Field({ name: 'fullName' }) name: string;
  @Field(() => [String], { nullable: 'itemsAndList' }) aliases?: string[];
  @Field() get active(): boolean { return true; }
  secret: string;
}
@Resolver()
export class AccountResolver {
  @Query() me(): Promise<Account> { return null as never; }
  @Query() accounts(): Account[] { return []; }
}`,
    });
    expect(fields(result).sort()).toEqual([
      'Account.active: Boolean!',
      'Account.aliases: [String]',
      'Account.createdAt: DateTime!',
      'Account.fullName: String!',
      'Query.accounts: [Account!]!',
      'Query.me: Account!',
    ]);
    // A base class with no GraphQL decorator is not a type of its own.
    expect(result.exposes.map((e) => e.name).sort()).toEqual(['Account', 'Query']);
  });

  it('puts a field resolver on the GraphQL name of the type, across files', async () => {
    const result = await scan({
      'a.model.ts': `import { Field, ObjectType } from '@nestjs/graphql';
@ObjectType('Author') export class AuthorModel { @Field() name: string; }`,
      'a.resolver.ts': `import { ResolveField, Resolver, Int } from '@nestjs/graphql';
import { AuthorModel } from './a.model';
@Resolver(() => AuthorModel)
export class AuthorResolver {
  @ResolveField('bookCount', () => Int) count() { return 1; }
}`,
    });
    expect(fields(result).sort()).toEqual(['Author.bookCount: Int!', 'Author.name: String!']);
    expect(result.exposes.find((e) => e.name === 'Author')?.location.path).toBe('a.model.ts');
  });

  it('gives a type once when a gql schema of the package already defines it', async () => {
    const result = await scan({
      'schema.ts': `import gql from 'graphql-tag';
export const typeDefs = gql\`type User { id: ID! }\`;`,
      'user.ts': `import { Field, ObjectType } from '@nestjs/graphql';
@ObjectType() export class User { @Field() email: string; }`,
    });
    expect(result.exposes.filter((e) => e.name === 'User')).toHaveLength(1);
    expect(result.exposes.find((e) => e.name === 'User')?.dialect).toBe('gql-tags');
  });

  it('reads TypeGraphQL args classes and argument defaults, and leaves out files of other libraries', async () => {
    const result = await scan(
      {
        'r.ts': `import { Args, ArgsType, Field, Int, Query, Resolver } from 'type-graphql';
@ArgsType() class Page { @Field(() => Int, { defaultValue: 20 }) take: number; @Field({ nullable: true }) after?: string; }
@Resolver() export class R { @Query(() => [String]) names(@Args() page: Page) { return []; } }`,
        'other.ts': `import { Field } from 'some-orm';
class Row { @Field() id: string; }`,
      },
      'type-graphql',
    );
    const query = result.exposes.find((e) => e.name === 'Query');
    expect(query?.dialect).toBe('type-graphql');
    expect(query?.signature).toEqual({
      kind: 'object',
      fields: [
        {
          name: 'names',
          type: '[String!]!',
          args: [
            { name: 'take', type: 'Int!', required: false },
            { name: 'after', type: 'String', required: false },
          ],
        },
      ],
    });
    expect(result.exposes.map((e) => e.name)).toEqual(['Query']);
  });
});

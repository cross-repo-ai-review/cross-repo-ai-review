import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearToolchains } from '../../../../../src/extractors/contracts/toolchain.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { pythonPack } from '../../../../../src/extractors/languages/python/pack.js';
import { installToolchains } from '../../../../../src/extractors/toolchains/index.js';
import { findPython } from '../../../../helpers/python.js';

const python = findPython();

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(
    new Map(Object.entries({ 'requirements.txt': 'strawberry-graphql\ngraphene\n', ...files })),
  );
  const registry = new PackRegistry().register(pythonPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['graphql']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
type Result = Awaited<ReturnType<typeof scan>>;
const fields = (r: Result) =>
  r.exposes
    .flatMap((e) =>
      (
        (e.signature as { fields?: { name: string; type: string; args?: { name: string }[] }[] })
          .fields ?? []
      ).map(
        (f) =>
          `${e.name}.${f.name}${f.args === undefined ? '' : `(${f.args.map((a) => a.name).join(',')})`}: ${f.type}`,
      ),
    )
    .sort();

describe.skipIf(python === undefined)('graphql (Python): code-first schemas', () => {
  let toolchains: ReturnType<typeof installToolchains>;
  beforeAll(() => {
    toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
  });
  afterAll(async () => {
    await toolchains.close();
    clearToolchains();
  });

  it('reads Strawberry fields in camelCase, leaves out private ones, and names the schema roots', async () => {
    const result = await scan({
      'app/schema.py': `import strawberry
from strawberry import federation

@strawberry.type
class Entity:
    created_at: str

@federation.type(keys=["id"])
class Account(Entity):
    id: strawberry.ID
    first_name: str = strawberry.field(name="givenName")
    api_key: strawberry.Private[str]

@strawberry.type
class Queries:
    @strawberry.field
    async def account_by_id(self, account_id: strawberry.ID, with_deleted: bool = False) -> Account | None:
        return None

schema = strawberry.Schema(query=Queries)`,
    });
    expect(fields(result)).toEqual([
      'Account.createdAt: String!',
      'Account.givenName: String!',
      'Account.id: ID!',
      'Entity.createdAt: String!',
      'Query.accountById(accountId,withDeleted): Account',
    ]);
    // A base that is an object type lends its fields, but is not an interface the type implements.
    expect(result.exposes.find((e) => e.name === 'Account')?.signature).not.toHaveProperty(
      'implements',
    );
    expect(result.exposes.every((e) => e.dialect === 'strawberry')).toBe(true);
  });

  it('gives a Graphene mutation field the arguments of its class, across files', async () => {
    const result = await scan({
      'app/mutations.py': `import graphene

class CreateOrder(graphene.Mutation):
    class Arguments:
        sku = graphene.String(required=True)
        quantity = graphene.Int(default_value=1)

    order_id = graphene.ID()`,
      'app/schema.py': `import graphene
from app.mutations import CreateOrder

class RootMutation(graphene.ObjectType):
    create_order = CreateOrder.Field()

class Query(graphene.ObjectType):
    ping = graphene.String()

schema = graphene.Schema(query=Query, mutation=RootMutation)`,
    });
    expect(fields(result)).toEqual([
      'CreateOrder.orderId: ID',
      'Mutation.createOrder(sku,quantity): CreateOrder',
      'Query.ping: String',
    ]);
    const mutation = result.exposes.find((e) => e.name === 'Mutation');
    expect(mutation?.signature).toMatchObject({
      fields: [
        {
          args: [
            { name: 'sku', type: 'String!', required: true },
            { name: 'quantity', type: 'Int', required: false },
          ],
        },
      ],
    });
  });

  it('reads nothing from a file that imports neither library', async () => {
    const result = await scan({
      'app/models.py': `class User:
    name: str

def field(x): return x`,
    });
    expect(result.exposes).toEqual([]);
  });
});

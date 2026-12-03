import type { ExposedContract } from '../../../../contracts/contract.js';
import type { GqlArgument, GqlField } from '../../../../contracts/graphql.js';
import { GraphqlCollector } from '../../../../contracts/graphql-contracts.js';
import { isPyNode, nodesOfType, type PyNode } from '../../../../contracts/python-tree.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import { keyword, lastName } from '../../call-args.js';
import { collectImports, qualified } from '../../imports.js';
import type { PythonSession } from '../../session.js';
import { readGraphene, type GrapheneState } from './graphene.js';
import { readStrawberry } from './strawberry.js';
import { finish, type PyGqlType, type TypeRef } from './types.js';

const DIALECTS = ['strawberry', 'graphene'] as const;
type Dialect = (typeof DIALECTS)[number];

/**
 * `graphql`, Python: code-first schemas of Strawberry and Graphene (dialects `strawberry` and
 * `graphene`, chosen per file by the library it imports). They give the same `type` contracts a
 * `.graphql` schema gives (see the neutral pack), so the operations a client sends are linked to a
 * Python API. The class a `Schema(query=…, mutation=…, subscription=…)` names is the root type
 * `Query`, `Mutation` or `Subscription`, as the clients that query it write.
 */
export const pythonGraphql = defineExtractor<PythonSession>({
  name: 'graphql',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: [
    { framework: 'strawberry-graphql', range: '*', dialect: 'strawberry' },
    { framework: 'graphene', range: '*', dialect: 'graphene' },
  ],
  detect: () => true,
  async extract(input, { session, signal }) {
    const state = {
      strawberry: { types: [] as PyGqlType[], refs: new Map<GqlField | GqlArgument, TypeRef>() },
      graphene: {
        types: [],
        refs: new Map(),
        mutationArgs: new Map(),
        mutationFields: [],
      } as GrapheneState,
    };
    const roots = new Map<string, string>();
    for (const file of [...input.files].filter((f) => f.endsWith('.py')).sort()) {
      if (signal.aborted) break;
      const tree = await session.sources.get(file);
      if (tree === undefined) continue;
      const imports = collectImports(tree);
      const modules = new Set([...imports.values()].map((i) => i.module.split('.')[0]));
      if (modules.has('strawberry')) readStrawberry(tree, file, imports, state.strawberry);
      if (modules.has('graphene') || modules.has('graphene_django'))
        readGraphene(tree, file, imports, state.graphene);
      readRoots(tree, imports, roots);
    }
    for (const { field, mutation } of state.graphene.mutationFields)
      field.args = state.graphene.mutationArgs.get(mutation) ?? [];

    const exposes: ExposedContract[] = [];
    for (const dialect of DIALECTS) {
      const { types, refs } = state[dialect];
      for (const t of types) {
        const root = roots.get(t.className);
        if (root !== undefined) t.name = root;
      }
      const collector = new GraphqlCollector(dialect satisfies Dialect);
      for (const { type, file } of finish(types, refs))
        collector.addSchema({ types: [type], operations: [], fragments: [], roots: {} }, file);
      const known = new Set(exposes.map((e) => e.name));
      exposes.push(...collector.exposes().filter((e) => !known.has(e.name)));
    }
    exposes.sort((a, b) => a.name.localeCompare(b.name));
    return { exposes, consumes: [], problems: [] };
  },
});

/** `strawberry.Schema(query=Query)`, `graphene.Schema(query=RootQuery, mutation=Mutations)`. */
function readRoots(
  tree: PyNode,
  imports: ReturnType<typeof collectImports>,
  roots: Map<string, string>,
): void {
  for (const call of nodesOfType(tree, 'Call')) {
    const q = qualified(call['func'], imports);
    if (q === undefined || !/^(?:strawberry|graphene)\..*Schema$/.test(q)) continue;
    for (const [key, root] of [
      ['query', 'Query'],
      ['mutation', 'Mutation'],
      ['subscription', 'Subscription'],
    ] as const) {
      const value = keyword(call, key);
      const name = isPyNode(value) ? lastName(value) : undefined;
      if (name !== undefined) roots.set(name, root);
    }
  }
}

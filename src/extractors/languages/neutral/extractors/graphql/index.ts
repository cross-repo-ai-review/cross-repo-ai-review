import { GraphqlCollector } from '../../../../contracts/graphql-contracts.js';
import { parseGraphql } from '../../../../contracts/graphql.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import type { NeutralSession } from '../../session.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * `graphql`, `.graphql`, `.gql` and `.graphqls` files: the types of a schema as `type` contracts
 * (objects, interfaces, inputs, enums, unions and scalars, with `extend` merged in), and the
 * operations in them as uses of the root types with the field paths they select (fragments in the
 * same document expanded) and of the input types they take as variables. `gql` tags in code are read
 * by the language packs.
 */
export const graphqlFiles = defineExtractor<NeutralSession>({
  name: 'graphql',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'graphql-documents', range: '*', dialect: 'graphql-documents' }],
  detect: () => true,
  async extract(input, { session, signal }) {
    const graphql = new GraphqlCollector('graphql-documents');
    for (const file of input.files.filter((f) => /\.(?:graphql|gql|graphqls)$/i.test(f)).sort()) {
      if (signal.aborted) break;
      const text = await session.reader.text(file, MAX_FILE_BYTES);
      if (text === undefined) continue;
      const doc = parseGraphql(text);
      graphql.addSchema(doc, file);
      graphql.addOperations(doc, file);
    }
    return {
      exposes: graphql.exposes(),
      consumes: graphql.consumes(),
      problems: session.reader.problems.filter((p) => input.files.includes(p.path)),
    };
  },
});

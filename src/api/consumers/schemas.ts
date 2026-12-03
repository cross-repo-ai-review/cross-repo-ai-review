import { DEFAULT_TRANSITIVE_DEPTH, MAX_TRANSITIVE_DEPTH } from '../../brain/transitive.js';
import { CONFIDENCE_LEVELS, CONTRACT_KINDS } from '../../extractors/contracts/contract.js';
import { z } from '../../lib/zod.js';
import { coverageSchema, warningsSchema } from '../schemas/coverage.js';

export const consumersQuerySchema = z
  .object({
    specifier: z.string().min(1).max(1_000).optional().openapi({
      description:
        'Where the contract comes from, as written in an import: a federation module (`host/ui`) or an npm package with an optional subpath (`@acme/ui/icons`). Give this or `contractId`.',
      example: 'host/ui',
    }),
    name: z.string().min(1).max(500).optional().openapi({
      description:
        'The export used from `specifier`. Leave it out for the module or package itself.',
      example: 'Button',
    }),
    kind: z.enum(CONTRACT_KINDS).optional().openapi({
      description:
        'Preferred kind when one name has several, for example a component that is also a function.',
    }),
    contractId: z.string().min(1).max(2_000).optional().openapi({
      description: 'A stable contract id instead of `specifier` and `name`.',
      example: 'host:component:./ui#Button',
    }),
    limit: z.coerce.number().int().min(1).max(200).default(50).openapi({
      description: 'Consumer repo packages per page.',
    }),
    cursor: z.string().min(1).max(2_000).optional().openapi({
      description: 'The `nextCursor` of the previous page.',
    }),
    transitive: z.enum(['true', 'false']).optional().openapi({
      description:
        'Also list consumers of consumers: repos that use something a direct consumer exposes from a file where it uses this contract (a wrapper). Best effort: wrappers split across files inside one repo are not followed, so an empty list does not mean nothing is further away. Not paged.',
    }),
    maxDepth: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_TRANSITIVE_DEPTH)
      .optional()
      .openapi({
        description: `With \`transitive=true\`: how many links away to look. Direct consumers are 1. Defaults to ${DEFAULT_TRANSITIVE_DEPTH}.`,
      }),
  })
  .refine((q) => (q.specifier === undefined) !== (q.contractId === undefined), {
    message: 'give either specifier (with an optional name) or contractId',
    path: ['specifier'],
  })
  .refine((q) => q.maxDepth === undefined || q.transitive === 'true', {
    message: 'maxDepth goes with transitive=true',
    path: ['maxDepth'],
  })
  .refine((q) => q.contractId === undefined || (q.name === undefined && q.kind === undefined), {
    message: 'name and kind go with specifier, not with contractId',
    path: ['contractId'],
  });

const consumerSchema = z.object({
  repo: z.string().openapi({ example: 'cart' }),
  packagePath: z.string().openapi({ example: '.' }),
  version: z.number().int().min(1).openapi({
    description: "The consumer's brain version the links were built from.",
  }),
  inRange: z.boolean().optional().openapi({
    description:
      "npm only: whether the consumer's declared range includes the provider's current version.",
  }),
  usages: z.array(
    z.object({
      path: z.string().openapi({ example: 'src/Page.jsx' }),
      line: z.number().int().min(1).openapi({ example: 101 }),
      snippet: z.string().optional(),
      foundBy: z.array(z.string()).openapi({ example: ['react@1.0.0'] }),
      details: z
        .record(z.string(), z.unknown())
        .optional()
        .openapi({
          description: 'What each extractor recorded about the use, by extractor name.',
          example: { react: { props: ['onClick', 'variant'] } },
        }),
    }),
  ),
});

const locationSchema = z.object({
  path: z.string().openapi({ example: 'src/ui/index.js' }),
  line: z.number().int().min(1),
  column: z.number().int().min(1).optional(),
});

export const consumersResponseSchema = z
  .object({
    contract: z.object({
      contractId: z.string().openapi({ example: 'host:component:./ui#Button' }),
      kind: z.enum(CONTRACT_KINDS),
      name: z.string().openapi({ example: './ui#Button' }),
      location: locationSchema,
      exposedVia: z.string().optional().openapi({ example: 'module-federation:host' }),
      confidence: z.enum(CONFIDENCE_LEVELS),
      providerRepo: z.string().openapi({ example: 'host' }),
      providerVersion: z.number().int().min(1),
    }),
    consumers: z.array(consumerSchema),
    transitive: z
      .object({
        maxDepth: z.number().int().min(1),
        truncated: z.boolean().openapi({
          description:
            'A limit other than the depth stopped the walk (too many contracts or consumers), so there may be more.',
        }),
        consumers: z.array(
          consumerSchema.extend({
            depth: z.number().int().min(2).openapi({
              description: 'Links from the contract asked about; its own consumers are 1.',
            }),
            via: z.array(z.string()).openapi({
              description:
                'Contract ids from the one asked about to the one this consumer uses, both included.',
              example: ['host:component:./ui#Button', 'cart:component:./App#App'],
            }),
          }),
        ),
      })
      .optional()
      .openapi({ description: 'Only with `transitive=true`.' }),
    totalConsumers: z.number().int().min(0),
    nextCursor: z.string().nullable(),
    builtFromVersions: z.record(z.string(), z.number().int().min(1)),
    coverage: coverageSchema,
    warnings: warningsSchema,
  })
  .openapi('ConsumersResponse');

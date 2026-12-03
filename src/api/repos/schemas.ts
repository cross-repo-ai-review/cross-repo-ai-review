import { DEFAULT_TRANSITIVE_DEPTH, MAX_TRANSITIVE_DEPTH } from '../../brain/transitive.js';
import { CONTRACT_KINDS } from '../../extractors/contracts/contract.js';
import { z } from '../../lib/zod.js';
import { coverageSchema, warningsSchema } from '../schemas/coverage.js';

export const impactParamsSchema = z.object({
  repoId: z.string().min(1).max(500).openapi({ example: 'host' }),
});

const versionNumber = z.coerce.number().int().min(1);

export const impactQuerySchema = z
  .object({
    base: versionNumber.optional().openapi({
      description:
        'Provider brain version to compare from. Defaults to the version the reverse index was built from (committed state), else the one before `head`.',
    }),
    head: versionNumber.optional().openapi({
      description: 'Provider brain version to compare to. Defaults to the latest.',
    }),
    transitive: z.enum(['true', 'false']).optional().openapi({
      description:
        'Also look for consumers of consumers: repos that use something a hit consumer exposes from a file where it uses the changed contract (a wrapper). They are `at-risk` (or `breaks-tests`), never `breaks-now`, because the scan cannot tell whether the wrapper passes the change through, and they count in `counts` and `verdict`. Off by default. Best effort: wrappers split across files inside one repo are not followed.',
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
  .refine((q) => q.maxDepth === undefined || q.transitive === 'true', {
    message: 'maxDepth goes with transitive=true',
    path: ['maxDepth'],
  });

const severity = z.enum(['breaking', 'risky', 'safe']);
const verdict = z.enum(['breaks-now', 'breaks-on-upgrade', 'at-risk', 'breaks-tests']);
const side = z.object({
  location: z.object({
    path: z.string(),
    line: z.number().int(),
    column: z.number().int().optional(),
  }),
  signature: z.unknown().optional(),
  signatureHash: z.string(),
});
const versionRef = z.object({ version: z.number().int().min(1), commitSha: z.string() });

const impactedConsumer = z.object({
  repo: z.string().openapi({ example: 'cart' }),
  packagePath: z.string(),
  version: z.number().int().min(1),
  verdict,
  usages: z.array(
    z.object({
      path: z.string().openapi({ example: 'src/Page.jsx' }),
      line: z.number().int().min(1).openapi({ example: 119 }),
      snippet: z.string().optional(),
      verdict,
      scope: z.enum(['test', 'story', 'e2e']).optional().openapi({
        description:
          'Present when the use is in a test, a story or an end-to-end suite; its verdict is then `breaks-tests`. Absent for production code.',
      }),
      reasons: z.array(z.string()).openapi({ example: ['passes prop loading, which was removed'] }),
      verified: z
        .object({ by: z.enum(['tsc', 'mypy']), message: z.string() })
        .optional()
        .openapi({
          description:
            'Present when a compiler confirmed the break in a pull request review: the compiler and its message. Never set by the impact endpoint, which does not type-check.',
        }),
    }),
  ),
  inRange: z.boolean().optional().openapi({
    description:
      "False when the consumer's declared range excludes the provider's version, so a break reaches it on upgrade.",
  }),
});

const change = z.object({
  contractId: z.string().openapi({ example: 'host:component:./ui#Button' }),
  kind: z.enum(CONTRACT_KINDS),
  name: z.string(),
  change: z.enum(['removed', 'added', 'changed']),
  severity,
  before: side.optional(),
  after: side.optional(),
  changes: z.array(
    z.object({
      part: z.string().openapi({
        example: 'prop',
        description:
          'What changed: `prop`, `emit` (an event), `slot`, `slot-prop` (named `slot#prop`), `exposed`, `component`, `param`, `member`, `return-field`, `return-element-field` (a field of the items of a returned list, named `items[].title`), `export`, `federation`, `peer-dependency`, `engine`, `bin`, `package` or `signature` (a difference without a specific rule).',
      }),
      name: z.string().openapi({ example: 'loading' }),
      change: z.enum(['removed', 'added', 'changed', 'now-required', 'now-optional']),
      field: z.string().optional(),
      before: z.unknown().optional(),
      after: z.unknown().optional(),
      severity,
    }),
  ),
  consumers: z.array(impactedConsumer),
  transitive: z
    .array(
      impactedConsumer.extend({
        depth: z.number().int().min(2).openapi({
          description: 'Links from the changed contract; its own consumers are 1.',
        }),
        via: z.array(z.string()).openapi({
          description:
            'Contract ids from the changed contract to the one this consumer uses, both included.',
          example: ['host:component:./ui#Button', 'cart:component:./App#App'],
        }),
      }),
    )
    .optional()
    .openapi({ description: 'Only with `transitive=true`.' }),
});

const common = {
  repoId: z.string(),
  base: versionRef,
  head: versionRef,
  consumersBuiltAgainst: z.number().int().min(1).nullable().openapi({
    description: 'The provider version the reverse index linked consumers against.',
  }),
  coverage: coverageSchema,
  warnings: warningsSchema,
};

export const impactResponseSchema = z
  .discriminatedUnion('comparable', [
    z.object({
      ...common,
      comparable: z.literal(true),
      verdict: z.enum(['breaks-now', 'breaks-on-upgrade', 'at-risk', 'breaks-tests', 'safe']),
      counts: z.object({
        'breaks-now': z.number().int().min(0),
        'breaks-on-upgrade': z.number().int().min(0),
        'at-risk': z.number().int().min(0),
        'breaks-tests': z.number().int().min(0),
      }),
      changes: z.array(change),
      transitive: z
        .object({
          maxDepth: z.number().int().min(1),
          truncated: z.boolean().openapi({
            description:
              'A limit other than the depth stopped a walk (too many contracts or consumers), so there may be more.',
          }),
        })
        .optional()
        .openapi({ description: 'Only with `transitive=true`.' }),
    }),
    z.object({
      ...common,
      comparable: z.literal(false),
      mismatches: z.array(z.string()).openapi({
        description:
          'Extractor or parser versions that differ between the two scans; rescan the base, then compare.',
        example: ['react: 1.0.0 → 1.1.0'],
      }),
    }),
  ])
  .openapi('ImpactResponse');

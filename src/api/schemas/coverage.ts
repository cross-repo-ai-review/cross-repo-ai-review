import { WARNING_CODES } from '../../brain/coverage.js';
import { z } from '../../lib/zod.js';

export const coverageSchema = z.object({
  trackedRepos: z.array(z.string()).openapi({
    description: 'Every tracked repo with a stored brain version.',
    example: ['cart', 'host'],
  }),
  consumerRepos: z.array(z.string()).openapi({
    description:
      'Tracked repos the reverse index links to this provider. Empty means nothing tracked could be checked.',
    example: ['cart'],
  }),
  unresolvedRemotes: z
    .array(
      z.object({
        container: z.string().openapi({ example: 'account' }),
        declaredBy: z.array(z.string()).openapi({ example: ['host'] }),
      }),
    )
    .openapi({
      description:
        'Federation remotes that tracked repos load but no tracked repo provides: often repos that are not tracked yet.',
    }),
  scan: z
    .object({
      files: z.number().int().min(0).openapi({
        description:
          'Code files the tracked scans were given, over the tracked repos that recorded it.',
      }),
      notFullyRead: z.number().int().min(0).openapi({
        description:
          'Of those, the files with a recorded problem (a syntax error, unknown syntax) or that an extractor did not reach or lost (a file, time or output budget, a failed run).',
      }),
      partialRepos: z
        .array(
          z.object({
            repoId: z.string().openapi({ example: 'cart' }),
            files: z.number().int().min(0).optional(),
            notFullyRead: z.number().int().min(0),
            unsupported: z.array(z.string()).openapi({
              description: 'Detected but not scanned, e.g. `deployment-config`.',
              example: ['deployment-config'],
            }),
          }),
        )
        .openapi({ description: 'Tracked repos with unread files or unsupported parts.' }),
    })
    .optional()
    .openapi({
      description:
        'How much of the code the tracked scans read. A quiet answer from a half-read repo is not the same as one from a fully read repo; a `PARTIAL_SCAN` warning accompanies any repo listed here. Absent when no tracked scan recorded it and nothing is unsupported.',
    }),
  fileClasses: z
    .object({
      production: z.number().int().min(0),
      test: z.number().int().min(0),
      story: z.number().int().min(0),
      e2e: z.number().int().min(0),
    })
    .optional()
    .openapi({
      description:
        'Files of the tracked repos by class: production code, tests, stories and end-to-end suites. Tests, stories and suites are scanned and tagged, and a break there is `breaks-tests`. Summed over the tracked repos whose stored scan recorded it; absent when none did (scans made before this was recorded).',
    }),
});

export const warningsSchema = z
  .array(
    z.object({
      code: z.enum(WARNING_CODES),
      message: z.string(),
    }),
  )
  .openapi({
    description:
      'The answer may be incomplete. A warning is never a verdict: a `safe` result with a warning means nothing was found among the repos that are tracked.',
  });

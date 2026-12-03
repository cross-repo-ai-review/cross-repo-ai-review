import { CONTRACT_KINDS } from '../../extractors/contracts/contract.js';
import { CONFIDENCES, OUTCOMES, STAGES } from '../../review/finding-analytics.js';
import { REPO_ID_PATTERN } from '../../lib/repo-id.js';
import { z } from '../../lib/zod.js';

const NONE = 'none';
const UNRECORDED = 'unrecorded';

const day = z.iso.date().openapi({ example: '2026-11-01' });

export const analyticsQuerySchema = z
  .object({
    from: day
      .optional()
      .openapi({ description: 'The first day, inclusive, in UTC. Absent means since the start.' }),
    to: day
      .optional()
      .openapi({ description: 'The last day, inclusive, in UTC. Absent means up to now.' }),
    repo: z.string().regex(REPO_ID_PATTERN).optional().openapi({
      description: 'Only findings caught in the PRs of this repo.',
    }),
    kind: z
      .enum([...CONTRACT_KINDS, NONE])
      .optional()
      .openapi({
        description: 'The contract kind. `none` is a finding about no contract (a code problem).',
      }),
    confidence: z
      .enum([...CONFIDENCES, UNRECORDED])
      .optional()
      .openapi({
        description: '`unrecorded` is a finding stored before confidence was kept.',
      }),
    stage: z
      .enum([...STAGES, NONE])
      .optional()
      .openapi({
        description: 'The estimated stage. `none` is a finding about no contract.',
      }),
    outcome: z
      .enum([...OUTCOMES, UNRECORDED])
      .optional()
      .openapi({
        description: '`unrecorded` is a finding stored before outcomes were kept.',
      }),
  })
  .strict()
  .refine((q) => q.from === undefined || q.to === undefined || q.from <= q.to, {
    message: '`from` must not be after `to`',
    path: ['from'],
  });

const counts = z.record(z.string(), z.number().int().min(0)).openapi({
  description:
    'Counts by confidence: `proven`, `high`, `possible` and `unrecorded`. A key is absent when it is zero.',
});
const quality = z.object({
  posted: z.number().int().min(0),
  handled: z.number().int().min(0).openapi({ description: 'Overridden or dismissed.' }),
  rate: z.number().min(0).max(1).openapi({ description: '`handled` divided by `posted`.' }),
});

export const analyticsReportSchema = z
  .object({
    dataAsOf: z.iso.datetime().nullable().openapi({
      description:
        'When the nightly rollup last ran. The numbers are as of then. `null` when it has not run yet.',
    }),
    caught: z.number().int().min(0).openapi({
      description:
        'Findings caught in the range. A problem that stays through several pushes is counted once.',
    }),
    byConfidence: counts,
    byOutcome: z.record(z.string(), z.number().int().min(0)).openapi({
      description: 'Counts by outcome. A key is absent when it is zero.',
    }),
    byStage: z.array(
      z.object({
        stage: z
          .string()
          .openapi({ description: '`consumer-build`, `deploy`, `runtime` or `none`.' }),
        total: z.number().int().min(0),
        byConfidence: counts,
      }),
    ),
    trend: z
      .array(
        z.object({
          weekStart: z.iso.datetime().openapi({ description: 'Monday 00:00 UTC.' }),
          total: z.number().int().min(0),
          byConfidence: counts,
        }),
      )
      .openapi({ description: 'Per week, oldest first. A week with nothing is left out.' }),
    byRepo: z
      .array(
        z.object({
          repo: z.string(),
          caughtIn: z
            .number()
            .int()
            .min(0)
            .openapi({ description: 'Findings caught in this repo’s PRs.' }),
          causedAsProvider: z.number().int().min(0).openapi({
            description: 'Findings about contracts this repo provides.',
          }),
        }),
      )
      .openapi({ description: 'The most active first, at most 100 repos.' }),
    agentQuality: z.object({
      byRepo: z.array(quality.extend({ repo: z.string() })),
      byCategory: z.array(quality.extend({ category: z.string() })),
    }),
  })
  .openapi('AnalyticsReport');

import { z } from '../../lib/zod.js';

const component = z
  .object({
    id: z.enum([
      'api',
      'mongodb',
      'redis',
      'worker',
      'queue',
      'change-detection',
      'secrets-key',
      'admin-token',
      'github-app',
      'email',
      'providers',
      'settings',
    ]),
    name: z.string().openapi({ example: 'Worker' }),
    status: z.enum(['up', 'degraded', 'down', 'not-configured', 'off']).openapi({
      description:
        '`up` works, `degraded` is late or slow, `down` does not work, `not-configured` was never set up, `off` was switched off on purpose.',
    }),
    summary: z.string().openapi({ example: 'No worker is running' }),
    details: z
      .array(z.string())
      .openapi({ description: 'The facts behind the summary, in plain sentences.' }),
  })
  .openapi('SystemComponent');

export const systemStatusSchema = z
  .object({
    checkedAt: z.iso.datetime(),
    overall: z.enum(['ok', 'degraded', 'down']).openapi({
      description:
        '`down` when a part the hub needs to work is down (the API, MongoDB, Redis, a worker, the queue or change detection), `degraded` when something is late or cannot be read, else `ok`. A part that was never set up does not count.',
    }),
    components: z.array(component),
  })
  .openapi('SystemStatus');

export const pollReportSchema = z
  .object({
    checked: z
      .number()
      .int()
      .min(0)
      .openapi({ description: 'Tracked repos whose branch head was looked up.' }),
    upToDate: z.number().int().min(0),
    queued: z
      .number()
      .int()
      .min(0)
      .openapi({ description: 'Scans queued, or put back on the queue after it lost them.' }),
    inFlight: z.number().int().min(0),
    dead: z
      .number()
      .int()
      .min(0)
      .openapi({ description: 'Heads whose scan failed for good: not retried here.' }),
    corrected: z.number().int().min(0),
    failed: z
      .array(z.object({ repoId: z.string(), code: z.string() }))
      .openapi({ description: 'Repos that could not be checked, with the code of the reason.' }),
  })
  .openapi('PollReport');

export const pollBodySchema = z
  .object({
    reason: z.string().min(1).max(1_000).optional().openapi({
      description: 'Why, in your words; kept in the audit log.',
    }),
  })
  .strict()
  .openapi('RunPollRequest');

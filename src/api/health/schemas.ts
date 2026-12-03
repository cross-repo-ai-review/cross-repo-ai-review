import { z } from '../../lib/zod.js';

export const healthResponseSchema = z.object({ status: z.literal('ok') }).openapi('HealthResponse');

export const readinessResponseSchema = z
  .object({
    status: z.enum(['ready', 'not_ready']),
    checks: z.array(
      z.object({
        name: z.string().openapi({ example: 'mongodb' }),
        status: z.enum(['up', 'down']),
      }),
    ),
  })
  .openapi('ReadinessResponse');

import { z } from '../../lib/zod.js';

export const errorResponseSchema = z
  .object({
    error: z.object({
      code: z.string().openapi({ example: 'NOT_FOUND' }),
      message: z.string().openapi({ example: 'Resource not found' }),
      requestId: z.string().openapi({ example: '1f0c3b8e-6a3e-4e55-9d4c-2b7a4f1d9e21' }),
    }),
  })
  .openapi('ErrorResponse');

export type ErrorResponse = z.infer<typeof errorResponseSchema>;

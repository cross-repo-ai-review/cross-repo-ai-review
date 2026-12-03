import { z } from 'zod';
import { publicProcedure, router } from '../trpc';

export const userRouter = router({
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .output(z.object({ id: z.string(), name: z.string().nullish() }))
    .query(({ input }) => ({ id: input.id, name: null })),
  create: publicProcedure
    .input(z.object({ name: z.string().min(1), age: z.number().optional(), role: z.enum(['a', 'b']).default('a') }))
    .mutation(() => ({ ok: true })),
  onChange: publicProcedure.subscription(() => {}),
});

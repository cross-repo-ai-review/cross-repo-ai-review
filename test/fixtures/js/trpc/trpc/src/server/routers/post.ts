import { z } from 'zod';
import { publicProcedure, router } from '../trpc';

export const postRouter = router({
  byId: publicProcedure.input(z.string()).query(() => null),
  comments: router({
    list: publicProcedure.input(z.object({ postId: z.number() })).query(() => []),
  }),
});

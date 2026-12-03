import { publicProcedure, router } from './trpc';
import { postRouter } from './routers/post';
import { userRouter } from './routers/user';

export const appRouter = router({
  user: userRouter,
  post: postRouter,
  health: publicProcedure.query(() => 'ok'),
});
export type AppRouter = typeof appRouter;

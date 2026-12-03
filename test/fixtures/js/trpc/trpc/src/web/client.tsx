import { createTRPCProxyClient, httpBatchLink } from '@trpc/client';
import { createTRPCReact } from '@trpc/react-query';
import type { AppRouter } from '../server/root';

export const trpc = createTRPCReact<AppRouter>();
const client = createTRPCProxyClient<AppRouter>({ links: [httpBatchLink({ url: '/trpc' })] });

export function Page({ id }: { id: string }) {
  const user = trpc.user.get.useQuery({ id });
  const create = trpc.user.create.useMutation();
  const utils = trpc.useUtils();
  utils.user.get.invalidate();
  client.post.comments.list.query({ postId: 1 });
  client.health.query();
  other.user.get.useQuery({ id: 1 });
  return null;
}

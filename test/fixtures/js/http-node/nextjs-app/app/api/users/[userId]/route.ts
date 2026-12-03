export const dynamic = 'force-dynamic';

export const GET = async (_req: Request, { params }: { params: { userId: string } }) =>
  Response.json({ id: params.userId });

async function remove() {
  return new Response(null, { status: 204 });
}
export { remove as DELETE };

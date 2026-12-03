export const POST = async ({ request }) => new Response(await request.text());
export const ALL = () => new Response('method not allowed', { status: 405 });

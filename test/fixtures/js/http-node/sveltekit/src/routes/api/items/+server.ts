import { json } from '@sveltejs/kit';
export const GET = () => json([]);
export const POST = async ({ request }) => json(await request.json(), { status: 201 });

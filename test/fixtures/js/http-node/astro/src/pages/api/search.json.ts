import type { APIRoute } from 'astro';
export const GET: APIRoute = ({ url }) => new Response(JSON.stringify({ q: url.searchParams.get('q') }));

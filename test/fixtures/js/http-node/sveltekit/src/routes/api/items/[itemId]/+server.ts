import { json } from '@sveltejs/kit';
export async function GET({ params }) {
  return json({ id: params.itemId });
}
export async function DELETE() {
  return new Response(null, { status: 204 });
}

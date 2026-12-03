export async function send({ owner, lines }: { owner: string; lines: unknown[] }) {
  return fetch('/api/products/bulk', { method: 'POST', body: JSON.stringify({ owner, lines }) });
}

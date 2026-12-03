import { loadSummary } from './summary';

export async function show() {
  const s = await loadSummary('1').catch(() => null);
  const { price, tags } = s ?? {};
  return [s?.id, price.amount, tags.map((t: { name: string }) => t.name)];
}

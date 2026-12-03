export default function handler(req: { method: string }, res: { status(n: number): { json(v: unknown): void } }) {
  if (req.method === 'GET') return res.status(200).json({});
  if (req.method === 'DELETE') return res.status(204).json({});
  return res.status(405).json({});
}

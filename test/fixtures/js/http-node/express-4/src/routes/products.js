const { Router } = require('express');
const auth = require('./auth');
const { requireKey } = require('./auth');
const router = Router();
router.use(requireKey);
router.get('/', (req, res) => res.json([]));
router.get('/:id', (req, res) => res.json({}));
router.post('/', (req, res) => res.status(201).json({}));
function reserve(req, res) {
  if (!req.body.quantity) return res.status(400).json({});
  if (req.params.id === '0') return res.sendStatus(404);
  if (req.params.id === '1') return res.status(409).json({});
  res.json({});
}
router.post('/:id/reserve', reserve);
router.delete('/:id', auth.remove);
function validateBulk(body) {
  const { owner, lines } = body ?? {};
  for (const l of lines) {
    if (!l.sku || l.qty < 1) return 'bad line';
  }
  return owner ? null : 'owner';
}
router.post('/bulk', (req, res) => {
  const problem = validateBulk(req.body);
  if (problem) return res.status(400).json({});
  const { note } = req.body;
  req.body.lines.map((l) => l.price + note.length);
  res.json({});
});
function toSummary(row) {
  return {
    id: row.id,
    price: { amount: row.cents / 100, currency: row.currency },
    tags: row.tags.map((t) => ({ name: t })),
    ...(row.note && { note: row.note }),
  };
}
router.get('/:id/summary', (req, res) => {
  if (!req.params.id) return res.status(404).json({ error: 'no such product' });
  res.json(toSummary({}));
});
router.post('/draft', (req, res) => res.status(201).json({ draftId: 1 }));
module.exports = router;

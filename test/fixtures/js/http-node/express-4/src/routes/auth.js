function requireKey(req, res, next) {
  if (req.get('X-Api-Key') !== process.env.API_KEY) return res.sendStatus(401);
  const { 'x-tenant': tenant } = req.headers;
  next();
}
function remove(req, res) {
  if (!req.headers.authorization) return res.status(403).json({});
  res.sendStatus(204);
}
module.exports = { requireKey, remove };

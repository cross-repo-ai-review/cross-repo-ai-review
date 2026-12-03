const express = require('express');
const products = require('./routes/products');
const { adminRouter } = require('./routes/admin');

const app = express();
app.get('/health', (req, res) => res.send('ok'));
app.get('title'); // reads a setting, not a route
app.use('/api/products', products);
app.use('/admin', adminRouter);
app.route('/api/orders/:orderId(\\d+)')
  .get((req, res) => res.json({}))
  .delete((req, res) => res.sendStatus(204));
module.exports = app;

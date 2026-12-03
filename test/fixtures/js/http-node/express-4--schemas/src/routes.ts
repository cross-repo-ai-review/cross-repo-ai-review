import express, { type Request } from 'express';
import { createOrder, customer, patchOrder, type Shipment } from './schemas';
import { validate } from './validate';

const app = express();

app.post('/orders', (req, res) => {
  const body = createOrder.parse(req.body);
  res.status(201).json(body);
});

app.patch('/orders/:id', validate(patchOrder), (req, res) => {
  res.json({ id: req.params.id });
});

app.put('/customers/:id', (req, res) => {
  const { error, value } = customer.validate(req.body);
  if (error) return res.status(400).json({});
  res.json(value);
});

app.post('/shipments', (req: Request<{}, {}, Shipment>, res) => {
  res.status(202).json({});
});

app.get('/orders/:id', validate(createOrder), (req, res) => {
  res.json({});
});

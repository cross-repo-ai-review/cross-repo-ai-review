import Joi from 'joi';
import { z } from 'zod';

export const createOrder = z.object({
  customerId: z.string(),
  note: z.string().optional(),
  address: z.object({
    street: z.string(),
    city: z.string().optional(),
  }),
  lines: z.array(
    z.object({
      sku: z.string(),
      qty: z.number().default(1),
    }),
  ),
});

export const patchOrder = createOrder.partial().omit({ customerId: true });

export const customer = Joi.object({
  name: Joi.string().required(),
  age: Joi.number(),
  tags: Joi.array().items(Joi.string()),
  address: Joi.object({ zip: Joi.string().required(), country: Joi.string() }),
});

export interface Shipment {
  id: string;
  note?: string;
  parcel: { weight: number; fragile?: boolean };
}

import { describe, expect, it } from 'vitest';
import { isDistinctive, namesIn } from '../../src/lib/name-tokens.js';

describe('the names a line uses', () => {
  it('reads identifiers of four or more characters, case-sensitively, once each', () => {
    expect(namesIn('const unitPriceCents = basket.unitPriceCents + fee;').sort()).toEqual([
      'basket',
      'unitPriceCents',
    ]);
    // An SQL keyword is not a name, in any case.
    expect(namesIn('ORDER BY created')).toEqual(['created']);
    expect(namesIn('let ab = cd;')).toEqual([]);
    expect(namesIn('OrderTotal orderTotal')).toEqual(['OrderTotal', 'orderTotal']);
  });

  it('reads keys, paths and topics written in strings, and the segments of a path', () => {
    expect(namesIn(`fetch('/api/orders/{id}/lines')`).sort()).toEqual([
      '/api/orders/{id}/lines',
      'fetch',
      'lines',
      'orders',
    ]);
    expect(namesIn(`producer.send({ topic: "orders.created" })`)).toContain('orders.created');
    expect(namesIn(`headers['x-internal-key']`)).toContain('x-internal-key');
    // A sentence in a string is not a name.
    expect(namesIn(`throw new Error('could not find the order')`)).not.toContain(
      'could not find the order',
    );
  });

  it('leaves out keywords, common words and numbers', () => {
    for (const word of ['return', 'async', 'status', 'Items', 'response', 'default', '12345'])
      expect(isDistinctive(word)).toBe(false);
    for (const word of ['customerId', 'priceCents', 'x-tenant-id', '/v2/carts'])
      expect(isDistinctive(word)).toBe(true);
  });
});

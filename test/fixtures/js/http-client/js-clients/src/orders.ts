import { send } from './send';

const base = [{ sku: 'a', qty: 1 }];
export const placeBulk = (owner: string) =>
  send({ owner, lines: base.map(({ qty, ...line }) => ({ ...line, price: qty * 2 })) });

import knex from 'knex';

const db = knex({ client: 'pg' });

export const activeUsers = () =>
  db('users').where({ active: true }).select('id', 'email').orderBy('created_at');

export const addUser = (email: string) => db('users').insert({ email, name: 'x' });

export const rename = (id: number) => db('users').where('id', id).update({ name: 'y' });

export const remove = (id: number) => db.table('users').where({ id }).del();

export const openOrders = () =>
  db('orders as o')
    .join('users as u', 'u.id', 'o.user_id')
    .select('o.total', 'u.email')
    .where('o.status', 'open');

export const audit = () =>
  db.transaction(async (trx) => {
    await trx('audit').insert({ action: 'x' });
  });

declare const other: (t: string) => { where(o: object): unknown };
export const notKnex = () => other('users').where({ nope: 1 });

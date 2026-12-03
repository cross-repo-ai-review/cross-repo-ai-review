import { Pool } from 'pg';
import { sql } from './sql';

const pool = new Pool();

export const getUser = (id: string) =>
  pool.query('SELECT id, email FROM users WHERE id = $1', [id]);

export const listOrders = (userId: string) =>
  pool.query(
    `SELECT o.id, o.total, u.email
       FROM orders o JOIN users u ON u.id = o.user_id
      WHERE o.user_id = $1`,
    [userId],
  );

export const addInvoice = (userId: string, cents: number) =>
  pool.query('INSERT INTO billing.invoices (user_id, amount_cents) VALUES ($1, $2)', [userId, cents]);

export const touch = (id: string, name: string) =>
  pool.query(`UPDATE users SET name = '${name}' WHERE id = ${id}`);

export const dynamicTable = (table: string) => pool.query(`SELECT id FROM ${table}`);
export const tagged = (id: string) => sql`DELETE FROM sessions WHERE user_id = ${id}`;

export const notSql = ['Select an option from the list', 'update the docs', 'select all'];

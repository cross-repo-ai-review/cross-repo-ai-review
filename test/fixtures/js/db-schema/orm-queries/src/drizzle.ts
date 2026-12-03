import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

export const accounts = pgTable('accounts', {
  id: serial('id').primaryKey(),
  email: text('email_address').notNull(),
  createdAt: timestamp('created_at'),
});

export const invoices = pgTable('invoices', {
  id: serial('id').primaryKey(),
  accountId: serial('account_id'),
  total: text('total'),
});

const db = drizzle({} as never);

export const list = () =>
  db.select().from(accounts).where(eq(accounts.email, 'x')).orderBy(accounts.createdAt);

export const add = () => db.insert(accounts).values({ email: 'x' });

export const edit = () => db.update(accounts).set({ email: 'y' }).where(eq(accounts.id, 1));

export const gone = () => db.delete(accounts).where(eq(accounts.id, 1));

export const joined = () =>
  db
    .select({ email: accounts.email, total: invoices.total })
    .from(accounts)
    .leftJoin(invoices, eq(invoices.accountId, accounts.id));

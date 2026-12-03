import { pgTable, serial, text, varchar, integer, timestamp } from 'drizzle-orm/pg-core';

export const teams = pgTable('teams', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 120 }).notNull().unique(),
});

export const members = pgTable('members', {
  id: serial('id').primaryKey(),
  teamId: integer('team_id').notNull().references(() => teams.id),
  email: text('email'),
  joinedAt: timestamp('joined_at').defaultNow().notNull(),
  nickname: text(),
});

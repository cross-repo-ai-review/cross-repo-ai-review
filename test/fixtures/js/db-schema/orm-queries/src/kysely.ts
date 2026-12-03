import type { Kysely } from 'kysely';

declare const kdb: Kysely<any>;

export const people = () =>
  kdb.selectFrom('person').select(['id', 'first_name']).where('last_name', '=', 'x').execute();

export const add = () =>
  kdb.insertInto('person').values({ first_name: 'a', last_name: 'b' }).execute();

export const edit = () =>
  kdb.updateTable('person').set({ first_name: 'c' }).where('id', '=', 1).execute();

export const gone = () => kdb.deleteFrom('person').where('id', '=', 1).execute();

export const pets = () =>
  kdb
    .selectFrom('pet as p')
    .innerJoin('person', 'person.id', 'p.owner_id')
    .select(['p.name', 'person.first_name'])
    .execute();

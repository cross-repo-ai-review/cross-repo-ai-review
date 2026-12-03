import { Generated, Kysely } from 'kysely';

interface PersonTable {
  id: Generated<number>;
  first_name: string;
  last_name: string | null;
}
interface Database {
  person: PersonTable;
  pet: { id: Generated<number>; name: string; owner_id: number };
}
export const db = new Kysely<Database>({} as never);

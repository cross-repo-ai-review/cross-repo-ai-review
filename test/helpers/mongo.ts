import type { Db } from 'mongodb';

/**
 * Removes every document from every collection of `db` and keeps the collections and their
 * indexes. A test file that needs a clean database for each test calls this in `beforeEach`
 * against one database of its own, instead of opening a new database per test: building the
 * indexes of a new database costs about 0.6 s on an idle machine and 2 s while many test files
 * run at once, and a file with 50 tests paid that 50 times.
 *
 * It empties whatever exists, so there is no list of collections to keep up to date. A test
 * that drops the database is still fine: the store's `open()` builds the indexes again.
 */
export async function emptyDatabase(db: Db): Promise<void> {
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  await Promise.all(collections.map((c) => db.collection(c.name).deleteMany({})));
}

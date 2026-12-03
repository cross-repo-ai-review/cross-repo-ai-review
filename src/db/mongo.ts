import { MongoClient } from 'mongodb';

/** The driver connects on first use, so the hub can start while MongoDB is still coming up. */
export function createMongoClient(uri: string): MongoClient {
  return new MongoClient(uri, {
    appName: 'cross-repo-ai-review',
    serverSelectionTimeoutMS: 5_000,
    // js-bson looks array fields up in this map by name. The default map inherits from Object,
    // so an array stored under `constructor` (a class signature's parameters) came back as raw
    // bytes. A map without a prototype has no inherited names.
    fieldsAsRaw: Object.create(null) as Record<string, boolean>,
  });
}

export async function pingMongo(client: MongoClient): Promise<void> {
  await client.db('admin').command({ ping: 1 });
}

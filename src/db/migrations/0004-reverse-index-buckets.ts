import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

const INDEX_STATE_ID = 'reverse_index';

/**
 * `reverse_index` documents were one per contract; they are now one per contract and consumer
 * repo (`consumerRepo`). The index is derived from the brain versions, so the old documents are
 * dropped rather than converted, and the index is marked as built from nothing with an update
 * pending: the next updater run rebuilds it. Running it again finds nothing to change.
 */
export const reverseIndexBuckets: Migration = {
  id: '0004-reverse-index-buckets',
  async up(db: Db) {
    const index = db.collection(COLLECTIONS.reverseIndex);
    const dropped = await index.deleteMany({ consumerRepo: { $exists: false } });
    if (dropped.deletedCount > 0)
      await db
        .collection<{ _id: string }>(COLLECTIONS.indexState)
        .updateOne(
          { _id: INDEX_STATE_ID },
          { $set: { builtFromVersions: {}, reports: {} }, $inc: { requested: 1 } },
        );

    const indexes = await index.indexes();
    if (indexes.some((i) => i.name === 'contractId_1')) await index.dropIndex('contractId_1');
    await index.createIndex({ contractId: 1, consumerRepo: 1 }, { unique: true }, {});
  },
};

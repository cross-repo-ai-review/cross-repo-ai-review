import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';

// Runs as a child process of test/brain/lock.test.ts: takes a repo's brain lock, leaves an
// unfinished version behind, announces it, and then works forever until it is killed.
const [uri, dbName, repoId, ttlMs] = process.argv.slice(2);
if (uri === undefined || dbName === undefined || repoId === undefined || ttlMs === undefined)
  throw new Error('usage: hold-lock <uri> <db> <repo> <ttlMs>');

const store = await BrainStore.open(createMongoClient(uri).db(dbName));
await store.updateBrain(
  repoId,
  { targetSha: 'doomed', workerId: 'doomed-worker', ttlMs: Number(ttlMs), heartbeatMs: 100 },
  async (writer) => {
    await writer.saveVersion(
      {
        repoId,
        commitSha: 'doomed',
        stack: { packages: [], unsupported: [] },
        result: {
          exposes: [],
          consumes: [],
          problems: [],
          extractorVersions: {},
          parserVersions: {},
        },
      },
      { makeCurrent: false },
    );
    console.log('LOCKED');
    await new Promise<never>(() => undefined);
  },
);

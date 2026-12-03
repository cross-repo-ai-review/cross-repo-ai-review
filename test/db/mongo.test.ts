import type { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMongoClient, pingMongo } from '../../src/db/mongo.js';

// A real single-node replica set, as CLAUDE.md requires for database tests.
// The first run downloads a mongod binary, hence the long hook timeout.
describe('mongo client against a replica set', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  it('answers a ping', async () => {
    await expect(pingMongo(client)).resolves.toBeUndefined();
  });

  it('supports transactions', async () => {
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        await client.db('test').collection('m0').insertOne({ ok: true }, { session });
      });
    } finally {
      await session.endSession();
    }
    expect(await client.db('test').collection('m0').countDocuments()).toBe(1);
  });

  it('reads back arrays stored under names that Object also has', async () => {
    const stored = {
      constructor: [{ name: 'a', type: 'T' }],
      toString: [{ n: 1 }],
      members: [{ name: 'valueOf' }],
    };
    const collection = client.db('test').collection('inherited-names');
    await collection.insertOne({ _id: 'x', ...stored } as never);
    const read = await collection.findOne({ _id: 'x' } as never);
    expect(JSON.parse(JSON.stringify(read))).toEqual({ _id: 'x', ...stored });
  });

  it('rejects when the server is unreachable', async () => {
    const unreachable = createMongoClient(
      'mongodb://127.0.0.1:1/?directConnection=true&serverSelectionTimeoutMS=200',
    );
    try {
      await expect(pingMongo(unreachable)).rejects.toThrow();
    } finally {
      await unreachable.close();
    }
  });
});

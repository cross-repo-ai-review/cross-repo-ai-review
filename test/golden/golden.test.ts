import type { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMongoClient } from '../../src/db/mongo.js';
import { removeTrees } from '../helpers/fixture-dir.js';
import { CASES } from './cases.js';
import { MIN_CATCH_RATE, MAX_FALSE_BLOCK_RATE, MIN_PRS } from './thresholds.js';
import { rates, report, runGolden, type Scored } from './engine.js';

const scored = (o: Partial<Scored>): Scored =>
  ({
    kind: 'safe',
    wantVerdict: 'safe',
    caught: false,
    falseBlock: false,
    falseAlarm: false,
    ...o,
  }) as Scored;

describe('the rates', () => {
  it('count catches over breaks, false blocks over PRs that should not be blocked, false alarms over safe PRs', () => {
    const r = rates([
      scored({ kind: 'breaks', wantVerdict: 'breaks-now', caught: true }),
      scored({ kind: 'breaks', wantVerdict: 'breaks-now' }),
      scored({ kind: 'breaks', wantVerdict: 'breaks-on-upgrade', caught: true, falseBlock: true }),
      scored({ kind: 'safe', falseAlarm: true }),
      scored({ kind: 'safe' }),
    ]);
    expect(r).toMatchObject({
      breaks: 3,
      caught: 2,
      unblocked: 3,
      falseBlocks: 1,
      safe: 2,
      falseAlarms: 1,
    });
    expect(r.catchRate).toBeCloseTo(2 / 3);
    expect(r.falseBlockRate).toBeCloseTo(1 / 3);
    expect(r.falseAlarmRate).toBeCloseTo(1 / 2);
  });
});

describe('the golden set', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let results: Map<string, Scored[]>;
  const gaps = new Map(
    CASES.flatMap((c) => (c.knownGap === undefined ? [] : [[c.id, c.knownGap] as const])),
  );

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
    results = await runGolden(client.db('golden'), CASES);
    // The report is the CI job's output: the rates, and every PR with what the review said.
    console.info(report(results, new Map(CASES.map((c) => [c.id, c.title])), gaps));
  }, 600_000);
  afterAll(async () => {
    await removeTrees();
    await client.close();
    await replSet.stop();
  });

  it('has at least as many PRs as the plan asks for, with breaks and safe changes among them', () => {
    const r = rates([...results.values()].flat());
    expect([...results.values()].flat().length).toBeGreaterThanOrEqual(MIN_PRS);
    expect(r.breaks).toBeGreaterThan(0);
    expect(r.safe).toBeGreaterThan(0);
  });

  it.each(CASES.filter((c) => c.knownGap === undefined).map((c) => [c.id, c.title] as const))(
    'reviews %s as expected: %s',
    (id) => {
      for (const s of results.get(id) ?? [])
        expect(s.problems, `${s.repo}#${String(s.pr)}`).toEqual([]);
    },
  );

  it.each(
    CASES.filter((c) => c.knownGap !== undefined).map((c) => [c.id, c.knownGap ?? ''] as const),
  )('still gets %s wrong, as noted (%s); when it passes, remove the note', (id) => {
    expect((results.get(id) ?? []).some((s) => !s.matches)).toBe(true);
  });

  it('catches the breaks and does not block what breaks nobody', () => {
    const r = rates([...results.values()].flat());
    expect(r.catchRate).toBeGreaterThanOrEqual(MIN_CATCH_RATE);
    expect(r.falseBlockRate).toBeLessThanOrEqual(MAX_FALSE_BLOCK_RATE);
    // Exact counts: every miss or wrong block is a known gap, and nothing else raised an alarm.
    expect(r.caught).toBe(r.breaks);
    expect(r.falseBlocks).toBe(gaps.size);
    expect(r.falseAlarms).toBe(0);
  });
});

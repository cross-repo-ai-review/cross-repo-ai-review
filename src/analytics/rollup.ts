import type { Db } from 'mongodb';
import { COLLECTIONS } from '../db/collections.js';
import { kindOfContractId } from '../review/finding-analytics.js';

// The nightly rollup of findings into `analytics_daily` (architecture: Analytics, Data and
// retention). Each night it recomputes only the days that have a finding created or changed since
// the last run, so the report stays fast as history grows. Recomputing a day gives the same rows
// every time, so a run that is repeated or half done does no harm.

const STATE_ID = 'state';
/** What a row says for a finding stored before that field existed, or about no contract. */
export const UNRECORDED = 'unrecorded';
export const NONE = 'none';

export interface DailyRow {
  /** UTC midnight of the day the finding was caught. */
  date: Date;
  /** The repo the PR is in, where it was caught. */
  repo: string;
  /** The repo that provides the contract the finding is about. */
  providerRepo: string;
  category: string;
  /** The contract kind, or `none` for a finding about no contract. */
  kind: string;
  confidence: string;
  stage: string;
  outcome: string;
  count: number;
  updatedAt: Date;
}

export interface RollupReport {
  /** The days that were recomputed. */
  days: number;
  rows: number;
  rolledUpTo: Date;
}

const DAY_MS = 86_400_000;

/**
 * Recomputes the days that changed since the last run. `now` is when this run began: changes that
 * land while it runs are newer than it, so the next run sees them.
 */
export async function rollUp(db: Db, now = new Date()): Promise<RollupReport> {
  const findings = db.collection(COLLECTIONS.findings);
  const daily = db.collection<DailyRow & { _id?: unknown }>(COLLECTIONS.analyticsDaily);
  const state = await db
    .collection<{ _id: string; rolledUpTo: Date }>(COLLECTIONS.analyticsDaily)
    .findOne({ _id: STATE_ID });
  const since = state?.rolledUpTo ?? new Date(0);

  const changed = await findings
    .aggregate<{ _id: Date }>([
      { $match: { $or: [{ createdAt: { $gte: since } }, { outcomeAt: { $gte: since } }] } },
      { $group: { _id: { $dateTrunc: { date: '$createdAt', unit: 'day' } } } },
      { $sort: { _id: 1 } },
    ])
    .toArray();

  let rows = 0;
  for (const { _id: day } of changed) {
    const fresh = await rowsOfDay(db, day, now);
    // The day's old rows go and the new ones come in together, so a reader never sees half a day.
    const session = db.client.startSession();
    try {
      await session.withTransaction(async () => {
        await daily.deleteMany({ date: day }, { session });
        if (fresh.length > 0) await daily.insertMany(fresh, { session });
      });
    } finally {
      await session.endSession();
    }
    rows += fresh.length;
  }

  await db
    .collection<{ _id: string; rolledUpTo: Date }>(COLLECTIONS.analyticsDaily)
    .updateOne({ _id: STATE_ID }, { $set: { rolledUpTo: now } }, { upsert: true });
  return { days: changed.length, rows, rolledUpTo: now };
}

/**
 * The rows of one UTC day: what was caught that day, counted by what it is classified on. A record
 * that a newer push of the PR carries on (`superseded`) is left out, so a problem counts once, on
 * the newest record that has it.
 */
async function rowsOfDay(db: Db, day: Date, now: Date): Promise<DailyRow[]> {
  const grouped = await db
    .collection(COLLECTIONS.findings)
    .aggregate<{
      _id: {
        repo: string;
        providerRepo: string;
        category: string;
        contractId: string;
        confidence: string;
        stage: string;
        outcome: string;
      };
      count: number;
    }>([
      {
        $match: {
          createdAt: { $gte: day, $lt: new Date(day.getTime() + DAY_MS) },
          outcome: { $ne: 'superseded' },
        },
      },
      {
        $group: {
          _id: {
            repo: '$repo',
            providerRepo: '$provider.repo',
            category: '$category',
            contractId: { $ifNull: ['$contractId', ''] },
            confidence: { $ifNull: ['$confidence', UNRECORDED] },
            stage: { $ifNull: ['$estimatedStage', NONE] },
            outcome: { $ifNull: ['$outcome', UNRECORDED] },
          },
          count: { $sum: 1 },
        },
      },
    ])
    .toArray();

  // The kind comes from the contract id, which a query cannot read, so contracts of one kind are
  // merged here.
  const merged = new Map<string, DailyRow>();
  for (const { _id: id, count } of grouped) {
    const kind = (id.contractId === '' ? undefined : kindOfContractId(id.contractId)) ?? NONE;
    const row: DailyRow = {
      date: day,
      repo: id.repo,
      providerRepo: id.providerRepo,
      category: id.category,
      kind,
      confidence: id.confidence,
      stage: id.stage,
      outcome: id.outcome,
      count,
      updatedAt: now,
    };
    const key = [
      row.repo,
      row.providerRepo,
      row.category,
      kind,
      row.confidence,
      row.stage,
      row.outcome,
    ].join('\u0000');
    const have = merged.get(key);
    if (have === undefined) merged.set(key, row);
    else have.count += count;
  }
  return [...merged.values()];
}

/** When the rollup last ran, or `undefined` if it never has. The report says its data is as of this. */
export async function rolledUpTo(db: Db): Promise<Date | undefined> {
  const state = await db
    .collection<{ _id: string; rolledUpTo: Date }>(COLLECTIONS.analyticsDaily)
    .findOne({ _id: STATE_ID });
  return state?.rolledUpTo;
}

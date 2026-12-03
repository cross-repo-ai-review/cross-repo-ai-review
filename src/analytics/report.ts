import type { Db, Filter, Document } from 'mongodb';
import { COLLECTIONS } from '../db/collections.js';
import { rolledUpTo } from './rollup.js';

// What the report panels read (architecture: Analytics, Report panels), from `analytics_daily`
// only, so it stays fast however many findings there are.

export interface AnalyticsFilters {
  /** First day, inclusive, at UTC midnight. */
  from?: Date;
  /** Last day, inclusive, at UTC midnight. */
  to?: Date;
  repo?: string;
  kind?: string;
  confidence?: string;
  stage?: string;
  outcome?: string;
  /** Repos that are deleted: a deleted repo leaves every answer. */
  excludeRepos?: readonly string[];
}

export type ByConfidence = Record<string, number>;

export interface AnalyticsReport {
  /** When the rollup last ran: the numbers are as of then. `null` when it never has. */
  dataAsOf: Date | null;
  /** Findings caught in the range, each problem counted once. */
  caught: number;
  byConfidence: ByConfidence;
  byOutcome: Record<string, number>;
  byStage: { stage: string; total: number; byConfidence: ByConfidence }[];
  /** Per week, Monday to Sunday in UTC, oldest first. */
  trend: { weekStart: Date; total: number; byConfidence: ByConfidence }[];
  byRepo: { repo: string; caughtIn: number; causedAsProvider: number }[];
  /** Overridden or dismissed, divided by posted (architecture: Agent quality). */
  agentQuality: {
    byRepo: { repo: string; posted: number; handled: number; rate: number }[];
    byCategory: { category: string; posted: number; handled: number; rate: number }[];
  };
}

/** The most repos a panel lists, biggest first. */
const MAX_ROWS = 100;
const HANDLED = ['overridden', 'dismissed'];

function matchOf(filters: AnalyticsFilters): Filter<Document> {
  const and: Filter<Document>[] = [{ date: { $exists: true } }];
  if (filters.from !== undefined) and.push({ date: { $gte: filters.from } });
  if (filters.to !== undefined) and.push({ date: { $lte: filters.to } });
  for (const field of ['repo', 'kind', 'confidence', 'stage', 'outcome'] as const)
    if (filters[field] !== undefined) and.push({ [field]: filters[field] });
  if (filters.excludeRepos !== undefined && filters.excludeRepos.length > 0)
    and.push({
      repo: { $nin: [...filters.excludeRepos] },
      providerRepo: { $nin: [...filters.excludeRepos] },
    });
  return { $and: and };
}

const sum = { $sum: '$count' };
const rate = (handled: number, posted: number) => (posted === 0 ? 0 : handled / posted);

interface Facets {
  byConfidence: { _id: string; n: number }[];
  byOutcome: { _id: string; n: number }[];
  byStage: { _id: { stage: string; confidence: string }; n: number }[];
  trend: { _id: { week: Date; confidence: string }; n: number }[];
  caughtIn: { _id: string; n: number }[];
  causedBy: { _id: string; n: number }[];
  qualityRepo: { _id: string; posted: number; handled: number }[];
  qualityCategory: { _id: string; posted: number; handled: number }[];
}

const toMap = (rows: { _id: string; n: number }[]): Record<string, number> =>
  Object.fromEntries(rows.map((r) => [r._id, r.n]));

/** Groups `{ key, confidence, n }` rows into totals with a confidence split, in first-seen order. */
function split<K extends string | number>(
  rows: { key: K; confidence: string; n: number }[],
): { key: K; total: number; byConfidence: ByConfidence }[] {
  const out = new Map<K, { key: K; total: number; byConfidence: ByConfidence }>();
  for (const { key, confidence, n } of rows) {
    const entry = out.get(key) ?? { key, total: 0, byConfidence: {} };
    entry.total += n;
    entry.byConfidence[confidence] = (entry.byConfidence[confidence] ?? 0) + n;
    out.set(key, entry);
  }
  return [...out.values()];
}

export async function analyticsReport(db: Db, filters: AnalyticsFilters): Promise<AnalyticsReport> {
  const quality = (field: string) => [
    {
      $group: {
        _id: field,
        posted: sum,
        handled: { $sum: { $cond: [{ $in: ['$outcome', HANDLED] }, '$count', 0] } },
      },
    },
    { $sort: { posted: -1, _id: 1 } },
    { $limit: MAX_ROWS },
  ];
  const [facets] = await db
    .collection(COLLECTIONS.analyticsDaily)
    .aggregate<Facets>([
      { $match: matchOf(filters) },
      {
        $facet: {
          byConfidence: [{ $group: { _id: '$confidence', n: sum } }],
          byOutcome: [{ $group: { _id: '$outcome', n: sum } }],
          byStage: [{ $group: { _id: { stage: '$stage', confidence: '$confidence' }, n: sum } }],
          trend: [
            {
              $group: {
                _id: {
                  week: { $dateTrunc: { date: '$date', unit: 'week', startOfWeek: 'monday' } },
                  confidence: '$confidence',
                },
                n: sum,
              },
            },
            { $sort: { '_id.week': 1 } },
          ],
          caughtIn: [
            { $group: { _id: '$repo', n: sum } },
            { $sort: { n: -1, _id: 1 } },
            { $limit: MAX_ROWS },
          ],
          causedBy: [
            { $group: { _id: '$providerRepo', n: sum } },
            { $sort: { n: -1, _id: 1 } },
            { $limit: MAX_ROWS },
          ],
          qualityRepo: quality('$repo'),
          qualityCategory: quality('$category'),
        },
      },
    ])
    .toArray();
  const f: Facets = facets ?? {
    byConfidence: [],
    byOutcome: [],
    byStage: [],
    trend: [],
    caughtIn: [],
    causedBy: [],
    qualityRepo: [],
    qualityCategory: [],
  };

  const repos = new Map<string, { repo: string; caughtIn: number; causedAsProvider: number }>();
  const repoRow = (repo: string) => {
    const row = repos.get(repo) ?? { repo, caughtIn: 0, causedAsProvider: 0 };
    repos.set(repo, row);
    return row;
  };
  for (const r of f.caughtIn) repoRow(r._id).caughtIn = r.n;
  for (const r of f.causedBy) repoRow(r._id).causedAsProvider = r.n;

  const byConfidence = toMap(f.byConfidence);
  return {
    dataAsOf: (await rolledUpTo(db)) ?? null,
    caught: Object.values(byConfidence).reduce((a, b) => a + b, 0),
    byConfidence,
    byOutcome: toMap(f.byOutcome),
    byStage: split(
      f.byStage.map((r) => ({ key: r._id.stage, confidence: r._id.confidence, n: r.n })),
    ).map(({ key, total, byConfidence: split }) => ({ stage: key, total, byConfidence: split })),
    trend: split(
      f.trend.map((r) => ({ key: r._id.week.getTime(), confidence: r._id.confidence, n: r.n })),
    ).map(({ key, total, byConfidence: split }) => ({
      weekStart: new Date(key),
      total,
      byConfidence: split,
    })),
    byRepo: [...repos.values()].sort(
      (a, b) =>
        b.caughtIn + b.causedAsProvider - (a.caughtIn + a.causedAsProvider) ||
        (a.repo < b.repo ? -1 : 1),
    ),
    agentQuality: {
      byRepo: f.qualityRepo.map((r) => ({
        repo: r._id,
        posted: r.posted,
        handled: r.handled,
        rate: rate(r.handled, r.posted),
      })),
      byCategory: f.qualityCategory.map((r) => ({
        category: r._id,
        posted: r.posted,
        handled: r.handled,
        rate: rate(r.handled, r.posted),
      })),
    },
  };
}

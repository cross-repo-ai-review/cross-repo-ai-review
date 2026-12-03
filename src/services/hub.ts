import type { AuditLog, AuditSort } from '../audit/audit-log.js';
import type {
  AuditPage,
  ContractsPage,
  DeletionPreview,
  ProblemsPage,
  ReviewDetail,
  ReviewsPage,
  RecommendedPromptView,
  RepoDetail,
  ReposPage,
  RepoSuggestionsPage,
  ScansPage,
  VersionsPage,
} from './hub-views.js';
import type { RepoDoc } from '../brain/documents.js';
import { RepoNotRegisteredError, ReviewNotFoundError } from '../brain/errors.js';
import { suggestRemotes, type RegisteredRepo } from '../brain/suggestions.js';
import type { BrainStore, ContractSort, RepoSort } from '../brain/store.js';
import type { ScanJobs, ScanSort, ScanStatus } from '../jobs/scan-jobs.js';
import { runIdOf, type Findings } from '../review/findings-store.js';
import type { RecommendedPrompts } from '../review/recommended-prompts/service.js';
import type {
  ReviewKey,
  ReviewRunDoc,
  ReviewRuns,
  ReviewSort,
  ReviewStatus,
} from '../review/runs.js';
import { countsOf, DEFAULT_KEEP_DELETED_DAYS, scanOf, summaryOf } from './views.js';
import { decodeCursor, encodeCursor, InvalidCursorError } from '../lib/cursor.js';
import { compareText } from '../lib/hash.js';
import { containing, decodeOffset, nextCursorOf, type ListQuery } from '../lib/list-query.js';

const RECENT_SCANS = 10;

export { RepoNotRegisteredError };

export interface ReposListQuery extends ListQuery {
  sort?: RepoSort;
  /** The repos waiting to be removed, instead of the live ones. */
  deleted?: boolean;
}

export interface ScansListQuery extends ListQuery {
  repoId?: string;
  status?: ScanStatus;
  sort?: ScanSort;
}

export interface ContractsListQuery extends ListQuery {
  providerRepo?: string;
  sort?: ContractSort;
}

export interface ReviewsListQuery extends ListQuery {
  repo?: string;
  status?: ReviewStatus;
  verdict?: string;
  sort?: ReviewSort;
}

export interface ProblemsListQuery extends ListQuery {
  sort?: 'path' | 'message';
}

export interface AuditListQuery extends ListQuery {
  actor?: string;
  action?: string;
  targetId?: string;
  sort?: AuditSort;
}

export interface Page {
  limit: number;
  cursor?: string;
}

/** What the admin UI reads: the catalogue of repos, their versions and links, scans and the audit log. */
export interface HubService {
  listRepos(query: ReposListQuery): Promise<ReposPage>;
  getRepo(repoId: string): Promise<RepoDetail>;
  /** The review prompt the hub recommends for the repo's stack, or why there is none. Reads only what a scan stored. */
  getRecommendedPrompt(repoId: string): Promise<RecommendedPromptView>;
  /** What a delete would affect, shown before an admin confirms it. */
  deletionPreview(repoId: string): Promise<DeletionPreview>;
  listVersions(repoId: string, page: Page): Promise<VersionsPage>;
  /** Remotes that tracked repos load and nobody provides, so Setup can offer repos to add. */
  suggestRepos(page: Page): Promise<RepoSuggestionsPage>;
  listContracts(query: ContractsListQuery): Promise<ContractsPage>;
  listScans(query: ScansListQuery): Promise<ScansPage>;
  listProblems(repoId: string, query: ProblemsListQuery): Promise<ProblemsPage>;
  listReviews(query: ReviewsListQuery): Promise<ReviewsPage>;
  getReview(key: ReviewKey): Promise<ReviewDetail>;
  listAudit(query: AuditListQuery): Promise<AuditPage>;
}

export interface HubOptions {
  store: () => Promise<BrainStore>;
  jobs: ScanJobs;
  audit: AuditLog;
  reviews: ReviewRuns;
  findings: Findings;
  /** Days a deleted repo can be restored (`retention.deletedRepoDays`). */
  keepDeletedDays?: () => number;
  /** The library of reviewed prompt blocks; without it no repo is offered a recommended prompt. */
  recommendedPrompts?: RecommendedPrompts;
}

/** The part of a review that a list shows, without the findings count (the caller adds it). */
function reviewSummaryOf(run: ReviewRunDoc) {
  return {
    repo: run.repo,
    pr: run.pr,
    headSha: run.headSha,
    ...(run.headRef !== undefined && { headRef: run.headRef }),
    ...(run.baseRef !== undefined && { baseRef: run.baseRef }),
    status: run.status,
    ...(run.verdict !== undefined && { verdict: run.verdict }),
    ...(run.reason !== undefined && { reason: run.reason }),
    ...(run.durationMs !== undefined && { durationMs: run.durationMs }),
    ...(run.wouldBlock !== undefined && { wouldBlock: run.wouldBlock }),
    ...(run.blockedBy !== undefined && { blockedBy: run.blockedBy }),
    ...(run.override !== undefined && {
      override: {
        by: run.override.by,
        at: run.override.at.toISOString(),
        label: run.override.label,
        allowed: run.override.allowed,
        ...(run.override.permission !== undefined && { permission: run.override.permission }),
        ...(run.override.reason !== undefined && { reason: run.override.reason }),
      },
    }),
    ...(run.timedOutAt !== undefined && { timedOutAt: run.timedOutAt.toISOString() }),
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
    ...(run.finishedAt !== undefined && { finishedAt: run.finishedAt.toISOString() }),
  };
}

const REGISTRY_BATCH = 200;

/** Every registered repo, a batch at a time, with whether it has a current version. */
async function registeredRepos(store: BrainStore): Promise<RegisteredRepo[]> {
  const out: RegisteredRepo[] = [];
  for (let after: string | undefined; ;) {
    const docs = await store.reposPage({
      ...(after !== undefined && { after }),
      limit: REGISTRY_BATCH,
    });
    const brains = await store.brainsOf(docs.map((d) => d.repoId));
    for (const d of docs)
      out.push({
        repoId: d.repoId,
        enabled: d.enabled,
        scanned: (brains.get(d.repoId)?.currentVersion ?? 0) > 0,
      });
    if (docs.length < REGISTRY_BATCH) return out;
    after = docs.at(-1)?.repoId;
  }
}

export function createHubService({
  store: getStore,
  jobs,
  audit,
  reviews,
  findings,
  keepDeletedDays = () => DEFAULT_KEEP_DELETED_DAYS,
  recommendedPrompts,
}: HubOptions): HubService {
  const offered = (repo: RepoDoc): boolean => recommendedPrompts?.offered(repo) ?? false;
  async function repoOrThrow(store: BrainStore, repoId: string): Promise<RepoDoc> {
    const repo = await store.getRepo(repoId);
    if (repo === undefined) throw new RepoNotRegisteredError(repoId);
    return repo;
  }

  return {
    async listRepos(query) {
      const store = await getStore();
      const offset = decodeOffset(query.cursor);
      const [docs, total] = await Promise.all([
        store.reposQuery({
          limit: query.limit,
          offset,
          ...(query.deleted === true && { deleted: true }),
          ...(query.q !== undefined && { q: query.q }),
          ...(query.sort !== undefined && { sort: query.sort }),
          ...(query.order !== undefined && { order: query.order }),
        }),
        store.countRepos(query.q, query.deleted === true),
      ]);
      const brains = await store.brainsOf(docs.map((r) => r.repoId));
      return {
        items: docs.map((repo) =>
          summaryOf(repo, brains.get(repo.repoId), keepDeletedDays(), offered),
        ),
        nextCursor: nextCursorOf(offset, docs.length, total),
        total,
      };
    },

    async listContracts(query) {
      const store = await getStore();
      const offset = decodeOffset(query.cursor);
      const result = await store.contractsQuery({
        limit: query.limit,
        offset,
        ...(query.q !== undefined && { q: query.q }),
        ...(query.providerRepo !== undefined && { providerRepo: query.providerRepo }),
        ...(query.sort !== undefined && { sort: query.sort }),
        ...(query.order !== undefined && { order: query.order }),
      });
      return {
        items: result.items,
        nextCursor: nextCursorOf(offset, result.items.length, result.total),
        total: result.total,
      };
    },

    async getRepo(repoId) {
      const store = await getStore();
      const repo = await repoOrThrow(store, repoId);
      const brain = (await store.brainsOf([repoId])).get(repoId);
      const header =
        brain !== undefined && brain.currentVersion > 0
          ? await store.versionHeader(repoId, brain.currentVersion)
          : undefined;
      const recent = await jobs.list({ repoId }, { limit: RECENT_SCANS });
      return {
        ...summaryOf(repo, brain, keepDeletedDays(), offered),
        scannedAt: header?.scannedAt.toISOString() ?? null,
        counts: header === undefined ? null : countsOf(header),
        stack: repo.stack ?? null,
        recentScans: recent.items.map(scanOf),
      };
    },

    async getRecommendedPrompt(repoId) {
      const store = await getStore();
      const repo = await repoOrThrow(store, repoId);
      const answer = recommendedPrompts?.answer(repo) ?? { state: 'nothing-matched' as const };
      return { repoId, ...answer };
    },

    async deletionPreview(repoId) {
      const store = await getStore();
      await repoOrThrow(store, repoId);
      const { usedBy, uses } = await store.linkedRepos(repoId);
      const scans = await jobs.activeCounts(repoId);
      return {
        repoId,
        usedBy,
        uses,
        openReviews: await reviews.openCount(repoId),
        queuedScans: scans.queued,
        runningScans: scans.running,
        keepDays: keepDeletedDays(),
      };
    },

    async listVersions(repoId, page) {
      const store = await getStore();
      await repoOrThrow(store, repoId);
      const [before] = page.cursor === undefined ? [] : decodeCursor(page.cursor, 1);
      const beforeVersion = before === undefined ? undefined : Number(before);
      if (
        beforeVersion !== undefined &&
        !(Number.isSafeInteger(beforeVersion) && beforeVersion > 0)
      )
        throw new InvalidCursorError();
      const headers = await store.versionHeaders(repoId, {
        ...(beforeVersion !== undefined && { before: beforeVersion }),
        limit: page.limit + 1,
      });
      const current = (await store.brainsOf([repoId])).get(repoId)?.currentVersion;
      const total = await store.countVersions(repoId);
      const shown = headers.slice(0, page.limit);
      const last = shown.at(-1);
      return {
        items: shown.map((h) => ({
          version: h.version,
          commitSha: h.commitSha,
          scannedAt: h.scannedAt.toISOString(),
          current: h.version === current,
          counts: countsOf(h),
          extractorVersions: h.extractorVersions,
          parserVersions: h.parserVersions,
        })),
        nextCursor:
          headers.length > page.limit && last !== undefined
            ? encodeCursor([String(last.version)])
            : null,
        total,
      };
    },

    async suggestRepos(page) {
      const store = await getStore();
      const [after] = page.cursor === undefined ? [] : decodeCursor(page.cursor, 1);
      // Only the repos the index says have unresolved remotes are read, and only their consumes.
      const reports = (await store.indexState())?.reports ?? {};
      const tracked = new Set((await store.currentHeaders()).map((h) => h.repoId));
      const withRemotes = [...tracked].filter(
        (id) => (reports[id]?.unresolvedRemotes.length ?? 0) > 0,
      );
      const scans = (await store.currentSections(['consumes'], withRemotes)).map((s) => ({
        repoId: s.header.repoId,
        consumes: s.content.consumes,
      }));
      const all = suggestRemotes(scans, reports, tracked, await registeredRepos(store));
      const rest = after === undefined ? all : all.filter((s) => s.container > after);
      const items = rest.slice(0, page.limit);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rest.length > page.limit && last !== undefined ? encodeCursor([last.container]) : null,
      };
    },

    async listScans(query) {
      const offset = decodeOffset(query.cursor);
      const result = await jobs.list(
        {
          exceptRepos: await (await getStore()).deletedRepoIds(),
          ...(query.repoId !== undefined && { repoId: query.repoId }),
          ...(query.status !== undefined && { status: query.status }),
          ...(query.q !== undefined && { q: query.q }),
        },
        {
          limit: query.limit,
          offset,
          ...(query.sort !== undefined && { sort: query.sort }),
          ...(query.order !== undefined && { order: query.order }),
        },
      );
      return {
        items: result.items.map(scanOf),
        nextCursor: nextCursorOf(offset, result.items.length, result.total),
        total: result.total,
      };
    },

    async listProblems(repoId, query) {
      const store = await getStore();
      await repoOrThrow(store, repoId);
      const offset = decodeOffset(query.cursor);
      const [section] = await store.currentSections(['problems'], [repoId]);
      const re = query.q === undefined ? undefined : containing(query.q);
      const matching = (section?.content.problems ?? []).filter(
        (p) => re === undefined || re.test(p.path) || re.test(p.message),
      );
      const key = query.sort ?? 'path';
      const direction = query.order === 'desc' ? -1 : 1;
      // Array.sort is stable, so problems with the same key stay in the order the scan found them.
      const sorted = [...matching].sort((a, b) => compareText(a[key], b[key]) * direction);
      const items = sorted.slice(offset, offset + query.limit);
      return {
        version: section?.header.version ?? null,
        items,
        nextCursor: nextCursorOf(offset, items.length, sorted.length),
        total: sorted.length,
      };
    },

    async listReviews(query) {
      const offset = decodeOffset(query.cursor);
      const result = await reviews.list(
        {
          exceptRepos: await (await getStore()).deletedRepoIds(),
          ...(query.repo !== undefined && { repo: query.repo }),
          ...(query.status !== undefined && { status: query.status }),
          ...(query.verdict !== undefined && { verdict: query.verdict }),
          ...(query.q !== undefined && { q: query.q }),
        },
        {
          limit: query.limit,
          offset,
          ...(query.sort !== undefined && { sort: query.sort }),
          ...(query.order !== undefined && { order: query.order }),
        },
      );
      const counts = await findings.countForRuns(result.items);
      return {
        items: result.items.map((run) => ({
          ...reviewSummaryOf(run),
          findings: counts.get(runIdOf(run)) ?? 0,
        })),
        nextCursor: nextCursorOf(offset, result.items.length, result.total),
        total: result.total,
      };
    },

    async getReview(key) {
      const run = await reviews.get(key);
      if (run !== undefined && (await (await getStore()).isDeleted(run.repo)))
        throw new ReviewNotFoundError(key.repo, key.pr, key.headSha);
      if (run === undefined) throw new ReviewNotFoundError(key.repo, key.pr, key.headSha);
      const kept = await findings.listForRun(key);
      return {
        ...reviewSummaryOf(run),
        findings: kept.map((f) => ({
          fingerprint: f.fingerprint,
          category: f.category,
          severity: f.severity,
          title: f.title,
          ...(f.contractId !== undefined && { contractId: f.contractId }),
          provider: f.provider,
          consumers: f.consumers,
          reason: f.reason,
          ...(f.check !== undefined && { check: f.check }),
          fixes: f.fixes,
          verified: f.verified,
          commented: f.githubCommentId !== undefined,
          ...(f.confidence !== undefined && { confidence: f.confidence }),
          ...(f.estimatedStage !== undefined && { estimatedStage: f.estimatedStage }),
          ...(f.outcome !== undefined && { outcome: f.outcome }),
          ...(f.outcomeAt !== undefined && { outcomeAt: f.outcomeAt.toISOString() }),
        })),
        ...(run.baseSha !== undefined && { baseSha: run.baseSha }),
        ...(run.stackedOn !== undefined && { stackedOn: run.stackedOn }),
        brainVersions: run.brainVersions ?? [],
        ...(run.brainBehind !== undefined && { brainBehind: run.brainBehind }),
        ...(run.repoReview !== undefined && { repoReview: run.repoReview }),
        ...(run.repoReviewNote !== undefined && { repoReviewNote: run.repoReviewNote }),
        ...(run.aiFailed !== undefined && { aiFailed: run.aiFailed }),
        ...(run.tokens !== undefined && { tokens: run.tokens }),
        modelCalls: run.modelCalls ?? [],
        changes: (run.delta?.changed ?? []).map((c) => ({
          contractId: c.contractId,
          name: c.name,
          kind: c.kind,
          change: c.change,
          severity: c.severity,
          ...(c.path !== undefined && { path: c.path }),
          ...(c.line !== undefined && { line: c.line }),
        })),
        conflictsWith: run.conflictsWith ?? [],
        dependsOn: run.dependsOn ?? [],
        ...(run.reruns !== undefined && { reruns: run.reruns }),
        ...(run.prClosedAt !== undefined && { prClosedAt: run.prClosedAt.toISOString() }),
      };
    },

    async listAudit(query) {
      const offset = decodeOffset(query.cursor);
      const result = await audit.list(
        {
          ...(query.actor !== undefined && { actor: query.actor }),
          ...(query.action !== undefined && { action: query.action }),
          ...(query.targetId !== undefined && { targetId: query.targetId }),
          ...(query.q !== undefined && { q: query.q }),
        },
        {
          limit: query.limit,
          offset,
          ...(query.sort !== undefined && { sort: query.sort }),
          ...(query.order !== undefined && { order: query.order }),
        },
      );
      return {
        items: result.items.map((entry) => ({
          id: entry.id,
          actor: entry.actor,
          action: entry.action,
          target: entry.target,
          ...(entry.reason !== undefined && { reason: entry.reason }),
          outcome: entry.outcome,
          ...(entry.error !== undefined && { error: entry.error }),
          requestId: entry.requestId,
          ...(entry.ip !== undefined && { ip: entry.ip }),
          ...(entry.details !== undefined && { details: entry.details }),
          at: entry.at.toISOString(),
          ...(entry.finishedAt !== undefined && { finishedAt: entry.finishedAt.toISOString() }),
        })),
        nextCursor: nextCursorOf(offset, result.items.length, result.total),
        total: result.total,
      };
    },
  };
}

import { z } from 'zod';
import type { Config } from '../config/env.js';
import {
  AT_RISK_VALUES,
  FAIL_ON_VALUES,
  INLINE_COMMENTS_VALUES,
  RECOMMEND_PROMPTS_VALUES,
  ON_TIMEOUT_VALUES,
  TIMEOUT_MINUTES,
  type AtRisk,
  type FailOn,
  type InlineComments,
  type RecommendPrompts,
  type OnTimeout,
} from '../config/gate-values.js';
import { patternProblem } from '../lib/path-patterns.js';

/**
 * Every setting an admin can change in the UI. One entry per setting: it carries
 * the default, the limits, the environment variable that provides the deployment value, and where
 * the value lives in `Config`, so validation, the API document, the form and the docs all come
 * from here. A setting that is not listed cannot be changed from the UI.
 */

export const SETTING_GROUPS = [
  {
    id: 'scanning',
    label: 'Scanning',
    description: 'How the workers clone and read repos.',
  },
  {
    id: 'reviews',
    label: 'Reviews',
    description: 'How many pull request reviews run at once and how long they may take.',
  },
  {
    id: 'merge-gate',
    label: 'Merge Gate',
    description:
      'What a review does to a pull request by default. A repo can differ, in its repo file or with an admin override.',
  },
  {
    id: 'hard-limits',
    label: 'Hard Limits',
    description:
      'What no repo can change, neither in its repo file nor with an override. Each is enforced where the code runs.',
  },
  {
    id: 'change-detection',
    label: 'Change Detection',
    description: 'How the hub notices pushes whose webhook never arrived.',
  },
  {
    id: 'retention',
    label: 'Retention',
    description: 'What is kept and for how long.',
  },
  {
    id: 'sessions',
    label: 'Sessions',
    description: 'How long a login lasts.',
  },
  {
    id: 'limits',
    label: 'Request Limits',
    description: 'How many requests one address may make.',
  },
  {
    id: 'git',
    label: 'Git Hosts',
    description: 'Where repos may be cloned from.',
  },
] as const;
export type SettingGroupId = (typeof SETTING_GROUPS)[number]['id'];

export type SettingKind = 'integer' | 'schedule' | 'list' | 'url' | 'choice' | 'text';

/**
 * `restart`: read when a process starts, so a change applies after the hub and the worker restart.
 * `live`: read again within seconds (`createLiveConfig`). A setting is moved to `live` on its own, with
 * a test, when what uses it can read it again: a getter at the place it is used, or a function that
 * applies the new value to the running part.
 */
export type SettingApply = 'restart' | 'live';

export interface SettingDef {
  /** Stable name in the API, such as `scan.concurrency`. */
  readonly key: string;
  readonly group: SettingGroupId;
  /** Title Case, shown as the label of the field. */
  readonly label: string;
  readonly description: string;
  readonly kind: SettingKind;
  /** What the number counts, for example `milliseconds`. */
  readonly unit?: string;
  readonly min?: number;
  readonly max?: number;
  readonly default: unknown;
  /** What a valid value looks like, for the settings reference, such as `host names`. */
  readonly format?: string;
  /** The values a `choice` can take, in the order the UI offers them. */
  readonly options?: readonly string[];
  /** The environment variable that sets the deployment value. */
  readonly env: string;
  readonly apply: SettingApply;
  /** What a valid value looks like; the value an admin sends is checked with it. */
  readonly schema: z.ZodType;
  /** The value in a loaded config (the deployment value, or the default). */
  readonly read: (config: Config) => unknown;
  /** The config with this value in place of the deployment one. */
  readonly write: (config: Config, value: unknown) => Config;
}

const integer = (min: number, max?: number) => {
  const base = z.number().int().min(min);
  return max === undefined ? base : base.max(max);
};

interface IntegerOptions {
  key: string;
  group: SettingGroupId;
  label: string;
  description: string;
  unit?: string;
  min: number;
  max?: number;
  default: number;
  env: string;
  /** Defaults to `restart`. */
  apply?: SettingApply;
  read: (c: Config) => number;
  write: (c: Config, v: number) => Config;
}

function integerSetting(o: IntegerOptions): SettingDef {
  return {
    key: o.key,
    group: o.group,
    label: o.label,
    description: o.description,
    kind: 'integer',
    ...(o.unit !== undefined && { unit: o.unit }),
    min: o.min,
    ...(o.max !== undefined && { max: o.max }),
    default: o.default,
    env: o.env,
    apply: o.apply ?? 'restart',
    schema: integer(o.min, o.max),
    read: o.read,
    write: (c, v) => o.write(c, v as number),
  };
}

const CRON = /^([0-9*/,-]+ +){4}[0-9*/,-]+$|^$/;
const LABEL = /^[A-Za-z0-9 ._:/-]{1,100}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

export const SETTINGS: readonly SettingDef[] = [
  integerSetting({
    key: 'scan.concurrency',
    group: 'scanning',
    label: 'Scans at Once per Worker',
    description:
      'How many scans one worker process runs at the same time. More is faster for many repos and needs more memory.',
    min: 1,
    max: 32,
    default: 2,
    env: 'SCAN_CONCURRENCY',
    apply: 'live',
    read: (c) => c.scan.concurrency,
    write: (c, v) => ({ ...c, scan: { ...c.scan, concurrency: v } }),
  }),
  integerSetting({
    key: 'scan.jobTimeoutMs',
    group: 'scanning',
    label: 'Longest Scan',
    description: 'The longest a single scan may run before it is stopped and tried again.',
    unit: 'milliseconds',
    min: 1_000,
    default: 600_000,
    env: 'SCAN_JOB_TIMEOUT_MS',
    apply: 'live',
    read: (c) => c.scan.jobTimeoutMs,
    write: (c, v) => ({ ...c, scan: { ...c.scan, jobTimeoutMs: v } }),
  }),
  integerSetting({
    key: 'scan.extractMemoryMb',
    group: 'scanning',
    label: 'Memory per Scan',
    description:
      'The memory the process that reads a repo may use. A scan of a very large repo that runs out of it fails and is tried again.',
    unit: 'megabytes',
    min: 256,
    default: 2_048,
    env: 'SCAN_EXTRACT_MEMORY_MB',
    apply: 'live',
    read: (c) => c.scan.extractMemoryMb,
    write: (c, v) => ({ ...c, scan: { ...c.scan, extractMemoryMb: v } }),
  }),
  integerSetting({
    key: 'review.concurrency',
    group: 'reviews',
    label: 'Reviews at Once per Worker',
    description: 'How many pull request reviews one worker process runs at the same time.',
    min: 1,
    max: 32,
    default: 2,
    env: 'REVIEW_CONCURRENCY',
    apply: 'live',
    read: (c) => c.review.concurrency,
    write: (c, v) => ({ ...c, review: { ...c.review, concurrency: v } }),
  }),
  integerSetting({
    key: 'review.concurrencyPerRepo',
    group: 'reviews',
    label: 'Reviews at Once per Repo',
    description:
      'How many reviews of one repo run at once across all workers. The rest of its reviews wait, so a burst of pull requests on one repo does not use every slot.',
    min: 1,
    max: 32,
    default: 2,
    env: 'REVIEW_CONCURRENCY_PER_REPO',
    apply: 'live',
    read: (c) => c.review.concurrencyPerRepo,
    write: (c, v) => ({ ...c, review: { ...c.review, concurrencyPerRepo: v } }),
  }),
  integerSetting({
    key: 'review.baseWaitMs',
    group: 'reviews',
    label: 'Wait for the Brain',
    description:
      "The longest a review waits for the repo's brain to reach the pull request's base commit before it goes ahead without it. 0 does not wait.",
    unit: 'milliseconds',
    min: 0,
    default: 300_000,
    env: 'REVIEW_BASE_WAIT_MS',
    apply: 'live',
    read: (c) => c.review.baseWaitMs,
    write: (c, v) => ({ ...c, review: { ...c.review, baseWaitMs: v } }),
  }),
  integerSetting({
    key: 'review.jobTimeoutMs',
    group: 'reviews',
    label: 'Longest Review',
    description: 'The longest a single review may run before it is stopped and tried again.',
    unit: 'milliseconds',
    min: 1_000,
    default: 900_000,
    env: 'REVIEW_JOB_TIMEOUT_MS',
    apply: 'live',
    read: (c) => c.review.jobTimeoutMs,
    write: (c, v) => ({ ...c, review: { ...c.review, jobTimeoutMs: v } }),
  }),
  {
    key: 'review.consumerReview',
    group: 'reviews',
    label: 'Read the Repos That Use a Change',
    description:
      'Whether a review with a model also has it read the files of other repos that talk to the changed repo, with the diff, and report the lines it finds that break. Each repo marked local-only is read only by a local model. Its findings are at risk at most and never block. Off saves 3 to 4 model calls per review.',
    kind: 'choice',
    options: ['on', 'off'],
    default: 'on',
    env: 'REVIEW_CONSUMER_REVIEW',
    apply: 'live',
    schema: z.enum(['on', 'off']),
    read: (c) => (c.review.consumerReview ? 'on' : 'off'),
    write: (c, v) => ({ ...c, review: { ...c.review, consumerReview: v === 'on' } }),
  },
  {
    key: 'review.typeChecks',
    group: 'reviews',
    label: 'Type-Check Uses at Risk',
    description:
      'Whether a review type-checks the consumers it could only call at risk, with TypeScript, to confirm a break with the compiler. Nothing of a repo is installed, built or run. Off leaves those uses at risk.',
    kind: 'choice',
    options: ['on', 'off'],
    default: 'on',
    env: 'REVIEW_TYPE_CHECKS',
    apply: 'live',
    schema: z.enum(['on', 'off']),
    read: (c) => (c.review.typeChecks.enabled ? 'on' : 'off'),
    write: (c, v) => ({
      ...c,
      review: { ...c.review, typeChecks: { ...c.review.typeChecks, enabled: v === 'on' } },
    }),
  },
  {
    key: 'review.typeCheckExclude',
    group: 'reviews',
    label: 'Repos Not Type-Checked',
    description:
      'Repos whose code is never type-checked, as a consumer or as the provider of a pull request. Their uses at risk stay at risk.',
    kind: 'list',
    format: 'repo ids',
    default: [],
    env: 'REVIEW_TYPE_CHECK_EXCLUDE',
    apply: 'live',
    schema: z.array(z.string().trim().min(1).max(200)).max(1_000),
    read: (c) => [...c.review.typeChecks.excludeRepos],
    write: (c, v) => ({
      ...c,
      review: { ...c.review, typeChecks: { ...c.review.typeChecks, excludeRepos: v as string[] } },
    }),
  },
  integerSetting({
    key: 'review.typeCheckMaxConsumers',
    group: 'reviews',
    label: 'Consumers Type-Checked per Review',
    description:
      'The most consumer packages one review type-checks. The uses of the others stay at risk, and the summary says so.',
    min: 1,
    max: 100,
    default: 10,
    env: 'REVIEW_TYPE_CHECK_MAX_CONSUMERS',
    apply: 'live',
    read: (c) => c.review.typeChecks.maxConsumers,
    write: (c, v) => ({
      ...c,
      review: { ...c.review, typeChecks: { ...c.review.typeChecks, maxConsumers: v } },
    }),
  }),
  integerSetting({
    key: 'review.typeCheckTotalMs',
    group: 'reviews',
    label: 'Time for Type-Checks per Review',
    description:
      'How long the type-checks of one review may take in all. What does not fit stays at risk.',
    unit: 'milliseconds',
    min: 1_000,
    default: 300_000,
    env: 'REVIEW_TYPE_CHECK_TOTAL_MS',
    apply: 'live',
    read: (c) => c.review.typeChecks.totalMs,
    write: (c, v) => ({
      ...c,
      review: { ...c.review, typeChecks: { ...c.review.typeChecks, totalMs: v } },
    }),
  }),
  {
    key: 'sync.pollIntervalMs',
    group: 'change-detection',
    label: 'Check Branches Every',
    description:
      'How often tracked branches are compared with the brain, to catch pushes whose webhook never arrived. 0 turns it off, so only webhooks start scans.',
    kind: 'integer',
    unit: 'milliseconds',
    min: 60_000,
    default: 300_000,
    env: 'POLL_INTERVAL_MS',
    apply: 'live',
    schema: z
      .number()
      .int()
      .refine((n) => n === 0 || n >= 60_000, 'must be 0 (off) or at least 60000'),
    read: (c) => c.sync.pollIntervalMs,
    write: (c, v) => ({ ...c, sync: { ...c.sync, pollIntervalMs: v as number } }),
  },
  integerSetting({
    key: 'sync.pollConcurrency',
    group: 'change-detection',
    label: 'Branch Lookups at Once',
    description: 'How many branch lookups one check makes at the same time.',
    min: 1,
    max: 16,
    default: 4,
    env: 'POLL_CONCURRENCY',
    apply: 'live',
    read: (c) => c.sync.pollConcurrency,
    write: (c, v) => ({ ...c, sync: { ...c.sync, pollConcurrency: v } }),
  }),
  {
    key: 'sync.reconcileCron',
    group: 'change-detection',
    label: 'Nightly Check Schedule',
    description:
      'When the nightly reconciliation runs, as a five-field cron expression in UTC. Empty turns it off.',
    kind: 'schedule',
    default: '0 3 * * *',
    env: 'RECONCILE_CRON',
    apply: 'live',
    schema: z.string().trim().regex(CRON, 'must be a five-field cron expression, or empty'),
    read: (c) => c.sync.reconcileCron,
    write: (c, v) => ({ ...c, sync: { ...c.sync, reconcileCron: v as string } }),
  },
  integerSetting({
    key: 'sync.reconcileCycleDays',
    group: 'change-detection',
    label: 'Rescan Every Repo Within',
    description:
      'Each night rescans a share of the repos, so every repo is fully rescanned within this many days.',
    unit: 'days',
    min: 1,
    max: 60,
    default: 7,
    env: 'RECONCILE_CYCLE_DAYS',
    apply: 'live',
    read: (c) => c.sync.reconcileCycleDays,
    write: (c, v) => ({ ...c, sync: { ...c.sync, reconcileCycleDays: v } }),
  }),
  integerSetting({
    key: 'retention.brainVersions',
    group: 'retention',
    label: 'Brain Versions Kept',
    description:
      'How many versions of each repo brain are kept. A version still in use is never removed.',
    min: 2,
    max: 10_000,
    default: 20,
    env: 'RETENTION_BRAIN_VERSIONS',
    apply: 'live',
    read: (c) => c.retention.brainVersions,
    write: (c, v) => ({ ...c, retention: { ...c.retention, brainVersions: v } }),
  }),
  integerSetting({
    key: 'retention.scanJobsDays',
    group: 'retention',
    label: 'Finished Scans Kept',
    description: 'How long the record of a scan that succeeded is kept.',
    unit: 'days',
    min: 1,
    max: 3_650,
    default: 30,
    env: 'RETENTION_SCAN_JOBS_DAYS',
    apply: 'live',
    read: (c) => c.retention.scanJobsDays,
    write: (c, v) => ({ ...c, retention: { ...c.retention, scanJobsDays: v } }),
  }),
  integerSetting({
    key: 'retention.deadScanJobsDays',
    group: 'retention',
    label: 'Failed Scans Kept',
    description: 'How long the record of a scan that failed for good is kept.',
    unit: 'days',
    min: 1,
    max: 3_650,
    default: 90,
    env: 'RETENTION_DEAD_SCAN_JOBS_DAYS',
    apply: 'live',
    read: (c) => c.retention.deadScanJobsDays,
    write: (c, v) => ({ ...c, retention: { ...c.retention, deadScanJobsDays: v } }),
  }),
  integerSetting({
    key: 'retention.deletedRepoDays',
    group: 'retention',
    label: 'Deleted Repos Kept',
    description:
      'How long a deleted repo can be restored. After this the nightly clean-up removes it, with its brain, scans and reviews.',
    unit: 'days',
    min: 1,
    max: 3_650,
    default: 15,
    env: 'RETENTION_DELETED_REPO_DAYS',
    apply: 'live',
    read: (c) => c.retention.deletedRepoDays,
    write: (c, v) => ({ ...c, retention: { ...c.retention, deletedRepoDays: v } }),
  }),
  integerSetting({
    key: 'session.idleMinutes',
    group: 'sessions',
    label: 'Log Out After Idle',
    description: 'A login ends after this long without a request.',
    unit: 'minutes',
    min: 1,
    max: 1_440,
    default: 60,
    env: 'SESSION_IDLE_MINUTES',
    apply: 'live',
    read: (c) => c.session.idleMs / 60_000,
    write: (c, v) => ({ ...c, session: { ...c.session, idleMs: v * 60_000 } }),
  }),
  integerSetting({
    key: 'session.maxHours',
    group: 'sessions',
    label: 'Longest Login',
    description: 'A login ends after this long whatever the activity.',
    unit: 'hours',
    min: 1,
    max: 168,
    default: 8,
    env: 'SESSION_MAX_HOURS',
    apply: 'live',
    read: (c) => c.session.maxMs / 3_600_000,
    write: (c, v) => ({ ...c, session: { ...c.session, maxMs: v * 3_600_000 } }),
  }),
  integerSetting({
    key: 'rateLimit.windowMs',
    group: 'limits',
    label: 'Request Limit Window',
    description: 'The length of the window in which requests from one address are counted.',
    unit: 'milliseconds',
    min: 1,
    default: 60_000,
    env: 'RATE_LIMIT_WINDOW_MS',
    read: (c) => c.rateLimit.windowMs,
    write: (c, v) => ({ ...c, rateLimit: { ...c.rateLimit, windowMs: v } }),
  }),
  integerSetting({
    key: 'rateLimit.max',
    group: 'limits',
    label: 'Requests per Window',
    description: 'How many requests one address may make in the window before it is refused.',
    min: 1,
    default: 300,
    env: 'RATE_LIMIT_MAX',
    apply: 'live',
    read: (c) => c.rateLimit.max,
    write: (c, v) => ({ ...c, rateLimit: { ...c.rateLimit, max: v } }),
  }),
  {
    key: 'gate.mode',
    group: 'merge-gate',
    label: 'Gate Mode',
    description:
      'Advisory reviews never fail the check. Blocking fails it for the findings listed below. A blocking check only stops a merge if the repo marks it as a required check in branch protection, which the hub cannot see.',
    kind: 'choice',
    options: ['advisory', 'blocking'],
    default: 'advisory',
    env: 'REVIEW_GATE_MODE',
    apply: 'live',
    schema: z.enum(['advisory', 'blocking']),
    read: (c) => c.review.gate.mode,
    write: (c, v) => ({
      ...c,
      review: { ...c.review, gate: { ...c.review.gate, mode: v as 'advisory' | 'blocking' } },
    }),
  },
  {
    key: 'gate.failOn',
    group: 'merge-gate',
    label: 'Fail the Check On',
    description:
      'What fails the check in blocking mode: breaks_now (a consumer breaks on its next deploy), breaks_on_upgrade, at_risk, or inrepo_high (a high severity finding of the repo review prompt that the second check confirmed). Used in blocking mode.',
    kind: 'list',
    format: 'breaks_now, breaks_on_upgrade, at_risk, inrepo_high',
    default: ['breaks_now', 'inrepo_high'],
    env: 'REVIEW_GATE_FAIL_ON',
    apply: 'live',
    schema: z.array(
      z.enum(FAIL_ON_VALUES, 'must be breaks_now, breaks_on_upgrade, at_risk or inrepo_high'),
    ),
    read: (c) => [...c.review.gate.failOn],
    write: (c, v) => ({
      ...c,
      review: { ...c.review, gate: { ...c.review.gate, failOn: v as FailOn[] } },
    }),
  },
  {
    key: 'gate.atRisk',
    group: 'merge-gate',
    label: 'Uses at Risk',
    description:
      'What a use the scan could not settle does to the check in blocking mode: warn leaves the check passing with a warning in the summary, fail fails it, as if at_risk were in the list above. Used in blocking mode.',
    kind: 'choice',
    options: AT_RISK_VALUES,
    default: 'warn',
    env: 'REVIEW_GATE_AT_RISK',
    apply: 'live',
    schema: z.enum(AT_RISK_VALUES),
    read: (c) => c.review.gate.atRisk,
    write: (c, v) => ({
      ...c,
      review: { ...c.review, gate: { ...c.review.gate, atRisk: v as AtRisk } },
    }),
  },
  {
    key: 'gate.staleBrain',
    group: 'merge-gate',
    label: 'When the Brain Is Stale',
    description:
      'When the brain of a repo is still behind the pull request base after the review waited for it: use the last good brain and say so, or fail the check (blocking mode only).',
    kind: 'choice',
    options: ['use_last_good', 'fail'],
    default: 'use_last_good',
    env: 'REVIEW_GATE_STALE_BRAIN',
    apply: 'live',
    schema: z.enum(['use_last_good', 'fail']),
    read: (c) => c.review.gate.staleBrain,
    write: (c, v) => ({
      ...c,
      review: {
        ...c.review,
        gate: { ...c.review.gate, staleBrain: v as 'use_last_good' | 'fail' },
      },
    }),
  },
  integerSetting({
    key: 'gate.timeoutMinutes',
    group: 'merge-gate',
    label: 'Wait for a Verdict',
    description:
      'How long a blocking review may wait for its verdict before its check is ended, as set by the setting below. This keeps an outage of the hub, the worker or a model from leaving a required check pending and stopping every merge. Only blocking repos are looked at.',
    unit: 'minutes',
    min: TIMEOUT_MINUTES.min,
    max: TIMEOUT_MINUTES.max,
    default: TIMEOUT_MINUTES.default,
    env: 'REVIEW_GATE_TIMEOUT_MINUTES',
    apply: 'live',
    read: (c) => c.review.gate.timeoutMinutes,
    write: (c, v) => ({
      ...c,
      review: { ...c.review, gate: { ...c.review.gate, timeoutMinutes: v } },
    }),
  }),
  {
    key: 'gate.onTimeout',
    group: 'merge-gate',
    label: 'When No Verdict Arrives',
    description:
      'What the check of a blocking review does when the wait above runs out: open ends it neutral, "not reviewed", so the merge is not stopped, closed ends it failure. If the review finishes later, its result replaces this one.',
    kind: 'choice',
    options: ON_TIMEOUT_VALUES,
    default: 'open',
    env: 'REVIEW_GATE_ON_TIMEOUT',
    apply: 'live',
    schema: z.enum(ON_TIMEOUT_VALUES),
    read: (c) => c.review.gate.onTimeout,
    write: (c, v) => ({
      ...c,
      review: { ...c.review, gate: { ...c.review.gate, onTimeout: v as OnTimeout } },
    }),
  },
  {
    key: 'gate.overrideLabel',
    group: 'merge-gate',
    label: 'Override Label',
    description:
      'The pull request label that lets a blocked change through. Not read until the override label is built (blocking mode, step 4).',
    kind: 'text',
    default: 'cross-repo-ack',
    env: 'REVIEW_GATE_OVERRIDE_LABEL',
    apply: 'live',
    schema: z.string().trim().regex(LABEL, 'must be a label of letters, digits and . _ : / -'),
    read: (c) => c.review.gate.overrideLabel,
    write: (c, v) => ({
      ...c,
      review: { ...c.review, gate: { ...c.review.gate, overrideLabel: v as string } },
    }),
  },
  {
    key: 'review.inlineComments',
    group: 'merge-gate',
    label: 'Inline Comments',
    description:
      'Whether a review places comments on the lines of the diff, as well as the summary comment, which is always posted and has no setting. Turn them off for a team that finds them daunting: no inline comment is created, and the ones already placed are kept up to date. At most 10 are placed per review, the most severe first.',
    kind: 'choice',
    options: INLINE_COMMENTS_VALUES,
    default: 'enabled',
    env: 'REVIEW_INLINE_COMMENTS',
    apply: 'live',
    schema: z.enum(INLINE_COMMENTS_VALUES),
    read: (c) => c.review.inlineComments,
    write: (c, v) => ({
      ...c,
      review: { ...c.review, inlineComments: v as InlineComments },
    }),
  },
  {
    key: 'review.recommendPrompts',
    group: 'reviews',
    label: 'Recommended Prompt Notice',
    description:
      'Whether the summary of a review says that a recommended review prompt is available in the hub, for a repo that has no review prompt and whose stack has one. The note is one line in the summary comment and no comment of its own. The Repos screen offers the prompt either way, and the hub never turns a prompt on by itself.',
    kind: 'choice',
    options: RECOMMEND_PROMPTS_VALUES,
    default: 'enabled',
    env: 'REVIEW_RECOMMEND_PROMPTS',
    apply: 'live',
    schema: z.enum(RECOMMEND_PROMPTS_VALUES),
    read: (c) => c.review.recommendPrompts,
    write: (c, v) => ({
      ...c,
      review: { ...c.review, recommendPrompts: v as RecommendPrompts },
    }),
  },
  integerSetting({
    key: 'limits.maxTokensPerRun',
    group: 'hard-limits',
    label: 'Token Budget per Run',
    description:
      'The most tokens, input and output together, that all the model steps of one review may spend. Before each call the hub checks that it, and its one retry, still fit in what is left, and a call that would not fit is not made. The review then ships what it has and says the budget stopped it. 0 means no limit.',
    unit: 'tokens',
    min: 0,
    max: 100_000_000,
    default: 1_000_000,
    env: 'REVIEW_MAX_TOKENS_PER_RUN',
    apply: 'live',
    read: (c) => c.review.limits.maxTokensPerRun,
    write: (c, v) => ({
      ...c,
      review: { ...c.review, limits: { ...c.review.limits, maxTokensPerRun: v } },
    }),
  }),
  {
    key: 'limits.allowedModels',
    group: 'hard-limits',
    label: 'Allowed Models',
    description:
      'The models a provider may use. A provider whose model is not listed is never given code, whatever a repo asks for, and the review stays deterministic. Empty allows any model. Model names exactly as the provider is set up with them, for example claude-sonnet-5-5.',
    kind: 'list',
    format: 'model names',
    default: [],
    env: 'REVIEW_ALLOWED_MODELS',
    apply: 'live',
    schema: z
      .array(z.string().trim().regex(MODEL, 'must be model names such as claude-sonnet-5-5'))
      .max(100),
    read: (c) => [...c.review.limits.allowedModels],
    write: (c, v) => ({
      ...c,
      review: { ...c.review, limits: { ...c.review.limits, allowedModels: v as string[] } },
    }),
  },
  {
    key: 'limits.blockedPaths',
    group: 'hard-limits',
    label: 'Blocked Paths',
    description:
      'Files whose content is never sent to a model, whatever a repo asks for: not as the code around a use, and not in the changes of a pull request a model reads. A pattern is matched against the whole path from the repo root. A star stands for any characters inside one name, two stars for any folders, and a pattern with no slash matches that name at any depth. Case does not matter. The default blocks the usual secret files.',
    kind: 'list',
    format: 'path patterns',
    default: [
      '**/.env',
      '**/.env.*',
      '**/*.pem',
      '**/*.key',
      '**/*.p12',
      '**/*.pfx',
      '**/id_rsa*',
      '**/id_ed25519*',
      '**/.npmrc',
      '**/credentials*.json',
      '**/secrets/**',
    ],
    env: 'REVIEW_BLOCKED_PATHS',
    apply: 'live',
    schema: z
      .array(
        z
          .string()
          .trim()
          .superRefine((p, ctx) => {
            const problem = patternProblem(p);
            if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem });
          }),
      )
      .max(100),
    read: (c) => [...c.review.limits.blockedPaths],
    write: (c, v) => ({
      ...c,
      review: { ...c.review, limits: { ...c.review.limits, blockedPaths: v as string[] } },
    }),
  },
  {
    key: 'git.allowedHosts',
    group: 'git',
    label: 'Allowed Git Hosts',
    description:
      'The hosts repos may be cloned from. They are also the only hosts reachable on a private network, so add an internal host only if you mean it to be reached. Host names only, for example github.com.',
    kind: 'list',
    format: 'host names',
    default: ['github.com'],
    env: 'ALLOWED_GIT_HOSTS',
    apply: 'restart',
    schema: z
      .array(z.string().trim().toLowerCase().regex(HOST, 'must be host names such as github.com'))
      .min(1, 'must list at least one host')
      .max(100),
    read: (c) => [...c.allowedGitHosts],
    write: (c, v) => ({ ...c, allowedGitHosts: v as string[] }),
  },
  {
    key: 'github.apiUrl',
    group: 'git',
    label: 'GitHub API Address',
    description:
      "The address of GitHub's API: github.com's, or a GitHub Enterprise Server's (https://host/api/v3). Add that server's host to the allowed git hosts too.",
    kind: 'url',
    default: 'https://api.github.com',
    env: 'GITHUB_API_URL',
    apply: 'restart',
    schema: z.url({ protocol: /^https$/, hostname: z.regexes.domain }),
    read: (c) => c.github.apiUrl,
    write: (c, v) => ({ ...c, github: { ...c.github, apiUrl: v as string } }),
  },
];

export const SETTING_KEYS = SETTINGS.map((s) => s.key);

const byKey = new Map(SETTINGS.map((s) => [s.key, s]));
export const settingOf = (key: string): SettingDef | undefined => byKey.get(key);

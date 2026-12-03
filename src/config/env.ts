import { z } from 'zod';
import { ConfigError } from '../lib/errors.js';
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
} from './gate-values.js';
import { isValidKey } from '../secrets/crypto.js';

// Keep in sync with .env.example, which documents every variable.
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Not z.url(): replica set URIs list several hosts, which the URL parser rejects.
  MONGODB_URI: z.string().regex(/^mongodb(\+srv)?:\/\/\S+$/, 'must be a mongodb:// URI'),
  REDIS_URL: z.string().regex(/^rediss?:\/\/\S+$/, 'must be a redis:// URI'),
  BODY_LIMIT: z
    .string()
    .regex(/^\d+(b|kb|mb)$/, 'must be a size such as 512kb or 1mb')
    .default('1mb'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  // Scans one worker process runs at the same time.
  SCAN_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  // Longest a single scan job may run before it is stopped and retried.
  SCAN_JOB_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(600_000),
  SCAN_EXTRACT_MEMORY_MB: z.coerce.number().int().min(256).default(2_048),
  // Reviews one worker process runs at once.
  REVIEW_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  // Reviews of one repo that run at once, across every worker; the rest of that repo's reviews
  // wait their turn, so a burst of PRs on one repo does not use every review slot.
  REVIEW_CONCURRENCY_PER_REPO: z.coerce.number().int().min(1).max(32).default(2),
  // Longest a review run waits for the PR repo's brain to reach the PR base before it goes ahead.
  REVIEW_BASE_WAIT_MS: z.coerce.number().int().min(0).default(300_000),
  // Longest a single review run may execute before it is stopped and retried.
  REVIEW_JOB_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(900_000),
  // Type-checks of consumers' uses at risk: on or off, repos left out, and the budget.
  REVIEW_TYPE_CHECKS: z.enum(['on', 'off']).default('on'),
  REVIEW_CONSUMER_REVIEW: z.enum(['on', 'off']).default('on'),
  REVIEW_TYPE_CHECK_EXCLUDE: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((r) => r.trim())
        .filter((r) => r !== ''),
    ),
  REVIEW_TYPE_CHECK_MAX_CONSUMERS: z.coerce.number().int().min(1).max(100).default(10),
  REVIEW_TYPE_CHECK_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(60_000),
  REVIEW_TYPE_CHECK_TOTAL_MS: z.coerce.number().int().min(1_000).default(300_000),
  REVIEW_TYPE_CHECK_MEMORY_MB: z.coerce.number().int().min(256).default(1_024),
  // Where mypy is installed (`pip install --target`); the worker image has it at /opt/mypy. It runs
  // under PYTHON_BIN. Empty leaves Python consumers' uses at risk.
  REVIEW_TYPE_CHECK_MYPY_PATH: z.string().default('/opt/mypy'),
  // Bearer token for the admin endpoints (until session auth). At least 32 printable characters,
  // for example `openssl rand -hex 32`. Without it those endpoints answer 503 instead of running open.
  ADMIN_TOKEN: z
    .string()
    .regex(/^[\x21-\x7e]{32,512}$/, 'must be 32 to 512 printable characters without spaces')
    .optional(),
  // Where browsers reach the hub (scheme and host only). It is the address in emailed sign-in links
  // and the only `Origin` a signed-in change is accepted from. Defaults to this machine on PORT; set
  // it behind a reverse proxy.
  PUBLIC_URL: z.url().optional(),
  // A session ends after this long without a request, and in any case after SESSION_MAX_HOURS.
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(1).max(1_440).default(60),
  SESSION_MAX_HOURS: z.coerce.number().int().min(1).max(168).default(8),
  // How often tracked branches are compared with the brain, to catch pushes whose webhook never
  // arrived. 0 turns polling off (webhooks only).
  POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .refine((n) => n === 0 || n >= 60_000, 'must be 0 (off) or at least 60000')
    .default(300_000),
  // Branch lookups made at the same time during one poll.
  POLL_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
  // When the nightly reconciliation runs (UTC, five-field cron). Empty turns it off.
  RECONCILE_CRON: z
    .string()
    .trim()
    .regex(/^([0-9*/,-]+ +){4}[0-9*/,-]+$|^$/, 'must be a five-field cron expression, or empty')
    .default('0 3 * * *'),
  // Each night rescans 1/N of the repos, so every repo is fully rescanned every N days.
  RECONCILE_CYCLE_DAYS: z.coerce.number().int().min(1).max(60).default(7),
  // The merge gate defaults for every repo (a repo file or an admin override can differ). Blocking mode
  // fails the check for what REVIEW_GATE_FAIL_ON lists. The override label is not read yet.
  // Hard limit: the most tokens (input and output, every role) one review run may spend. 0 is no limit.
  REVIEW_MAX_TOKENS_PER_RUN: z.coerce.number().int().min(0).max(100_000_000).default(1_000_000),
  // Hard limit: the model names a provider may use. Empty allows any. A repo cannot change it.
  REVIEW_ALLOWED_MODELS: z
    .string()
    .trim()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== ''),
    ),
  // Hard limit: path patterns whose content is never sent to a model. A repo cannot change it.
  REVIEW_BLOCKED_PATHS: z
    .string()
    .trim()
    .default(
      '**/.env,**/.env.*,**/*.pem,**/*.key,**/*.p12,**/*.pfx,**/id_rsa*,**/id_ed25519*,**/.npmrc,**/credentials*.json,**/secrets/**',
    )
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== ''),
    ),
  REVIEW_GATE_MODE: z.enum(['advisory', 'blocking']).default('advisory'),
  REVIEW_GATE_FAIL_ON: z
    .string()
    .trim()
    .default('breaks_now,inrepo_high')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== ''),
    )
    .pipe(z.array(z.enum(FAIL_ON_VALUES))),
  REVIEW_GATE_AT_RISK: z.enum(AT_RISK_VALUES).default('warn'),
  REVIEW_GATE_STALE_BRAIN: z.enum(['use_last_good', 'fail']).default('use_last_good'),
  // How long a blocking review may wait for a verdict, and what its check does then: `open` ends
  // it neutral so an outage never stops merges, `closed` ends it failure.
  REVIEW_GATE_TIMEOUT_MINUTES: z.coerce
    .number()
    .int()
    .min(TIMEOUT_MINUTES.min)
    .max(TIMEOUT_MINUTES.max)
    .default(TIMEOUT_MINUTES.default),
  REVIEW_GATE_ON_TIMEOUT: z.enum(ON_TIMEOUT_VALUES).default('open'),
  REVIEW_GATE_OVERRIDE_LABEL: z.string().trim().default('cross-repo-ack'),
  // Inline comments on the diff, on by default. The one summary comment is always posted.
  REVIEW_INLINE_COMMENTS: z.enum(INLINE_COMMENTS_VALUES).default('enabled'),
  // Whether the review summary of a repo with no review prompt says that one is available in the hub.
  REVIEW_RECOMMEND_PROMPTS: z.enum(RECOMMEND_PROMPTS_VALUES).default('enabled'),
  // The Python that parses `.py` files in a process of its own. A
  // name looked up on the path, or a full path. It is run with no environment and never through a shell.
  PYTHON_BIN: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine((v) => !/[\0\r\n]/.test(v), 'must be a program name or a path')
    .default('python3'),
  RETENTION_BRAIN_VERSIONS: z.coerce.number().int().min(2).max(10_000).default(20),
  RETENTION_SCAN_JOBS_DAYS: z.coerce.number().int().min(1).max(3_650).default(30),
  RETENTION_DEAD_SCAN_JOBS_DAYS: z.coerce.number().int().min(1).max(3_650).default(90),
  RETENTION_DELETED_REPO_DAYS: z.coerce.number().int().min(1).max(3_650).default(15),
  // Encrypts the secrets kept in MongoDB (git host credentials). 32 random bytes, base64; it must
  // live outside the database, such as a mounted secret. `pnpm secrets generate-key` makes one.
  SECRETS_ENCRYPTION_KEY: z
    .string()
    .refine(isValidKey, 'must be 32 random bytes encoded as base64')
    .optional(),
  // Older keys that can still decrypt, comma-separated, while secrets are re-encrypted.
  SECRETS_ENCRYPTION_KEY_PREVIOUS: z
    .string()
    .refine(
      (list) => list.split(',').every((k) => k.trim() === '' || isValidKey(k.trim())),
      'must be comma-separated keys, each 32 random bytes encoded as base64',
    )
    .optional(),
  // GitHub's API: github.com's, or a GitHub Enterprise Server's (https://host/api/v3). Add that
  // server's host to ALLOWED_GIT_HOSTS too.
  GITHUB_API_URL: z
    .url({ protocol: /^https$/, hostname: z.regexes.domain })
    .default('https://api.github.com'),
  // Hosts repos may be cloned from, and the only hosts reachable on a private network.
  ALLOWED_GIT_HOSTS: z
    .string()
    .default('github.com')
    .transform((list) =>
      list
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter((h) => h !== ''),
    )
    .pipe(
      z
        .array(
          z
            .string()
            .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/, 'must be host names such as github.com'),
        )
        .min(1),
    ),
});

export interface Config {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly port: number;
  readonly logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  readonly mongodbUri: string;
  readonly redisUrl: string;
  readonly bodyLimit: string;
  readonly rateLimit: { readonly windowMs: number; readonly max: number };
  readonly trustProxy: number;
  readonly github: { readonly apiUrl: string };
  /** Base64 keys for the secret store; the current one is absent when secrets are not set up. */
  readonly secrets: { readonly encryptionKey?: string; readonly previousKeys: readonly string[] };
  readonly scan: {
    readonly concurrency: number;
    readonly jobTimeoutMs: number;
    readonly extractMemoryMb: number;
  };
  readonly review: {
    readonly concurrency: number;
    readonly concurrencyPerRepo: number;
    readonly baseWaitMs: number;
    readonly jobTimeoutMs: number;
    /** Whether a review with a model reads the code of the repos that talk to the PR's. */
    readonly consumerReview: boolean;
    /** Type-checks of consumers' uses at risk. */
    readonly typeChecks: {
      readonly enabled: boolean;
      readonly excludeRepos: readonly string[];
      readonly maxConsumers: number;
      readonly timeoutMs: number;
      readonly totalMs: number;
      readonly memoryMb: number;
      /** Where mypy is installed; empty when there is none. */
      readonly mypyPath: string;
    };
    /** Hard limits: platform settings no repo can override. */
    readonly limits: {
      readonly allowedModels: readonly string[];
      readonly blockedPaths: readonly string[];
      readonly maxTokensPerRun: number;
    };
    /** The merge gate defaults; a repo can differ. */
    readonly gate: {
      readonly mode: 'advisory' | 'blocking';
      readonly failOn: readonly FailOn[];
      readonly atRisk: AtRisk;
      readonly staleBrain: 'use_last_good' | 'fail';
      readonly timeoutMinutes: number;
      readonly onTimeout: OnTimeout;
      readonly overrideLabel: string;
    };
    /** Whether reviews place inline comments; a repo can differ. */
    readonly inlineComments: InlineComments;
    /** Whether the summary of a repo with no review prompt points to the recommended one. */
    readonly recommendPrompts: RecommendPrompts;
  };
  /** Where browsers reach the hub (scheme and host only). */
  readonly publicUrl: string;
  readonly session: {
    readonly idleMs: number;
    readonly maxMs: number;
    /** False only for a hub reached over plain http on this machine. */
    readonly cookieSecure: boolean;
  };
  /** The bearer token of the admin endpoints; absent when none is set up. */
  readonly adminToken?: string;
  /** Change detection besides webhooks (architecture: Change detection). */
  readonly sync: {
    readonly pollIntervalMs: number;
    readonly pollConcurrency: number;
    readonly reconcileCron: string;
    readonly reconcileCycleDays: number;
  };
  /** Lower-case host names repos may be cloned from; see `UrlPolicy`. */
  /** What is kept and for how long (architecture: Data and retention). */
  readonly retention: {
    readonly brainVersions: number;
    readonly scanJobsDays: number;
    readonly deadScanJobsDays: number;
    readonly deletedRepoDays: number;
  };
  /** The Python that parses `.py` files (`PYTHON_BIN`). */
  readonly pythonBin: string;
  readonly allowedGitHosts: readonly string[];
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** `PUBLIC_URL`, or this machine on `PORT` when it is not set; problems go to `issues`. */
function readPublicUrl(e: z.infer<typeof envSchema>, issues: string[]): string {
  const fallback = `http://localhost:${String(e.PORT)}`;
  if (e.PUBLIC_URL === undefined) return fallback;
  const url = new URL(e.PUBLIC_URL);
  const bare = url.pathname === '/' && url.search === '' && url.hash === '' && url.username === '';
  const secure =
    url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
  if (bare && secure) return url.origin;
  issues.push('PUBLIC_URL: must be https (http only for localhost) with no path, query or login');
  return fallback;
}

/** Parses the environment once at start-up; throws ConfigError so the app refuses to start. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    // Messages only, never the values: a URI may carry credentials.
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  }
  const e = result.data;
  const issues: string[] = [];
  const publicUrl = readPublicUrl(e, issues);
  if (issues.length > 0) throw new ConfigError(issues);
  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    mongodbUri: e.MONGODB_URI,
    redisUrl: e.REDIS_URL,
    bodyLimit: e.BODY_LIMIT,
    rateLimit: { windowMs: e.RATE_LIMIT_WINDOW_MS, max: e.RATE_LIMIT_MAX },
    trustProxy: e.TRUST_PROXY,
    github: { apiUrl: e.GITHUB_API_URL.replace(/\/$/, '') },
    secrets: {
      ...(e.SECRETS_ENCRYPTION_KEY !== undefined && { encryptionKey: e.SECRETS_ENCRYPTION_KEY }),
      previousKeys: (e.SECRETS_ENCRYPTION_KEY_PREVIOUS ?? '')
        .split(',')
        .map((k) => k.trim())
        .filter((k) => k !== ''),
    },
    scan: {
      concurrency: e.SCAN_CONCURRENCY,
      jobTimeoutMs: e.SCAN_JOB_TIMEOUT_MS,
      extractMemoryMb: e.SCAN_EXTRACT_MEMORY_MB,
    },
    review: {
      concurrency: e.REVIEW_CONCURRENCY,
      concurrencyPerRepo: e.REVIEW_CONCURRENCY_PER_REPO,
      baseWaitMs: e.REVIEW_BASE_WAIT_MS,
      jobTimeoutMs: e.REVIEW_JOB_TIMEOUT_MS,
      consumerReview: e.REVIEW_CONSUMER_REVIEW === 'on',
      typeChecks: {
        enabled: e.REVIEW_TYPE_CHECKS === 'on',
        excludeRepos: e.REVIEW_TYPE_CHECK_EXCLUDE,
        maxConsumers: e.REVIEW_TYPE_CHECK_MAX_CONSUMERS,
        timeoutMs: e.REVIEW_TYPE_CHECK_TIMEOUT_MS,
        totalMs: e.REVIEW_TYPE_CHECK_TOTAL_MS,
        memoryMb: e.REVIEW_TYPE_CHECK_MEMORY_MB,
        mypyPath: e.REVIEW_TYPE_CHECK_MYPY_PATH,
      },
      limits: {
        allowedModels: e.REVIEW_ALLOWED_MODELS,
        blockedPaths: e.REVIEW_BLOCKED_PATHS,
        maxTokensPerRun: e.REVIEW_MAX_TOKENS_PER_RUN,
      },
      gate: {
        mode: e.REVIEW_GATE_MODE,
        failOn: e.REVIEW_GATE_FAIL_ON,
        atRisk: e.REVIEW_GATE_AT_RISK,
        staleBrain: e.REVIEW_GATE_STALE_BRAIN,
        timeoutMinutes: e.REVIEW_GATE_TIMEOUT_MINUTES,
        onTimeout: e.REVIEW_GATE_ON_TIMEOUT,
        overrideLabel: e.REVIEW_GATE_OVERRIDE_LABEL,
      },
      inlineComments: e.REVIEW_INLINE_COMMENTS,
      recommendPrompts: e.REVIEW_RECOMMEND_PROMPTS,
    },
    ...(e.ADMIN_TOKEN !== undefined && { adminToken: e.ADMIN_TOKEN }),
    publicUrl,
    session: {
      idleMs: e.SESSION_IDLE_MINUTES * 60_000,
      maxMs: e.SESSION_MAX_HOURS * 3_600_000,
      cookieSecure: publicUrl.startsWith('https:'),
    },
    sync: {
      pollIntervalMs: e.POLL_INTERVAL_MS,
      pollConcurrency: e.POLL_CONCURRENCY,
      reconcileCron: e.RECONCILE_CRON,
      reconcileCycleDays: e.RECONCILE_CYCLE_DAYS,
    },
    retention: {
      brainVersions: e.RETENTION_BRAIN_VERSIONS,
      scanJobsDays: e.RETENTION_SCAN_JOBS_DAYS,
      deadScanJobsDays: e.RETENTION_DEAD_SCAN_JOBS_DAYS,
      deletedRepoDays: e.RETENTION_DELETED_REPO_DAYS,
    },
    pythonBin: e.PYTHON_BIN,
    allowedGitHosts: e.ALLOWED_GIT_HOSTS,
  };
}

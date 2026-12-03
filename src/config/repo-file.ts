import { parseDocument } from 'yaml';
import { z } from 'zod';
import { compareText, sha256Of } from '../lib/hash.js';
import { parseRef } from '../git/url.js';
import {
  AT_RISK_VALUES,
  FAIL_ON_VALUES,
  INLINE_COMMENTS_VALUES,
  ON_TIMEOUT_VALUES,
  TIMEOUT_MINUTES,
  isFailOn,
} from './gate-values.js';
import { hasControlCharacters } from '../lib/text.js';

/** Far above any real config; keeps a hostile file from costing the hub much to read. */
export const MAX_REPO_CONFIG_BYTES = 64 * 1024;
export const REPO_CONFIG_FILE = '.cross-repo-ai-review.yml';
const MAX_ALIASES = 50;
const MAX_MESSAGE = 300;

const text = (max: number) => z.string().min(1).max(max);

/** A path or glob inside the repo; never absolute and never leaving it. */
const repoPath = text(500).refine(
  (p) =>
    !p.startsWith('/') &&
    !p.includes('\\') &&
    !hasControlCharacters(p) &&
    !p.split('/').includes('..'),
  'must be a path inside the repo',
);
const trackedBranch = text(255).refine((b) => {
  try {
    parseRef(b);
    return true;
  } catch {
    return false;
  }
}, 'must be a plain branch name');
const httpUrl = text(500).refine((u) => {
  try {
    return ['http:', 'https:'].includes(new URL(u).protocol);
  } catch {
    return false;
  }
}, 'must be an http or https URL');

/** Strict objects report unknown keys, which a parse then downgrades to warnings. */
function shape(strict: boolean) {
  const object = <T extends z.ZodRawShape>(fields: T) =>
    strict ? z.strictObject(fields) : z.object(fields);
  return object({
    version: z.literal(1),
    trackedBranch: trackedBranch.optional(),
    languages: z
      .array(z.string().regex(/^[a-z][a-z0-9+#-]{0,30}$/))
      .max(20)
      .optional(),
    // Each extractor has its own options; the ones that name files are checked here.
    extractors: z
      .record(
        z.string().regex(/^[a-z][a-z0-9-]{0,50}$/),
        z.looseObject({
          enabled: z.boolean().optional(),
          config: repoPath.optional(),
          specs: z.array(repoPath).max(50).optional(),
          path: repoPath.optional(),
          dialect: text(50).optional(),
          // Schema files attached to an event (`asyncapi`): `family:name`, as the brain names it.
          schemas: z
            .array(
              z.strictObject({
                path: repoPath,
                event: z.string().regex(/^[a-z]{2,20}:\S{1,200}$/, 'must be family:name'),
              }),
            )
            .max(100)
            .optional(),
        }),
      )
      .optional(),
    identity: object({
      federationName: text(200).optional(),
      urls: z.array(httpUrl).max(100).optional(),
      envVars: z
        .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,199}$/))
        .max(100)
        .optional(),
      databases: z.array(text(200)).max(100).optional(),
    }).optional(),
    expose: object({
      include: z.array(repoPath).max(100).optional(),
      exclude: z.array(repoPath).max(100).optional(),
    }).optional(),
    gate: object({
      mode: z.enum(['advisory', 'blocking']).optional(),
      failOn: z
        .array(z.string().regex(/^[a-z][a-z0-9_]{0,50}$/))
        .max(20)
        .optional(),
      atRisk: z.enum(AT_RISK_VALUES).optional(),
      staleBrain: z.enum(['use_last_good', 'fail']).optional(),
      timeoutMinutes: z.number().int().min(TIMEOUT_MINUTES.min).max(TIMEOUT_MINUTES.max).optional(),
      onTimeout: z.enum(ON_TIMEOUT_VALUES).optional(),
      overrideLabel: z
        .string()
        .regex(/^[A-Za-z0-9 ._:/-]{1,100}$/)
        .optional(),
    }).optional(),
    comments: object({
      inline: z.enum(INLINE_COMMENTS_VALUES).optional(),
    }).optional(),
    notify: object({
      channel: z
        .string()
        .regex(/^(slack|teams):\/\/\S{1,280}$/)
        .optional(),
    }).optional(),
    owners: z.union([text(200), z.array(text(200)).max(20)]).optional(),
  });
}

const strictSchema = shape(true);
const lenientSchema = shape(false);
export type RepoConfig = z.infer<typeof lenientSchema>;

export interface ConfigIssue {
  /** Where in the file, as `gate.mode`; empty for the file as a whole. */
  path: string;
  message: string;
}

export type RepoConfigResult =
  | {
      ok: true;
      config: RepoConfig;
      /** Things worth fixing that do not stop the file being used, such as keys this hub does not know. */
      warnings: ConfigIssue[];
      /** Of the parsed config, so reordering keys or editing comments does not change it. */
      hash: string;
    }
  | { ok: false; errors: ConfigIssue[]; hash: string };

/**
 * Reads a repo's `.cross-repo-ai-review.yml` (architecture: Configuration). The text is
 * untrusted: it is parsed as plain data, never evaluated, with a size limit and a cap on
 * aliases, and the result says what is wrong without echoing the file's values. A file with
 * errors is not used (the platform default applies and the errors are shown); unknown keys only
 * warn, so a repo written for a newer hub still works on an older one.
 */
export function parseRepoConfig(source: string): RepoConfigResult {
  const fail = (...errors: ConfigIssue[]): RepoConfigResult => ({
    ok: false,
    errors,
    hash: sha256Of({ invalid: source.slice(0, MAX_REPO_CONFIG_BYTES) }),
  });
  if (Buffer.byteLength(source) > MAX_REPO_CONFIG_BYTES)
    return fail({ path: '', message: `The file is larger than ${MAX_REPO_CONFIG_BYTES} bytes` });

  const doc = parseDocument(source, { schema: 'core', uniqueKeys: true, logLevel: 'silent' });
  if (doc.errors.length > 0)
    return fail(
      ...doc.errors.slice(0, 5).map((e) => ({
        path: '',
        message: `YAML ${e.code}${e.linePos ? ` at line ${String(e.linePos[0].line)}` : ''}`,
      })),
    );
  let raw: unknown;
  try {
    raw = doc.toJS({ maxAliasCount: MAX_ALIASES });
  } catch {
    return fail({ path: '', message: 'The file uses too many YAML aliases' });
  }
  if (raw === null || raw === undefined) return fail({ path: '', message: 'The file is empty' });
  if (typeof raw !== 'object' || Array.isArray(raw))
    return fail({ path: '', message: 'The file must be a mapping of settings' });

  const strict = strictSchema.safeParse(raw);
  if (strict.success) return ok(strict.data, []);
  const issues = strict.error.issues;
  const errors = issues.filter((i) => i.code !== 'unrecognized_keys');
  if (errors.length > 0) return fail(...errors.map(toIssue));
  const lenient = lenientSchema.parse(raw);
  return ok(lenient, issues.map(toIssue));
}

function ok(parsed: RepoConfig, warnings: ConfigIssue[]): RepoConfigResult {
  // A `failOn` value this hub does not know is left out with a warning, so a repo written for a
  // newer hub keeps working on an older one (like an unknown key). The message counts them and
  // does not repeat what the file said.
  const listed = parsed.gate?.failOn ?? [];
  const known = listed.filter(isFailOn);
  const config: RepoConfig =
    known.length === listed.length || parsed.gate === undefined
      ? parsed
      : { ...parsed, gate: { ...parsed.gate, failOn: known } };
  const unknown = listed.length - known.length;
  const all =
    unknown === 0
      ? warnings
      : [
          ...warnings,
          {
            path: 'gate.failOn',
            message: `${String(unknown)} ${unknown === 1 ? 'value is' : 'values are'} not known and ${unknown === 1 ? 'was' : 'were'} ignored. Use ${FAIL_ON_VALUES.join(', ')}`,
          },
        ];
  // The channel its owners are told on is the admin's to set, on the repo in the hub.
  const ignored: ConfigIssue[] =
    parsed.notify?.channel === undefined
      ? []
      : [
          {
            path: 'notify.channel',
            message:
              'Ignored: the Slack or Teams channel of a repo is set by an admin on the repo in the hub, not in this file.',
          },
        ];
  return { ok: true, config, warnings: [...all, ...ignored], hash: sha256Of(config) };
}

function toIssue(issue: z.core.$ZodIssue): ConfigIssue {
  const message =
    issue.code === 'unrecognized_keys'
      ? `Unknown ${issue.keys.length === 1 ? 'key' : 'keys'}: ${issue.keys.join(', ')}`
      : issue.message;
  return {
    path: issue.path.map(String).join('.'),
    message: message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}…` : message,
  };
}

/** The issues of a result in a stable order, for display and tests. */
export function sortIssues(issues: readonly ConfigIssue[]): ConfigIssue[] {
  return [...issues].sort(
    (a, b) => compareText(a.path, b.path) || compareText(a.message, b.message),
  );
}

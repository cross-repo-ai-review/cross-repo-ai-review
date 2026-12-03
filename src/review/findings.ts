import { CONFIDENCES, OUTCOMES, STAGES } from './finding-analytics.js';
import { z } from 'zod';
import type { ImpactReport } from '../brain/impact.js';
import { DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { sha256Of } from '../lib/hash.js';
import { hasControlCharacters } from '../lib/text.js';
import { repoIdSchema } from '../lib/repo-id.js';
import { scanShaSchema } from '../jobs/scan-jobs.js';

export const FINDING_CATEGORIES = [
  'cross_repo_breaking',
  'static',
  'security',
  'unit_test',
  'integration',
  /** Two open PRs that are each fine alone and break together; made by code from their deltas. */
  'pr_conflict',
  /** A new use of something the provider does not expose; made by code from the PR's delta. */
  'missing_use',
  /** A place in another repo that names something the PR takes away, found by the name search. */
  'unlinked_reference',
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

export const SEVERITIES = ['high', 'medium', 'low'] as const;
export const FIX_KINDS = ['backward-compatible', 'consumer-update'] as const;

/** Text from the model is untrusted: bounded, and a title is one line. Comments escape it again. */
const oneLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !hasControlCharacters(value), 'must be one line without control characters');
const text = (max: number) => z.string().min(1).max(max);
const path = oneLine(1_000);
const line = z.number().int().min(1);

const MAX_CONSUMERS = 200;
const MAX_FIXES = 5;

/**
 * What the agent returns for one finding (architecture: Review agent, Example finding). Strict:
 * a key the schema does not know is an error, so a prompt can never widen the schema
 * (architecture: Configuration, What a prompt can do). `contractId` ties a cross-repo finding to
 * the deterministic change it explains; the model copies it from the changed contracts.
 */
export const agentFindingSchema = z
  .object({
    category: z.enum(FINDING_CATEGORIES),
    severity: z.enum(SEVERITIES),
    title: oneLine(200),
    contractId: oneLine(500).optional(),
    provider: z
      .object({
        repo: repoIdSchema,
        path,
        line,
        /** Which version of the file `line` is a line of: `base` for a contract the PR removed. */
        side: z.enum(['base', 'head']).optional(),
      })
      .strict(),
    consumers: z
      .array(
        z
          .object({
            repo: repoIdSchema,
            path,
            line,
            verdict: z.enum(['breaks-now', 'breaks-on-upgrade', 'at-risk', 'breaks-tests']),
            /** Set by code when a compiler confirmed the break. */
            verified: z
              .object({ by: z.enum(['tsc', 'mypy']), message: z.string().min(1).max(400) })
              .strict()
              .optional(),
            /**
             * What the impact analyser made of this use, set by code after the scan and never
             * changing `verdict`: the verdict is computed by code (architecture: Security).
             */
            ai: z
              .object({
                assessment: z.enum(['breaks', 'safe', 'unsure']),
                reason: z.string().min(1).max(400),
                /**
                 * Set by code after the verifier: `confirmed` when the second check found the
                 * code supports the note, `unconfirmed` when it could not (the note is then
                 * `unsure`). Absent when no second check was made.
                 */
                check: z.enum(['confirmed', 'unconfirmed']).optional(),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(MAX_CONSUMERS)
      .default([]),
    reason: text(2_000),
    /**
     * For a finding a model reported about the repo's own code: set by code after a second look.
     * `confirmed` when the code around the line supports it, `unconfirmed` when it could not be
     * checked or the check could not settle it (the severity is then capped).
     */
    check: z.enum(['confirmed', 'unconfirmed']).optional(),
    fixes: z
      .array(
        z.object({ repo: repoIdSchema, kind: z.enum(FIX_KINDS), snippet: text(4_000) }).strict(),
      )
      .max(MAX_FIXES)
      .default([]),
  })
  .strict();
export type AgentFinding = z.infer<typeof agentFindingSchema>;

/** The agent's whole answer: a list, so one bad finding does not hide the rest (see `readFindings`). */
export const MAX_FINDINGS = 100;

/** A finding as stored: the agent's fields plus where it was found and what it was found against. */
export const findingDocSchema = agentFindingSchema.extend({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  /** The run's key (`review_runs` is unique on it). */
  repo: repoIdSchema,
  pr: z.number().int().min(1),
  headSha: scanShaSchema,
  /** Stable across pushes of one PR; see `fingerprintOf`. */
  fingerprint: z.string().min(1),
  /** The snapshot the run read, so the evidence can be opened as it was. */
  brainVersions: z.array(z.object({ repoId: z.string(), version: z.number().int().min(1) })),
  verified: z.boolean(),
  githubCommentId: z.number().int().optional(),
  /**
   * How sure the finding is, where it would break, and what became of it (architecture: Analytics).
   * New findings always have them. They are optional only so a finding stored before they existed
   * still reads: it counts as an outcome nobody recorded.
   */
  confidence: z.enum(CONFIDENCES).optional(),
  estimatedStage: z.enum(STAGES).optional(),
  outcome: z.enum(OUTCOMES).optional(),
  /** When the outcome last changed. */
  outcomeAt: z.date().optional(),
  /**
   * The lifecycle across the reviews of one PR. `review` is the review of the run
   * that holds this finding, `firstReview` the first review of the PR that found this problem
   * (carried from the earlier heads), and `reopened` says an earlier head had it fixed and a later
   * one found it again. When a later head no longer has it and the outcome becomes `fixed`,
   * `fixedInSha` and `fixedInReview` say which head and review saw it gone. A finding stored before
   * these existed has none: it counts as found in review 1.
   */
  review: z.number().int().min(1).optional(),
  firstReview: z.number().int().min(1).optional(),
  reopened: z.boolean().optional(),
  fixedInSha: scanShaSchema.optional(),
  fixedInReview: z.number().int().min(1).optional(),
  createdAt: z.date(),
});
export type FindingDoc = z.infer<typeof findingDocSchema>;

/**
 * Validates the agent's list one finding at a time, so a finding the model got wrong is dropped
 * and reported without taking the good ones with it.
 */
export function readFindings(raw: unknown): { findings: AgentFinding[]; rejected: string[] } {
  if (!Array.isArray(raw)) return { findings: [], rejected: ['the answer is not a list'] };
  const findings: AgentFinding[] = [];
  const rejected: string[] = [];
  raw.slice(0, MAX_FINDINGS).forEach((item: unknown, index) => {
    const parsed = agentFindingSchema.safeParse(item);
    if (parsed.success) findings.push(parsed.data);
    else
      rejected.push(
        `finding ${index}: ${parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join('.') || 'value'}: ${i.message}`)
          .join('; ')}`,
      );
  });
  if (raw.length > MAX_FINDINGS) rejected.push(`only the first ${MAX_FINDINGS} findings are read`);
  return { findings, rejected };
}

/**
 * The same problem on the next push of a PR must get the same fingerprint, so line numbers and
 * the consumer list (which shrinks as consumers are fixed) are left out. A cross-repo finding is
 * identified by the contract it is about; any other by its title.
 */
export function fingerprintOf(finding: AgentFinding): string {
  const subject = finding.contractId ?? finding.title.toLowerCase().replace(/\s+/g, ' ').trim();
  return sha256Of({
    category: finding.category,
    repo: finding.provider.repo,
    path: finding.provider.path,
    subject,
  });
}

/** What the evidence check holds findings against: facts the code found, never the model's claims. */
export interface Evidence {
  /** The PR's repo: every finding is about it. */
  repo: string;
  /** Per changed contract: where it was, where it is, and the call sites the impact step found. */
  changes: ReadonlyMap<string, ChangeEvidence>;
  /** Files the PR changed; the only places an in-repo finding may point at. */
  changedFiles: ReadonlySet<string>;
}

interface ChangeEvidence {
  locations: ReadonlySet<string>;
  usages: ReadonlySet<string>;
}

const at = (path: string, line: number) => `${path}:${String(line)}`;
const useKey = (repo: string, path: string, line: number) => `${repo}\u0000${at(path, line)}`;

export function evidenceOf(
  repo: string,
  report: Pick<ImpactReport, 'changes'>,
  changedFiles: ReadonlySet<string>,
): Evidence {
  const changes = new Map<string, ChangeEvidence>();
  for (const change of report.changes) {
    const locations = new Set<string>();
    for (const side of [change.before, change.after])
      if (side) locations.add(at(side.location.path, side.location.line));
    const usages = new Set<string>();
    for (const consumer of [...change.consumers, ...(change.transitive ?? [])])
      for (const usage of consumer.usages)
        usages.add(useKey(consumer.repo, usage.path, usage.line));
    changes.set(change.contractId, { locations, usages });
  }
  return { repo, changes, changedFiles };
}

export type EvidenceResult = { ok: true } | { ok: false; reason: string };

/**
 * "No evidence, no comment" (architecture: Review agent, Keeping it accurate). A cross-repo
 * finding must name a contract that changed in this PR, point at where it is, and name only call
 * sites the impact step found; an in-repo finding must point into a file the PR changed. Verdicts
 * are not compared: the impact analyser may judge a use better or worse than the scan did.
 */
export function checkEvidence(finding: AgentFinding, evidence: Evidence): EvidenceResult {
  const fail = (reason: string): EvidenceResult => ({ ok: false, reason });
  if (finding.provider.repo !== evidence.repo)
    return fail(`the provider repo is not the PR's repo ${evidence.repo}`);

  if (finding.category !== 'cross_repo_breaking') {
    return evidence.changedFiles.has(finding.provider.path)
      ? { ok: true }
      : fail(`${finding.provider.path} is not a file the PR changed`);
  }
  if (finding.contractId === undefined) return fail('a cross-repo finding names no contract');
  const change = evidence.changes.get(finding.contractId);
  if (change === undefined) return fail(`${finding.contractId} did not change in this PR`);
  if (!change.locations.has(at(finding.provider.path, finding.provider.line)))
    return fail('the provider location is not where the contract is or was');
  if (finding.consumers.length === 0) return fail('a cross-repo finding names no consumer');
  const unknown = finding.consumers.find((c) => !change.usages.has(useKey(c.repo, c.path, c.line)));
  if (unknown) return fail(`no such use found: ${unknown.repo} ${at(unknown.path, unknown.line)}`);
  return { ok: true };
}

/** The findings that pass the check, and why each other one does not. */
export function keepEvidenced(
  findings: readonly AgentFinding[],
  evidence: Evidence,
): { kept: AgentFinding[]; dropped: { finding: AgentFinding; reason: string }[] } {
  const kept: AgentFinding[] = [];
  const dropped: { finding: AgentFinding; reason: string }[] = [];
  for (const finding of findings) {
    const result = checkEvidence(finding, evidence);
    if (result.ok) kept.push(finding);
    else dropped.push({ finding, reason: result.reason });
  }
  return { kept, dropped };
}

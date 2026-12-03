import { AUDIT_OUTCOMES } from '../audit/audit-log.js';
import { BRAIN_STATES } from '../brain/documents.js';
import { CANDIDATE_REASONS } from '../brain/suggestions.js';
import { VERDICTS } from '../brain/impact.js';
import { SCAN_STATUSES, SCAN_TYPES } from '../jobs/scan-jobs.js';
import { CONFIDENCES, OUTCOMES, STAGES } from '../review/finding-analytics.js';
import { FINDING_CATEGORIES, FIX_KINDS, SEVERITIES } from '../review/findings.js';
import { FAIL_ON_VALUES } from '../config/gate-values.js';
import { REVIEW_STATUSES } from '../review/runs.js';
import { z } from '../lib/zod.js';
import { REPO_ID_PATTERN } from '../lib/repo-id.js';

// What the hub service answers with (architecture: Brain API, hub reads). The shapes are zod
// schemas so the API layer can publish them in OpenAPI; they live here, with the services that
// build them, because a service must not import from the API layer above it.

export const repoId = z
  .string()
  .regex(REPO_ID_PATTERN)
  .openapi({ description: 'The repo id the admin registered it under.', example: 'host' });

export const scanJobSchema = z
  .object({
    repoId,
    sha: z.string(),
    type: z.enum(SCAN_TYPES),
    status: z.enum(SCAN_STATUSES),
    attempts: z.number().int(),
    error: z
      .object({ code: z.string(), message: z.string() })
      .optional()
      .openapi({ description: 'The last failure, while the scan waits for a retry or is dead.' }),
    brainVersion: z.number().int().optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    startedAt: z.iso.datetime().optional(),
    finishedAt: z.iso.datetime().optional(),
  })
  .openapi('ScanJob');

const sha = z.string().openapi({ example: 'abcdef1234567890abcdef1234567890abcdef12' });
const prRef = z.object({ repo: z.string(), pr: z.number().int(), headSha: sha });

export const reviewSummarySchema = z
  .object({
    repo: repoId,
    pr: z.number().int().min(1).openapi({ description: 'The pull request number.' }),
    headSha: sha.openapi({ description: 'The commit of the PR that was reviewed.' }),
    headRef: z.string().optional().openapi({
      description: 'The branch the PR was opened from; `owner:branch` for a PR from a fork.',
    }),
    baseRef: z.string().optional().openapi({ description: 'The branch the PR targets.' }),
    status: z.enum(REVIEW_STATUSES).openapi({
      description:
        '`superseded` means a newer push to the PR replaced it, `cancelled` means the PR was closed, `skipped` and `failed` carry a `reason`.',
    }),
    verdict: z.enum(VERDICTS).optional().openapi({
      description:
        'The worst verdict over the changes the PR makes. Absent until the review gets that far.',
    }),
    findings: z
      .number()
      .int()
      .min(0)
      .openapi({ description: 'How many findings the review kept.' }),
    reason: z.object({ code: z.string(), message: z.string() }).optional(),
    wouldBlock: z.boolean().optional().openapi({
      description:
        'A repo in blocking mode would have failed this review, whatever mode the repo is in. Absent until the review finished.',
    }),
    blockedBy: z.array(z.enum(FAIL_ON_VALUES)).optional().openapi({
      description:
        'The `failOn` reasons that were found, kept whether or not the check was then let through. Absent when nothing would fail the check.',
    }),
    override: z
      .object({
        by: z.string().openapi({ description: 'The GitHub login that added the override label.' }),
        at: z.iso.datetime(),
        label: z.string(),
        allowed: z.boolean().openapi({
          description:
            'The person may override: write or admin access to the repo, and not a bot. A refused attempt is kept too, with its `reason`.',
        }),
        permission: z
          .string()
          .optional()
          .openapi({ description: 'The access they have on the repo.' }),
        reason: z
          .string()
          .optional()
          .openapi({ description: 'Why it did not count, when `allowed` is false.' }),
      })
      .optional()
      .openapi({
        description:
          'The override label was added to the PR at this head. A new push is a new run, so it never carries over.',
      }),
    timedOutAt: z.iso.datetime().optional().openapi({
      description:
        "The gate's wait for a verdict ran out and its check was ended as not reviewed. The run carries on, and if it finishes its own check replaces that one.",
    }),
    durationMs: z.number().int().optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().optional(),
  })
  .openapi('ReviewSummary');
export const reviewsPageSchema = z
  .object({
    items: z.array(reviewSummarySchema),
    nextCursor: z.string().nullable(),
    total: z.number().int().min(0).openapi({
      description: 'How many reviews match the search and filters, across all pages.',
    }),
  })
  .openapi('ReviewsPage');

const reviewFindingSchema = z
  .object({
    fingerprint: z.string().openapi({ description: 'Stable across pushes of one PR.' }),
    confidence: z.enum(CONFIDENCES).optional().openapi({
      description:
        '`high` when the review verified the finding and it names a use found in code, otherwise `possible`. `proven` is for a failed sandboxed type-check, which is not built yet, so nothing sets it. Absent on a finding stored before this field existed.',
    }),
    estimatedStage: z.enum(STAGES).optional().openapi({
      description:
        'Where a break would show up first, estimated from the contract kind: `consumer-build`, `deploy` or `runtime`. An estimate, not proof it would have got that far. Absent for a finding about no contract.',
    }),
    outcome: z.enum(OUTCOMES).optional().openapi({
      description:
        '`open` while the PR is open. `fixed` when a later push no longer has it, `overridden` when the override label let it through, `merged_unresolved` when the PR merged with it still open, `closed_unmerged` when the PR closed without merging. `superseded` when a newer push still has the same finding, which carries it on, so it is counted once. `dismissed` is reserved and nothing sets it yet. Absent on a finding stored before outcomes were kept.',
    }),
    outcomeAt: z.iso
      .datetime()
      .optional()
      .openapi({ description: 'When the outcome last changed.' }),
    category: z.enum(FINDING_CATEGORIES),
    severity: z.enum(SEVERITIES),
    title: z.string(),
    contractId: z.string().optional(),
    provider: z.object({
      repo: z.string(),
      path: z.string(),
      line: z.number().int(),
      side: z.enum(['base', 'head']).optional(),
    }),
    consumers: z.array(
      z.object({
        repo: z.string(),
        path: z.string(),
        line: z.number().int(),
        verdict: z.enum(['breaks-now', 'breaks-on-upgrade', 'at-risk', 'breaks-tests']),
        verified: z
          .object({ by: z.enum(['tsc', 'mypy']), message: z.string() })
          .optional()
          .openapi({
            description:
              "Present when a compiler confirmed the break: `tsc` (TypeScript) or `mypy`, and the compiler's message. The verdict is then a break, where the scan alone could only say at risk.",
          }),
        ai: z
          .object({
            assessment: z.enum(['breaks', 'safe', 'unsure']),
            reason: z.string(),
            check: z.enum(['confirmed', 'unconfirmed']).optional(),
          })
          .optional(),
      }),
    ),
    reason: z.string(),
    check: z.enum(['confirmed', 'unconfirmed']).optional(),
    fixes: z.array(z.object({ repo: z.string(), kind: z.enum(FIX_KINDS), snippet: z.string() })),
    verified: z.boolean().openapi({ description: 'The finding was checked by a second look.' }),
    commented: z.boolean().openapi({ description: 'A comment about it was posted on the PR.' }),
  })
  .openapi('ReviewFinding');

export const reviewDetailSchema = reviewSummarySchema
  // The list counts the findings, the detail lists them: same name, so leave the count out.
  .omit({ findings: true })
  .extend({
    baseSha: sha.optional(),
    stackedOn: z
      .number()
      .int()
      .optional()
      .openapi({ description: 'The PR this one is stacked on.' }),
    brainVersions: z.array(z.object({ repoId: z.string(), version: z.number().int() })).openapi({
      description:
        'The brain version of every repo the review read, so the evidence can be opened as it was.',
    }),
    brainBehind: z.boolean().optional().openapi({
      description:
        'The review went ahead although the PR repo brain had not reached the base commit.',
    }),
    repoReview: z.enum(['skipped', 'loaded', 'unreadable', 'ran']).optional(),
    repoReviewNote: z.string().optional(),
    aiFailed: z.string().optional().openapi({
      description:
        'The error code of a model step that was asked and failed (a provider that could not be reached, say). The review still succeeded on the scan alone, and its comment and check say the AI part is missing. Absent when the model did not fail.',
    }),
    tokens: z.object({ input: z.number().int(), output: z.number().int() }).optional(),
    modelCalls: z.array(
      z.object({
        role: z.string(),
        prompt: z.string(),
        provider: z.string(),
        model: z.string(),
        inputTokens: z.number().int(),
        outputTokens: z.number().int(),
        durationMs: z.number().int(),
      }),
    ),
    changes: z
      .array(
        z.object({
          contractId: z.string(),
          name: z.string(),
          kind: z.string(),
          change: z.enum(['removed', 'added', 'changed']),
          severity: z.enum(['breaking', 'risky', 'safe']),
          path: z.string().optional(),
          line: z.number().int().optional(),
        }),
      )
      .openapi({ description: 'The contracts the PR changes.' }),
    conflictsWith: z.array(prRef),
    dependsOn: z.array(prRef),
    reruns: z.number().int().optional(),
    prClosedAt: z.iso.datetime().optional(),
    findings: z.array(reviewFindingSchema).openapi({ description: 'Worst first.' }),
  })
  .openapi('ReviewDetail');

export const brainSummarySchema = z.object({
  state: z.enum(['unscanned', ...BRAIN_STATES]).openapi({
    description:
      '`unscanned` before the first scan finishes; `updating` while a worker holds the lock; `stale` after a failed update (the current version is still readable).',
  }),
  version: z.number().int().nullable().openapi({ description: 'The version readers use.' }),
  commitSha: z.string().nullable(),
  updatedAt: z.iso.datetime().nullable(),
});

const repoSummaryShape = {
  repoId,
  host: z.string().openapi({ example: 'github' }),
  gitUrl: z.string(),
  trackedBranch: z.string(),
  enabled: z.boolean(),
  localOnly: z.boolean().openapi({
    description:
      'True when no code of this repo may be sent to an external model provider (set with `PATCH /repos/{repoId}`).',
  }),
  reviewPromptUrl: z.string().nullable().openapi({
    description:
      'Where the repo review prompt is; `null` when the repo has none (the repo review is skipped).',
  }),
  deletedAt: z.iso.datetime().nullable().openapi({
    description:
      'When the repo was deleted; `null` for a repo that is not. A deleted repo is hidden everywhere and can be restored until `purgeAt`.',
  }),
  purgeAt: z.iso.datetime().nullable().openapi({
    description:
      'When the nightly clean-up removes a deleted repo for good (setting `retention.deletedRepoDays`); `null` for a repo that is not deleted.',
  }),
  brain: brainSummarySchema,
  recommendedPrompt: z.boolean().openapi({
    description:
      'True when the hub can offer a recommended review prompt for this repo: it has none, is not deleted, and its detected stack has at least one reviewed block. `GET /repos/{repoId}/recommended-review-prompt` returns it.',
  }),
};

export const repoSummarySchema = z.object(repoSummaryShape).openapi('RepoSummary');
export const recommendedPromptSchema = z
  .object({
    repoId,
    state: z.enum(['available', 'already-set', 'nothing-matched', 'not-scanned']).openapi({
      description:
        '`available`: `build` holds the prompt. `already-set`: the repo has a review prompt. `nothing-matched`: no reviewed block fits its stack. `not-scanned`: the repo has no stack yet, so nothing can be built.',
    }),
    build: z
      .object({
        id: z.string().openapi({
          description: 'A short hash of the text: the same text is the same build.',
          example: '3f2a9c10b7d4e581',
        }),
        source: z.literal('blocks').openapi({
          description: 'Built from the reviewed criteria blocks, with no model.',
        }),
        text: z.string().openapi({
          description:
            'The prompt, as plain text. Show it as text, never as HTML. Its first line says which blocks and versions it was built from.',
        }),
        chars: z.number().int().min(1),
        onlyGeneral: z.boolean().openapi({
          description:
            "Only blocks that apply to every repo matched: nothing in the prompt is about this repo's stack.",
        }),
        blocks: z
          .array(
            z.object({
              id: z.string(),
              version: z.number().int(),
              category: z.enum(['static', 'security', 'unit_test', 'integration']),
              sources: z.array(z.object({ url: z.string(), readAt: z.string() })),
            }),
          )
          .openapi({
            description:
              'The blocks the prompt was built from, with the pages each was written from and the day they were read.',
          }),
        leftOut: z.array(z.string()).openapi({
          description:
            'Blocks that matched but did not fit the length limit, the lowest priority first.',
        }),
        suggestedPath: z.string().openapi({ example: '.github/review-prompt.md' }),
        suggestedUrl: z.string().nullable().openapi({
          description:
            'Where that file will be on the tracked branch, as a page address the hub can read, once it is merged. `null` when the host is not GitHub: use the address your host gives.',
        }),
      })
      .optional()
      .openapi({ description: 'Present only when `state` is `available`.' }),
  })
  .openapi('RecommendedReviewPrompt');
export type RecommendedPromptView = z.infer<typeof recommendedPromptSchema>;

export const reviewPromptCheckSchema = z
  .object({
    repoId,
    url: z.string().openapi({
      description: 'The address that was checked, as it was given.',
    }),
    state: z.enum(['readable', 'unreadable']).openapi({
      description:
        '`readable`: the hub can read it as a review would. `unreadable`: it cannot, and `reason` says why in a sentence. Nothing is saved either way.',
    }),
    reason: z.string().optional().openapi({
      description: 'Why it cannot be read. Only when `state` is `unreadable`.',
    }),
    source: z.enum(['repo', 'external']).optional().openapi({
      description:
        '`repo` when the address is a file of this very repo, read from its tracked branch (never from a pull request), `external` for any other `https` address.',
    }),
    bytes: z.number().int().min(1).optional(),
    hash: z.string().optional().openapi({
      description: 'The SHA-256 of the text, which a review records with its result.',
    }),
    marker: z
      .discriminatedUnion('kind', [
        z.object({
          kind: z.literal('recommended'),
          blocks: z.array(z.object({ id: z.string(), version: z.number().int() })),
        }),
        z.object({ kind: z.literal('none') }),
      ])
      .optional()
      .openapi({
        description:
          'What the first line says: built by the hub from these blocks (`recommended`), or neither (`none`: written by hand or edited past recognition).',
      }),
    matchesRecommended: z.boolean().optional().openapi({
      description:
        'True when the text is exactly the prompt the hub recommends for the repo now, apart from space at its ends: adopted without a change.',
    }),
  })
  .openapi('ReviewPromptCheck');
export type ReviewPromptCheck = z.infer<typeof reviewPromptCheckSchema>;

export const deletionPreviewSchema = z
  .object({
    repoId,
    usedBy: z.array(z.object({ repoId, contracts: z.number().int().min(1) })).openapi({
      description:
        'Repos that use something this repo provides, with how many of its contracts they use. Deleting the repo leaves their uses unlinked.',
    }),
    uses: z.array(z.object({ repoId, contracts: z.number().int().min(1) })).openapi({
      description: 'Repos this repo uses something of, with how many contracts.',
    }),
    openReviews: z.number().int().min(0).openapi({
      description:
        'Reviews of this repo that are waiting or running. Deleting the repo stops them.',
    }),
    queuedScans: z.number().int().min(0),
    runningScans: z.number().int().min(0).openapi({
      description:
        'A running scan finishes, but its result stays hidden. It also blocks removing the repo for good.',
    }),
    keepDays: z.number().int().min(1).openapi({
      description: 'How many days the repo can be restored (setting `retention.deletedRepoDays`).',
    }),
  })
  .openapi('DeletionPreview');
export const reposPageSchema = z
  .object({
    items: z.array(repoSummarySchema),
    nextCursor: z.string().nullable(),
    total: z.number().int().min(0).openapi({
      description: 'How many repos match the search, across all pages.',
    }),
  })
  .openapi('ReposPage');

export const contractSummarySchema = z
  .object({
    contractId: z.string().openapi({
      description:
        'The stable id of the contract, usable as `contractId` on `GET /api/v1/consumers`.',
      example: 'account:component:./Account#Page',
    }),
    providerRepo: repoId.openapi({ description: 'The repo that provides it.' }),
    kind: z.string().openapi({ example: 'component' }),
    consumerRepos: z.number().int().min(1).openapi({ description: 'How many repos use it.' }),
    uses: z
      .number()
      .int()
      .min(1)
      .openapi({ description: 'How many places in those repos use it.' }),
  })
  .openapi('ContractSummary');
export const contractsPageSchema = z
  .object({
    items: z.array(contractSummarySchema),
    nextCursor: z.string().nullable(),
    total: z.number().int().min(0).openapi({
      description: 'How many contracts match the search and filter, across all pages.',
    }),
  })
  .openapi('ContractsPage');

export const countsSchema = z.object({
  exposes: z.number().int(),
  consumes: z.number().int(),
  problems: z.number().int(),
});

export const repoDetailSchema = z
  .object({
    ...repoSummaryShape,
    scannedAt: z.iso.datetime().nullable(),
    counts: countsSchema.nullable().openapi({
      description: 'What the current version exposes, consumes and could not read.',
    }),
    stack: z
      .object({
        packages: z.array(
          z.object({
            path: z.string(),
            languages: z.array(z.string()),
            runtimes: z.array(z.string()),
            frameworks: z.array(z.string()),
            bundler: z.string().optional(),
            federation: z.string().optional(),
            packageManager: z.string().optional(),
            extractors: z.array(z.string()),
          }),
        ),
        unsupported: z.array(z.string()).openapi({
          description:
            'Technologies detected in the repo that no extractor reads yet, for example `deployment-config`. Nothing in them is in the brain, so a use of this repo from them is not seen.',
          example: ['deployment-config'],
        }),
      })
      .nullable()
      .openapi({ description: 'What the latest scan detected, per package.' }),
    recentScans: z.array(scanJobSchema),
  })
  .openapi('RepoDetail');

export const versionSchema = z
  .object({
    version: z.number().int(),
    commitSha: z.string(),
    scannedAt: z.iso.datetime(),
    current: z.boolean().openapi({ description: 'The version readers use now.' }),
    counts: countsSchema,
    extractorVersions: z.record(z.string(), z.string()),
    parserVersions: z.record(z.string(), z.string()),
  })
  .openapi('BrainVersionSummary');
export const versionsPageSchema = z
  .object({
    items: z.array(versionSchema),
    nextCursor: z.string().nullable(),
    total: z.number().int().min(0).openapi({
      description: 'How many versions the repo has, across all pages.',
    }),
  })
  .openapi('VersionsPage');

export const problemSchema = z
  .object({
    path: z
      .string()
      .openapi({ description: 'Repo-relative path of the file.', example: 'src/App.tsx' }),
    message: z.string().openapi({ example: 'Unexpected token at line 12' }),
  })
  .openapi('RepoProblem');
export const problemsPageSchema = z
  .object({
    version: z.number().int().nullable().openapi({
      description:
        'The brain version the problems are of (the current one). `null` for a repo not scanned yet.',
    }),
    items: z.array(problemSchema),
    nextCursor: z.string().nullable(),
    total: z.number().int().min(0).openapi({
      description: 'How many problems match the search, across all pages.',
    }),
  })
  .openapi('RepoProblemsPage');

export const scansPageSchema = z
  .object({
    items: z.array(scanJobSchema),
    nextCursor: z.string().nullable(),
    total: z.number().int().min(0).openapi({
      description: 'How many scans match the search and filters, across all pages.',
    }),
  })
  .openapi('ScansPage');

export const auditEntrySchema = z
  .object({
    id: z.string(),
    actor: z.string().openapi({ example: 'admin-token' }),
    action: z.string().openapi({ example: 'repo.register' }),
    target: z.object({ type: z.string(), id: z.string() }),
    reason: z.string().optional(),
    outcome: z.enum(AUDIT_OUTCOMES).openapi({
      description:
        '`started` is written before the action; one that stays `started` did not finish.',
    }),
    error: z.object({ code: z.string() }).optional(),
    requestId: z.string(),
    ip: z.string().optional(),
    details: z.record(z.string(), z.unknown()).optional(),
    at: z.iso.datetime(),
    finishedAt: z.iso.datetime().optional(),
  })
  .openapi('AuditEntry');
export const auditPageSchema = z
  .object({
    items: z.array(auditEntrySchema),
    nextCursor: z.string().nullable(),
    total: z.number().int().min(0).openapi({
      description: 'How many entries match the search and filters, across all pages.',
    }),
  })
  .openapi('AuditPage');

/** Sent by the UI with every change it makes with its session; scripts using the admin token do not need it. */
export const repoSuggestionSchema = z
  .object({
    container: z.string().openapi({
      description: 'The federation name the declaring repos load it by. Often not the repo name.',
      example: 'account',
    }),
    declaredBy: z
      .array(
        z.object({
          repoId,
          path: z.string().openapi({ example: 'vite.config.js' }),
          line: z.number().int().min(1),
        }),
      )
      .openapi({ description: 'Where tracked repos declare it as a remote.' }),
    entryUrls: z.array(z.string()).openapi({
      description:
        'Entry URLs the declaring repos give for it, in any mode. These are deployment addresses, not git URLs: they say where to look, not which repository to add.',
      example: ['https://mf-lab-account.pages.dev/remoteEntry.js'],
    }),
    candidates: z
      .array(
        z.object({
          repoId,
          reason: z.enum(CANDIDATE_REASONS).openapi({
            description:
              'Why an already registered repo with this name is offered: `disabled`, `not-scanned`, or `different-container` (scanned, but exposes no container of this name).',
          }),
        }),
      )
      .openapi({
        description:
          'Registered repos whose id matches the container name, ignoring case, `-`, `_` and `.`. Empty when none does, which is common: names often differ.',
      }),
  })
  .openapi('RepoSuggestion');
export const repoSuggestionsPageSchema = z
  .object({ items: z.array(repoSuggestionSchema), nextCursor: z.string().nullable() })
  .openapi('RepoSuggestionsPage');

export type DeletionPreview = z.infer<typeof deletionPreviewSchema>;
export type RepoSummary = z.infer<typeof repoSummarySchema>;
export type RepoDetail = z.infer<typeof repoDetailSchema>;
export type ScanJobView = z.infer<typeof scanJobSchema>;
export type VersionsPage = z.infer<typeof versionsPageSchema>;
export type RepoSuggestionsPage = z.infer<typeof repoSuggestionsPageSchema>;
export type ContractsPage = z.infer<typeof contractsPageSchema>;
export type ReviewsPage = z.infer<typeof reviewsPageSchema>;
export type ReviewDetail = z.infer<typeof reviewDetailSchema>;
export type ProblemsPage = z.infer<typeof problemsPageSchema>;
export type ReposPage = z.infer<typeof reposPageSchema>;
export type ScansPage = z.infer<typeof scansPageSchema>;
export type AuditPage = z.infer<typeof auditPageSchema>;

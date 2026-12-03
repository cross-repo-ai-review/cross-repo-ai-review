import { HOST_ID_PATTERN } from '../../brain/documents.js';
import { AUDIT_SORTS } from '../../audit/audit-log.js';
import { VERDICTS } from '../../brain/impact.js';
import { REVIEW_SORTS, REVIEW_STATUSES } from '../../review/runs.js';
import { SCAN_SORTS, SCAN_STATUSES, SCAN_TYPES, scanShaSchema } from '../../jobs/scan-jobs.js';
import { repoId, scanJobSchema } from '../../services/hub-views.js';
import { CONTRACT_SORTS, REPO_SORTS } from '../../brain/store.js';
import { SORT_ORDERS } from '../../lib/list-query.js';
import { z } from '../../lib/zod.js';

const pagination = {
  limit: z.coerce.number().int().min(1).max(200).default(50).openapi({
    description: 'Items per page.',
  }),
  cursor: z.string().min(1).max(2_000).optional().openapi({
    description: 'The `nextCursor` of the previous page.',
  }),
};

export const repoParamsSchema = z.object({ repoId });
export const pageQuerySchema = z.object(pagination);

/** What a table asks for: a page, what to find and the order. */
export const searchQuery = {
  q: z.string().trim().min(1).max(100).optional().openapi({
    description: 'Only rows whose name contains this text, ignoring case.',
  }),
  order: z.enum(SORT_ORDERS).default('asc').openapi({ description: 'Sort direction.' }),
};
export const reposQuerySchema = z.object({
  ...pagination,
  ...searchQuery,
  deleted: z.enum(['true', 'false']).optional().openapi({
    description:
      '`true` lists the deleted repos that wait to be restored or removed, instead of the others.',
  }),
  sort: z.enum(REPO_SORTS).default('repoId').openapi({
    description:
      'What to sort by: the repo id, the tracked branch, or whether the repo is switched on. Ties are broken by repo id.',
  }),
});
export const contractsQuerySchema = z.object({
  ...pagination,
  ...searchQuery,
  q: searchQuery.q.openapi({
    description: 'Only contracts whose id contains this text, ignoring case.',
  }),
  sort: z.enum(CONTRACT_SORTS).default('consumerRepos').openapi({
    description:
      'What to sort by: the contract id, the repo that provides it, its kind, how many repos use it (default) or how many places use it. Ties are broken by contract id.',
  }),
  order: z.enum(SORT_ORDERS).default('desc').openapi({
    description: 'Sort direction. The most used first by default.',
  }),
  providerRepo: repoId
    .optional()
    .openapi({ description: 'Only the contracts this repo provides.' }),
});
export const reviewsQuerySchema = z.object({
  ...pagination,
  q: searchQuery.q.openapi({
    description: 'Only reviews whose repo, branch or commit contains this text, ignoring case.',
  }),
  sort: z.enum(REVIEW_SORTS).default('updatedAt').openapi({
    description:
      'What to sort by: when the review last changed (default), when it was started, the repo, the PR number, its status or its verdict. Ties are broken by when it was started.',
  }),
  order: z.enum(SORT_ORDERS).default('desc').openapi({
    description: 'Sort direction. Newest first by default.',
  }),
  repo: repoId.optional().openapi({ description: 'Only the reviews of PRs in this repo.' }),
  status: z.enum(REVIEW_STATUSES).optional(),
  verdict: z.enum(VERDICTS).optional(),
});
export const reviewParamsSchema = z.object({
  repo: repoId,
  pr: z.coerce.number().int().min(1),
  headSha: scanShaSchema,
});
export const PROBLEM_SORTS = ['path', 'message'] as const;
export const problemsQuerySchema = z.object({
  ...pagination,
  ...searchQuery,
  q: searchQuery.q.openapi({
    description: 'Only problems whose file path or message contains this text, ignoring case.',
  }),
  sort: z.enum(PROBLEM_SORTS).default('path').openapi({
    description:
      'What to sort by: the file path (default) or the message. Ties keep the order the scan found them in.',
  }),
});
export const scansQuerySchema = z.object({
  ...pagination,
  q: searchQuery.q.openapi({
    description: 'Only scans whose repo id or commit contains this text, ignoring case.',
  }),
  sort: z.enum(SCAN_SORTS).default('updatedAt').openapi({
    description:
      'What to sort by: when the scan last changed (default), when it was queued, the repo id, its status or its attempts. Ties are broken by id.',
  }),
  order: z.enum(SORT_ORDERS).default('desc').openapi({
    description: 'Sort direction. Newest first by default, unlike the other lists.',
  }),
  repoId: repoId.optional().openapi({ description: 'Only the scans of this repo.' }),
  status: z.enum(SCAN_STATUSES).optional().openapi({
    description: '`dead` lists the scans that failed for good and need someone to look.',
  }),
});
export const auditQuerySchema = z.object({
  ...pagination,
  q: searchQuery.q.openapi({
    description: 'Only entries whose person, action or target contains this text, ignoring case.',
  }),
  sort: z.enum(AUDIT_SORTS).default('at').openapi({
    description:
      'What to sort by: when it happened (default), the person, the action or the outcome. Ties are broken by the order the entries were written.',
  }),
  order: z.enum(SORT_ORDERS).default('desc').openapi({
    description: 'Sort direction. Newest first by default, unlike the other lists.',
  }),
  actor: z.string().min(1).max(200).optional(),
  action: z.string().min(1).max(64).optional().openapi({ example: 'repo.register' }),
  targetId: z.string().min(1).max(300).optional().openapi({
    description: 'Only entries about this target, for example a repo id.',
  }),
});

/** The optional reason an admin gives for a delete, restore or removal. */
export const repoChangeBodySchema = z.object({ reason: z.string().min(1).max(1_000).optional() });

/** What a request to run a review again answers. */
export const reviewRerunSchema = z
  .object({
    repo: repoId,
    pr: z.number().int().min(1),
    headSha: scanShaSchema,
    status: z.literal('pending'),
    reruns: z.number().int().min(1).openapi({
      description: 'How many times this review has been run again, this request included.',
    }),
  })
  .openapi('ReviewRerun');

/** What a check of a review prompt address needs. */
export const checkReviewPromptBodySchema = z.object({
  url: z.string().min(1).max(2_048).openapi({
    description:
      'The address to check: a page of the file in the repo (`https://github.com/acme/web/blob/main/.github/review-prompt.md`) or any other `https` address.',
  }),
  reason: z.string().min(1).max(1_000).optional(),
});

export const csrfHeaderSchema = z.object({
  'x-csrf-token': z.string().optional().openapi({
    description:
      "The `csrfToken` from `GET /api/v1/me`. Required for a change made with the session cookie, along with an `Origin` header equal to the hub's address; not needed with the admin token.",
  }),
});

const reason = z.string().min(1).max(1_000).optional().openapi({
  description: 'Why, in your words; kept in the audit log.',
  example: 'Onboarding the checkout team',
});

export const createRepoBodySchema = z
  .object({
    repoId: repoId.openapi({
      description:
        'Letters, digits, `.`, `_` and `-`, 1 to 100 characters. It cannot be changed later.',
    }),
    gitUrl: z.string().min(1).max(2_000).openapi({
      description:
        'The clone URL, on a host the hub allows (`ALLOWED_GIT_HOSTS`), without credentials.',
      example: 'https://github.com/acme/host.git',
    }),
    trackedBranch: z.string().min(1).max(500).openapi({ example: 'main' }),
    host: z.string().regex(HOST_ID_PATTERN).optional().openapi({
      description: 'The git-host adapter. Defaults to `github`.',
      example: 'github',
    }),
    reviewPromptUrl: z.string().min(1).max(2_048).optional().openapi({
      description:
        'Where the repo review prompt is: any public https URL. Leave out when the repo has none.',
    }),
    reason,
  })
  .strict()
  .openapi('CreateRepoRequest');

export const updateRepoBodySchema = z
  .object({
    gitUrl: z.string().min(1).max(2_000).optional(),
    trackedBranch: z.string().min(1).max(500).optional(),
    enabled: z.boolean().optional().openapi({
      description: 'False stops scanning and change detection for the repo; its brain is kept.',
    }),
    localOnly: z.boolean().optional().openapi({
      description:
        'True: no code of this repo is ever sent to an external model provider, whatever a role is mapped to. False lifts it.',
    }),
    reviewPromptUrl: z.string().min(1).max(2_048).nullable().optional().openapi({
      description: 'A new prompt URL, or `null` to say the repo has none.',
    }),
    reason,
  })
  .strict()
  .refine(
    (body) =>
      body.gitUrl !== undefined ||
      body.trackedBranch !== undefined ||
      body.enabled !== undefined ||
      body.localOnly !== undefined ||
      body.reviewPromptUrl !== undefined,
    { message: 'give at least one of gitUrl, trackedBranch, enabled, localOnly, reviewPromptUrl' },
  )
  .openapi('UpdateRepoRequest');

export const enqueueScanBodySchema = z
  .object({
    sha: scanShaSchema.optional().openapi({
      description: 'The full commit to scan. Defaults to the head of the tracked branch.',
    }),
    type: z.enum(SCAN_TYPES).default('incremental'),
    force: z.boolean().default(false).openapi({
      description: 'Run a scan again that already succeeded or died.',
    }),
    reason,
  })
  .strict()
  .openapi('EnqueueScanRequest');

export const scanRequestedSchema = z
  .object({
    accepted: z.boolean().openapi({
      description:
        'False when that scan is running, or already succeeded or died, and `force` was not set; `scan` shows its state. A scan still waiting in the queue is `true`: it is put on the queue again, which does nothing if it is there.',
    }),
    scan: scanJobSchema,
  })
  .openapi('ScanRequested');

export type CreateRepoBody = z.infer<typeof createRepoBodySchema>;
export type UpdateRepoBody = z.infer<typeof updateRepoBodySchema>;
export type EnqueueScanBody = z.infer<typeof enqueueScanBodySchema>;

// The response shapes belong to the services that build them; they are published from here.
export {
  auditPageSchema,
  contractsPageSchema,
  problemsPageSchema,
  reviewDetailSchema,
  reviewsPageSchema,
  repoDetailSchema,
  reposPageSchema,
  repoSuggestionSchema,
  repoSuggestionsPageSchema,
  deletionPreviewSchema,
  recommendedPromptSchema,
  reviewPromptCheckSchema,
  repoSummarySchema,
  scansPageSchema,
  versionsPageSchema,
  type AuditPage,
  type RepoDetail,
  type ReposPage,
  type RepoSuggestionsPage,
  type RepoSummary,
  type ScanJobView,
  type ScansPage,
  type VersionsPage,
} from '../../services/hub-views.js';

import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import type { z } from 'zod';
import { errorResponseSchema } from '../schemas/error.js';
import {
  auditPageSchema,
  contractsPageSchema,
  contractsQuerySchema,
  problemsPageSchema,
  problemsQuerySchema,
  reviewDetailSchema,
  reviewParamsSchema,
  reviewRerunSchema,
  reviewsPageSchema,
  reviewsQuerySchema,
  csrfHeaderSchema,
  createRepoBodySchema,
  enqueueScanBodySchema,
  deletionPreviewSchema,
  recommendedPromptSchema,
  reviewPromptCheckSchema,
  checkReviewPromptBodySchema,
  repoChangeBodySchema,
  repoSummarySchema,
  scanRequestedSchema,
  updateRepoBodySchema,
  auditQuerySchema,
  pageQuerySchema,
  reposQuerySchema,
  repoDetailSchema,
  repoParamsSchema,
  reposPageSchema,
  repoSuggestionsPageSchema,
  scansPageSchema,
  scansQuerySchema,
  versionsPageSchema,
} from './schemas.js';

// A request carries either: the admin token (scripts, always the admin role) or the session cookie
// of a signed-in person (their role).
export const security: Record<string, string[]>[] = [{ adminToken: [] }, { sessionCookie: [] }];
export const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: errorResponseSchema } },
});
export const guarded = {
  401: error('No credentials, or a wrong admin token (`UNAUTHORIZED`)'),
  429: error('Too many wrong tokens from this address (`RATE_LIMITED`)'),
};
export const forbidden = {
  403: error(
    'The signed-in role does not allow this (`FORBIDDEN`), or the person must first choose a password (`PASSWORD_CHANGE_REQUIRED`)',
  ),
};
/** Writes made with a session also need the CSRF token and the hub's own origin. */
export const changeForbidden = {
  403: error(
    "The signed-in role does not allow this (`FORBIDDEN`), the person must first choose a password (`PASSWORD_CHANGE_REQUIRED`), or a change made with a session did not carry its CSRF token and the hub's `Origin` (`CSRF_REJECTED`)",
  ),
};
const ok = (description: string, schema: z.ZodType) => ({
  200: { description, content: { 'application/json': { schema } } },
});

export const jsonBody = (schema: z.ZodType) => ({
  required: true as const,
  content: { 'application/json': { schema } },
});

/**
 * The admin UI's reads and changes. Every operation needs the admin token or a signed-in session:
 * reads any role, the audit log the admin or auditor role, changes the admin role.
 */
export function registerHubPaths(registry: OpenAPIRegistry): void {
  registry.registerComponent('securitySchemes', 'adminToken', {
    type: 'http',
    scheme: 'bearer',
    description:
      "The hub's `ADMIN_TOKEN`, sent as `Authorization: Bearer <token>`. For scripts and for when sign-in is down: it always acts as the admin role, is recorded in the audit log as `admin-token`, and needs no CSRF token. People sign in instead (`sessionCookie`).",
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/repos',
    tags: ['hub'],
    summary: 'The repos the hub tracks',
    description:
      'The registered repos, with where each brain stands, for a table: `q` finds repos whose id or clone URL contains the text, `sort` and `order` choose the order (repo id by default), and the page holds `limit` repos. `nextCursor` is opaque and leads to the next page, `null` on the last; `total` counts all the repos that match, so a table can show how many there are.',
    security,
    request: { query: reposQuerySchema },
    responses: {
      ...ok('A page of repos', reposPageSchema),
      400: error('Invalid query or cursor (`VALIDATION_FAILED`, `INVALID_CURSOR`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/suggestions/repos',
    tags: ['hub'],
    summary: 'Repos to add: remotes that tracked repos load and nobody provides',
    description:
      'For Setup. Each suggestion is a Module Federation remote that tracked repos declare but no tracked repo provides, with where it is declared, the entry URLs given for it, and registered repos whose id matches its name (switched off, not scanned yet, or scanned but exposing another container name). The hub cannot name the git repository behind a remote, because an entry URL is where it is deployed, and container names often differ from repo names, so `candidates` is often empty. Sorted by container; pages of `limit`.',
    security,
    request: { query: pageQuerySchema },
    responses: {
      ...ok('A page of suggestions', repoSuggestionsPageSchema),
      400: error('Invalid query or cursor (`VALIDATION_FAILED`, `INVALID_CURSOR`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/repos/{repoId}',
    tags: ['hub'],
    summary: 'One repo, its current brain and its latest scans',
    security,
    request: { params: repoParamsSchema },
    responses: {
      ...ok('The repo', repoDetailSchema),
      400: error('Invalid repo id (`VALIDATION_FAILED`)'),
      404: error('No such repo (`REPO_NOT_FOUND`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/repos/{repoId}/problems',
    tags: ['hub'],
    summary: 'The files the latest scan could not read',
    description:
      "The problems of the repo's current brain version: a file with a syntax error or syntax no extractor knows, which counts as not fully read (`counts.problems` of `GET /api/v1/repos/{repoId}` is how many). `q` finds problems whose path or message contains the text, `sort` and `order` choose the order (by path, ascending, by default). `nextCursor` is opaque and leads to the next page, `null` on the last; `total` counts all that match. A repo that was never scanned answers an empty list with `version: null`. A cursor only fits the same `q`, `sort` and `order`. For technologies that no extractor reads at all, see `stack.unsupported` of the repo.",
    security,
    request: { params: repoParamsSchema, query: problemsQuerySchema },
    responses: {
      ...ok('A page of problems', problemsPageSchema),
      400: error('Invalid query or cursor (`VALIDATION_FAILED`, `INVALID_CURSOR`)'),
      404: error('No such repo (`REPO_NOT_FOUND`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/repos/{repoId}/versions',
    tags: ['hub'],
    summary: 'The brain versions of a repo, newest first',
    description:
      'Includes proposed versions that were never made current; `current` marks the one readers use.',
    security,
    request: { params: repoParamsSchema, query: pageQuerySchema },
    responses: {
      ...ok('A page of versions', versionsPageSchema),
      400: error('Invalid query or cursor (`VALIDATION_FAILED`, `INVALID_CURSOR`)'),
      404: error('No such repo (`REPO_NOT_FOUND`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/contracts',
    tags: ['hub'],
    summary: 'The contracts that repos use',
    description:
      'The starting point of "who uses this?": every contract (a component, function, module or other export) that at least one repo uses, with the repo that provides it and how many repos and places use it. `q` finds contracts whose id contains the text, `providerRepo` keeps those one repo provides, `sort` and `order` choose the order (the most used first by default). `nextCursor` is opaque and leads to the next page, `null` on the last; `total` counts all that match. Then ask `GET /api/v1/consumers?contractId=` who uses one. A contract nobody uses is not listed. A cursor only fits the same filters, `q`, `sort` and `order`.',
    security,
    request: { query: contractsQuerySchema },
    responses: {
      ...ok('A page of contracts', contractsPageSchema),
      400: error('Invalid query or cursor (`VALIDATION_FAILED`, `INVALID_CURSOR`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/reviews',
    tags: ['hub'],
    summary: 'Pull request reviews, newest change first',
    description:
      'One row per review run: a pull request at one commit. Filter by repo, `status` or `verdict`, `q` finds reviews whose repo, branch or commit contains the text, `sort` and `order` choose the order, and the page holds `limit` reviews. `findings` counts what the review kept. `nextCursor` is opaque and leads to the next page, `null` on the last; `total` counts all that match. A cursor only fits the same filters, `q`, `sort` and `order`.',
    security,
    request: { query: reviewsQuerySchema },
    responses: {
      ...ok('A page of reviews', reviewsPageSchema),
      400: error('Invalid query or cursor (`VALIDATION_FAILED`, `INVALID_CURSOR`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/reviews/{repo}/{pr}/{headSha}',
    tags: ['hub'],
    summary: 'One review, with its findings and the evidence behind them',
    description:
      'The review of one pull request at one commit: its status and verdict, the contracts the PR changes, every finding (worst first) with the provider and consumer places, the reason, the checks and the suggested fixes, the brain versions the review read, the model calls it made and what they cost, and the other PRs it conflicts with or depends on.',
    security,
    request: { params: reviewParamsSchema },
    responses: {
      ...ok('The review', reviewDetailSchema),
      400: error('Invalid path (`VALIDATION_FAILED`)'),
      404: error('No such review (`REVIEW_NOT_FOUND`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/repos/{repoId}/review-prompt/check',
    tags: ['hub'],
    summary: 'Check that a review prompt can be read',
    description:
      'Reads the review prompt at an address the way a review would, with the same loader: a file of this repo from its tracked branch (never from a pull request), any other `https` address through the safe fetcher (public addresses only, 64 KiB at most). It answers `readable` with the size, the hash and what the first line says it was built from, or `unreadable` with the reason. It saves nothing: save the address with `PATCH /repos/{repoId}` once it is readable. The attempt is recorded in the audit log with the address (no query) and never the text.',
    security,
    request: {
      params: repoParamsSchema,
      headers: csrfHeaderSchema,
      body: jsonBody(checkReviewPromptBodySchema),
    },
    responses: {
      ...ok('The result of the check', reviewPromptCheckSchema),
      400: error('Invalid body (`VALIDATION_FAILED`)'),
      404: error('No such repo, or it is deleted (`REPO_NOT_FOUND`)'),
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/reviews/{repo}/{pr}/{headSha}/rerun',
    tags: ['hub'],
    summary: 'Run a review again',
    description:
      'Puts the review back on the queue so its comment and check catch up with the brain as it is now. Only the newest review of an open pull request can be run again, once it has finished or was skipped because its baseline could not be compared (`REVIEW_BASELINE_NOT_COMPARABLE`, the brains were scanned by other tool versions). A skipped review starts over and reads the current brain versions. Posting is idempotent, so the same head changes only what the comment says. The optional `reason` is recorded in the audit log.',
    security,
    request: {
      params: reviewParamsSchema,
      headers: csrfHeaderSchema,
      body: jsonBody(repoChangeBodySchema),
    },
    responses: {
      202: {
        description: 'Queued',
        content: { 'application/json': { schema: reviewRerunSchema } },
      },
      400: error('Invalid path or body (`VALIDATION_FAILED`)'),
      404: error('No such review (`REVIEW_NOT_FOUND`)'),
      409: error(
        'Not the newest review of the pull request, the pull request is closed, or the review has not finished (`REVIEW_NOT_RERUNNABLE`)',
      ),
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/scans',
    tags: ['hub'],
    summary: 'Scans, newest change first',
    description:
      'For a table: filter by repo or by status (`status=dead` lists the scans that need attention), `q` finds scans whose repo id or commit contains the text, `sort` and `order` choose the order (when the scan last changed, newest first, by default), and the page holds `limit` scans. `nextCursor` is opaque and leads to the next page, `null` on the last; `total` counts all the scans that match. A cursor only fits the same filters, `q`, `sort` and `order`.',
    security,
    request: { query: scansQuerySchema },
    responses: {
      ...ok('A page of scans', scansPageSchema),
      400: error('Invalid query or cursor (`VALIDATION_FAILED`, `INVALID_CURSOR`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/audit',
    tags: ['hub'],
    summary: 'Who changed what',
    description:
      'The audit log, newest first. An entry is written before the action it records; one that stays `started` did not finish. Needs the admin or auditor role (or the admin token): it lists who did what, from which address.',
    security,
    request: { query: auditQuerySchema },
    responses: {
      ...ok('A page of audit entries', auditPageSchema),
      400: error('Invalid query or cursor (`VALIDATION_FAILED`, `INVALID_CURSOR`)'),
      ...forbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/repos',
    tags: ['hub'],
    summary: 'Register a repo',
    description:
      'Starts tracking a repo. The URL must be on an allowed git host and the branch a plain branch name; the review prompt URL, if given, must be public https. Nothing is scanned until a scan is queued (`POST /repos/{repoId}/scans`) or change detection sees the branch. The attempt is recorded in the audit log.',
    security,
    request: { headers: csrfHeaderSchema, body: jsonBody(createRepoBodySchema) },
    responses: {
      201: {
        description: 'The repo, as `GET /repos/{repoId}` lists it',
        content: { 'application/json': { schema: repoSummarySchema } },
      },
      400: error(
        'Invalid body or a value the hub refuses (`VALIDATION_FAILED`, `GIT_URL_REJECTED`, `GIT_REPO_URL_UNSUPPORTED`, `PROMPT_URL_REJECTED`)',
      ),
      409: error('A repo with this id is already registered (`REPO_EXISTS`)'),
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'patch',
    path: '/api/v1/repos/{repoId}',
    tags: ['hub'],
    summary: 'Change a repo',
    description:
      'Changes the URL, tracked branch, `enabled` flag, `localOnly` flag or review prompt URL (`null` removes it). The id and the host cannot change. Disabling stops scans and change detection and keeps the brain. The attempt is recorded in the audit log with the old and new values.',
    security,
    request: {
      params: repoParamsSchema,
      headers: csrfHeaderSchema,
      body: jsonBody(updateRepoBodySchema),
    },
    responses: {
      200: {
        description: 'The repo after the change',
        content: { 'application/json': { schema: repoSummarySchema } },
      },
      400: error('Invalid body or a value the hub refuses (as for registering)'),
      404: error('No such repo (`REPO_NOT_FOUND`)'),
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/repos/{repoId}/scans',
    tags: ['hub'],
    summary: 'Queue a scan',
    description:
      'Queues a scan of one commit: the given `sha`, or the head of the tracked branch. The same scan is never queued twice; one that already succeeded or died needs `force`. `202` when a scan was queued, `200` with `accepted: false` when it was not (see `scan.status`). The attempt is recorded in the audit log.',
    security,
    request: {
      params: repoParamsSchema,
      headers: csrfHeaderSchema,
      body: jsonBody(enqueueScanBodySchema),
    },
    responses: {
      200: {
        description:
          'Not queued: that scan is running, or already finished or dead (add `force` to run it again)',
        content: { 'application/json': { schema: scanRequestedSchema } },
      },
      202: {
        description: 'Queued',
        content: { 'application/json': { schema: scanRequestedSchema } },
      },
      400: error(
        'Invalid body, or no `sha` for a repo whose host cannot look up a branch head (`VALIDATION_FAILED`)',
      ),
      404: error('No such repo (`REPO_NOT_FOUND`)'),
      409: error('The repo is disabled (`REPO_DISABLED`)'),
      502: error('The git host could not be asked for the branch head'),
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/repos/{repoId}/recommended-review-prompt',
    tags: ['hub'],
    summary: 'The review prompt the hub recommends for a repo',
    description:
      "For a repo with no review prompt: a prompt built from reviewed criteria blocks for the stack its latest scan detected, with no model and no network. The `state` says whether there is one. The text is for people to read, edit and add to the repo through a normal pull request, then to save its address as the repo's `reviewPromptUrl`: the hub never writes to a repo and never turns a prompt on by itself. Any signed-in role may read it.",
    security,
    request: { params: repoParamsSchema },
    responses: {
      ...ok('The recommendation, or why there is none', recommendedPromptSchema),
      404: error('No such repo, or it is deleted (`REPO_NOT_FOUND`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/repos/{repoId}/deletion-preview',
    tags: ['hub'],
    summary: 'What deleting a repo would affect',
    description:
      'For the confirmation before a delete: the repos that use this one (and how many contracts), the repos it uses, its open reviews and its queued and running scans.',
    security,
    request: { params: repoParamsSchema },
    responses: {
      ...ok('What a delete affects', deletionPreviewSchema),
      404: error('No such repo, or it is already deleted (`REPO_NOT_FOUND`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'delete',
    path: '/api/v1/repos/{repoId}',
    tags: ['hub'],
    summary: 'Delete a repo',
    description:
      'A soft delete: the repo is kept for `retention.deletedRepoDays` (15 by default) and can be restored, but it leaves every list and answer at once (repos, scans, reviews, Who Uses This, impact, change detection and webhooks), its open reviews stop, and the reverse index is updated so nothing links to it. Its id cannot be registered again while it waits. The nightly clean-up removes it for good after that time, with its brain, scans, reviews and findings. The audit log keeps the record. `GET /api/v1/repos?deleted=true` lists the repos that wait.',
    security,
    request: {
      params: repoParamsSchema,
      headers: csrfHeaderSchema,
      body: jsonBody(repoChangeBodySchema),
    },
    responses: {
      200: {
        description: 'The deleted repo, with `deletedAt` and `purgeAt`',
        content: { 'application/json': { schema: repoSummarySchema } },
      },
      404: error('No such repo, or it is already deleted (`REPO_NOT_FOUND`)'),
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/repos/{repoId}/restore',
    tags: ['hub'],
    summary: 'Restore a deleted repo',
    description:
      'Brings a deleted repo back as it was, with its brain, and updates the reverse index again. Scans that were queued when it was deleted may have died and can be retried.',
    security,
    request: {
      params: repoParamsSchema,
      headers: csrfHeaderSchema,
      body: jsonBody(repoChangeBodySchema),
    },
    responses: {
      200: {
        description: 'The restored repo',
        content: { 'application/json': { schema: repoSummarySchema } },
      },
      404: error('No such repo (`REPO_NOT_FOUND`)'),
      409: error('The repo is not deleted (`REPO_NOT_DELETED`)'),
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/repos/{repoId}/purge',
    tags: ['hub'],
    summary: 'Remove a deleted repo for good',
    description:
      'Removes a deleted repo at once instead of waiting: its brain with every version, its scans, reviews and findings. It cannot be undone. Only a deleted repo can be removed this way, and not while a scan of it is running. The audit log keeps the record.',
    security,
    request: {
      params: repoParamsSchema,
      headers: csrfHeaderSchema,
      body: jsonBody(repoChangeBodySchema),
    },
    responses: {
      204: { description: 'Removed' },
      404: error('No such repo (`REPO_NOT_FOUND`)'),
      409: error('The repo is not deleted (`REPO_NOT_DELETED`) or a scan is running (`REPO_BUSY`)'),
      ...changeForbidden,
      ...guarded,
    },
  });
}

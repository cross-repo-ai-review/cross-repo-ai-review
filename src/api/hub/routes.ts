import { Router, type RequestHandler } from 'express';
import type { Permission } from '../../auth/roles.js';
import type { z } from 'zod';
import { ValidationError } from '../../lib/errors.js';
import type { HubService } from '../../services/hub.js';
import {
  auditQuerySchema,
  contractsQuerySchema,
  problemsQuerySchema,
  reviewParamsSchema,
  reviewsQuerySchema,
  pageQuerySchema,
  reposQuerySchema,
  repoParamsSchema,
  scansQuerySchema,
} from './schemas.js';

/**
 * What the admin UI reads. Every route here needs a signed-in role or the admin token (the audit
 * log needs the admin or auditor role). The brain queries (`/consumers`, `/repos/{repoId}/impact`)
 * are guarded the same way, as reads.
 */
export function createHubRouter(
  hub: HubService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();
  const read = access('read');
  const readAudit = access('read-audit');

  router.get('/repos', ...read, async (req, res) => {
    const q = parse(reposQuerySchema, req.query);
    res.json(
      await hub.listRepos({
        ...page(q),
        ...(q.q !== undefined && { q: q.q }),
        ...(q.deleted === 'true' && { deleted: true }),
        sort: q.sort,
        order: q.order,
      }),
    );
  });

  router.get('/repos/:repoId', ...read, async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    res.json(await hub.getRepo(repoId));
  });

  router.get('/repos/:repoId/recommended-review-prompt', ...read, async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    res.json(await hub.getRecommendedPrompt(repoId));
  });

  router.get('/repos/:repoId/deletion-preview', ...read, async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    res.json(await hub.deletionPreview(repoId));
  });

  router.get('/repos/:repoId/versions', ...read, async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    res.json(await hub.listVersions(repoId, page(parse(pageQuerySchema, req.query))));
  });

  router.get('/suggestions/repos', ...read, async (req, res) => {
    res.json(await hub.suggestRepos(page(parse(pageQuerySchema, req.query))));
  });

  router.get('/contracts', ...read, async (req, res) => {
    const q = parse(contractsQuerySchema, req.query);
    res.json(
      await hub.listContracts({
        ...page(q),
        ...(q.q !== undefined && { q: q.q }),
        ...(q.providerRepo !== undefined && { providerRepo: q.providerRepo }),
        sort: q.sort,
        order: q.order,
      }),
    );
  });

  router.get('/reviews', ...read, async (req, res) => {
    const q = parse(reviewsQuerySchema, req.query);
    res.json(
      await hub.listReviews({
        ...page(q),
        ...(q.q !== undefined && { q: q.q }),
        ...(q.repo !== undefined && { repo: q.repo }),
        ...(q.status !== undefined && { status: q.status }),
        ...(q.verdict !== undefined && { verdict: q.verdict }),
        sort: q.sort,
        order: q.order,
      }),
    );
  });

  router.get('/reviews/:repo/:pr/:headSha', ...read, async (req, res) => {
    res.json(await hub.getReview(parse(reviewParamsSchema, req.params)));
  });

  router.get('/repos/:repoId/problems', ...read, async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    const q = parse(problemsQuerySchema, req.query);
    res.json(
      await hub.listProblems(repoId, {
        ...page(q),
        ...(q.q !== undefined && { q: q.q }),
        sort: q.sort,
        order: q.order,
      }),
    );
  });

  router.get('/scans', ...read, async (req, res) => {
    const q = parse(scansQuerySchema, req.query);
    res.json(
      await hub.listScans({
        ...page(q),
        ...(q.repoId !== undefined && { repoId: q.repoId }),
        ...(q.status !== undefined && { status: q.status }),
        ...(q.q !== undefined && { q: q.q }),
        sort: q.sort,
        order: q.order,
      }),
    );
  });

  router.get('/audit', ...readAudit, async (req, res) => {
    const q = parse(auditQuerySchema, req.query);
    res.json(
      await hub.listAudit({
        ...page(q),
        ...(q.actor !== undefined && { actor: q.actor }),
        ...(q.action !== undefined && { action: q.action }),
        ...(q.targetId !== undefined && { targetId: q.targetId }),
        ...(q.q !== undefined && { q: q.q }),
        sort: q.sort,
        order: q.order,
      }),
    );
  });

  return router;
}

const page = (q: { limit: number; cursor?: string | undefined }) => ({
  limit: q.limit,
  ...(q.cursor !== undefined && { cursor: q.cursor }),
});

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new ValidationError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  return result.data;
}

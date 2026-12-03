import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { z } from 'zod';
import type { RepoPatch } from '../../brain/store.js';
import { ValidationError } from '../../lib/errors.js';
import type { Permission } from '../../auth/roles.js';
import type { AdminContext, AdminService } from '../../services/admin.js';
import { accessOf, UnauthorizedError } from '../middleware/access.js';
import {
  createRepoBodySchema,
  checkReviewPromptBodySchema,
  enqueueScanBodySchema,
  repoChangeBodySchema,
  repoParamsSchema,
  reviewParamsSchema,
  updateRepoBodySchema,
} from './schemas.js';

/**
 * What an admin changes. Bodies are checked here for shape (a malformed request is refused before
 * anything is recorded); what the values may be is checked by the services, and a refusal there
 * is recorded in the audit log as a failed attempt.
 */
export function createAdminRouter(
  admin: AdminService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();
  const guard = access('write');

  router.post('/repos', ...guard, async (req, res) => {
    const { reason, ...body } = parse(createRepoBodySchema, req.body);
    const repo = await admin.createRepo(
      {
        repoId: body.repoId,
        gitUrl: body.gitUrl,
        trackedBranch: body.trackedBranch,
        ...(body.host !== undefined && { host: body.host }),
        ...(body.reviewPromptUrl !== undefined && { reviewPromptUrl: body.reviewPromptUrl }),
      },
      contextOf(req, res, reason),
    );
    res.status(201).location(`/api/v1/repos/${repo.repoId}`).json(repo);
  });

  router.patch('/repos/:repoId', ...guard, async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    const { reason, ...body } = parse(updateRepoBodySchema, req.body);
    const patch: RepoPatch = {
      ...(body.gitUrl !== undefined && { gitUrl: body.gitUrl }),
      ...(body.trackedBranch !== undefined && { trackedBranch: body.trackedBranch }),
      ...(body.enabled !== undefined && { enabled: body.enabled }),
      ...(body.localOnly !== undefined && { localOnly: body.localOnly }),
      ...(body.reviewPromptUrl !== undefined && { reviewPromptUrl: body.reviewPromptUrl }),
    };
    res.json(await admin.updateRepo(repoId, patch, contextOf(req, res, reason)));
  });

  router.delete('/repos/:repoId', ...guard, async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    const { reason } = parse(repoChangeBodySchema, req.body ?? {});
    res.json(await admin.deleteRepo(repoId, contextOf(req, res, reason)));
  });

  router.post('/repos/:repoId/restore', ...guard, async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    const { reason } = parse(repoChangeBodySchema, req.body ?? {});
    res.json(await admin.restoreRepo(repoId, contextOf(req, res, reason)));
  });

  router.post('/repos/:repoId/purge', ...guard, async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    const { reason } = parse(repoChangeBodySchema, req.body ?? {});
    await admin.purgeRepo(repoId, contextOf(req, res, reason));
    res.status(204).end();
  });

  router.post('/repos/:repoId/scans', ...guard, async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    const { reason, ...body } = parse(enqueueScanBodySchema, req.body ?? {});
    const result = await admin.enqueueScan(
      repoId,
      { ...(body.sha !== undefined && { sha: body.sha }), type: body.type, force: body.force },
      contextOf(req, res, reason),
    );
    res.status(result.accepted ? 202 : 200).json(result);
  });

  router.post('/repos/:repoId/review-prompt/check', ...guard, async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    const { url, reason } = parse(checkReviewPromptBodySchema, req.body);
    res.json(await admin.checkReviewPrompt(repoId, url, contextOf(req, res, reason)));
  });

  router.post('/reviews/:repo/:pr/:headSha/rerun', ...guard, async (req, res) => {
    const key = parse(reviewParamsSchema, req.params);
    const { reason } = parse(repoChangeBodySchema, req.body ?? {});
    res.status(202).json(await admin.rerunReview(key, contextOf(req, res, reason)));
  });

  return router;
}

function contextOf(req: Request, res: Response, reason: string | undefined): AdminContext {
  // The guard has run, so there is an actor; this only satisfies the types.
  const access = accessOf(res);
  if (access === undefined) throw new UnauthorizedError();
  return {
    actor: access.actor,
    // pino-http types the id loosely; genReqId always makes a string.
    requestId: typeof req.id === 'string' ? req.id : 'unknown',
    ...(req.ip !== undefined && { ip: req.ip }),
    ...(reason !== undefined && { reason }),
  };
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new ValidationError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  return result.data;
}

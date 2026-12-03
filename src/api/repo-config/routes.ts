import { Router, type RequestHandler } from 'express';
import type { Permission } from '../../auth/roles.js';
import type { RepoConfigService, RepoConfigView } from '../../repo-config/service.js';
import { context, parse } from '../settings/routes.js';
import { changeRepoConfigBodySchema, repoConfigSchema, repoParamsSchema } from './schemas.js';

/**
 * The review settings of one repo: what each is for this repo and where the value
 * comes from. Anyone signed in may read them, only an admin sets an override.
 */
export function createRepoConfigRouter(
  service: RepoConfigService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();

  router.get('/repos/:repoId/config', ...access('read'), async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    res.json(viewOf(await service.view(repoId)));
  });

  router.patch('/repos/:repoId/config', ...access('write'), async (req, res) => {
    const { repoId } = parse(repoParamsSchema, req.params);
    const { changes, reason } = parse(changeRepoConfigBodySchema, req.body);
    res.json(viewOf(await service.change(repoId, changes, context(req.id, req.ip, res, reason))));
  });

  return router;
}

function viewOf(view: RepoConfigView) {
  return repoConfigSchema.parse({
    ...view,
    file: view.file === null ? null : { ...view.file, readAt: view.file.readAt.toISOString() },
    override:
      view.override === null
        ? null
        : { ...view.override, updatedAt: view.override.updatedAt.toISOString() },
  });
}

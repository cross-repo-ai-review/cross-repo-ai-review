import { Router, type RequestHandler } from 'express';
import type { z } from 'zod';
import type { Permission } from '../../auth/roles.js';
import {
  GitHubAppNotConfiguredError,
  type GitHubAppService,
  type GitHubAppView,
} from '../../github-app/service.js';
import { context, parse } from './routes.js';
import {
  githubAppSettingsSchema,
  removeGitHubAppQuerySchema,
  saveGitHubAppBodySchema,
  testGitHubAppBodySchema,
} from './github-app-schemas.js';

/**
 * The GitHub App the hub reads and posts as. Admin role only: the same permission as the email
 * settings. The private key and the webhook secret are saved encrypted and never returned.
 */
export function createGitHubAppRouter(
  service: GitHubAppService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();
  const admin = access('manage-users');

  router.get('/settings/github-app', ...admin, async (_req, res) => {
    const settings = await service.settings();
    if (settings === undefined) throw new GitHubAppNotConfiguredError();
    res.json(viewOf(settings));
  });

  router.put('/settings/github-app', ...admin, async (req, res) => {
    const { reason, ...body } = parse(saveGitHubAppBodySchema, req.body);
    res.json(viewOf(await service.save(body, context(req.id, req.ip, res, reason))));
  });

  router.delete('/settings/github-app', ...admin, async (req, res) => {
    const { reason } = parse(removeGitHubAppQuerySchema, req.query);
    if (!(await service.remove(context(req.id, req.ip, res, reason))))
      throw new GitHubAppNotConfiguredError();
    res.status(204).end();
  });

  router.post('/settings/github-app/test', ...admin, async (req, res) => {
    const { gitUrl, reason } = parse(testGitHubAppBodySchema, req.body);
    res.json(await service.test(gitUrl, context(req.id, req.ip, res, reason)));
  });

  return router;
}

function viewOf(settings: GitHubAppView): z.infer<typeof githubAppSettingsSchema> {
  return githubAppSettingsSchema.parse({
    ...settings,
    updatedAt: settings.updatedAt.toISOString(),
  });
}

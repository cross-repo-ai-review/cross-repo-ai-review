import { Router, type RequestHandler } from 'express';
import type { Permission } from '../../auth/roles.js';
import type { PlatformSettingsView, SettingsService } from '../../settings/service.js';
import { context, parse } from '../settings/routes.js';
import { changePlatformSettingsBodySchema, platformSettingsSchema } from './schemas.js';

/**
 * The settings of the hub, with their defaults. Anyone signed in may read them (none
 * is a secret), only an admin changes them.
 */
export function createPlatformSettingsRouter(
  service: SettingsService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();

  router.get('/settings/platform', ...access('read'), async (_req, res) => {
    res.json(viewOf(await service.view()));
  });

  router.patch('/settings/platform', ...access('manage-users'), async (req, res) => {
    const { changes, reason } = parse(changePlatformSettingsBodySchema, req.body);
    res.json(viewOf(await service.update(changes, context(req.id, req.ip, res, reason))));
  });

  return router;
}

function viewOf(view: PlatformSettingsView) {
  return platformSettingsSchema.parse({
    ...view,
    updatedAt: view.updatedAt?.toISOString() ?? null,
  });
}

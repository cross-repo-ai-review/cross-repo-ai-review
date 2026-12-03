import { Router, type RequestHandler } from 'express';
import type { z } from 'zod';
import type { Permission } from '../../auth/roles.js';
import { ValidationError } from '../../lib/errors.js';
import type { SystemService } from '../../system/service.js';
import { accessOf, UnauthorizedError } from '../middleware/access.js';
import { pollBodySchema } from './schemas.js';

/** The state of every part, and the one action the hub can take itself. Admin role only. */
export function createSystemRouter(
  service: SystemService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();
  const admin = access('manage-users');

  router.get('/system/status', ...admin, async (_req, res) => {
    res.json(await service.status());
  });

  router.post('/system/poll', ...admin, async (req, res) => {
    const parsed = pollBodySchema.safeParse(req.body ?? {});
    if (!parsed.success)
      throw new ValidationError(
        parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      );
    const actor = accessOf(res)?.actor;
    if (actor === undefined) throw new UnauthorizedError();
    const body: z.infer<typeof pollBodySchema> = parsed.data;
    res.json(
      await service.pollNow({
        actor,
        requestId: typeof req.id === 'string' ? req.id : 'unknown',
        ...(req.ip !== undefined && { ip: req.ip }),
        ...(body.reason !== undefined && { reason: body.reason }),
      }),
    );
  });

  return router;
}

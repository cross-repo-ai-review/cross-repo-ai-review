import { Router, type RequestHandler, type Response } from 'express';
import type { z } from 'zod';
import type { Permission } from '../../auth/roles.js';
import { AppError, ValidationError } from '../../lib/errors.js';
import type { MailService, MailSettingsView } from '../../mail/service.js';
import { accessOf, UnauthorizedError } from '../middleware/access.js';
import {
  emailSettingsSchema,
  removeEmailSettingsQuerySchema,
  saveEmailSettingsBodySchema,
  testEmailBodySchema,
} from './schemas.js';

class EmailSettingsNotFoundError extends AppError {
  constructor() {
    super('EMAIL_NOT_CONFIGURED', 'No email settings are saved', 404);
  }
}

/** Email settings are for admins: they name the mail server and the login. */
export function createSettingsRouter(
  service: MailService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();
  const admin = access('manage-users');

  router.get('/settings/email', ...admin, async (_req, res) => {
    const settings = await service.settings();
    if (settings === undefined) throw new EmailSettingsNotFoundError();
    res.json(viewOf(settings));
  });

  router.put('/settings/email', ...admin, async (req, res) => {
    const { reason, ...body } = parse(saveEmailSettingsBodySchema, req.body);
    res.json(viewOf(await service.save(body, context(req.id, req.ip, res, reason))));
  });

  router.delete('/settings/email', ...admin, async (req, res) => {
    const { reason } = parse(removeEmailSettingsQuerySchema, req.query);
    const removed = await service.remove(context(req.id, req.ip, res, reason));
    if (!removed) throw new EmailSettingsNotFoundError();
    res.status(204).end();
  });

  router.post('/settings/email/test', ...admin, async (req, res) => {
    const { to, reason } = parse(testEmailBodySchema, req.body);
    res.json(await service.test(to, context(req.id, req.ip, res, reason)));
  });

  return router;
}

function viewOf(settings: MailSettingsView): z.infer<typeof emailSettingsSchema> {
  return emailSettingsSchema.parse({
    ...settings,
    ...(settings.unencryptedAcknowledgedAt !== undefined && {
      unencryptedAcknowledgedAt: settings.unencryptedAcknowledgedAt.toISOString(),
    }),
    ...(settings.lastTest !== undefined && {
      lastTest: { ...settings.lastTest, at: settings.lastTest.at.toISOString() },
    }),
    updatedAt: settings.updatedAt.toISOString(),
  });
}

export function context(
  id: unknown,
  ip: string | undefined,
  res: Response,
  reason: string | undefined,
) {
  const actor = accessOf(res)?.actor;
  if (actor === undefined) throw new UnauthorizedError();
  return {
    actor,
    requestId: typeof id === 'string' ? id : 'unknown',
    ...(ip !== undefined && { ip }),
    ...(reason !== undefined && { reason }),
  };
}

export function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new ValidationError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  return result.data;
}

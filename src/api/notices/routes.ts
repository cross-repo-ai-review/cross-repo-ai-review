import { Router, type RequestHandler, type Response } from 'express';
import type { z } from 'zod';
import type { Permission } from '../../auth/roles.js';
import { ValidationError } from '../../lib/errors.js';
import type { NoticeAdminService } from '../../services/notice-admin.js';
import { accessOf, UnauthorizedError } from '../middleware/access.js';
import {
  setNoticeChannelBodySchema,
  noticeChannelParamsSchema,
  removeNoticeChannelQuerySchema,
} from './schemas.js';

/** The notice channels: reads for any signed-in role, changes for the admin role (CSRF-checked with a session). */
export function createNoticesRouter(
  service: NoticeAdminService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();
  const read = access('read');
  const write = access('write');

  router.get('/notice-channels', ...read, async (_req, res) => {
    res.json(await service.list());
  });

  router.get('/repos/:repoId/notice-channel', ...read, async (req, res) => {
    res.json(await service.get(parse(noticeChannelParamsSchema, req.params).repoId));
  });

  router.put('/repos/:repoId/notice-channel', ...write, async (req, res) => {
    const { repoId } = parse(noticeChannelParamsSchema, req.params);
    const { reason, ...body } = parse(setNoticeChannelBodySchema, req.body);
    res.json(await service.set(repoId, body, context(req.id, req.ip, res, reason)));
  });

  router.delete('/repos/:repoId/notice-channel', ...write, async (req, res) => {
    const { repoId } = parse(noticeChannelParamsSchema, req.params);
    const { reason } = parse(removeNoticeChannelQuerySchema, req.query);
    res.json(await service.remove(repoId, context(req.id, req.ip, res, reason)));
  });

  router.post('/repos/:repoId/notice-channel/test', ...write, async (req, res) => {
    const { repoId } = parse(noticeChannelParamsSchema, req.params);
    res.json(await service.test(repoId, context(req.id, req.ip, res, undefined)));
  });

  return router;
}

function context(id: unknown, ip: string | undefined, res: Response, reason: string | undefined) {
  const actor = accessOf(res)?.actor;
  if (actor === undefined) throw new UnauthorizedError();
  return {
    actor,
    requestId: typeof id === 'string' ? id : 'unknown',
    ...(ip !== undefined && { ip }),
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

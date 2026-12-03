import { Router, type RequestHandler, type Response } from 'express';
import type { z } from 'zod';
import type { Permission } from '../../auth/roles.js';
import { ValidationError } from '../../lib/errors.js';
import type { UsersService, UserView } from '../../users/service.js';
import { accessOf, UnauthorizedError } from '../middleware/access.js';
import {
  addUserBodySchema,
  deleteUserQuerySchema,
  resetPasswordBodySchema,
  updateUserBodySchema,
  userParamsSchema,
  usersQuerySchema,
  userViewSchema,
} from './schemas.js';

/** People are managed by admins only. */
export function createUsersRouter(
  service: UsersService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();
  const admin = access('manage-users');

  router.get('/users', ...admin, async (req, res) => {
    const q = parse(usersQuerySchema, req.query);
    const page = await service.list({
      limit: q.limit,
      ...(q.cursor !== undefined && { cursor: q.cursor }),
      ...(q.q !== undefined && { q: q.q }),
      sort: q.sort,
      order: q.order,
    });
    res.json({ items: page.items.map(viewOf), nextCursor: page.nextCursor, total: page.total });
  });

  router.get('/users/:id', ...admin, async (req, res) => {
    res.json(viewOf(await service.get(parse(userParamsSchema, req.params).id)));
  });

  router.post('/users', ...admin, async (req, res) => {
    const { reason, ...body } = parse(addUserBodySchema, req.body);
    const user = await service.add(body, context(req.id, req.ip, res, reason));
    res.status(201).location(`/api/v1/users/${user.id}`).json(viewOf(user));
  });

  router.patch('/users/:id', ...admin, async (req, res) => {
    const { id } = parse(userParamsSchema, req.params);
    const { reason, ...changes } = parse(updateUserBodySchema, req.body);
    res.json(viewOf(await service.update(id, changes, context(req.id, req.ip, res, reason))));
  });

  router.delete('/users/:id', ...admin, async (req, res) => {
    const { id } = parse(userParamsSchema, req.params);
    const { reason } = parse(deleteUserQuerySchema, req.query);
    await service.delete(id, context(req.id, req.ip, res, reason));
    res.status(204).end();
  });

  router.post('/users/:id/reset-password', ...admin, async (req, res) => {
    const { id } = parse(userParamsSchema, req.params);
    const { reason } = parse(resetPasswordBodySchema, req.body ?? {});
    res.json(viewOf(await service.resetPassword(id, context(req.id, req.ip, res, reason))));
  });

  return router;
}

function viewOf(user: UserView): z.infer<typeof userViewSchema> {
  const iso = (d: Date | undefined) => (d === undefined ? {} : { v: d.toISOString() });
  return userViewSchema.parse({
    ...user,
    tempPasswordExpiresAt: iso(user.tempPasswordExpiresAt).v,
    passwordChangedAt: iso(user.passwordChangedAt).v,
    lastSignInAt: iso(user.lastSignInAt).v,
    createdAt: user.createdAt.toISOString(),
  });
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

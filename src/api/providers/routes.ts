import { Router, type RequestHandler, type Response } from 'express';
import type { z } from 'zod';
import type { Permission } from '../../auth/roles.js';
import { ValidationError } from '../../lib/errors.js';
import type { ProviderRoles } from '../../providers/settings.js';
import type { ProviderAdminService } from '../../services/provider-admin.js';
import { rolesViewOf } from '../../services/provider-views.js';
import { accessOf, UnauthorizedError } from '../middleware/access.js';
import {
  createProviderBodySchema,
  providerParamsSchema,
  providersQuerySchema,
  removeProviderQuerySchema,
  setProviderRolesBodySchema,
  updateProviderBodySchema,
} from './schemas.js';

/**
 * The model providers: reads for any signed-in role, changes for the admin role (CSRF-checked
 * when made with a session). The key is accepted on creation and never comes back.
 */
export function createProvidersRouter(
  service: ProviderAdminService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();
  const read = access('read');
  const write = access('write');

  router.get('/providers', ...read, async (req, res) => {
    const q = parse(providersQuerySchema, req.query);
    res.json(
      await service.list({
        limit: q.limit,
        ...(q.cursor !== undefined && { cursor: q.cursor }),
        ...(q.q !== undefined && { q: q.q }),
        sort: q.sort,
        order: q.order,
      }),
    );
  });

  router.get('/providers/:name', ...read, async (req, res) => {
    res.json(await service.get(parse(providerParamsSchema, req.params).name));
  });

  router.post('/providers', ...write, async (req, res) => {
    const { reason, ...body } = parse(createProviderBodySchema, req.body);
    const provider = await service.add(body, context(req.id, req.ip, res, reason));
    res.status(201).location(`/api/v1/providers/${provider.name}`).json(provider);
  });

  router.patch('/providers/:name', ...write, async (req, res) => {
    const { name } = parse(providerParamsSchema, req.params);
    const { enabled, reason } = parse(updateProviderBodySchema, req.body);
    res.json(await service.setEnabled(name, enabled, context(req.id, req.ip, res, reason)));
  });

  router.delete('/providers/:name', ...write, async (req, res) => {
    const { name } = parse(providerParamsSchema, req.params);
    const { reason } = parse(removeProviderQuerySchema, req.query);
    res.json(await service.remove(name, context(req.id, req.ip, res, reason)));
  });

  router.post('/providers/:name/test', ...write, async (req, res) => {
    const { name } = parse(providerParamsSchema, req.params);
    res.json(await service.test(name, context(req.id, req.ip, res, undefined)));
  });

  router.get('/provider-roles', ...read, async (_req, res) => {
    res.json(rolesViewOf(await service.roles()));
  });

  router.put('/provider-roles', ...write, async (req, res) => {
    const { reason, ...body } = parse(setProviderRolesBodySchema, req.body);
    // The whole mapping is replaced: a role that is left out or null is cleared.
    const roles: ProviderRoles = {
      ...(body.reasoning != null && { reasoning: body.reasoning }),
      ...(body.summary != null && { summary: body.summary }),
      ...(body.extraction != null && { extraction: body.extraction }),
      ...(body.fallback != null && { fallback: body.fallback }),
    };
    res.json(rolesViewOf(await service.setRoles(roles, context(req.id, req.ip, res, reason))));
  });

  return router;
}

function context(id: unknown, ip: string | undefined, res: Response, reason: string | undefined) {
  // The guard has run, so there is an actor; this only satisfies the types.
  const actor = accessOf(res)?.actor;
  if (actor === undefined) throw new UnauthorizedError();
  return {
    actor,
    // pino-http types the id loosely; genReqId always makes a string.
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

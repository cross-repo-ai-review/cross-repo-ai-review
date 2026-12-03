import { Router, type RequestHandler } from 'express';
import type { Permission } from '../../auth/roles.js';
import type { z } from 'zod';
import { ValidationError } from '../../lib/errors.js';
import type { ImpactService } from '../../services/impact.js';
import { DEFAULT_TRANSITIVE_DEPTH } from '../../brain/transitive.js';
import { impactParamsSchema, impactQuerySchema } from './schemas.js';

export function createReposRouter(
  impact: ImpactService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();

  router.get('/repos/:repoId/impact', ...access('read'), async (req, res) => {
    const params = parse(impactParamsSchema, req.params);
    const query = parse(impactQuerySchema, req.query);
    res.json(
      await impact.find({
        repoId: params.repoId,
        ...(query.base === undefined ? {} : { base: query.base }),
        ...(query.head === undefined ? {} : { head: query.head }),
        ...(query.transitive === 'true'
          ? { transitive: { maxDepth: query.maxDepth ?? DEFAULT_TRANSITIVE_DEPTH } }
          : {}),
      }),
    );
  });

  return router;
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new ValidationError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  return result.data;
}

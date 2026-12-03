import { Router, type RequestHandler } from 'express';
import type { Permission } from '../../auth/roles.js';
import { DEFAULT_TRANSITIVE_DEPTH } from '../../brain/transitive.js';
import { ValidationError } from '../../lib/errors.js';
import type { ConsumersService } from '../../services/consumers.js';
import { consumersQuerySchema } from './schemas.js';

export function createConsumersRouter(
  consumers: ConsumersService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();

  // Reads the whole brain (repo names, files, lines, signatures), so it needs the same role as the graph.
  router.get('/consumers', ...access('read'), async (req, res) => {
    const parsed = consumersQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new ValidationError(
        parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      );
    }
    const q = parsed.data;
    const common = {
      limit: q.limit,
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      ...(q.transitive === 'true'
        ? { transitive: { maxDepth: q.maxDepth ?? DEFAULT_TRANSITIVE_DEPTH } }
        : {}),
    };
    const page = await consumers.find(
      q.contractId === undefined
        ? {
            specifier: q.specifier ?? '',
            ...(q.name === undefined ? {} : { name: q.name }),
            ...(q.kind === undefined ? {} : { kind: q.kind }),
            ...common,
          }
        : { contractId: q.contractId, ...common },
    );
    res.json(page);
  });

  return router;
}

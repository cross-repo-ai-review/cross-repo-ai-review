import { Router, type RequestHandler } from 'express';
import type { Permission } from '../../auth/roles.js';
import { ValidationError } from '../../lib/errors.js';
import type { AnalyticsReport } from '../../analytics/report.js';
import type { AnalyticsService } from '../../services/analytics.js';
import { analyticsQuerySchema, analyticsReportSchema } from './schemas.js';

/**
 * The analytics report: what the agent has caught and what became of it. Every signed-in role reads
 * it, over every repo, like the other lists (the hub has no per-repo access).
 */
export function createAnalyticsRouter(
  service: AnalyticsService,
  access: (permission: Permission) => RequestHandler[],
): Router {
  const router = Router();

  router.get('/analytics', ...access('read'), async (req, res) => {
    const parsed = analyticsQuerySchema.safeParse(req.query);
    if (!parsed.success)
      throw new ValidationError(
        parsed.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`),
      );
    const { from, to, ...rest } = parsed.data;
    const report = await service.report({
      ...rest,
      ...(from !== undefined && { from: new Date(`${from}T00:00:00.000Z`) }),
      ...(to !== undefined && { to: new Date(`${to}T00:00:00.000Z`) }),
    });
    res.json(viewOf(report));
  });

  return router;
}

function viewOf(report: AnalyticsReport) {
  return analyticsReportSchema.parse({
    ...report,
    dataAsOf: report.dataAsOf?.toISOString() ?? null,
    trend: report.trend.map((t) => ({ ...t, weekStart: t.weekStart.toISOString() })),
  });
}

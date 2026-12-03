import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { error, guarded, security } from '../hub/openapi.js';
import { analyticsQuerySchema, analyticsReportSchema } from './schemas.js';

/** The analytics report. Any signed-in role reads it. */
export function registerAnalyticsPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/analytics',
    tags: ['analytics'],
    summary: 'What the agent caught, and what became of it',
    description:
      'Findings caught over a range of days, from the nightly rollup: totals by confidence and outcome, by estimated stage, per week, per repo (caught in, and as provider) and the quality of the agent’s findings (overridden or dismissed over posted). Filters are by day range, repo, contract kind, confidence, stage and outcome. A deleted repo is left out. `dataAsOf` says when the rollup last ran. Contract hotspots, "would have blocked" and the CSV export are not here yet.',
    security,
    request: { query: analyticsQuerySchema },
    responses: {
      200: {
        description: 'The report',
        content: { 'application/json': { schema: analyticsReportSchema } },
      },
      400: error('Invalid query (`VALIDATION_FAILED`)'),
      ...guarded,
    },
  });
}

import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { healthResponseSchema, readinessResponseSchema } from './schemas.js';

export function registerHealthPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/healthz',
    tags: ['health'],
    summary: 'Liveness: the hub process is running',
    responses: {
      200: {
        description: 'The process is up',
        content: { 'application/json': { schema: healthResponseSchema } },
      },
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/readyz',
    tags: ['health'],
    summary: 'Readiness: MongoDB and Redis are reachable',
    responses: {
      200: {
        description: 'All dependencies are up',
        content: { 'application/json': { schema: readinessResponseSchema } },
      },
      503: {
        description: 'At least one dependency is down',
        content: { 'application/json': { schema: readinessResponseSchema } },
      },
    },
  });
}

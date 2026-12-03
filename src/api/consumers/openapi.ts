import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { errorResponseSchema } from '../schemas/error.js';
import { forbidden, guarded, security } from '../hub/openapi.js';
import { consumersQuerySchema, consumersResponseSchema } from './schemas.js';

export function registerConsumersPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/consumers',
    tags: ['brain'],
    summary: 'Who uses a contract: every tracked consumer with file and line',
    description:
      'Resolves the reference with the linker rules against the latest brain versions, then reads the reverse index. Consumers are grouped per repo package and paginated by cursor.',
    security,
    request: { query: consumersQuerySchema },
    responses: {
      ...guarded,
      ...forbidden,
      200: {
        description: 'The contract and a page of its consumers',
        content: { 'application/json': { schema: consumersResponseSchema } },
      },
      400: {
        description: 'Invalid query (`VALIDATION_FAILED`) or cursor (`INVALID_CURSOR`)',
        content: { 'application/json': { schema: errorResponseSchema } },
      },
      404: {
        description:
          'No tracked repo provides the reference, or its provider no longer exposes it (`CONTRACT_NOT_FOUND`)',
        content: { 'application/json': { schema: errorResponseSchema } },
      },
    },
  });
}

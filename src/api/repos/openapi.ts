import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { errorResponseSchema } from '../schemas/error.js';
import { forbidden, guarded, security } from '../hub/openapi.js';
import { impactParamsSchema, impactQuerySchema, impactResponseSchema } from './schemas.js';

export function registerReposPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/repos/{repoId}/impact',
    tags: ['brain'],
    summary: 'Which consumer call sites a provider change breaks',
    description:
      "Diffs two brain versions of the provider and checks every change against the consumers in the reverse index, use by use. Each affected use gets a verdict and the reasons: `breaks-now`, `breaks-on-upgrade` (an npm consumer pinned below the provider's version) `at-risk` (the scan cannot tell) or `breaks-tests` (the use is in a test, story or end-to-end file, so it does not ship; ranked below the others, with a `scope`). Scans made by different extractor or parser versions are reported as not comparable. With `transitive=true` each change also lists consumers of consumers (`transitive`), as `at-risk` or `breaks-tests` only.",
    security,
    request: { params: impactParamsSchema, query: impactQuerySchema },
    responses: {
      ...guarded,
      ...forbidden,
      200: {
        description: 'The change and its impact, or why the versions are not comparable',
        content: { 'application/json': { schema: impactResponseSchema } },
      },
      400: {
        description: 'Invalid version numbers (`VALIDATION_FAILED`)',
        content: { 'application/json': { schema: errorResponseSchema } },
      },
      404: {
        description: 'Unknown repo (`REPO_NOT_FOUND`) or version (`VERSION_NOT_FOUND`)',
        content: { 'application/json': { schema: errorResponseSchema } },
      },
    },
  });
}

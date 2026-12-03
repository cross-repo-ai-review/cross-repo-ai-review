import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { changeForbidden, error, guarded, security } from '../hub/openapi.js';
import type { jsonBody } from '../hub/openapi.js';
import { csrfHeaderSchema } from '../hub/schemas.js';
import { changeRepoConfigBodySchema, repoConfigSchema, repoParamsSchema } from './schemas.js';

const ok = (description: string, schema: Parameters<typeof jsonBody>[0]) => ({
  description,
  content: { 'application/json': { schema } },
});

/** The review settings of one repo. */
export function registerRepoConfigPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/repos/{repoId}/config',
    tags: ['repos'],
    summary: 'The review settings of a repo, with where each value comes from',
    description:
      "For each review setting: the value reviews of this repo use and its source, in this order: the admin's override for the repo, the repo file `.cross-repo-ai-review.yml` on the tracked branch, then the platform value (custom, deployment or default). The hub's hard limits (allowed models, blocked paths, token budget per run) are listed too, with the source `hard-limit`: they are set for the whole hub and no repo file or override can change them. Also what the last read of the repo file found, with its errors. The file is read from the tracked branch after each scan and never from a pull request. Any signed-in role may read it.",
    security,
    request: { params: repoParamsSchema },
    responses: {
      200: ok('The review settings of the repo', repoConfigSchema),
      404: error('No such repo (`REPO_NOT_FOUND`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'patch',
    path: '/api/v1/repos/{repoId}/config',
    tags: ['repos'],
    summary: 'Set the review settings of one repo, or take the override away',
    description:
      "A value sets the admin's override of that setting for this repo, `null` removes it so the repo file or the platform value applies again. Values are checked against the same rules as the platform settings, and nothing is changed if any is refused. Recorded in the audit log as `repo.config-update` with the values before and after. Admin only.",
    security,
    request: {
      headers: csrfHeaderSchema,
      params: repoParamsSchema,
      body: {
        required: true,
        content: { 'application/json': { schema: changeRepoConfigBodySchema } },
      },
    },
    responses: {
      200: ok('The review settings of the repo after the change', repoConfigSchema),
      400: error(
        'A key is not a repo setting (a hard limit is named as one that no repo can change), or a value is not valid (`VALIDATION_FAILED`)',
      ),
      404: error('No such repo (`REPO_NOT_FOUND`)'),
      ...guarded,
      ...changeForbidden,
    },
  });
}

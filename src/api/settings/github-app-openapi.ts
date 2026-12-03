import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { changeForbidden, error, guarded, jsonBody, security } from '../hub/openapi.js';
import { csrfHeaderSchema } from '../hub/schemas.js';
import {
  githubAppSettingsSchema,
  removeGitHubAppQuerySchema,
  saveGitHubAppBodySchema,
  testGitHubAppBodySchema,
  testGitHubAppResultSchema,
} from './github-app-schemas.js';

const ok = (description: string, schema: Parameters<typeof jsonBody>[0]) => ({
  description,
  content: { 'application/json': { schema } },
});

/**
 * The GitHub App the hub reads and posts as (admin guide: set up the GitHub App). Admin role only.
 * The private key and the webhook secret are saved encrypted and are never returned.
 */
export function registerGitHubAppPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/settings/github-app',
    tags: ['settings'],
    summary: 'The GitHub App',
    description:
      'Which App id and key are saved (by fingerprint) and whether a webhook secret is saved. `404 GITHUB_APP_NOT_CONFIGURED` when no App is saved.',
    security,
    responses: {
      200: ok('The App', githubAppSettingsSchema),
      404: error('No GitHub App is saved (`GITHUB_APP_NOT_CONFIGURED`)'),
      ...guarded,
      403: error('Only the admin role may see it (`FORBIDDEN`)'),
    },
  });

  registry.registerPath({
    method: 'put',
    path: '/api/v1/settings/github-app',
    tags: ['settings'],
    summary: 'Save the GitHub App',
    description:
      'Replaces the saved App: its id and private key, and optionally the webhook secret (leave it out to keep the saved one). The key must be an unencrypted RSA key of at least 2048 bits; it is checked before anything is saved, so a bad key leaves the old App in place. Both secrets are saved encrypted (the hub needs `SECRETS_ENCRYPTION_KEY`, else `503 SECRETS_KEY_MISSING`) and are never returned. Nothing is sent to GitHub: use the test call for that. Same as `pnpm secrets github-app set`. Recorded in the audit log without the key or the secret.',
    security,
    request: { headers: csrfHeaderSchema, body: jsonBody(saveGitHubAppBodySchema) },
    responses: {
      200: ok('The App now saved', githubAppSettingsSchema),
      400: error('Invalid App id, key or secret (`VALIDATION_FAILED`)'),
      ...guarded,
      ...changeForbidden,
      503: error('The hub has no encryption key (`SECRETS_KEY_MISSING`)'),
    },
  });

  registry.registerPath({
    method: 'delete',
    path: '/api/v1/settings/github-app',
    tags: ['settings'],
    summary: 'Remove the GitHub App',
    description:
      'Removes the saved key and the webhook secret. Afterwards the hub clones anonymously (public repos only) and cannot post reviews. `404` when nothing was saved.',
    security,
    request: { headers: csrfHeaderSchema, query: removeGitHubAppQuerySchema },
    responses: {
      204: { description: 'Removed' },
      404: error('No GitHub App is saved (`GITHUB_APP_NOT_CONFIGURED`)'),
      ...guarded,
      ...changeForbidden,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/settings/github-app/test',
    tags: ['settings'],
    summary: 'Test the GitHub App',
    description:
      'Signs in to GitHub as the saved App (using the key as saved just now) and lists where it is installed. With `gitUrl` it also proves the App is installed on that repo and can read it. GitHub refusing the App, an App that is not installed on the repo, or GitHub being unreachable is an answer, not an error: `200` with `ok: false` and what to check. Answers `409 GITHUB_APP_NOT_CONFIGURED` when no App is saved.',
    security,
    request: { headers: csrfHeaderSchema, body: jsonBody(testGitHubAppBodySchema) },
    responses: {
      200: ok('Whether the App works', testGitHubAppResultSchema),
      400: error('Invalid body (`VALIDATION_FAILED`)'),
      409: error('No GitHub App is saved (`GITHUB_APP_NOT_CONFIGURED`)'),
      ...guarded,
      ...changeForbidden,
    },
  });
}

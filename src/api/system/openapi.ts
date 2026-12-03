import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { changeForbidden, error, guarded, security } from '../hub/openapi.js';
import type { jsonBody } from '../hub/openapi.js';
import { csrfHeaderSchema } from '../hub/schemas.js';
import { pollBodySchema, pollReportSchema, systemStatusSchema } from './schemas.js';

const ok = (description: string, schema: Parameters<typeof jsonBody>[0]) => ({
  description,
  content: { 'application/json': { schema } },
});

/** What is running and what is not, for the admin. Admin role only. */
export function registerSystemPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/system/status',
    tags: ['system'],
    summary: 'The state of every moving part',
    description:
      'Looks at the API, MongoDB, Redis, the workers (each worker reports in through Redis every 10 seconds, and counts as gone 30 seconds after its last report), the queue, change detection, and whether the encryption key, the GitHub App, email and a provider are set up. It only reads: nothing is started or changed. A part that cannot be read is reported as `down`, never as an error.',
    security,
    responses: {
      200: ok('The status', systemStatusSchema),
      ...guarded,
      403: error('Only the admin role may see it (`FORBIDDEN`)'),
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/system/poll',
    tags: ['system'],
    summary: 'Run change detection now',
    description:
      'Checks the head of every tracked branch against its brain and queues a scan where they differ, also putting back on the queue a scan that was recorded as queued but that the queue lost. The same poll a worker runs every few minutes, run once from the hub. It needs no worker to run, but the scans it queues wait for one. `409 POLL_RUNNING` while one started from here is still running. Recorded in the audit log as `system.poll`.',
    security,
    request: {
      headers: csrfHeaderSchema,
      body: { required: false, content: { 'application/json': { schema: pollBodySchema } } },
    },
    responses: {
      200: ok('What the poll found', pollReportSchema),
      400: error('Invalid body (`VALIDATION_FAILED`)'),
      409: error('A poll is still running (`POLL_RUNNING`)'),
      ...guarded,
      ...changeForbidden,
    },
  });
}

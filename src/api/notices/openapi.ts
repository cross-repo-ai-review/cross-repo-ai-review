import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { changeForbidden, error, guarded, jsonBody, security } from '../hub/openapi.js';
import { csrfHeaderSchema } from '../hub/schemas.js';
import {
  setNoticeChannelBodySchema,
  noticeChannelParamsSchema,
  noticeChannelRemovedSchema,
  noticeChannelsSchema,
  noticeChannelViewSchema,
  noticeTestResultSchema,
  removeNoticeChannelQuerySchema,
} from './schemas.js';

const ok = (description: string, schema: Parameters<typeof jsonBody>[0]) => ({
  description,
  content: { 'application/json': { schema } },
});
const notFound = error('The repo has no notice channel (`NOTICE_CHANNEL_NOT_FOUND`)');
const noRepo = error('No such repo (`REPO_NOT_REGISTERED`)');

/** The Slack or Teams channel each repo's owners are told on. Reads any role, changes the admin. */
export function registerNoticesPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/notice-channels',
    tags: ['notices'],
    summary: 'The repos that have a notice channel',
    description:
      'Every repo whose owners are told on Slack or Teams, with the service and its host. The webhook address is never returned.',
    security,
    responses: { 200: ok('The channels', noticeChannelsSchema), ...guarded },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/repos/{repoId}/notice-channel',
    tags: ['notices'],
    summary: "A repo's notice channel",
    security,
    request: { params: noticeChannelParamsSchema },
    responses: { 200: ok('The channel', noticeChannelViewSchema), 404: notFound, ...guarded },
  });

  registry.registerPath({
    method: 'put',
    path: '/api/v1/repos/{repoId}/notice-channel',
    tags: ['notices'],
    summary: "Set a repo's notice channel",
    description:
      "Sets where the owners of this repo are told when a pull request elsewhere breaks it now, or replaces it (another address, or the other service). The webhook address is stored encrypted and never returned, must be https on the service's own hosts, and is not followed through a redirect. The change is recorded in the audit log.",
    security,
    request: {
      params: noticeChannelParamsSchema,
      headers: csrfHeaderSchema,
      body: jsonBody(setNoticeChannelBodySchema),
    },
    responses: {
      200: ok('The channel as stored', noticeChannelViewSchema),
      400: error('Invalid body, or an address that is not allowed (`VALIDATION_FAILED`)'),
      404: noRepo,
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'delete',
    path: '/api/v1/repos/{repoId}/notice-channel',
    tags: ['notices'],
    summary: "Remove a repo's notice channel and its address",
    description: 'The repo is no longer told anything. The change is recorded in the audit log.',
    security,
    request: {
      params: noticeChannelParamsSchema,
      query: removeNoticeChannelQuerySchema,
      headers: csrfHeaderSchema,
    },
    responses: {
      200: ok('Removed', noticeChannelRemovedSchema),
      404: notFound,
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/repos/{repoId}/notice-channel/test',
    tags: ['notices'],
    summary: "Send an example message to a repo's channel",
    description:
      'Sends a short example message and records the result on the channel. A channel that fails is a `200` with `ok: false` and a code.',
    security,
    request: { params: noticeChannelParamsSchema, headers: csrfHeaderSchema },
    responses: {
      200: ok('The result', noticeTestResultSchema),
      404: notFound,
      ...changeForbidden,
      ...guarded,
    },
  });
}

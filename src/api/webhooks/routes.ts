import express, { Router } from 'express';
import type { GitHubWebhookService } from '../../webhooks/github.js';

/** GitHub allows up to 25 MB; a push is far smaller, and a signature is checked only after the body is read. */
export const WEBHOOK_BODY_LIMIT = '5mb';

const header = (value: string | string[] | undefined): string | undefined =>
  typeof value === 'string' ? value : undefined;

/**
 * Where GitHub delivers webhooks. This is not part of the public API (`/api/v1`) and is not in
 * `openapi.json`: only GitHub calls it, and it must read the body raw, because the signature is
 * over the exact bytes. Mount it before any JSON body parser.
 */
export function createWebhooksRouter(github: GitHubWebhookService): Router {
  const router = Router();
  router.post(
    '/webhooks/github',
    express.raw({ type: () => true, limit: WEBHOOK_BODY_LIMIT }),
    async (req, res) => {
      const body: unknown = req.body;
      const outcome = await github.handle({
        event: header(req.headers['x-github-event']),
        delivery: header(req.headers['x-github-delivery']),
        signature: header(req.headers['x-hub-signature-256']),
        body: Buffer.isBuffer(body) ? body : Buffer.alloc(0),
      });
      req.log.info(
        { delivery: header(req.headers['x-github-delivery']), outcome },
        'webhook handled',
      );
      res
        .status(
          outcome.status === 'queued' ||
            outcome.status === 'claimed' ||
            outcome.status === 'override'
            ? 202
            : 200,
        )
        .json(outcome);
    },
  );
  return router;
}

import type { Logger } from 'pino';
import type { AuditLog } from '../audit/audit-log.js';
import { createAudited, type AuditContext } from '../audit/audited.js';
import { AppError } from '../lib/errors.js';
import type { PollReport } from '../maintenance/poller.js';
import type { SystemStatus } from './status.js';

export class PollRunningError extends AppError {
  constructor() {
    super('POLL_RUNNING', 'A poll started from here is still running, wait for it to finish', 409);
  }
}

export interface SystemService {
  /** Every moving part, and whether it works. Reads only. */
  status(): Promise<SystemStatus>;
  /** Runs change detection once, now, and says what it found. */
  pollNow(ctx: AuditContext): Promise<PollReport>;
}

export interface SystemServiceOptions {
  status: () => Promise<SystemStatus>;
  poll: () => Promise<PollReport>;
  audit: AuditLog;
  logger: Logger;
}

/**
 * What an admin can do about a part that is late: look (`status`) and run the poll that finds
 * pushes the webhook missed and puts scans the queue lost back on it (`pollNow`). It starts and
 * stops no process: a worker is started where the hub is deployed (admin guide: running the hub).
 */
export function createSystemService(options: SystemServiceOptions): SystemService {
  const audited = createAudited(options.audit, options.logger);
  let running = false;

  return {
    status: options.status,

    async pollNow(ctx) {
      // One at a time: a second click while a poll runs would only repeat the same calls to the git host.
      if (running) throw new PollRunningError();
      running = true;
      try {
        return await audited(
          ctx,
          { action: 'system.poll', target: { type: 'system', id: 'poll' } },
          options.poll,
        );
      } finally {
        running = false;
      }
    },
  };
}

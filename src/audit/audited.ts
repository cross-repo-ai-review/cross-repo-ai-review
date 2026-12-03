import type { Logger } from 'pino';
import { AppError } from '../lib/errors.js';
import type { AuditLog, AuditStart } from './audit-log.js';

/** Where an action came from, for the audit entry. */
export interface AuditContext {
  actor: string;
  requestId: string;
  ip?: string;
  /** Why, in the actor's words; optional. */
  reason?: string;
}

export type Audited = <T>(
  ctx: AuditContext,
  entry: Pick<AuditStart, 'action' | 'target' | 'details'>,
  change: () => Promise<T>,
) => Promise<T>;

/**
 * Runs an action with its audit entry written first (architecture: Data model, `audit_log`). If
 * the entry cannot be written the action does not run. If the action fails, the entry is settled
 * as failed with the error code only. If the entry cannot be settled after the action succeeded,
 * the action already happened, so it is reported as done and the entry is left `started`, with an
 * error in the log.
 */
export function createAudited(audit: AuditLog, logger: Logger): Audited {
  return async (ctx, entry, change) => {
    const id = await audit.start({
      actor: ctx.actor,
      ...entry,
      requestId: ctx.requestId,
      ...(ctx.ip !== undefined && { ip: ctx.ip }),
      ...(ctx.reason !== undefined && { reason: ctx.reason }),
    });
    const settle = (outcome: 'succeeded' | 'failed', code?: string): Promise<void> =>
      audit.finish(id, outcome, code).then(
        () => undefined,
        (err: unknown) => {
          logger.error({ err, auditId: id }, 'audit entry could not be settled');
        },
      );
    try {
      const result = await change();
      await settle('succeeded');
      return result;
    } catch (error) {
      await settle('failed', error instanceof AppError ? error.code : 'INTERNAL_ERROR');
      throw error;
    }
  };
}

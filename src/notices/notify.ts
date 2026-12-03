import type { Db } from 'mongodb';
import type { Logger } from 'pino';
import { COLLECTIONS } from '../db/collections.js';
import { AppError } from '../lib/errors.js';
import type { NoticeChannels } from './channels.js';
import { deliver } from './deliver.js';
import { messageFor, type Notice } from './format.js';

export interface NoticeUse {
  repo: string;
  path: string;
  line: number;
  verdict: string;
}

export interface NoticeInput {
  providerRepo: string;
  pr: number;
  headSha: string;
  /** Every consumer use the review found. Only the ones that break now are told. */
  uses: readonly NoticeUse[];
}

export interface NoticeReport {
  sent: number;
  /** Already told for this head commit. */
  repeated: number;
  failed: number;
}

export interface NoticeSenderOptions {
  db: Db;
  /** Each repo's own channel (set by an admin on the repo). A repo with none is told nothing. */
  channels: Pick<NoticeChannels, 'webhookOf'>;
  /** The PR's address, from the registered repo (never from PR text). */
  prUrlOf: (repoId: string, pr: number) => Promise<string | undefined>;
  logger: Logger;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const MIN_BREAKING = 1;

/**
 * Tells the owners of the consumer repos that a PR breaks them now (architecture: Notices to
 * consumer owners). One message per repo per PR head, on that repo's own channel; only
 * a use that breaks now is told, so a channel is not filled with maybes. Sent in both modes. A
 * failure is counted and logged, never thrown: a notice is a courtesy and must not stop a review.
 */
export function createNoticeSender(options: NoticeSenderOptions) {
  const { db, channels, logger } = options;
  const log = db.collection(COLLECTIONS.noticeLog);

  return async (input: NoticeInput): Promise<NoticeReport> => {
    const report: NoticeReport = { sent: 0, repeated: 0, failed: 0 };
    const breaking = input.uses.filter(
      (u) => u.verdict === 'breaks-now' && u.repo !== input.providerRepo,
    );
    if (breaking.length < MIN_BREAKING) return report;

    const byRepo = new Map<string, NoticeUse[]>();
    for (const use of breaking) byRepo.set(use.repo, [...(byRepo.get(use.repo) ?? []), use]);

    const prUrl = await options.prUrlOf(input.providerRepo, input.pr).catch(() => undefined);
    if (prUrl === undefined) return report;

    // One message per repo that has a channel: each repo's owners are told on their own.
    for (const repo of [...byRepo.keys()].sort()) {
      const id = `${input.providerRepo}:${String(input.pr)}:${input.headSha}:${repo}`;
      try {
        const channel = await channels.webhookOf(repo);
        if (channel === undefined) continue;
        // Claimed before sending, so two workers do not both send, and taken back when it fails.
        const claimed = await log.insertOne({ _id: id as never, at: new Date() }).then(
          () => true,
          (error: unknown) => {
            if (error instanceof Error && 'code' in error && error.code === 11000) return false;
            throw error;
          },
        );
        if (!claimed) {
          report.repeated += 1;
          continue;
        }
        const uses = byRepo.get(repo) ?? [];
        const notice: Notice = {
          providerRepo: input.providerRepo,
          pr: input.pr,
          prUrl,
          consumers: [
            { repo, uses: uses.length, sites: uses.map((u) => ({ path: u.path, line: u.line })) },
          ],
        };
        try {
          await deliver(channel.url, messageFor(channel.kind, notice), {
            ...(options.fetch && { fetch: options.fetch }),
            ...(options.sleep && { sleep: options.sleep }),
          });
          report.sent += 1;
        } catch (error) {
          await log.deleteOne({ _id: id as never });
          throw error;
        }
      } catch (error) {
        report.failed += 1;
        logger.warn(
          { repo, code: error instanceof AppError ? error.code : 'INTERNAL_ERROR' },
          'a notice could not be sent',
        );
      }
    }
    return report;
  };
}

export type NoticeSender = ReturnType<typeof createNoticeSender>;

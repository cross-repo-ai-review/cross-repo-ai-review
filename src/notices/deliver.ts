import { AppError } from '../lib/errors.js';

const TRIES = 3;
const BACKOFF_MS = [300, 1_500];
const TIMEOUT_MS = 10_000;

export class NoticeDeliveryError extends AppError {
  constructor(
    readonly upstreamStatus: number | undefined,
    readonly retryable: boolean,
  ) {
    // Never the address: it carries the secret that lets anyone post to the channel.
    super(
      'NOTICE_DELIVERY_FAILED',
      upstreamStatus === undefined
        ? 'The channel could not be reached'
        : `The channel answered with status ${String(upstreamStatus)}`,
      502,
    );
  }
}

/**
 * Posts one message to a webhook. A network fault, a 429 and a 5xx are tried again (three tries in
 * all); any other answer is the end. Redirects are not followed: a webhook that redirects is not
 * one the hub wrote to. The address and the answer's body are never put in an error or a log.
 */
export async function deliver(
  url: string,
  payload: unknown,
  options: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last: NoticeDeliveryError | undefined;
  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    if (attempt > 0) await sleep(BACKOFF_MS[attempt - 1] ?? 1_500);
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.body?.cancel();
      if (res.status >= 200 && res.status < 300) return;
      last = new NoticeDeliveryError(res.status, res.status === 429 || res.status >= 500);
    } catch {
      last = new NoticeDeliveryError(undefined, true);
    }
    if (!last.retryable) break;
  }
  throw last ?? new NoticeDeliveryError(undefined, true);
}

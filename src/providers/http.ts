import { ProviderRequestError, ProviderResponseError } from './types.js';

/** A model answer is text; anything far past this is not one. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export type Fetch = typeof fetch;

export interface JsonCall {
  provider: string;
  url: string;
  method?: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
  fetch: Fetch;
  /** Secrets to strip from any message that leaves this function. */
  secrets: readonly (string | undefined)[];
}

/**
 * One JSON request with a time limit and a size limit. Error messages carry the status and a
 * short reason, never the request headers or body, and never a secret (CLAUDE.md: no keys or
 * code in logs).
 */
export async function jsonCall({ fetch: doFetch, ...call }: JsonCall): Promise<unknown> {
  const scrub = (text: string): string =>
    call.secrets.reduce<string>(
      (out, secret) =>
        secret === undefined || secret === '' ? out : out.split(secret).join('***'),
      text,
    );
  const signal = AbortSignal.any([
    AbortSignal.timeout(call.timeoutMs),
    ...(call.signal ? [call.signal] : []),
  ]);
  let response: Response;
  try {
    response = await doFetch(call.url, {
      method: call.method ?? 'POST',
      headers: { 'content-type': 'application/json', ...call.headers },
      ...(call.body !== undefined && { body: JSON.stringify(call.body) }),
      signal,
      redirect: 'error',
    });
  } catch (error) {
    // A timeout or abort is not worth retrying blindly; a refused connection may be.
    const timedOut = signal.aborted;
    throw new ProviderRequestError(
      call.provider,
      timedOut
        ? `no answer within ${call.timeoutMs} ms`
        : scrub(`could not connect (${reason(error)})`),
      !timedOut,
    );
  }
  const text = await readLimited(response, call.provider);
  if (!response.ok)
    throw new ProviderRequestError(
      call.provider,
      scrub(`HTTP ${response.status} ${snippet(text)}`),
      response.status === 429 || response.status >= 500,
    );
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ProviderResponseError(call.provider, 'the answer is not JSON');
  }
}

async function readLimited(response: Response, provider: string): Promise<string> {
  // Typed by hand: the body's reader type resolves to `any` under this project's lib settings.
  const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new ProviderResponseError(provider, 'the answer is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const reason = (error: unknown): string =>
  error instanceof Error
    ? error.cause instanceof Error
      ? error.cause.message
      : error.message
    : 'unknown';

/** The start of an error body, one line, so a log line stays short. */
const snippet = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 200);

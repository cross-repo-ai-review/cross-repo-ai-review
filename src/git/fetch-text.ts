import { request as httpsRequest, type RequestOptions } from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { PromptUrlRejectedError, TextFetchError } from './errors.js';
import { checkPromptUrl, isInternalHost, type UrlPolicy } from './policy.js';
import { normalizeHost } from './url.js';

export const DEFAULT_MAX_BYTES = 64 * 1024;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_REDIRECTS = 3;

export interface FetchTextOptions {
  policy: UrlPolicy;
  maxBytes?: number;
  /** For the whole fetch, redirects included. */
  timeoutMs?: number;
  maxRedirects?: number;
  /** Resolves a name to every address it has. Tests replace it. */
  resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
  /** Makes the request. Tests replace it with one that talks to a local server. */
  transport?: (
    options: RequestOptions,
    onResponse: (res: IncomingMessage) => void,
  ) => ClientRequest;
}

export interface FetchedText {
  text: string;
  bytes: number;
  /** The host the text came from, after any redirects. */
  host: string;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Fetches a small text file from an `https` URL an admin typed (architecture: Review prompt, An
 * external URL), without letting it reach into the network. What makes that safe:
 * - the scheme, credentials and host are checked by `checkPromptUrl`, and only port 443 is used;
 * - the fetcher resolves the name itself, refuses it if any address it has is internal, and
 *   connects only to an address it vetted, so a name that answers differently a moment later
 *   (DNS rebinding) is not followed;
 * - redirects are followed by hand, each one checked from scratch, so a public URL cannot bounce
 *   to an internal one;
 * - the body is counted as it arrives and cut off at `maxBytes`, there is one deadline for the
 *   whole fetch, compression is refused, and what arrives must be UTF-8 text and not a web page.
 * A host the operator lists in `ALLOWED_GIT_HOSTS` may be on a private network, as for cloning.
 */
export async function fetchText(input: string, options: FetchTextOptions): Promise<FetchedText> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const deadline = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const resolve = options.resolve ?? ((host) => dnsLookup(host, { all: true }));
  const transport = options.transport ?? httpsRequest;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  let current = input;
  for (let hop = 0; ; hop += 1) {
    const url = vet(current, options.policy);
    const addresses = await vetAddresses(url, options.policy, resolve, deadline);
    const response = await get(url, addresses, transport, deadline);
    const status = response.statusCode ?? 0;
    if (REDIRECTS.has(status)) {
      response.resume();
      const location = response.headers.location;
      if (typeof location !== 'string' || location === '')
        throw failed(url, `answered ${String(status)} with nowhere to go`);
      if (hop >= maxRedirects) throw failed(url, 'redirected too many times');
      // Relative locations are resolved against the URL that answered; the result is vetted again.
      current = new URL(location, url).href;
      continue;
    }
    if (status !== 200) {
      response.resume();
      throw failed(url, `answered ${String(status)}`);
    }
    return read(response, url, maxBytes, deadline);
  }
}

function vet(text: string, policy: UrlPolicy): URL {
  let url: URL;
  try {
    url = checkPromptUrl(text, policy);
  } catch (error) {
    if (error instanceof PromptUrlRejectedError)
      throw new TextFetchError('TEXT_FETCH_BLOCKED', error.message);
    throw error;
  }
  if (url.port !== '' && url.port !== '443')
    throw new TextFetchError(
      'TEXT_FETCH_BLOCKED',
      `The prompt URL uses port ${url.port}; only the standard https port is used`,
    );
  return url;
}

/** Every address of the host, all checked; those are the only ones the connection may use. */
async function vetAddresses(
  url: URL,
  policy: UrlPolicy,
  resolve: NonNullable<FetchTextOptions['resolve']>,
  deadline: AbortSignal,
): Promise<{ address: string; family: number }[]> {
  const host = normalizeHost(url.hostname);
  if (isIP(host) !== 0) return [{ address: host, family: isIP(host) }];
  let found: { address: string; family: number }[];
  try {
    found = await raceDeadline(resolve(host), deadline, url);
  } catch (error) {
    if (error instanceof TextFetchError) throw error;
    throw failed(url, 'could not be resolved');
  }
  if (found.length === 0) throw failed(url, 'could not be resolved');
  if (!policy.allowedGitHosts.includes(host)) {
    const internal = found.find((a) => isInternalHost(a.address));
    if (internal !== undefined)
      throw new TextFetchError(
        'TEXT_FETCH_BLOCKED',
        `The prompt URL's host ${host} resolves to an address that is not on the public internet`,
      );
  }
  return found;
}

function get(
  url: URL,
  addresses: readonly { address: string; family: number }[],
  transport: NonNullable<FetchTextOptions['transport']>,
  deadline: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const host = normalizeHost(url.hostname);
    const req = transport(
      {
        method: 'GET',
        host,
        port: 443,
        path: `${url.pathname}${url.search}`,
        servername: isIP(host) === 0 ? host : undefined,
        // The only addresses the connection may use are the vetted ones; it never asks DNS again.
        lookup: (_name, lookupOptions, callback) => {
          const wanted = addresses[0];
          if (wanted === undefined) {
            callback(new Error('no address'), '', 0);
            return;
          }
          if ((lookupOptions as { all?: boolean }).all === true)
            (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
          else callback(null, wanted.address, wanted.family);
        },
        agent: false,
        headers: {
          host: url.host,
          accept: 'text/plain, text/markdown;q=0.9, */*;q=0.1',
          'accept-encoding': 'identity',
          'user-agent': 'cross-repo-ai-review',
        },
        signal: deadline,
      },
      resolve,
    );
    req.on('error', (error: Error) => {
      reject(
        deadline.aborted
          ? new TextFetchError('TEXT_FETCH_TIMEOUT', `The prompt URL's host ${host} took too long`)
          : failed(url, `could not be reached (${error.name})`),
      );
    });
    req.end();
  });
}

function read(
  response: IncomingMessage,
  url: URL,
  maxBytes: number,
  deadline: AbortSignal,
): Promise<FetchedText> {
  const host = normalizeHost(url.hostname);
  const encoding = response.headers['content-encoding'];
  if (encoding !== undefined && encoding !== 'identity') {
    response.destroy();
    throw failed(url, 'sent compressed data');
  }
  const type = (response.headers['content-type'] ?? '').toLowerCase();
  if (type.includes('html')) {
    response.destroy();
    throw new TextFetchError(
      'TEXT_FETCH_NOT_TEXT',
      `The prompt URL's host ${host} sent a web page; use a link to the text itself (a raw file)`,
    );
  }
  const length = Number(response.headers['content-length']);
  if (Number.isFinite(length) && length > maxBytes) {
    response.destroy();
    throw tooLarge(host, maxBytes);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(tooLarge(host, maxBytes));
        response.destroy();
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        if (text.includes('\u0000')) throw new Error('binary');
        resolve({ text, bytes: size, host });
      } catch {
        reject(
          new TextFetchError(
            'TEXT_FETCH_NOT_TEXT',
            `The prompt URL's host ${host} did not send text`,
          ),
        );
      }
    });
    const stop = () => {
      response.destroy();
      reject(
        deadline.aborted
          ? new TextFetchError('TEXT_FETCH_TIMEOUT', `The prompt URL's host ${host} took too long`)
          : failed(url, 'stopped sending'),
      );
    };
    response.on('error', stop);
    response.on('aborted', stop);
  });
}

function raceDeadline<T>(work: Promise<T>, deadline: AbortSignal, url: URL): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(
        new TextFetchError(
          'TEXT_FETCH_TIMEOUT',
          `The prompt URL's host ${normalizeHost(url.hostname)} took too long`,
        ),
      );
    };
    if (deadline.aborted) onAbort();
    deadline.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      deadline.removeEventListener('abort', onAbort);
    });
  });
}

const failed = (url: URL, what: string) =>
  new TextFetchError(
    'TEXT_FETCH_FAILED',
    `The prompt URL's host ${normalizeHost(url.hostname)} ${what}`,
  );
const tooLarge = (host: string, max: number) =>
  new TextFetchError(
    'TEXT_FETCH_TOO_LARGE',
    `The prompt URL's host ${host} sent more than ${String(max)} bytes`,
  );

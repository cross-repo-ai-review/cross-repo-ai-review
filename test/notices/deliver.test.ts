import { describe, expect, it, vi } from 'vitest';
import { deliver, NoticeDeliveryError } from '../../src/notices/deliver.js';

const URL_WITH_SECRET = 'https://hooks.slack.com/services/T0/B0/SECRET-TOKEN';
const answer = (status: number) => new Response('x', { status });
const sleep = () => Promise.resolve();

describe('delivering a message to a webhook', () => {
  it('posts the JSON once and is done on a 2xx', async () => {
    const doFetch = vi.fn().mockResolvedValue(answer(200));
    await deliver(URL_WITH_SECRET, { text: 'hi' }, { fetch: doFetch, sleep });
    expect(doFetch).toHaveBeenCalledTimes(1);
    const [url, init] = doFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(URL_WITH_SECRET);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', body: '{"text":"hi"}' });
  });

  it('tries again after a 5xx, a 429 or a network fault, up to three tries', async () => {
    const doFetch = vi
      .fn()
      .mockResolvedValueOnce(answer(503))
      .mockRejectedValueOnce(new Error('reset'))
      .mockResolvedValueOnce(answer(200));
    await deliver(URL_WITH_SECRET, {}, { fetch: doFetch, sleep });
    expect(doFetch).toHaveBeenCalledTimes(3);

    const always = vi.fn().mockResolvedValue(answer(429));
    await expect(deliver(URL_WITH_SECRET, {}, { fetch: always, sleep })).rejects.toMatchObject({
      code: 'NOTICE_DELIVERY_FAILED',
      upstreamStatus: 429,
    });
    expect(always).toHaveBeenCalledTimes(3);
  });

  it('does not try again after any other answer', async () => {
    const doFetch = vi.fn().mockResolvedValue(answer(404));
    await expect(deliver(URL_WITH_SECRET, {}, { fetch: doFetch, sleep })).rejects.toBeInstanceOf(
      NoticeDeliveryError,
    );
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('never puts the address in the error', async () => {
    const doFetch = vi.fn().mockRejectedValue(new Error(`failed ${URL_WITH_SECRET}`));
    const error = await deliver(URL_WITH_SECRET, {}, { fetch: doFetch, sleep }).catch(
      (e: unknown) => e,
    );
    expect(JSON.stringify(error)).not.toContain('SECRET-TOKEN');
    expect((error as Error).message).not.toContain('SECRET-TOKEN');
    expect((error as Error).cause).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  countFailures,
  createBenchModel,
  pacedFetch,
  pacedProvider,
} from '../../scripts/bench-model.js';
import { ProviderRequestError, type ModelProvider } from '../../src/providers/index.js';
import { definePrompt } from '../../src/review/agent/prompt.js';
import { writeFakeCli } from '../helpers/fake-cli.js';

const answer = (status: number, headers: Record<string, string> = {}) =>
  new Response(status === 200 ? '{}' : 'limited', { status, headers });

/** A fetch that answers each status in turn, recording the URLs and headers it was asked with. */
function scripted(...statuses: [number, Record<string, string>?][]) {
  const asked: { url: string; auth: string | null }[] = [];
  const doFetch = ((url: unknown, init?: { headers?: Record<string, string> }) => {
    asked.push({ url: String(url), auth: init?.headers?.['authorization'] ?? null });
    const [status, headers] = statuses.shift() ?? [200];
    return Promise.resolve(answer(status, headers));
  }) as unknown as typeof fetch;
  return { doFetch, asked };
}

describe('the benchmark model: groq', () => {
  it('waits as long as a 429 says, then asks again, logging a long wait', async () => {
    const { doFetch, asked } = scripted(
      [429, { 'retry-after': '3' }],
      [429, { 'retry-after': '5400' }],
      [429, {}],
      [200],
    );
    const slept: number[] = [];
    const logged: string[] = [];
    const paced = pacedFetch(
      doFetch,
      (ms) => {
        slept.push(ms);
        return Promise.resolve();
      },
      (line) => logged.push(line),
    );
    const response = await paced('https://x/v1/chat/completions');
    expect(response.status).toBe(200);
    expect(asked).toHaveLength(4);
    // Seconds from retry-after, a daily limit's hours included; without one, a doubling wait.
    expect(slept).toEqual([3000, 5_400_000, 4000]);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^rate limited: waiting 90 min/);
  });

  it('gives the 429 back once the waits would pass a day, and never waits on other errors', async () => {
    const limited = scripted(
      ...Array.from(
        { length: 12 },
        () => [429, { 'retry-after': String(10 * 3600) }] as [number, Record<string, string>],
      ),
    );
    const paced = pacedFetch(
      limited.doFetch,
      () => Promise.resolve(),
      () => undefined,
    );
    expect((await paced('u')).status).toBe(429);
    // Each wait is at most 3 h: eight of them fill a day, and the ninth 429 is given back.
    expect(limited.asked).toHaveLength(9);

    const broken = scripted([500]);
    expect(
      (
        await pacedFetch(
          broken.doFetch,
          () => Promise.resolve(),
          () => undefined,
        )('u')
      ).status,
    ).toBe(500);
    expect(broken.asked).toHaveLength(1);
  });

  it('needs consent and a key, as an outside service', () => {
    expect(() => createBenchModel({ provider: 'groq', model: 'm', credential: 'k' })).toThrow(
      /--allow-external/,
    );
    expect(() => createBenchModel({ provider: 'groq', model: 'm', allowExternal: true })).toThrow(
      /GROQ_API_KEY/,
    );
    expect(
      createBenchModel({ provider: 'groq', model: 'm', credential: 'k', allowExternal: true })
        .describe,
    ).toEqual({ provider: 'groq', model: 'm', dataLocation: 'external' });
  });

  it("sends to Groq's address with the key, and sizes calls to its 8,000 tokens a minute", async () => {
    const { doFetch, asked } = scripted([200]);
    const { runner } = createBenchModel({
      provider: 'groq',
      model: 'm',
      credential: 'k',
      allowExternal: true,
      fetch: doFetch,
    });
    // (8,000 − 2,048 for the answer) tokens at the runner's characters per token.
    const room = await runner.room('reasoning', { localOnly: false });
    expect(room).toBeGreaterThan(0);
    expect(room).toBeLessThan(8_000 * 4);
    await runner.run(
      {
        prompt: definePrompt('bench-test', 1, 's'),
        providerRole: 'reasoning',
        schema: z.object({}),
      },
      { task: 't', data: [] },
      { localOnly: false },
    );
    // The first request asks whether the server is Ollama (it is not); then the chat.
    expect(asked.map((a) => a.url)).toEqual([
      'https://api.groq.com/openai/api/version',
      'https://api.groq.com/openai/v1/chat/completions',
    ]);
    expect(asked[1]?.auth).toBe('Bearer k');
  });
});

describe('the benchmark model: claude-cli', () => {
  it('needs consent as an outside service, and no key', () => {
    expect(() => createBenchModel({ provider: 'claude-cli', model: 'm' })).toThrow(
      /--allow-external/,
    );
    expect(
      createBenchModel({ provider: 'claude-cli', model: 'm', allowExternal: true }).describe,
    ).toEqual({ provider: 'claude-cli', model: 'm', dataLocation: 'external' });
  });

  it('asks the CLI with its own login: a key given or in the environment never reaches it', async () => {
    const command = await writeFakeCli();
    const before = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'k-from-env';
    try {
      const { runner } = createBenchModel({
        provider: 'claude-cli',
        model: 'm',
        credential: 'k-given',
        allowExternal: true,
        command,
      });
      const out = await runner.run(
        {
          prompt: definePrompt('bench-test', 1, 's'),
          providerRole: 'reasoning',
          schema: z.object({ apiKey: z.string().nullable(), args: z.array(z.string()) }),
        },
        { task: 'DUMP', data: [] },
        { localOnly: false },
      );
      expect(out.kind).toBe('ok');
      if (out.kind !== 'ok') return;
      expect(out.value.apiKey).toBeNull();
      expect(out.value.args).toContain('--model');
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = before;
    }
  });

  /** A provider that fails with each error in turn, then answers. */
  function failing(...errors: Error[]) {
    let calls = 0;
    const provider = {
      name: 'p',
      type: 'agent-cli',
      dataLocation: 'external',
      complete: () => {
        calls += 1;
        const error = errors.shift();
        return error === undefined
          ? Promise.resolve({
              text: '{}',
              model: 'm',
              usage: { inputTokens: 1, outputTokens: 1 },
              durationMs: 1,
            })
          : Promise.reject(error);
      },
      testConnection: () => Promise.reject(new Error('unused')),
    } as unknown as ModelProvider;
    return { provider, calls: () => calls };
  }
  const limit = () =>
    new ProviderRequestError('p', 'the CLI reported an error: Claude usage limit reached', false);

  it('waits after a call the CLI could not answer, longer each time, logging the reason', async () => {
    const { provider, calls } = failing(limit(), limit(), limit());
    const slept: number[] = [];
    const logged: string[] = [];
    const paced = pacedProvider(
      provider,
      (ms) => {
        slept.push(ms);
        return Promise.resolve();
      },
      (line) => logged.push(line),
    );
    await expect(paced.complete({ messages: [] })).resolves.toMatchObject({ text: '{}' });
    expect(calls()).toBe(4);
    expect(slept).toEqual([60_000, 120_000, 240_000]);
    expect(logged[0]).toMatch(/^model call failed \(.*usage limit reached\); waiting 1 min/);
  });

  it('gives the error back after 12 hours of waits, and then stops waiting for later calls', async () => {
    const many = failing(...Array.from({ length: 40 }, limit));
    const paced = pacedProvider(
      many.provider,
      () => Promise.resolve(),
      () => undefined,
    );
    await expect(paced.complete({ messages: [] })).rejects.toThrow(/usage limit/);
    // 1 + 2 + 4 + 8 + 16 minutes, then 30 a wait, until the next wait would pass 12 hours.
    expect(many.calls()).toBe(28);
    // The run is not held up for another 12 hours a call: later calls fail at once.
    await expect(paced.complete({ messages: [] })).rejects.toThrow(/usage limit/);
    expect(many.calls()).toBe(29);
  });

  it('waits on whatever the CLI reports, but not for a CLI that cannot be started', async () => {
    const other = failing(
      new ProviderRequestError('p', 'the CLI exited with 1: something new', false),
    );
    await expect(
      pacedProvider(
        other.provider,
        () => Promise.resolve(),
        () => undefined,
      ).complete({ messages: [] }),
    ).resolves.toMatchObject({ text: '{}' });
    expect(other.calls()).toBe(2);

    const missing = failing(
      new ProviderRequestError('p', 'the command claude was not found', false),
    );
    await expect(
      pacedProvider(
        missing.provider,
        () => Promise.resolve(),
        () => undefined,
      ).complete({ messages: [] }),
    ).rejects.toThrow(/not found/);
    expect(missing.calls()).toBe(1);
  });

  it('counts the calls that fail for good, with the first few distinct reasons', async () => {
    const { provider } = failing(limit(), limit(), new Error('other'));
    const counted = countFailures(provider);
    for (let i = 0; i < 3; i += 1)
      await expect(counted.provider.complete({ messages: [] })).rejects.toThrow();
    await counted.provider.complete({ messages: [] });
    expect(counted.failures()).toEqual({
      count: 3,
      reasons: ['Provider p: the CLI reported an error: Claude usage limit reached', 'other'],
    });
  });
});

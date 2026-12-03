import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createProvider,
  providerConfigSchema,
  type ProviderConfig,
} from '../../src/providers/index.js';
import { writeFakeCli } from '../helpers/fake-cli.js';

interface Dump {
  args: string[];
  cwd: string;
  entries: string[];
  env: string[];
  apiKey: string | null;
  stdin: string;
}

describe('agent CLI provider', () => {
  let command: string;
  beforeAll(async () => {
    command = await writeFakeCli();
    process.env.HUB_SECRET_FOR_TEST = 'must-not-reach-the-cli';
  });
  afterAll(async () => {
    delete process.env.HUB_SECRET_FOR_TEST;
    await rm(path.dirname(command), { recursive: true, force: true });
  });

  const config = (over: Partial<Record<keyof ProviderConfig, unknown>> = {}): ProviderConfig =>
    providerConfigSchema.parse({
      name: 'claude-cli',
      type: 'agent-cli',
      command,
      model: 'haiku',
      contextWindow: 200_000,
      maxOutputTokens: 1024,
      dataLocation: 'external',
      timeoutMs: 20_000,
      ...over,
    });
  const dump = async (over = {}, request = {}): Promise<Dump> => {
    const result = await createProvider(config(over)).complete({
      messages: [{ role: 'user', content: 'DUMP' }],
      ...request,
    });
    return JSON.parse(result.text) as Dump;
  };

  it('returns the answer with tokens (cached input counted) and the model that ran', async () => {
    const result = await createProvider(config()).complete({
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(result).toMatchObject({
      text: '{"ok":true}',
      model: 'claude-fake-1',
      usage: { inputTokens: 123, outputTokens: 9 },
    });
  });

  it('runs the CLI with every tool, hook, skill, MCP server and settings file off', async () => {
    const { args } = await dump();
    expect(args).toEqual([
      '-p',
      '--output-format',
      'json',
      '--tools',
      '',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--model',
      'haiku',
    ]);
  });

  it('runs in an empty temporary directory that is removed afterwards', async () => {
    const seen = await dump();
    expect(seen.entries).toEqual([]);
    expect(path.basename(seen.cwd)).toMatch(/^crr-agent-/);
    expect(existsSync(seen.cwd)).toBe(false);
  });

  it('hands over only the variables the CLI needs, not the hub’s environment', async () => {
    const { env, apiKey } = await dump();
    expect(env).not.toContain('HUB_SECRET_FOR_TEST');
    expect(env).toContain('PATH');
    expect(apiKey).toBeNull();
  });

  it('passes the credential as ANTHROPIC_API_KEY when there is one', async () => {
    expect((await dump({ credential: 'sk-ant-xyz' })).apiKey).toBe('sk-ant-xyz');
  });

  it('sends system text, the JSON instruction and the turns on stdin, not in the arguments', async () => {
    const seen = await dump(
      {},
      {
        system: 'judge usages',
        json: true,
        messages: [
          { role: 'user', content: 'DUMP' },
          { role: 'assistant', content: 'first try' },
          { role: 'user', content: 'again' },
        ],
      },
    );
    expect(seen.stdin).toMatch(
      /^<instructions>\njudge usages\n\n.*JSON.*\n<\/instructions>\n\nUser: DUMP/s,
    );
    expect(seen.stdin).toContain('Assistant: first try\n\nUser: again');
    expect(seen.args.join(' ')).not.toContain('judge usages');
  });

  it('accepts a prompt far larger than an argument could carry', async () => {
    const big = 'a'.repeat(1_000_000);
    expect(
      (await dump({}, { messages: [{ role: 'user', content: `DUMP ${big}` }] })).stdin,
    ).toHaveLength(1_000_005);
  });

  it('reports an error result, a non-zero exit and non-JSON output as failures', async () => {
    const ask = (content: string, over = {}) =>
      createProvider(config(over)).complete({ messages: [{ role: 'user', content }] });
    await expect(ask('ERRFLAG')).rejects.toMatchObject({
      code: 'PROVIDER_REQUEST_FAILED',
      message: expect.stringContaining('Credit balance') as string,
    });
    await expect(ask('NOTJSON')).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' });
    const exited = await ask('EXIT3', { credential: 'sk-ant-secret' }).catch((e: unknown) => e);
    expect(exited).toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' });
    expect((exited as Error).message).toContain('exited with 3');
    expect((exited as Error).message).not.toContain('sk-ant-secret');
  });

  it('refuses an answer past the size limit', async () => {
    await expect(
      createProvider(config()).complete({ messages: [{ role: 'user', content: 'BIG' }] }),
    ).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' });
  });

  it('kills a CLI that does not answer in time, and when the caller aborts', async () => {
    const hang = { messages: [{ role: 'user' as const, content: 'SLEEP' }] };
    await expect(createProvider(config({ timeoutMs: 300 })).complete(hang)).rejects.toMatchObject({
      code: 'PROVIDER_REQUEST_FAILED',
      message: expect.stringContaining('no answer within') as string,
    });
    await expect(
      createProvider(config()).complete({ ...hang, signal: AbortSignal.timeout(200) }),
    ).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' });
  });

  it('says so when the command is not installed', async () => {
    await expect(
      createProvider(config({ command: '/no/such/agent' })).complete({ messages: [] }),
    ).rejects.toMatchObject({ message: expect.stringContaining('was not found') as string });
  });

  describe('connection test', () => {
    it('passes when the CLI answers, and measures speed', async () => {
      const report = await createProvider(config()).testConnection();
      expect(report.ok).toBe(true);
      expect(report.checks.map((c) => [c.name, c.ok])).toEqual([
        ['auth', true],
        ['round-trip', true],
      ]);
      expect(report.tokensPerSecond).toBeGreaterThan(0);
    });

    it('fails, without throwing, when the CLI is missing', async () => {
      const report = await createProvider(config({ command: '/no/such/agent' })).testConnection();
      expect(report.ok).toBe(false);
      expect(report.checks[0]).toMatchObject({ name: 'auth', ok: false });
    });
  });
});

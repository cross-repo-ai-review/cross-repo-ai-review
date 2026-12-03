import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { startConnectionTest } from './connection-test.js';
import {
  ProviderRequestError,
  ProviderResponseError,
  type ChatMessage,
  type CompletionRequest,
  type CompletionResult,
  type ModelProvider,
  type ProviderConfig,
} from './types.js';

const DEFAULT_COMMAND = 'claude';
/** What the CLI may print; a model answer is text, so anything far past this is not one. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
/** Variables the CLI needs to find itself and its login. The hub's own environment stays behind. */
const PASSED_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'SHELL',
] as const;
const JSON_ONLY = 'Reply with a single JSON value and nothing else: no prose and no code fence.';

const resultSchema = z.object({
  result: z.string().optional(),
  is_error: z.boolean().optional(),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
    })
    .optional(),
  modelUsage: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Claude Code in headless mode as a one-shot text model (architecture: Model providers, agent
 * CLI row). The CLI runs with every tool switched off, no session, no hooks, skills or MCP
 * servers and no settings files, in an empty temporary directory, with only the variables it
 * needs; the prompt goes in on stdin and the answer comes back as JSON. It is never run through a
 * shell. Without a `credential` it uses the CLI's own login (a subscription); with one it gets it
 * as `ANTHROPIC_API_KEY`. Running the CLI with repo access, as the review agent does, is built
 * with the agent roles, not here.
 */
export function createAgentCliProvider(config: ProviderConfig): ModelProvider {
  const command = config.command ?? DEFAULT_COMMAND;

  const complete = async (request: CompletionRequest): Promise<CompletionResult> => {
    const started = Date.now();
    const output = await runCli(config, command, promptOf(request), request.signal);
    const parsed = resultSchema.safeParse(parseJson(output, config.name));
    if (!parsed.success) throw new ProviderResponseError(config.name, 'not a CLI result');
    const { result, is_error: failed, usage, modelUsage } = parsed.data;
    if (failed === true || result === undefined || result === '')
      throw new ProviderRequestError(
        config.name,
        scrub(`the CLI reported an error: ${snippet(result ?? '')}`, config.credential),
        false,
      );
    return {
      text: result,
      model: Object.keys(modelUsage ?? {})[0] ?? config.model,
      usage: {
        // Cached input is still input the model read; the cost estimator wants all of it.
        inputTokens:
          (usage?.input_tokens ?? 0) +
          (usage?.cache_creation_input_tokens ?? 0) +
          (usage?.cache_read_input_tokens ?? 0),
        outputTokens: usage?.output_tokens ?? 0,
      },
      durationMs: Date.now() - started,
    };
  };

  return {
    name: config.name,
    type: config.type,
    dataLocation: config.dataLocation,
    complete,
    async testConnection(signal) {
      const test = startConnectionTest();
      // Starting the CLI and getting any answer proves the install, the login and the model.
      await test.run('auth', async () => {
        await runCli(config, command, 'Reply with the word ready.', signal);
      });
      return test.finish(complete, signal);
    },
  };
}

/** The system text and the turns as one plain prompt, so its size is not bound by argument limits. */
function promptOf(request: CompletionRequest): string {
  const system = [request.system, request.json === true ? JSON_ONLY : undefined].filter(
    (part) => part !== undefined,
  );
  const turn = (m: ChatMessage) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`;
  const only = request.messages.length === 1 ? request.messages[0] : undefined;
  const conversation =
    only?.role === 'user' ? only.content : request.messages.map(turn).join('\n\n');
  return [
    ...(system.length > 0 ? [`<instructions>\n${system.join('\n\n')}\n</instructions>`] : []),
    conversation,
  ]
    .filter((part) => part !== '')
    .join('\n\n');
}

async function runCli(
  config: ProviderConfig,
  command: string,
  prompt: string,
  callerSignal?: AbortSignal,
): Promise<string> {
  const signal = AbortSignal.any([
    AbortSignal.timeout(config.timeoutMs),
    ...(callerSignal ? [callerSignal] : []),
  ]);
  const cwd = await mkdtemp(path.join(tmpdir(), 'crr-agent-'));
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(
        command,
        [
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
          config.model,
        ],
        { cwd, env: envOf(config), stdio: ['pipe', 'pipe', 'pipe'], signal, killSignal: 'SIGKILL' },
      );
      const out: Buffer[] = [];
      let size = 0;
      let stderr = '';
      let tooLarge = false;
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) {
          tooLarge = true;
          child.kill('SIGKILL');
        } else out.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString('utf8');
      });
      child.once('error', (error: NodeJS.ErrnoException) => {
        const reason = signal.aborted
          ? `no answer within ${config.timeoutMs} ms`
          : error.code === 'ENOENT'
            ? `the command ${command} was not found`
            : `could not start the CLI (${error.code ?? 'error'})`;
        reject(new ProviderRequestError(config.name, reason, false));
      });
      child.once('close', (code) => {
        if (tooLarge) reject(new ProviderResponseError(config.name, 'the answer is too large'));
        else if (code !== 0)
          reject(
            new ProviderRequestError(
              config.name,
              scrub(`the CLI exited with ${String(code)}: ${snippet(stderr)}`, config.credential),
              false,
            ),
          );
        else resolve(Buffer.concat(out).toString('utf8'));
      });
      // A CLI that exits before reading its input closes the pipe; `close` reports why.
      child.stdin.on('error', () => undefined);
      child.stdin.end(prompt);
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function envOf(config: ProviderConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of PASSED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  if (config.credential !== undefined) env.ANTHROPIC_API_KEY = config.credential;
  return env;
}

function parseJson(text: string, provider: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ProviderResponseError(provider, 'the CLI did not print JSON');
  }
}

const scrub = (text: string, secret: string | undefined): string =>
  secret === undefined || secret === '' ? text : text.split(secret).join('***');
const snippet = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 200);

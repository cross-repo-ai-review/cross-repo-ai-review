import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { reply } from './fake-llm.js';

export interface AnthropicSeen {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown> | undefined;
}

export interface FakeAnthropic {
  baseUrl: string;
  seen: AnthropicSeen[];
  /** Model ids the API knows. */
  models: string[];
  /** The key it accepts. */
  key: string;
  onMessages(handler: (req: AnthropicSeen, res: ServerResponse) => void): void;
  close(): Promise<void>;
}

/** The Messages API and model lookups on a local port, for the Anthropic adapter tests. */
export async function startFakeAnthropic(): Promise<FakeAnthropic> {
  let messages: Parameters<FakeAnthropic['onMessages']>[0] = (_req, res) => {
    reply(res, 200, {
      model: 'claude-test',
      content: [{ type: 'text', text: '{"ok":true}' }],
      usage: { input_tokens: 21, output_tokens: 7 },
    });
  };
  const fake: FakeAnthropic = {
    baseUrl: '',
    seen: [],
    models: ['claude-test'],
    key: 'sk-ant-test',
    onMessages(handler) {
      messages = handler;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const seen: AnthropicSeen = {
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        body: text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>),
      };
      fake.seen.push(seen);
      route(seen, res);
    });
  });
  const route = (seen: AnthropicSeen, res: ServerResponse): void => {
    if (seen.headers['x-api-key'] !== fake.key) {
      reply(res, 401, { type: 'error', error: { type: 'authentication_error' } });
    } else if (seen.path === '/v1/messages') {
      messages(seen, res);
    } else if (seen.path.startsWith('/v1/models?')) {
      reply(res, 200, { data: [] });
    } else {
      const id = /^\/v1\/models\/(.+)$/.exec(seen.path)?.[1];
      const known = id !== undefined && fake.models.includes(decodeURIComponent(id));
      if (known) reply(res, 200, { id: decodeURIComponent(id) });
      else reply(res, 404, { type: 'error', error: { type: 'not_found_error' } });
    }
  };
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

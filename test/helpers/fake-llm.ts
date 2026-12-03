import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SeenRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown> | undefined;
}

export interface FakeLlm {
  /** Ends in `/v1`, like an Ollama base URL. */
  baseUrl: string;
  seen: SeenRequest[];
  /** Replaces the handler for `/chat/completions`; the default answers `{"ok":true}`. */
  onChat(handler: (req: SeenRequest, res: ServerResponse) => void): void;
  models: string[];
  /** Answer as Ollama does: `/api/version`, and `/api/chat` with `ollamaChat`. Off by default. */
  ollama: boolean;
  /** Replaces the handler for Ollama's `/api/chat`; the default answers `{"ok":true}`. */
  onOllamaChat(handler: (req: SeenRequest, res: ServerResponse) => void): void;
  close(): Promise<void>;
}

/** An OpenAI-compatible endpoint on a local port, for the provider adapter tests. */
export async function startFakeLlm(): Promise<FakeLlm> {
  let chat: Parameters<FakeLlm['onChat']>[0] = (_req, res) => {
    reply(res, 200, {
      model: 'fake-model',
      choices: [{ message: { content: '{"ok":true}' } }],
      usage: { prompt_tokens: 12, completion_tokens: 5 },
    });
  };
  let ollamaChat: Parameters<FakeLlm['onOllamaChat']>[0] = (_req, res) => {
    reply(res, 200, {
      model: 'fake-model',
      message: { role: 'assistant', content: '{"ok":true}' },
      done: true,
      prompt_eval_count: 12,
      eval_count: 5,
    });
  };
  const fake: FakeLlm = {
    baseUrl: '',
    seen: [],
    models: ['fake-model'],
    ollama: false,
    onChat(handler) {
      chat = handler;
    },
    onOllamaChat(handler) {
      ollamaChat = handler;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
  const server: Server = createServer((req, res) => {
    void read(req).then((body) => {
      const seen: SeenRequest = {
        method: req.method ?? '',
        path: req.url ?? '',
        authorization: req.headers.authorization,
        body,
      };
      fake.seen.push(seen);
      if (seen.path === '/v1/models') reply(res, 200, { data: fake.models.map((id) => ({ id })) });
      else if (seen.path === '/v1/chat/completions') chat(seen, res);
      else if (fake.ollama && seen.path === '/api/version') reply(res, 200, { version: '0.40.3' });
      else if (fake.ollama && seen.path === '/api/chat') ollamaChat(seen, res);
      else reply(res, 404, { error: 'not found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return fake;
}

export function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

async function read(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>);
}

import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RequestOptions } from 'node:https';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fetchText, type FetchTextOptions } from '../../src/git/fetch-text.js';

const policy = { allowedGitHosts: ['github.com', 'git.corp.example'] };
const PUBLIC = '93.184.216.34';

describe('fetching a text file from an external URL', () => {
  let server: Server;
  let port: number;
  let handler: (req: IncomingMessage, res: ServerResponse) => void;
  let seen: RequestOptions[];
  let resolved: string[];
  let table: Record<string, { address: string; family: number }[]>;

  beforeAll(async () => {
    server = createServer((req, res) => {
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  });
  beforeEach(() => {
    seen = [];
    resolved = [];
    table = {
      'prompts.example': [{ address: PUBLIC, family: 4 }],
      'other.example': [{ address: '93.184.216.35', family: 4 }],
    };
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Review against our standards.\n');
    };
  });

  /** The real request code, talking to the local server instead of the address it was given. */
  const options = (over: Partial<FetchTextOptions> = {}): FetchTextOptions => ({
    policy,
    resolve: (host) => {
      resolved.push(host);
      const found = table[host];
      return found ? Promise.resolve(found) : Promise.reject(new Error('NXDOMAIN'));
    },
    transport: (opts, onResponse) => {
      seen.push(opts);
      return httpRequest(
        {
          host: '127.0.0.1',
          port,
          path: opts.path,
          method: 'GET',
          headers: opts.headers,
          signal: opts.signal,
          agent: false,
        },
        onResponse,
      );
    },
    ...over,
  });
  const fetchIt = (url: string, over: Partial<FetchTextOptions> = {}) =>
    fetchText(url, options(over));
  const blocked = (url: string, over: Partial<FetchTextOptions> = {}) =>
    expect(fetchIt(url, over)).rejects.toMatchObject({ code: 'TEXT_FETCH_BLOCKED' });

  it('returns the text, its size and where it came from', async () => {
    const out = await fetchIt('https://prompts.example/review.md');
    expect(out).toEqual({
      text: 'Review against our standards.\n',
      bytes: 30,
      host: 'prompts.example',
    });
  });

  it('asks for the file the plain way: GET on 443, no compression, no cookies, no credentials', async () => {
    await fetchIt('https://prompts.example/dir/review.md?v=2');
    const request = seen[0];
    expect(request).toMatchObject({
      method: 'GET',
      host: 'prompts.example',
      port: 443,
      servername: 'prompts.example',
      path: '/dir/review.md?v=2',
    });
    expect(request?.headers).toMatchObject({
      host: 'prompts.example',
      'accept-encoding': 'identity',
      'user-agent': 'cross-repo-ai-review',
    });
    expect(request?.headers).not.toHaveProperty('cookie');
    expect(request?.headers).not.toHaveProperty('authorization');
  });

  describe('the connection goes only to an address that was checked', () => {
    it('resolves the name once and gives the connection exactly those addresses, never asking DNS again', async () => {
      table['prompts.example'] = [
        { address: PUBLIC, family: 4 },
        { address: '93.184.216.40', family: 4 },
      ];
      await fetchIt('https://prompts.example/a.md');

      expect(resolved).toEqual(['prompts.example']);
      const lookup = seen[0]?.lookup as (
        n: string,
        o: object,
        cb: (...a: unknown[]) => void,
      ) => void;
      const answer = (o: object) =>
        new Promise<unknown[]>((resolve) => {
          lookup('prompts.example', o, (...a) => {
            resolve(a);
          });
        });
      expect(await answer({})).toEqual([null, PUBLIC, 4]);
      expect(await answer({ all: true })).toEqual([null, table['prompts.example']]);
      expect(resolved).toEqual(['prompts.example']);
    });

    it('refuses a name when any of its addresses is internal, so a mixed answer cannot slip a private one in', async () => {
      table['mixed.example'] = [
        { address: PUBLIC, family: 4 },
        { address: '10.0.0.5', family: 4 },
      ];
      await blocked('https://mixed.example/a.md');
      expect(seen).toEqual([]);
    });

    it.each([
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.9',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:10.0.0.1',
    ])('refuses a name that resolves to %s, and contacts nothing', async (address) => {
      table['sneaky.example'] = [{ address, family: address.includes(':') ? 6 : 4 }];
      await blocked('https://sneaky.example/a.md');
      expect(seen).toEqual([]);
    });

    it('refuses an IP address written in the URL when it is internal, and allows a public one', async () => {
      await blocked('https://127.0.0.1/a.md');
      await blocked('https://[::1]/a.md');
      await blocked('https://169.254.169.254/latest/meta-data');
      expect(seen).toEqual([]);
      await fetchIt(`https://${PUBLIC}/a.md`);
      expect(seen[0]).toMatchObject({ host: PUBLIC });
      expect(resolved).toEqual([]);
    });

    it('lets a git host the operator listed be on a private network, as for cloning', async () => {
      table['git.corp.example'] = [{ address: '10.20.0.7', family: 4 }];
      await expect(fetchIt('https://git.corp.example/raw/review.md')).resolves.toMatchObject({
        host: 'git.corp.example',
      });
      table['not-listed.example'] = [{ address: '10.20.0.7', family: 4 }];
      await blocked('https://not-listed.example/raw/review.md');
    });

    it('says a name could not be found, without a stack trace', async () => {
      await expect(fetchIt('https://nowhere.example/a.md')).rejects.toMatchObject({
        code: 'TEXT_FETCH_FAILED',
        message: expect.stringContaining('could not be resolved') as string,
      });
    });
  });

  describe('which URLs it will try at all', () => {
    it.each([
      'http://prompts.example/a.md',
      'ftp://prompts.example/a.md',
      'file:///etc/passwd',
      'https://user:secret@prompts.example/a.md',
      'https://prompts.example:8443/a.md',
      'https://prompts.example:22/a.md',
      'https://localhost/a.md',
      'https://intranet/a.md',
      'https://wiki.internal/a.md',
      'https://printer.local/a.md',
      'not a url',
      '',
    ])('refuses %j', async (url) => {
      await blocked(url);
      expect(seen).toEqual([]);
      expect(resolved).toEqual([]);
    });

    it('accepts the standard port written out', async () => {
      await fetchIt('https://prompts.example:443/a.md');
      expect(seen[0]).toMatchObject({ port: 443 });
    });
  });

  describe('redirects', () => {
    const redirect = (to: string, status = 302) => {
      handler = (_req, res) => {
        res.writeHead(status, { location: to });
        res.end();
      };
    };

    it('follows a redirect to another public place, relative or absolute, and reports where the text came from', async () => {
      handler = (req, res) => {
        if (req.url === '/old') {
          res.writeHead(301, { location: '/new.md' });
          res.end();
        } else if (req.url === '/new.md') {
          res.writeHead(302, { location: 'https://other.example/final.md' });
          res.end();
        } else {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('final');
        }
      };
      const out = await fetchIt('https://prompts.example/old');
      expect(out).toMatchObject({ text: 'final', host: 'other.example' });
      expect(resolved).toEqual(['prompts.example', 'prompts.example', 'other.example']);
    });

    it.each([
      ['an internal address', 'https://127.0.0.1/secret'],
      ['a cloud metadata address', 'https://169.254.169.254/latest/meta-data/'],
      ['a name with no dot', 'https://intranet/secret'],
      ['plain http', 'http://other.example/a.md'],
      ['a URL with credentials', 'https://user:pw@other.example/a.md'],
      ['another port', 'https://other.example:8443/a.md'],
    ])('does not follow a redirect to %s', async (_name, to) => {
      redirect(to);
      await blocked('https://prompts.example/a.md');
      expect(seen).toHaveLength(1);
    });

    it('checks the addresses of the place it is sent to, not only its name', async () => {
      table['rebind.example'] = [{ address: '10.0.0.9', family: 4 }];
      redirect('https://rebind.example/a.md');
      await blocked('https://prompts.example/a.md');
      expect(seen).toHaveLength(1);
    });

    it('gives up after three redirects', async () => {
      redirect('/again');
      await expect(fetchIt('https://prompts.example/a.md')).rejects.toMatchObject({
        code: 'TEXT_FETCH_FAILED',
        message: expect.stringContaining('redirected too many times') as string,
      });
      expect(seen).toHaveLength(4);
    });

    it('fails on a redirect that goes nowhere', async () => {
      handler = (_req, res) => {
        res.writeHead(302);
        res.end();
      };
      await expect(fetchIt('https://prompts.example/a.md')).rejects.toMatchObject({
        code: 'TEXT_FETCH_FAILED',
      });
    });
  });

  describe('what arrives', () => {
    const send = (status: number, headers: Record<string, string>, body: string | Buffer) => {
      handler = (_req, res) => {
        res.writeHead(status, headers);
        res.end(body);
      };
    };

    it.each([404, 403, 500, 204])(
      'fails on a %i, saying which, without the path',
      async (status) => {
        send(status, {}, '');
        await expect(
          fetchIt('https://prompts.example/secret/path?token=abc'),
        ).rejects.toMatchObject({
          code: 'TEXT_FETCH_FAILED',
          message: expect.stringContaining(String(status)) as string,
        });
      },
    );

    it('never puts the path or the query, which may hold a token, in an error', async () => {
      send(500, {}, '');
      const error = await fetchIt('https://prompts.example/p/ath?token=SECRET-TOKEN').catch(
        (e: unknown) => e,
      );
      expect((error as Error).message).not.toContain('SECRET-TOKEN');
      expect((error as Error).message).not.toContain('/p/ath');
      expect((error as Error).message).toContain('prompts.example');
    });

    it('takes a file of exactly the limit, and refuses one byte more', async () => {
      send(200, { 'content-type': 'text/plain' }, 'x'.repeat(100));
      expect((await fetchIt('https://prompts.example/a.md', { maxBytes: 100 })).bytes).toBe(100);
      send(200, { 'content-type': 'text/plain' }, 'x'.repeat(101));
      await expect(
        fetchIt('https://prompts.example/a.md', { maxBytes: 100 }),
      ).rejects.toMatchObject({ code: 'TEXT_FETCH_TOO_LARGE' });
    });

    it('refuses a file that says up front it is too large, without reading it', async () => {
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '10000000' });
        res.write('x');
      };
      await expect(fetchIt('https://prompts.example/a.md')).rejects.toMatchObject({
        code: 'TEXT_FETCH_TOO_LARGE',
      });
    });

    it('stops reading a stream that never ends, once it passes the limit', async () => {
      let sent = 0;
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        const timer = setInterval(() => {
          sent += 4096;
          res.write('x'.repeat(4096));
        }, 1);
        res.on('close', () => {
          clearInterval(timer);
        });
      };
      await expect(
        fetchIt('https://prompts.example/a.md', { maxBytes: 20_000 }),
      ).rejects.toMatchObject({ code: 'TEXT_FETCH_TOO_LARGE' });
      expect(sent).toBeLessThan(200_000);
    });

    it('refuses compressed data, which could swell far past the limit', async () => {
      send(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }, 'x');
      await expect(fetchIt('https://prompts.example/a.md')).rejects.toMatchObject({
        code: 'TEXT_FETCH_FAILED',
        message: expect.stringContaining('compressed') as string,
      });
    });

    it('refuses a web page and says to use a link to the text itself', async () => {
      send(200, { 'content-type': 'text/html; charset=utf-8' }, '<html>GitHub</html>');
      await expect(fetchIt('https://prompts.example/a.md')).rejects.toMatchObject({
        code: 'TEXT_FETCH_NOT_TEXT',
        message: expect.stringContaining('a raw file') as string,
      });
    });

    it.each([
      ['bytes that are not UTF-8', Buffer.from([0x66, 0xff, 0xfe, 0x6f])],
      ['a NUL byte, as in a binary', Buffer.from('abc\u0000def')],
    ])('refuses %s', async (_name, body) => {
      send(200, { 'content-type': 'application/octet-stream' }, body);
      await expect(fetchIt('https://prompts.example/a.md')).rejects.toMatchObject({
        code: 'TEXT_FETCH_NOT_TEXT',
      });
    });

    it('takes text whatever the type says, if it is clean UTF-8, and takes an empty file (the caller decides)', async () => {
      send(200, { 'content-type': 'application/octet-stream' }, 'héllo — ünïcode');
      expect((await fetchIt('https://prompts.example/a.md')).text).toBe('héllo — ünïcode');
      send(200, {}, '');
      expect(await fetchIt('https://prompts.example/a.md')).toMatchObject({ text: '', bytes: 0 });
    });
  });

  describe('time', () => {
    it('gives up on a server that never answers', async () => {
      handler = () => undefined;
      await expect(
        fetchIt('https://prompts.example/a.md', { timeoutMs: 150 }),
      ).rejects.toMatchObject({ code: 'TEXT_FETCH_TIMEOUT' });
    });

    it('gives up on a server that starts and stalls', async () => {
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('begin');
      };
      await expect(
        fetchIt('https://prompts.example/a.md', { timeoutMs: 150 }),
      ).rejects.toMatchObject({ code: 'TEXT_FETCH_TIMEOUT' });
    });

    it('gives up on a name that is slow to resolve', async () => {
      await expect(
        fetchIt('https://prompts.example/a.md', {
          timeoutMs: 100,
          resolve: () => new Promise(() => undefined),
        }),
      ).rejects.toMatchObject({ code: 'TEXT_FETCH_TIMEOUT' });
    });

    it('counts redirects in the same time', async () => {
      handler = (_req, res) => {
        setTimeout(() => {
          res.writeHead(302, { location: '/next' });
          res.end();
        }, 80);
      };
      await expect(
        fetchIt('https://prompts.example/a.md', { timeoutMs: 200 }),
      ).rejects.toMatchObject({ code: 'TEXT_FETCH_TIMEOUT' });
    });
  });

  it('says the place could not be reached, when it cannot, without the details', async () => {
    const error = await fetchIt('https://prompts.example/a.md', {
      transport: (opts) =>
        httpRequest({ host: '127.0.0.1', port: 1, path: opts.path, agent: false }, () => undefined),
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'TEXT_FETCH_FAILED' });
    expect((error as Error).message).toMatch(/could not be reached/);
    expect((error as Error).message).not.toContain('127.0.0.1');
  });
});

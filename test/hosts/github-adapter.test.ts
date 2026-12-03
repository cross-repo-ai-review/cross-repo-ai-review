import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMongoClient } from '../../src/db/mongo.js';
import { GitHubAdapter } from '../../src/hosts/github/adapter.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { saveGitHubApp } from '../../src/secrets/github-app.js';
import { SecretStore } from '../../src/secrets/store.js';
import { startFakeGitHub, type FakeGitHub, type Reply } from '../helpers/fake-github.js';
import { emptyDatabase } from '../helpers/mongo.js';

const APP_ID = 4242;
const repoOf = (name = 'host', trackedBranch = 'main') => ({
  repoId: name,
  gitUrl: `https://github.com/acme/${name}.git`,
  trackedBranch,
});
/** Everything an error carries, including what is hidden from `message`. */
const everything = (error: unknown): string =>
  JSON.stringify(error, Object.getOwnPropertyNames(error)) + String((error as Error).stack);

describe('GitHub adapter', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: SecretStore;
  let fake: FakeGitHub;
  let pair: { privateKey: KeyObject; publicKey: KeyObject };
  let privatePem: string;

  const newPair = () => {
    const made = generateKeyPairSync('rsa', { modulusLength: 2048 });
    return { ...made, pem: made.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string };
  };
  const adapter = (options: Partial<ConstructorParameters<typeof GitHubAdapter>[0]> = {}) =>
    new GitHubAdapter({ secrets: store, apiUrl: fake.url, webHost: 'github.com', ...options });

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('gh-adapter');
    await emptyDatabase(db);
    store = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    const made = newPair();
    pair = made;
    privatePem = made.pem;
    fake = await startFakeGitHub(() => pair.publicKey);
  });

  afterEach(async () => {
    await fake.close();
  });

  const install = () => saveGitHubApp(store, { appId: APP_ID, privateKey: privatePem });
  const callsTo = (fragment: string) => fake.requests.filter((r) => r.path.includes(fragment));
  const lookups = () => fake.requests.filter((r) => r.path.endsWith('/installation'));

  describe('with no App stored', () => {
    it('clones anonymously, and never calls GitHub', async () => {
      const access = await adapter().cloneAccess(repoOf());
      expect(access).toEqual({ url: 'https://github.com/acme/host.git' });
      expect(fake.requests).toHaveLength(0);
    });

    it('turns any form of the repo URL into the https one', async () => {
      for (const gitUrl of [
        'git@github.com:acme/host.git',
        'ssh://git@github.com/acme/host',
        'https://GitHub.com/acme/host/',
      ])
        expect((await adapter().cloneAccess({ ...repoOf(), gitUrl })).url).toBe(
          'https://github.com/acme/host.git',
        );
    });
  });

  describe('with an App stored', () => {
    beforeEach(async () => {
      await install();
    });

    it('asks GitHub for a token of its own for this repo, and hands it over for git', async () => {
      const access = await adapter().cloneAccess(repoOf());

      expect(access).toEqual({
        url: 'https://github.com/acme/host.git',
        credentials: {
          origin: 'https://github.com',
          username: 'x-access-token',
          token: fake.issued[0],
        },
      });
      expect(access.credentials?.token).toMatch(/^ghs_issued/);
    });

    it('proves who it is with a short JWT signed by the App’s key', async () => {
      await adapter().cloneAccess(repoOf());
      const signed = fake.requests.filter((r) => r.jwt !== undefined);
      expect(signed.length).toBeGreaterThanOrEqual(2);
      for (const r of signed) {
        expect(r.jwt).toMatchObject({ valid: true, iss: String(APP_ID) });
        expect(r.jwt?.lifetimeSeconds).toBeLessThanOrEqual(660);
      }
    });

    it('asks for read access to this one repository and nothing more', async () => {
      await adapter().cloneAccess(repoOf('host'));
      const [lookup] = lookups();
      expect(lookup?.path).toBe('/repos/acme/host/installation');
      const [token] = callsTo('/access_tokens');
      expect(token?.path).toBe('/app/installations/99/access_tokens');
      expect(token?.body).toEqual({
        repositories: ['host'],
        permissions: { contents: 'read', metadata: 'read' },
      });
    });

    it('reuses a token while it is good, and asks again for another repo', async () => {
      const a = adapter();
      const first = await a.cloneAccess(repoOf('host'));
      const again = await a.cloneAccess(repoOf('host'));
      expect(again.credentials?.token).toBe(first.credentials?.token);
      expect(callsTo('/access_tokens')).toHaveLength(1);
      expect(lookups()).toHaveLength(1);

      const other = await a.cloneAccess(repoOf('cart'));
      expect(other.credentials?.token).not.toBe(first.credentials?.token);
      expect(callsTo('/access_tokens')).toHaveLength(2);
      expect(callsTo('/access_tokens')[1]?.body).toMatchObject({ repositories: ['cart'] });
    });

    it('does not hand out a token that is about to expire', async () => {
      let offsetMs = 0;
      const a = adapter({ now: () => Date.now() + offsetMs });
      const first = await a.cloneAccess(repoOf());

      // 45 minutes later the token still has 15 minutes: plenty for a clone.
      offsetMs = 45 * 60_000;
      expect((await a.cloneAccess(repoOf())).credentials?.token).toBe(first.credentials?.token);
      // At 55 minutes it has five left, less than a clone should be trusted with.
      offsetMs = 55 * 60_000;
      const later = await a.cloneAccess(repoOf());
      expect(later.credentials?.token).not.toBe(first.credentials?.token);
      expect(fake.issued).toHaveLength(2);
    });

    it('takes a replaced key into use within the credentials’ lifetime, and not before', async () => {
      const a = adapter({ credentialsTtlMs: 0 });
      await a.cloneAccess(repoOf());
      const replacement = newPair();
      pair = replacement;
      await saveGitHubApp(store, { appId: APP_ID, privateKey: replacement.pem });
      // The next call loads the new key; GitHub (the fake) only accepts JWTs signed by it.
      const access = await a.cloneAccess(repoOf('cart'));
      expect(access.credentials?.token).toBeDefined();
      expect(fake.requests.at(-1)?.jwt?.valid).toBe(true);

      // With a long lifetime the key loaded first keeps being used.
      const slow = adapter({ credentialsTtlMs: 60_000 });
      await slow.cloneAccess(repoOf('billing'));
      const before = fake.requests.length;
      pair = newPair();
      await saveGitHubApp(store, {
        appId: APP_ID,
        privateKey: pair.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string,
      });
      await slow.cloneAccess(repoOf('billing'));
      expect(fake.requests).toHaveLength(before);
    });

    it('fails, rather than cloning anonymously, when the stored App cannot be opened', async () => {
      const blind = new GitHubAdapter({
        secrets: await SecretStore.open(db, undefined),
        apiUrl: fake.url,
        webHost: 'github.com',
      });
      await expect(blind.cloneAccess(repoOf())).rejects.toMatchObject({
        code: 'SECRETS_KEY_MISSING',
      });
      expect(fake.requests).toHaveLength(0);
    });

    describe('says what is wrong, and leaks nothing, when', () => {
      const cases: [string, 'installation' | 'token', Reply, string][] = [
        [
          'the App is not installed on the repo',
          'installation',
          { status: 404 },
          'GITHUB_APP_NOT_INSTALLED',
        ],
        [
          'the installation was removed meanwhile',
          'token',
          { status: 404 },
          'GITHUB_APP_NOT_INSTALLED',
        ],
        [
          'GitHub rejects the App’s credentials',
          'installation',
          { status: 401 },
          'GITHUB_APP_AUTH_FAILED',
        ],
        ['GitHub rejects the token request', 'token', { status: 401 }, 'GITHUB_APP_AUTH_FAILED'],
        [
          'the App lacks the permissions asked for',
          'token',
          { status: 422 },
          'GITHUB_APP_AUTH_FAILED',
        ],
        ['the App is suspended', 'installation', { status: 403 }, 'GITHUB_APP_AUTH_FAILED'],
        [
          'GitHub is limiting requests (403)',
          'installation',
          { status: 403, headers: { 'x-ratelimit-remaining': '0' } },
          'GITHUB_API_UNAVAILABLE',
        ],
        [
          'GitHub is limiting requests (429)',
          'token',
          { status: 429, headers: { 'retry-after': '30' } },
          'GITHUB_API_UNAVAILABLE',
        ],
        ['GitHub has an error', 'installation', { status: 502 }, 'GITHUB_API_UNAVAILABLE'],
        ['GitHub is down', 'token', { status: 503 }, 'GITHUB_API_UNAVAILABLE'],
      ];
      it.each(cases)('%s', async (_name, route, reply, code) => {
        fake.override[route] = reply;
        let caught: unknown;
        try {
          await adapter().cloneAccess(repoOf());
        } catch (error) {
          caught = error;
        }
        expect(caught).toMatchObject({ code });
        const text = everything(caught);
        expect(text).not.toContain('ghs_');
        expect(text).not.toContain('eyJ');
        expect(text).not.toContain('PRIVATE KEY');
        expect(text).not.toMatch(/bearer|authorization/i);
      });

      it('GitHub cannot be reached', async () => {
        const gone = adapter({ apiUrl: 'http://127.0.0.1:1' });
        await expect(gone.cloneAccess(repoOf())).rejects.toMatchObject({
          code: 'GITHUB_API_UNAVAILABLE',
        });
      });

      it('GitHub does not answer in time', async () => {
        fake.hang = true;
        await expect(
          adapter({ requestTimeoutMs: 150 }).cloneAccess(repoOf()),
        ).rejects.toMatchObject({
          code: 'GITHUB_API_UNAVAILABLE',
        });
      });

      it('the stored key cannot sign', async () => {
        // A key that parses but that GitHub's fake does not know is a 401; one that cannot sign is this.
        const broken = new GitHubAdapter({
          secrets: store,
          apiUrl: fake.url,
          webHost: 'github.com',
        });
        await store.put('github-app', 'not a key', { metadata: { appId: APP_ID } });
        await expect(broken.cloneAccess(repoOf())).rejects.toMatchObject({
          code: 'GITHUB_APP_AUTH_FAILED',
        });
      });
    });

    describe('finding the head of a branch', () => {
      it('asks as the App, for the branch as written', async () => {
        const sha = await adapter().headOf(repoOf('host', 'feature/x+1'));
        expect(sha).toBe('c'.repeat(40));
        const [call] = callsTo('/git/ref/');
        expect(call?.path).toBe('/repos/acme/host/git/ref/heads/feature/x+1');
        expect(call?.headers.authorization).toBe(`token ${fake.issued[0] ?? ''}`);
      });

      it('asks again with the ETag, so a branch that has not moved costs no rate limit', async () => {
        const github = adapter();
        expect(await github.headOf(repoOf())).toBe('c'.repeat(40));
        // GitHub answers 304 to the second ask: the same commit, from what it said before.
        expect(await github.headOf(repoOf())).toBe('c'.repeat(40));
        const asks = callsTo('/git/ref/');
        expect(asks.map((r) => r.headers['if-none-match'])).toEqual([
          undefined,
          `"${'c'.repeat(40)}"`,
        ]);
        // A push moves the branch: the conditional ask gets the new head, and that is remembered.
        fake.headSha = 'd'.repeat(40);
        expect(await github.headOf(repoOf())).toBe('d'.repeat(40));
        expect(await github.headOf(repoOf())).toBe('d'.repeat(40));
        expect(callsTo('/git/ref/').at(-1)?.headers['if-none-match']).toBe(`"${'d'.repeat(40)}"`);
      });

      it('remembers each branch of each repo apart', async () => {
        const github = adapter();
        await github.headOf(repoOf('host', 'main'));
        await github.headOf(repoOf('host', 'dev'));
        expect(callsTo('/git/ref/').map((r) => r.headers['if-none-match'])).toEqual([
          undefined,
          undefined,
        ]);
      });

      it('says when GitHub limits it, with the time GitHub gives to try again', async () => {
        fake.override.ref = {
          status: 403,
          headers: { 'retry-after': '30', 'x-ratelimit-remaining': '0' },
          body: { message: 'API rate limit exceeded' },
        };
        const before = Date.now();
        const error = await adapter()
          .headOf(repoOf())
          .catch((e: unknown) => e as { code: string; retryAt?: Date });
        expect(error).toMatchObject({ code: 'GITHUB_API_UNAVAILABLE' });
        const at = (error as { retryAt?: Date }).retryAt?.getTime() ?? 0;
        expect(at).toBeGreaterThanOrEqual(before + 29_000);
        expect(at).toBeLessThanOrEqual(Date.now() + 31_000);
      });

      it('says when the branch is not there', async () => {
        fake.override.ref = { status: 404 };
        await expect(adapter().headOf(repoOf())).rejects.toMatchObject({
          code: 'GITHUB_BRANCH_NOT_FOUND',
        });
      });

      it('does not trust an answer that is not a commit id', async () => {
        fake.override.ref = { status: 200, body: { object: { sha: 'main' } } };
        await expect(adapter().headOf(repoOf())).rejects.toMatchObject({
          code: 'GITHUB_API_UNAVAILABLE',
        });
      });

      it.each(['-x', 'a?b', 'a#b', 'a%2Fb', 'a b', '../x'])(
        'never puts the branch %j in a request',
        async (branch) => {
          await expect(adapter().headOf(repoOf('host', branch))).rejects.toMatchObject({
            code: 'GIT_URL_REJECTED',
          });
          expect(callsTo('/git/ref/')).toHaveLength(0);
        },
      );
    });
  });

  it('looks up a branch anonymously when no App is stored', async () => {
    expect(await adapter().headOf(repoOf())).toBe('c'.repeat(40));
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.headers.authorization).toBeUndefined();
  });

  describe('repo URLs', () => {
    it.each([
      'https://github.com/acme/host.git',
      'https://github.com/acme/host',
      'git@github.com:acme/host.git',
      'ssh://git@github.com/acme/host.git',
      'https://github.com/acme/my.repo-1_x',
    ])('accepts %s', (gitUrl) => {
      expect(() => {
        adapter().assertRepoUrl(gitUrl);
      }).not.toThrow();
    });

    it.each([
      'https://gitlab.com/acme/host.git',
      'https://github.com.evil.example/acme/host.git',
      'https://github.com/acme',
      'https://github.com/acme/host/extra',
      'https://github.com/acme/../host',
      'https://github.com/-acme/host',
      'https://github.com/acme/ho st',
      'git@gitlab.com:acme/host.git',
      '/local/path',
      'not a url',
    ])('refuses %s', (gitUrl) => {
      expect(() => {
        adapter().assertRepoUrl(gitUrl);
      }).toThrow(expect.objectContaining({ code: 'GIT_REPO_URL_UNSUPPORTED' }) as Error);
    });
  });

  describe('which host repos live on', () => {
    it('is github.com for the public API', async () => {
      const a = new GitHubAdapter({ secrets: store });
      expect(a.webHost).toBe('github.com');
      expect((await a.cloneAccess(repoOf())).url).toBe('https://github.com/acme/host.git');
    });

    it('is the Enterprise Server’s own host for its API', async () => {
      const a = new GitHubAdapter({ secrets: store, apiUrl: 'https://ghe.example.com/api/v3' });
      expect(a.webHost).toBe('ghe.example.com');
      const access = await a.cloneAccess({
        ...repoOf(),
        gitUrl: 'https://ghe.example.com/acme/host.git',
      });
      expect(access.url).toBe('https://ghe.example.com/acme/host.git');
      expect(() => {
        a.assertRepoUrl('https://github.com/acme/host.git');
      }).toThrow(/ghe\.example\.com/);
    });
  });

  describe('what a person may do in a repo', () => {
    beforeEach(async () => {
      await install();
    });
    const asks = () => callsTo('/collaborators/');

    it.each(['admin', 'write', 'read', 'none'] as const)(
      'says %s when the host says so',
      async (level) => {
        fake.collaborators['acme/host:maria'] = level;
        expect(await adapter().permissionOf(repoOf(), 'maria')).toBe(level);
      },
    );

    it('asks as the App, with a token of its own for this repo, and reads nothing else of the person', async () => {
      fake.collaborators['acme/host:maria'] = 'write';
      await adapter().permissionOf(repoOf(), 'maria');
      expect(asks()).toHaveLength(1);
      expect(asks()[0]).toMatchObject({
        method: 'GET',
        path: '/repos/acme/host/collaborators/maria/permission',
      });
      expect(asks()[0]?.headers.authorization).toBe(`token ${fake.issued[0] ?? ''}`);
      // Metadata read is what the endpoint needs, and the App has it: no new permission is asked for.
      expect(fake.permissionsAsked.at(-1)).toEqual({ contents: 'read', metadata: 'read' });
    });

    it('says none for a person the host does not know, without throwing', async () => {
      expect(await adapter().permissionOf(repoOf(), 'nobody')).toBe('none');
    });

    it('says none for something the host answers that is not one of the four levels', async () => {
      fake.override.permission = { status: 200, body: { permission: 'owner-ish' } };
      expect(await adapter().permissionOf(repoOf(), 'maria')).toBe('none');
      fake.override.permission = { status: 200, body: {} };
      expect(await adapter().permissionOf(repoOf(), 'maria')).toBe('none');
    });

    it('sends a bot’s login with its brackets, and nothing that cannot be a login', async () => {
      fake.collaborators['acme/host:dependabot[bot]'] = 'write';
      expect(await adapter().permissionOf(repoOf(), 'dependabot[bot]')).toBe('write');
      const before = asks().length;
      for (const bad of ['', '../x', 'a/b', 'a b', 'x'.repeat(40), '-lead', 'a?b=c', 'a%2Fb'])
        expect(await adapter().permissionOf(repoOf(), bad), JSON.stringify(bad)).toBe('none');
      expect(asks()).toHaveLength(before);
    });

    it('throws, and does not say none, when GitHub cannot answer, so the caller can try again', async () => {
      for (const reply of [
        { status: 500, body: {} },
        { status: 503, body: {} },
        { status: 403, body: { message: 'rate limit' }, headers: { 'x-ratelimit-remaining': '0' } },
      ] as const) {
        fake.override.permission = reply;
        await expect(adapter().permissionOf(repoOf(), 'maria')).rejects.toMatchObject({
          code: expect.stringMatching(/^GITHUB_/) as string,
        });
      }
    });

    it('keeps the token out of anything it throws', async () => {
      fake.override.permission = { status: 500, body: {} };
      const error = await adapter()
        .permissionOf(repoOf(), 'maria')
        .catch((e: unknown) => e);
      expect(everything(error)).not.toContain(fake.issued[0] ?? 'no-token');
    });
  });
});

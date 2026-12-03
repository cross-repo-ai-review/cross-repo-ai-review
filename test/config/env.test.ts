import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { ConfigError } from '../../src/lib/errors.js';

const required = {
  MONGODB_URI: 'mongodb://localhost:27017/crr?directConnection=true',
  REDIS_URL: 'redis://localhost:6379',
};

describe('loadConfig, the merge gate', () => {
  it('refuses a failOn value or an atRisk value that no review reads, so a typo is not silent', () => {
    expect(() => loadConfig({ ...required, REVIEW_GATE_FAIL_ON: 'breaks_now,typo' })).toThrow();
    expect(() => loadConfig({ ...required, REVIEW_GATE_AT_RISK: 'ignore' })).toThrow();
    expect(
      loadConfig({
        ...required,
        REVIEW_GATE_FAIL_ON: 'at_risk, breaks_now',
        REVIEW_GATE_AT_RISK: 'fail',
      }).review.gate,
    ).toMatchObject({ failOn: ['at_risk', 'breaks_now'], atRisk: 'fail' });
  });
});

describe('loadConfig, the wait for a verdict', () => {
  it('reads the wait and what happens when it runs out, and refuses a value no review can use', () => {
    expect(loadConfig(required).review.gate).toMatchObject({
      timeoutMinutes: 15,
      onTimeout: 'open',
    });
    expect(
      loadConfig({
        ...required,
        REVIEW_GATE_TIMEOUT_MINUTES: '45',
        REVIEW_GATE_ON_TIMEOUT: 'closed',
      }).review.gate,
    ).toMatchObject({ timeoutMinutes: 45, onTimeout: 'closed' });
    for (const bad of ['0', '241', '1.5', 'soon'])
      expect(() => loadConfig({ ...required, REVIEW_GATE_TIMEOUT_MINUTES: bad }), bad).toThrow();
    expect(() => loadConfig({ ...required, REVIEW_GATE_ON_TIMEOUT: 'shut' })).toThrow();
  });
});

describe('loadConfig', () => {
  it('applies defaults when only the required variables are set', () => {
    expect(loadConfig(required)).toEqual({
      nodeEnv: 'development',
      port: 3000,
      logLevel: 'info',
      mongodbUri: required.MONGODB_URI,
      redisUrl: required.REDIS_URL,
      bodyLimit: '1mb',
      rateLimit: { windowMs: 60_000, max: 300 },
      trustProxy: 0,
      scan: { concurrency: 2, jobTimeoutMs: 600_000, extractMemoryMb: 2_048 },
      review: {
        concurrency: 2,
        concurrencyPerRepo: 2,
        baseWaitMs: 300_000,
        jobTimeoutMs: 900_000,
        limits: {
          allowedModels: [],
          maxTokensPerRun: 1_000_000,
          blockedPaths: [
            '**/.env',
            '**/.env.*',
            '**/*.pem',
            '**/*.key',
            '**/*.p12',
            '**/*.pfx',
            '**/id_rsa*',
            '**/id_ed25519*',
            '**/.npmrc',
            '**/credentials*.json',
            '**/secrets/**',
          ],
        },
        gate: {
          mode: 'advisory',
          failOn: ['breaks_now', 'inrepo_high'],
          atRisk: 'warn',
          staleBrain: 'use_last_good',
          timeoutMinutes: 15,
          onTimeout: 'open',
          overrideLabel: 'cross-repo-ack',
        },
        inlineComments: 'enabled',
        recommendPrompts: 'enabled',
        consumerReview: true,
        typeChecks: {
          enabled: true,
          excludeRepos: [],
          maxConsumers: 10,
          timeoutMs: 60_000,
          totalMs: 300_000,
          memoryMb: 1_024,
          mypyPath: '/opt/mypy',
        },
      },
      sync: {
        pollIntervalMs: 300_000,
        pollConcurrency: 4,
        reconcileCron: '0 3 * * *',
        reconcileCycleDays: 7,
      },
      retention: { brainVersions: 20, scanJobsDays: 30, deadScanJobsDays: 90, deletedRepoDays: 15 },
      secrets: { previousKeys: [] },
      publicUrl: 'http://localhost:3000',
      session: { idleMs: 3_600_000, maxMs: 28_800_000, cookieSecure: false },
      github: { apiUrl: 'https://api.github.com' },
      pythonBin: 'python3',
      allowedGitHosts: ['github.com'],
    });
  });

  describe('the reviews of one repo that run at once', () => {
    it('is read from REVIEW_CONCURRENCY_PER_REPO, and apart from the worker’s own limit', () => {
      const config = loadConfig({
        ...required,
        REVIEW_CONCURRENCY: '6',
        REVIEW_CONCURRENCY_PER_REPO: '3',
      });
      expect(config.review.concurrency).toBe(6);
      expect(config.review.concurrencyPerRepo).toBe(3);
    });

    it.each(['0', '-1', '33', 'many', '1.5'])('refuses %j', (value) => {
      expect(() => loadConfig({ ...required, REVIEW_CONCURRENCY_PER_REPO: value })).toThrow(
        ConfigError,
      );
    });

    it.each(['1', '32'])('accepts the ends of the range, %s', (value) => {
      expect(
        loadConfig({ ...required, REVIEW_CONCURRENCY_PER_REPO: value }).review.concurrencyPerRepo,
      ).toBe(Number(value));
    });
  });

  it('reads the allowed git hosts as a trimmed, lower-case list', () => {
    expect(
      loadConfig({ ...required, ALLOWED_GIT_HOSTS: ' GitHub.com, gitlab.corp.example ,,' })
        .allowedGitHosts,
    ).toEqual(['github.com', 'gitlab.corp.example']);
  });

  it.each(['', ',', 'https://github.com', 'git hub.com', 'github.com/acme', '-bad.com'])(
    'refuses %j as the allowed git hosts',
    (value) => {
      expect(() => loadConfig({ ...required, ALLOWED_GIT_HOSTS: value })).toThrow(ConfigError);
    },
  );

  describe('the GitHub API URL', () => {
    it('defaults to github.com’s', () => {
      expect(loadConfig(required).github.apiUrl).toBe('https://api.github.com');
    });

    it('takes an Enterprise Server’s, without a trailing slash', () => {
      expect(
        loadConfig({ ...required, GITHUB_API_URL: 'https://ghe.example.com/api/v3/' }).github
          .apiUrl,
      ).toBe('https://ghe.example.com/api/v3');
    });

    it.each([
      'http://api.github.com',
      'api.github.com',
      'ftp://ghe.example.com',
      'https://127.0.0.1',
    ])('refuses %s', (value) => {
      expect(() => loadConfig({ ...required, GITHUB_API_URL: value })).toThrow(ConfigError);
    });
  });

  describe('the public address and sessions', () => {
    const config = (env: Record<string, string>) => loadConfig({ ...required, ...env });

    it('defaults to this machine on the port, with plain-http cookies', () => {
      const c = loadConfig(required);
      expect(c.publicUrl).toBe('http://localhost:3000');
      expect(c.session).toEqual({ idleMs: 3_600_000, maxMs: 28_800_000, cookieSecure: false });
      expect(config({ PORT: '8080' }).publicUrl).toBe('http://localhost:8080');
    });

    it('reads the public URL as an origin, and marks cookies Secure for https', () => {
      const c = config({
        PUBLIC_URL: 'https://hub.example.com/',
        SESSION_IDLE_MINUTES: '15',
        SESSION_MAX_HOURS: '2',
      });
      expect(c.publicUrl).toBe('https://hub.example.com');
      expect(c.session).toEqual({ idleMs: 900_000, maxMs: 7_200_000, cookieSecure: true });
    });

    it.each([
      ['http://hub.example.com'],
      ['https://hub.example.com/app'],
      ['https://hub.example.com/?x=1'],
      ['https://hub.example.com/#x'],
      ['https://user:pw@hub.example.com'],
      ['ftp://hub.example.com'],
      ['hub.example.com'],
    ])('refuses the public URL %s', (url) => {
      expect(() => config({ PUBLIC_URL: url })).toThrow(ConfigError);
    });

    it('allows plain http for a hub on this machine, and then does not mark cookies Secure', () => {
      for (const url of ['http://localhost:3000', 'http://127.0.0.1:3000']) {
        const c = config({ PUBLIC_URL: url });
        expect(c.publicUrl).toBe(url);
        expect(c.session.cookieSecure).toBe(false);
      }
      expect(config({ PUBLIC_URL: 'https://localhost:3000' }).session.cookieSecure).toBe(true);
    });

    it.each([
      ['SESSION_IDLE_MINUTES', '0'],
      ['SESSION_IDLE_MINUTES', '1441'],
      ['SESSION_IDLE_MINUTES', '1.5'],
      ['SESSION_MAX_HOURS', '0'],
      ['SESSION_MAX_HOURS', '169'],
    ])('refuses %s=%s', (name, value) => {
      expect(() => config({ [name]: value })).toThrow(ConfigError);
    });

    it('ignores the settings of the single sign-on that was removed', () => {
      const c = config({ OIDC_ISSUER_URL: 'https://login.example.com', OIDC_CLIENT_ID: 'crr' });
      expect(c).not.toHaveProperty('oidc');
    });
  });

  describe('the admin token', () => {
    const token = 'a'.repeat(32);

    it('is optional: without it the admin endpoints stay shut', () => {
      expect(loadConfig(required)).not.toHaveProperty('adminToken');
    });

    it('is read as it is given', () => {
      expect(loadConfig({ ...required, ADMIN_TOKEN: token }).adminToken).toBe(token);
      expect(loadConfig({ ...required, ADMIN_TOKEN: 'Zz9-._~!#'.repeat(10) }).adminToken).toBe(
        'Zz9-._~!#'.repeat(10),
      );
      expect(loadConfig({ ...required, ADMIN_TOKEN: 'b'.repeat(512) }).adminToken).toHaveLength(
        512,
      );
    });

    it.each([
      ['too short', 'a'.repeat(31)],
      ['too long', 'a'.repeat(513)],
      ['empty', ''],
      ['with a space', `${'a'.repeat(20)} ${'a'.repeat(20)}`],
      ['with a newline', `${'a'.repeat(40)}\n`],
      ['with a non-ASCII character', `${'a'.repeat(40)}é`],
    ])('refuses a token that is %s, without repeating it', (_name, value) => {
      const attempt = () => loadConfig({ ...required, ADMIN_TOKEN: value });
      expect(attempt).toThrow(ConfigError);
      if (value !== '') expect(attempt).not.toThrow(value);
    });
  });

  describe('change detection', () => {
    const sync = (env: Record<string, string>) => loadConfig({ ...required, ...env }).sync;

    it('reads the polling and nightly settings', () => {
      expect(
        sync({
          POLL_INTERVAL_MS: '60000',
          POLL_CONCURRENCY: '16',
          RECONCILE_CRON: '*/30 1-4 * * 1,3',
          RECONCILE_CYCLE_DAYS: '1',
        }),
      ).toEqual({
        pollIntervalMs: 60_000,
        pollConcurrency: 16,
        reconcileCron: '*/30 1-4 * * 1,3',
        reconcileCycleDays: 1,
      });
    });

    it('turns polling off with 0 and the nightly sweep off with an empty cron', () => {
      expect(sync({ POLL_INTERVAL_MS: '0', RECONCILE_CRON: '' })).toMatchObject({
        pollIntervalMs: 0,
        reconcileCron: '',
      });
      expect(sync({ RECONCILE_CRON: '   ' }).reconcileCron).toBe('');
    });

    it.each([
      ['POLL_INTERVAL_MS', '59999'],
      ['POLL_INTERVAL_MS', '-1'],
      ['POLL_INTERVAL_MS', '1.5'],
      ['POLL_INTERVAL_MS', 'often'],
      ['POLL_CONCURRENCY', '0'],
      ['POLL_CONCURRENCY', '17'],
      ['RECONCILE_CRON', 'nightly'],
      ['RECONCILE_CRON', '0 3 * *'],
      ['RECONCILE_CRON', '0 3 * * * *'],
      ['RECONCILE_CRON', '0 3 * * mon'],
      ['RECONCILE_CYCLE_DAYS', '0'],
      ['RECONCILE_CYCLE_DAYS', '61'],
    ])('refuses %s=%s', (name, value) => {
      expect(() => loadConfig({ ...required, [name]: value })).toThrow(ConfigError);
    });
  });

  describe('the Python for .py files', () => {
    const pythonBin = (env: Record<string, string>) =>
      loadConfig({ ...required, ...env }).pythonBin;

    it('is python3 unless the operator names another', () => {
      expect(pythonBin({})).toBe('python3');
      expect(pythonBin({ PYTHON_BIN: '/opt/python/bin/python3.14' })).toBe(
        '/opt/python/bin/python3.14',
      );
      expect(pythonBin({ PYTHON_BIN: '  python3.13  ' })).toBe('python3.13');
    });

    it.each([
      ['empty', ''],
      ['with a line break', 'python3\nrm -rf /'],
      ['with a null byte', 'python3\u0000'],
      ['too long', 'p'.repeat(301)],
    ])('refuses a value that is %s', (_name, value) => {
      expect(() => loadConfig({ ...required, PYTHON_BIN: value })).toThrow(/PYTHON_BIN/);
    });
  });

  describe('retention', () => {
    const retention = (env: Record<string, string>) =>
      loadConfig({ ...required, ...env }).retention;

    it('defaults to twenty versions, thirty days for succeeded scans and ninety for dead ones', () => {
      expect(retention({})).toEqual({
        brainVersions: 20,
        scanJobsDays: 30,
        deadScanJobsDays: 90,
        deletedRepoDays: 15,
      });
    });

    it('reads the settings', () => {
      expect(
        retention({
          RETENTION_BRAIN_VERSIONS: '5',
          RETENTION_SCAN_JOBS_DAYS: '7',
          RETENTION_DEAD_SCAN_JOBS_DAYS: '14',
          RETENTION_DELETED_REPO_DAYS: '3',
        }),
      ).toEqual({ brainVersions: 5, scanJobsDays: 7, deadScanJobsDays: 14, deletedRepoDays: 3 });
    });

    it.each([
      // One version would leave nothing to compare a pull request with.
      ['RETENTION_BRAIN_VERSIONS', '1'],
      ['RETENTION_BRAIN_VERSIONS', '0'],
      ['RETENTION_BRAIN_VERSIONS', 'few'],
      ['RETENTION_SCAN_JOBS_DAYS', '0'],
      ['RETENTION_DEAD_SCAN_JOBS_DAYS', '-3'],
    ])('refuses %s=%s', (name, value) => {
      expect(() => loadConfig({ ...required, [name]: value })).toThrow(ConfigError);
    });
  });

  describe('the secrets encryption key', () => {
    const key = Buffer.alloc(32, 1).toString('base64');
    const old = Buffer.alloc(32, 2).toString('base64');

    it('is optional: without it secrets are simply not available', () => {
      expect(loadConfig(required).secrets).toEqual({ previousKeys: [] });
    });

    it('is read with its older keys, for rotation', () => {
      const config = loadConfig({
        ...required,
        SECRETS_ENCRYPTION_KEY: key,
        SECRETS_ENCRYPTION_KEY_PREVIOUS: ` ${old},${key} ,`,
      });
      expect(config.secrets).toEqual({ encryptionKey: key, previousKeys: [old, key] });
    });

    it.each([
      ['SECRETS_ENCRYPTION_KEY', 'too-short'],
      ['SECRETS_ENCRYPTION_KEY', Buffer.alloc(16).toString('base64')],
      ['SECRETS_ENCRYPTION_KEY_PREVIOUS', `${Buffer.alloc(32, 2).toString('base64')},nope`],
    ])(
      'stops the app from starting when %s is not valid, without saying what it was',
      (name, bad) => {
        let message = '';
        try {
          loadConfig({ ...required, [name]: bad });
        } catch (error) {
          expect(error).toBeInstanceOf(ConfigError);
          message = (error as Error).message;
        }
        expect(message).toContain(name);
        expect(message).not.toContain(bad);
      },
    );
  });

  it('accepts a multi-host replica set URI', () => {
    const uri = 'mongodb://user:pw@m1:27017,m2:27017,m3:27017/crr?replicaSet=rs0';
    expect(loadConfig({ ...required, MONGODB_URI: uri }).mongodbUri).toBe(uri);
  });

  it('coerces numeric variables', () => {
    const config = loadConfig({ ...required, PORT: '8080', RATE_LIMIT_MAX: '5', TRUST_PROXY: '1' });
    expect(config.port).toBe(8080);
    expect(config.rateLimit.max).toBe(5);
    expect(config.trustProxy).toBe(1);
  });

  it('throws ConfigError naming every invalid variable', () => {
    const attempt = () => loadConfig({ PORT: '99999', LOG_LEVEL: 'loud' });
    expect(attempt).toThrow(ConfigError);
    try {
      attempt();
    } catch (err) {
      const issues = (err as ConfigError).issues.join('\n');
      for (const name of ['PORT', 'LOG_LEVEL', 'MONGODB_URI', 'REDIS_URL']) {
        expect(issues).toContain(name);
      }
      expect((err as ConfigError).code).toBe('CONFIG_INVALID');
    }
  });

  it('never includes variable values in the error', () => {
    const secretUri = 'postgres://admin:hunter2@db';
    try {
      loadConfig({ ...required, MONGODB_URI: secretUri });
      expect.unreachable();
    } catch (err) {
      expect((err as ConfigError).message).not.toContain('hunter2');
    }
  });
});

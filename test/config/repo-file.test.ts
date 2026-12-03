import { describe, expect, it } from 'vitest';
import {
  MAX_REPO_CONFIG_BYTES,
  parseRepoConfig,
  type RepoConfigResult,
} from '../../src/config/repo-file.js';

const FULL = `
version: 1
trackedBranch: main
languages: [typescript, python]
extractors:
  module-federation: { config: webpack.config.js }
  openapi: { specs: [api/openapi.yaml] }
  db-schema: { path: migrations/, dialect: postgres }
  svelte: { enabled: false }
identity:
  federationName: remote
  urls: [http://catalog-ms:4002, https://catalog.internal.example.com]
  envVars: [CATALOG_BASE_URL]
  databases: [catalog]
expose:
  include: [src/components/**, src/api/**]
  exclude: [src/**/__tests__/**]
gate:
  mode: advisory
  failOn: [breaks_now, inrepo_high]
  atRisk: warn
  staleBrain: use_last_good
  overrideLabel: cross-repo-ack
owners: "@org/payroll-team"
`;

function errorsOf(result: RepoConfigResult) {
  if (result.ok) throw new Error('expected errors');
  return result.errors;
}

describe('parseRepoConfig', () => {
  it('reads the example file from the architecture', () => {
    const result = parseRepoConfig(FULL);
    expect(result).toMatchObject({ ok: true, warnings: [] });
    if (!result.ok) return;
    expect(result.config.gate).toMatchObject({
      mode: 'advisory',
      failOn: ['breaks_now', 'inrepo_high'],
    });
    expect(result.config.identity?.federationName).toBe('remote');
    expect(result.config.extractors?.['svelte']).toEqual({ enabled: false });
  });

  it('accepts a file that still names a notice channel, and says it is ignored', () => {
    const result = parseRepoConfig('version: 1\nnotify:\n  channel: slack://payroll-eng\n');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([
      {
        path: 'notify.channel',
        message: expect.stringContaining('set by an admin on the repo') as unknown,
      },
    ]);
  });

  it('accepts a file with only its version', () => {
    expect(parseRepoConfig('version: 1\n')).toMatchObject({ ok: true, config: { version: 1 } });
  });

  it('hashes the settings, not the text: comments and key order do not change it', () => {
    const a = parseRepoConfig('version: 1\ntrackedBranch: main\ngate: { mode: blocking }\n');
    const b = parseRepoConfig(
      '# our settings\ngate:\n  mode: blocking # careful\nversion: 1\ntrackedBranch: main\n',
    );
    const c = parseRepoConfig('version: 1\ntrackedBranch: dev\ngate: { mode: blocking }\n');
    expect(a.hash).toBe(b.hash);
    expect(c.hash).not.toBe(a.hash);
    expect(a.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  describe('a file that cannot be used', () => {
    it.each([
      ['empty', '', 'empty'],
      ['only comments', '# nothing here\n', 'empty'],
      ['a list', '- a\n- b\n', 'mapping'],
      ['a scalar', 'hello\n', 'mapping'],
    ])('%s', (_name, text, word) => {
      expect(errorsOf(parseRepoConfig(text))[0]?.message).toContain(word);
    });

    it('is reported for broken YAML, with a line and without the file’s text', () => {
      const [error] = errorsOf(parseRepoConfig('version: 1\nsecret: [SECRET-VALUE\n'));
      expect(error?.message).toMatch(/^YAML .* at line \d+$/);
      expect(JSON.stringify(error)).not.toContain('SECRET-VALUE');
    });

    it('is reported for a repeated key', () => {
      expect(errorsOf(parseRepoConfig('version: 1\nversion: 1\n'))[0]?.message).toMatch(/^YAML /);
    });

    it('is reported when it is larger than the limit, without being parsed', () => {
      const big = `version: 1\n# ${'x'.repeat(MAX_REPO_CONFIG_BYTES)}\n`;
      expect(errorsOf(parseRepoConfig(big))[0]?.message).toContain('larger than');
    });

    it('is reported for an alias bomb', () => {
      const lines = ['version: 1', 'a: &a [x, x, x, x, x, x, x, x, x, x]'];
      for (const [i, prev] of 'abcdefgh'.split('').entries()) {
        const next = 'bcdefghi'[i];
        lines.push(`${next ?? 'z'}: &${next ?? 'z'} [${Array(10).fill(`*${prev}`).join(', ')}]`);
      }
      expect(errorsOf(parseRepoConfig(lines.join('\n')))[0]?.message).toContain('aliases');
    });

    it('allows a few aliases and stops at the limit, however small the file', () => {
      const refs = (n: number) =>
        `version: 1\nshared: &s hello\nlist: [${Array(n).fill('*s').join(', ')}]\n`;
      expect(parseRepoConfig(refs(10)).ok).toBe(true);
      expect(errorsOf(parseRepoConfig(refs(120)))[0]?.message).toContain('aliases');
    });

    it.each([
      ['no version', 'trackedBranch: main\n', 'version'],
      ['another version', 'version: 2\n', 'version'],
      ['a wrong type', 'version: 1\ngate:\n  mode: blocky\n', 'gate.mode'],
      ['a list where a mapping goes', 'version: 1\ngate: [a]\n', 'gate'],
      ['an unsafe branch', 'version: 1\ntrackedBranch: "--upload-pack=x"\n', 'trackedBranch'],
      ['a branch with ..', 'version: 1\ntrackedBranch: "a..b"\n', 'trackedBranch'],
      [
        'a path leaving the repo',
        'version: 1\nexpose:\n  include: ["../etc/passwd"]\n',
        'expose.include.0',
      ],
      ['an absolute path', 'version: 1\nexpose:\n  exclude: ["/etc/passwd"]\n', 'expose.exclude.0'],
      ['a backslash path', 'version: 1\nexpose:\n  include: ["a\\\\b"]\n', 'expose.include.0'],
      [
        'an extractor path leaving the repo',
        'version: 1\nextractors:\n  openapi: { specs: ["a/../../b"] }\n',
        'extractors.openapi.specs.0',
      ],
      [
        'a schema path leaving the repo',
        'version: 1\nextractors:\n  asyncapi: { schemas: [{ path: "../x.avsc", event: "kafka:a" }] }\n',
        'extractors.asyncapi.schemas.0.path',
      ],
      [
        'a schema event without a family',
        'version: 1\nextractors:\n  asyncapi: { schemas: [{ path: x.avsc, event: orders }] }\n',
        'extractors.asyncapi.schemas.0.event',
      ],
      [
        'a URL that is not http',
        'version: 1\nidentity:\n  urls: ["file:///etc"]\n',
        'identity.urls.0',
      ],
      ['a bad env var name', 'version: 1\nidentity:\n  envVars: ["a b"]\n', 'identity.envVars.0'],
      [
        'a channel that is not slack or teams',
        'version: 1\nnotify:\n  channel: "mailto:a@b"\n',
        'notify.channel',
      ],
      ['a bad language', 'version: 1\nlanguages: ["Type Script"]\n', 'languages.0'],
    ])('%s', (_name, text, path) => {
      expect(errorsOf(parseRepoConfig(text)).map((e) => e.path)).toContain(path);
    });

    it('never repeats the file’s values in what it says', () => {
      const result = parseRepoConfig(
        'version: 1\ntrackedBranch: "SECRET-BRANCH x"\ngate:\n  mode: SECRET-MODE\n',
      );
      expect(JSON.stringify(result)).not.toContain('SECRET');
      expect(errorsOf(result)).toHaveLength(2);
    });

    it('has a hash too, so a change to a broken file is noticed', () => {
      const a = parseRepoConfig('version: 3\n');
      const b = parseRepoConfig('version: 4\n');
      expect(a.hash).not.toBe(b.hash);
    });
  });

  describe('keys this hub does not know', () => {
    it('only warn, and the rest of the file is used', () => {
      const result = parseRepoConfig('version: 1\ntrackedBranch: main\nfuture: true\n');
      expect(result).toMatchObject({
        ok: true,
        config: { trackedBranch: 'main' },
        warnings: [{ path: '', message: 'Unknown key: future' }],
      });
      expect(result.ok && 'future' in result.config).toBe(false);
    });

    it('are found inside sections, with the section as the path', () => {
      const result = parseRepoConfig(
        'version: 1\ngate:\n  mode: blocking\n  speed: fast\n  tone: loud\n',
      );
      expect(result).toMatchObject({
        ok: true,
        warnings: [{ path: 'gate', message: 'Unknown keys: speed, tone' }],
      });
    });

    it('are not warned about inside an extractor’s own options', () => {
      const result = parseRepoConfig(
        'version: 1\nextractors:\n  openapi: { specs: [a.yaml], strict: true }\n',
      );
      expect(result).toMatchObject({ ok: true, warnings: [] });
    });

    it('do not hide a real error in the same file', () => {
      const result = parseRepoConfig('version: 1\nfuture: true\ngate:\n  mode: blocky\n');
      expect(errorsOf(result)).toHaveLength(1);
      expect(errorsOf(result)[0]?.path).toBe('gate.mode');
    });
  });

  describe('the gate', () => {
    const gate = (lines: string) => parseRepoConfig(`version: 1\ngate:\n${lines}`);

    it('takes atRisk as warn or fail and refuses another word', () => {
      expect(gate('  atRisk: fail').ok).toBe(true);
      const bad = gate('  atRisk: ignore');
      expect(bad.ok).toBe(false);
    });

    it('leaves out a failOn value this hub does not know, with a warning that does not repeat it', () => {
      const result = gate('  failOn: [breaks_now, a_newer_value, at_risk]');
      if (!result.ok) throw new Error('the file should be used');
      expect(result.config.gate?.failOn).toEqual(['breaks_now', 'at_risk']);
      expect(result.warnings).toEqual([
        {
          path: 'gate.failOn',
          message: expect.stringContaining('1 value is not known and was ignored') as string,
        },
      ]);
      expect(JSON.stringify(result.warnings)).not.toContain('a_newer_value');
    });

    it('is not warned about when every failOn value is known, and keeps their order', () => {
      const result = gate('  failOn: [inrepo_high, breaks_now]');
      if (!result.ok) throw new Error('the file should be used');
      expect(result.warnings).toEqual([]);
      expect(result.config.gate?.failOn).toEqual(['inrepo_high', 'breaks_now']);
    });

    it('hashes what is used, so a value that is left out does not change the hash', () => {
      const a = gate('  failOn: [breaks_now, a_newer_value]');
      const b = gate('  failOn: [breaks_now]');
      expect(a.hash).toBe(b.hash);
    });
  });

  describe('the gate’s wait for a verdict', () => {
    const gate = (lines: string) => parseRepoConfig(`version: 1\ngate:\n${lines}`);

    it('takes a whole number of minutes from 1 to 240 and open or closed', () => {
      const ok = gate('  timeoutMinutes: 30\n  onTimeout: closed');
      if (!ok.ok) throw new Error('the file should be used');
      expect(ok.config.gate).toMatchObject({ timeoutMinutes: 30, onTimeout: 'closed' });
    });

    it.each(['0', '241', '1.5', '"30"', 'soon'])('refuses a wait of %s', (value) => {
      expect(gate(`  timeoutMinutes: ${value}`).ok).toBe(false);
    });

    it('refuses an onTimeout that is not open or closed', () => {
      expect(gate('  onTimeout: shut').ok).toBe(false);
    });
  });
});

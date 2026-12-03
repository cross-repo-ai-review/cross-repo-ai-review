import { describe, expect, it } from 'vitest';
import type { BrainStore } from '../../src/brain/store.js';
import { GitHubApiUnavailableError } from '../../src/hosts/errors.js';
import { GitHosts } from '../../src/hosts/registry.js';
import type { GitHostAdapter } from '../../src/hosts/types.js';
import type { RoleRunner } from '../../src/review/agent/runner.js';
import { reviewWithModel } from '../../src/review/ai-review.js';
import { agentFindingSchema, type AgentFinding } from '../../src/review/findings.js';

const COMMIT = '5'.repeat(40);
const OLD_COMMIT = '4'.repeat(40);
type Verdict = 'breaks-now' | 'breaks-on-upgrade' | 'at-risk' | 'breaks-tests';

const finding = (
  consumers: [string, string, number, Verdict][],
  over: Record<string, unknown> = {},
): AgentFinding =>
  agentFindingSchema.parse({
    category: 'cross_repo_breaking',
    severity: 'medium',
    title: 'Button changed',
    contractId: 'host:./ui#Button',
    provider: { repo: 'host', path: 'src/ui.jsx', line: 5 },
    consumers: consumers.map(([repo, path, line, verdict]) => ({ repo, path, line, verdict })),
    reason: 'prop loading removed',
    ...over,
  });

/** The parts of the impact report this step reads: which brain version each use's line belongs to, and why the scan was unsure. */
const report = (...sites: [string, string, number, number, string[]?][]) =>
  ({
    changes: [
      {
        consumers: sites.map(([repo, path, line, version, reasons]) => ({
          repo,
          version,
          usages: [{ path, line, reasons: reasons ?? ['spread props'] }],
        })),
      },
    ],
  }) as never;

const lines = (n: number) =>
  Array.from({ length: n }, (_, i) => `code ${String(i + 1)}`).join('\n');

describe('the model’s part of a review', () => {
  let asked: {
    input: { task: string; data: { label: string; text: string }[] };
    repo: { localOnly: boolean };
  }[];
  let outcome: (n: number) => unknown;
  /** What the verifier is asked and answers; by default it supports every claim. */
  let verified: {
    input: { task: string; data: { label: string; text: string }[] };
    repo: { localOnly: boolean };
  }[];
  let checkOutcome: (n: number) => unknown;
  /** The fix writer and the summariser: by default no model, so the tests of the other roles stay about them. */
  let fixAsked: {
    input: { task: string; data: { label: string; text: string }[] };
    repo: { localOnly: boolean };
  }[];
  let overviewAsked: {
    input: { task: string; data: { label: string; text: string }[] };
    repo: { localOnly: boolean };
  }[];
  let fixOutcome: (n: number) => unknown;
  let overviewOutcome: () => unknown;
  let reads: { path: string; commit: string }[];
  let files: Record<string, string | undefined>;
  let repoDocs: Record<
    string,
    | { repoId: string; host: string; gitUrl: string; trackedBranch: string; localOnly: boolean }
    | undefined
  >;
  let headers: Record<string, { commitSha: string } | undefined>;

  const doc = (repoId: string, localOnly = false) => ({
    repoId,
    host: 'github',
    gitUrl: `https://github.com/acme/${repoId}.git`,
    trackedBranch: 'main',
    localOnly,
  });
  const setup = () => {
    asked = [];
    verified = [];
    checkOutcome = () => undefined;
    fixAsked = [];
    overviewAsked = [];
    const none = { kind: 'no-model', reason: 'role-not-mapped', calls: [] };
    fixOutcome = () => none;
    overviewOutcome = () => none;
    reads = [];
    files = { 'src/Page.jsx': lines(30), 'src/Home.jsx': lines(30) };
    repoDocs = { cart: doc('cart'), account: doc('account'), secret: doc('secret', true) };
    headers = {
      'cart@3': { commitSha: COMMIT },
      'cart@2': { commitSha: OLD_COMMIT },
      'account@1': { commitSha: COMMIT },
      'secret@1': { commitSha: COMMIT },
    };
    outcome = () => ({ kind: 'ok', value: { assessments: [] }, calls: [] });
  };
  setup();

  const call = {
    role: 'verifier',
    prompt: 'verifier@1',
    provider: 'p',
    model: 'm',
    inputTokens: 7,
    outputTokens: 1,
    durationMs: 1,
  };

  const runner = (): RoleRunner =>
    ({
      pathBlocked: () => false,
      run: (spec: { prompt: { role: string } }, input: never, repo: never) => {
        const labels = (input as { data: { label: string }[] }).data.map((d) => d.label);
        if (spec.prompt.role === 'fix-writer') {
          fixAsked.push({ input, repo });
          return Promise.resolve(fixOutcome(fixAsked.length));
        }
        if (spec.prompt.role === 'summariser') {
          overviewAsked.push({ input, repo });
          return Promise.resolve(overviewOutcome());
        }
        if (spec.prompt.role === 'verifier') {
          verified.push({ input, repo });
          const ids = labels.map((l) => l.match(/^claim (u\d+)$/)?.[1]).filter(Boolean) as string[];
          const custom = checkOutcome(verified.length);
          if (custom !== undefined) return Promise.resolve(custom);
          return Promise.resolve({
            kind: 'ok',
            value: {
              checks: ids.map((id) => ({ id, check: 'supported', reason: `checked ${id}` })),
            },
            calls: [call],
          });
        }
        asked.push({ input, repo });
        // The ids the model was asked about, answered "breaks" unless the test says otherwise.
        const ids = labels.map((l) => l.match(/^use (u\d+)$/)?.[1]).filter(Boolean) as string[];
        const custom = outcome(asked.length) as {
          kind: string;
          value?: unknown;
          calls?: unknown[];
        };
        if (
          custom.kind !== 'ok' ||
          (custom.value !== undefined &&
            (custom.value as { assessments: unknown[] }).assessments.length > 0)
        )
          return Promise.resolve(custom);
        return Promise.resolve({
          kind: 'ok',
          value: {
            assessments: ids.map((id) => ({
              id,
              assessment: 'breaks',
              reason: `reason for ${id}`,
            })),
          },
          calls: [
            {
              role: 'impact-analyser',
              prompt: 'impact-analyser@1',
              provider: 'p',
              model: 'm',
              inputTokens: 10,
              outputTokens: 2,
              durationMs: 1,
            },
          ],
        });
      },
    }) as unknown as RoleRunner;

  const store = () =>
    ({
      getRepo: (id: string) => Promise.resolve(repoDocs[id]),
      versionHeader: (id: string, version: number) =>
        Promise.resolve(headers[`${id}@${String(version)}`]),
    }) as unknown as BrainStore;
  const hosts = (
    readFile: GitHostAdapter['readFile'] | null = (_repo, path, commit) => {
      reads.push({ path, commit });
      return Promise.resolve(files[path]);
    },
  ) =>
    new GitHosts([
      {
        id: 'github',
        assertRepoUrl: () => undefined,
        cloneAccess: () => Promise.reject(new Error('unused')),
        headOf: () => Promise.reject(new Error('unused')),
        ...(readFile !== null && { readFile }),
      },
    ]);
  const providerSide = {
    providerRepo: {
      repoId: 'host',
      host: 'github',
      gitUrl: 'https://github.com/acme/host.git',
      trackedBranch: 'main',
    },
    commits: { head: 'a'.repeat(40), base: 'b'.repeat(40) },
    verdict: 'at-risk' as const,
  };
  const review = (
    findings: AgentFinding[],
    sites: Parameters<typeof report>,
    over: { hosts?: GitHosts; providerLocalOnly?: boolean } = {},
  ) =>
    reviewWithModel({
      runner: runner(),
      store: store(),
      hosts: over.hosts ?? hosts(),
      findings,
      report: report(...sites),
      ...providerSide,
      providerLocalOnly: over.providerLocalOnly ?? false,
    });

  it('attaches the model’s note to the use it judged, and leaves the verdict as the scan computed it', async () => {
    setup();
    const input = [finding([['cart', 'src/Page.jsx', 15, 'at-risk']])];
    const out = await review(input, [['cart', 'src/Page.jsx', 15, 3]]);

    expect(out.findings[0]?.consumers[0]).toMatchObject({
      verdict: 'at-risk',
      ai: { assessment: 'breaks', reason: 'reason for u1' },
    });
    expect(out.status).toEqual({
      state: 'ran',
      judged: 1,
      unjudged: 0,
      checks: { confirmed: 1, unconfirmed: 0, withdrawn: 0, unchecked: 0 },
    });
    // One call to judge the use and one to check the judgement.
    expect(out.calls).toHaveLength(2);
  });

  it.each(['safe', 'unsure', 'breaks'])(
    'keeps a use at risk when the model says %s: the verdict is the scan’s',
    async (assessment) => {
      setup();
      outcome = () => ({
        kind: 'ok',
        value: { assessments: [{ id: 'u1', assessment, reason: 'because' }] },
        calls: [],
      });
      const out = await review(
        [finding([['cart', 'src/Page.jsx', 15, 'at-risk']])],
        [['cart', 'src/Page.jsx', 15, 3]],
      );

      expect(out.findings[0]?.consumers[0]).toMatchObject({
        verdict: 'at-risk',
        ai: { assessment },
      });
      expect(out.findings[0]).toMatchObject({
        severity: 'medium',
        category: 'cross_repo_breaking',
      });
    },
  );

  it('does not change the findings it was given', async () => {
    setup();
    const input = [finding([['cart', 'src/Page.jsx', 15, 'at-risk']])];
    await review(input, [['cart', 'src/Page.jsx', 15, 3]]);
    expect(input[0]?.consumers[0]).not.toHaveProperty('ai');
  });

  it('reads the code at the commit of the brain version the use’s line belongs to, around that line', async () => {
    setup();
    await review(
      [finding([['cart', 'src/Page.jsx', 15, 'at-risk']])],
      [['cart', 'src/Page.jsx', 15, 2]],
    );

    // The consumer's file, at the commit of the version its line belongs to (the provider's own
    // file is read later, for the fix writer).
    expect(reads.filter((r) => r.path === 'src/Page.jsx')).toEqual([
      { path: 'src/Page.jsx', commit: OLD_COMMIT },
    ]);
    const use = asked[0]?.input.data.find((d) => d.label === 'use u1')?.text ?? '';
    expect(use).toContain('> 15 | code 15');
    expect(use).toContain('  5 | code 5');
    expect(use).toContain('The scan was unsure because: spread props');
  });

  it('sends only the uses the scan could not judge, and not the ones it was sure about', async () => {
    setup();
    const out = await review(
      [
        finding([
          ['cart', 'src/Page.jsx', 15, 'at-risk'],
          ['cart', 'src/Page.jsx', 20, 'breaks-now'],
          ['account', 'src/Home.jsx', 9, 'breaks-on-upgrade'],
          ['account', 'src/Home.jsx', 12, 'breaks-tests'],
        ]),
      ],
      [
        ['cart', 'src/Page.jsx', 15, 3],
        ['cart', 'src/Page.jsx', 20, 3],
        ['account', 'src/Home.jsx', 9, 1],
        ['account', 'src/Home.jsx', 12, 1],
      ],
    );

    expect(asked[0]?.input.data.filter((d) => d.label.startsWith('use '))).toHaveLength(1);
    expect(out.findings[0]?.consumers.map((c) => c.ai !== undefined)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  it('says there was nothing to judge, and asks nothing, when the scan was sure of every use', async () => {
    setup();
    const out = await review(
      [finding([['cart', 'src/Page.jsx', 15, 'breaks-now']])],
      [['cart', 'src/Page.jsx', 15, 3]],
    );
    expect(out.status).toEqual({ state: 'nothing-to-judge' });
    expect(asked).toEqual([]);
  });

  describe('a use whose code cannot be read', () => {
    it.each([
      [
        'the file is not there',
        () => {
          files = {};
        },
      ],
      [
        'the repo is not registered',
        () => {
          repoDocs.cart = undefined;
        },
      ],
      [
        'the brain version has no header',
        () => {
          headers['cart@3'] = undefined;
        },
      ],
    ])(
      'is left without a note when %s, and the review says the code could not be read',
      async (_name, arrange) => {
        setup();
        arrange();
        const out = await review(
          [finding([['cart', 'src/Page.jsx', 15, 'at-risk']])],
          [['cart', 'src/Page.jsx', 15, 3]],
        );
        expect(out.status).toEqual({ state: 'not-run', reason: 'unreadable' });
        expect(out.findings[0]?.consumers[0]).not.toHaveProperty('ai');
        expect(asked).toEqual([]);
      },
    );

    it('is left without a note when the host is down, and the other uses are still judged', async () => {
      setup();
      const flaky = hosts((_repo, path) =>
        path === 'src/Page.jsx'
          ? Promise.reject(new GitHubApiUnavailableError('down'))
          : Promise.resolve(files[path]),
      );
      const out = await review(
        [
          finding([
            ['cart', 'src/Page.jsx', 15, 'at-risk'],
            ['account', 'src/Home.jsx', 9, 'at-risk'],
          ]),
        ],
        [
          ['cart', 'src/Page.jsx', 15, 3],
          ['account', 'src/Home.jsx', 9, 1],
        ],
        { hosts: flaky },
      );
      expect(out.findings[0]?.consumers.map((c) => c.ai?.assessment)).toEqual([
        undefined,
        'breaks',
      ]);
      expect(out.status).toEqual({
        state: 'ran',
        judged: 1,
        unjudged: 1,
        checks: { confirmed: 1, unconfirmed: 0, withdrawn: 0, unchecked: 0 },
      });
    });

    it('is left without a note when the host cannot read files at all', async () => {
      setup();
      const out = await review(
        [finding([['cart', 'src/Page.jsx', 15, 'at-risk']])],
        [['cart', 'src/Page.jsx', 15, 3]],
        {
          hosts: hosts(null),
        },
      );
      expect(out.status).toEqual({ state: 'not-run', reason: 'unreadable' });
    });
  });

  describe('the second check', () => {
    const one = () =>
      review(
        [finding([['cart', 'src/Page.jsx', 15, 'at-risk']])],
        [['cart', 'src/Page.jsx', 15, 3]],
      );
    const answers = (check: string) => ({
      kind: 'ok',
      value: { checks: [{ id: 'u1', check, reason: 'because of the code' }] },
      calls: [call],
    });

    it('marks a note the code supports as checked, and keeps it', async () => {
      setup();
      const out = await one();
      expect(out.findings[0]?.consumers[0]?.ai).toEqual({
        assessment: 'breaks',
        reason: 'reason for u1',
        check: 'confirmed',
      });
      expect(out.status).toMatchObject({
        checks: { confirmed: 1, unconfirmed: 0, withdrawn: 0, unchecked: 0 },
      });
    });

    it('removes a note the code contradicts, and counts it as withdrawn', async () => {
      setup();
      checkOutcome = () => answers('refuted');
      const out = await one();
      expect(out.findings[0]?.consumers[0]).not.toHaveProperty('ai');
      expect(out.status).toEqual({
        state: 'ran',
        judged: 1,
        unjudged: 0,
        checks: { confirmed: 0, unconfirmed: 0, withdrawn: 1, unchecked: 0 },
      });
    });

    it('downgrades a note the code does not settle to unsure, saying it could not be confirmed', async () => {
      setup();
      checkOutcome = () => answers('unclear');
      const out = await one();
      expect(out.findings[0]?.consumers[0]?.ai).toEqual({
        assessment: 'unsure',
        reason: 'Could not be confirmed. reason for u1',
        check: 'unconfirmed',
      });
      expect(out.status).toMatchObject({ checks: { unconfirmed: 1 } });
    });

    it('never makes a note stronger: the most a check can do is keep it', async () => {
      setup();
      for (const check of ['supported', 'refuted', 'unclear']) {
        checkOutcome = () => answers(check);
        const out = await one();
        const ai = out.findings[0]?.consumers[0]?.ai;
        expect(
          ai === undefined || ai.assessment === 'breaks' || ai.assessment === 'unsure',
          check,
        ).toBe(true);
        expect(out.findings[0]?.consumers[0]?.verdict, check).toBe('at-risk');
      }
    });

    it('only checks notes that claim something: a note that says unsure is not sent', async () => {
      setup();
      outcome = () => ({
        kind: 'ok',
        value: { assessments: [{ id: 'u1', assessment: 'unsure', reason: 'cannot tell' }] },
        calls: [],
      });
      const out = await one();
      expect(verified).toEqual([]);
      expect(out.findings[0]?.consumers[0]?.ai).toEqual({
        assessment: 'unsure',
        reason: 'cannot tell',
      });
    });

    it('shows the verifier the code and the claim with its reason, and not the analyser’s task', async () => {
      setup();
      await one();
      expect(verified).toHaveLength(1);
      const labels = verified[0]?.input.data.map((d) => d.label);
      expect(labels).toEqual(['changed contract', 'claim u1']);
      expect(verified[0]?.input.data[1]?.text).toContain('Claim: this use breaks.');
      expect(verified[0]?.input.data[1]?.text).toContain('Reason given: reason for u1');
      expect(verified[0]?.input.data[1]?.text).toContain('> 15 | code 15');
      expect(verified[0]?.input.task).toBe('Check each of these claims: u1.');
    });

    it('keeps the note, unchecked, when the verifier cannot answer or fails', async () => {
      setup();
      checkOutcome = () => ({ kind: 'failed', code: 'PROVIDER_REQUEST_FAILED', calls: [] });
      const failed = await one();
      expect(failed.findings[0]?.consumers[0]?.ai).toEqual({
        assessment: 'breaks',
        reason: 'reason for u1',
      });
      expect(failed.status).toMatchObject({ state: 'ran', checks: { unchecked: 1, confirmed: 0 } });

      setup();
      checkOutcome = () => ({ kind: 'no-model', reason: 'blocked-by-policy', calls: [] });
      expect((await one()).status).toMatchObject({ checks: { unchecked: 1 } });
    });

    it('returns the calls of both roles, so the run’s cost is the whole of it', async () => {
      setup();
      const out = await one();
      expect(out.calls.map((c) => c.role)).toEqual(['impact-analyser', 'verifier']);
    });

    it('asks the verifier with the same consent as the analyser: a local-only consumer apart', async () => {
      setup();
      await review(
        [
          finding([
            ['cart', 'src/Page.jsx', 15, 'at-risk'],
            ['secret', 'src/Home.jsx', 9, 'at-risk'],
          ]),
        ],
        [
          ['cart', 'src/Page.jsx', 15, 3],
          ['secret', 'src/Home.jsx', 9, 1],
        ],
        { providerLocalOnly: false },
      );
      expect(verified.map((v) => v.repo.localOnly)).toEqual([false, true]);
    });
  });

  describe('suggested fixes and the overview', () => {
    const fixCall = {
      role: 'fix-writer',
      prompt: 'fix-writer@1',
      provider: 'p',
      model: 'm',
      inputTokens: 50,
      outputTokens: 9,
      durationMs: 1,
    };
    const overviewCall = {
      role: 'summariser',
      prompt: 'summariser@1',
      provider: 'p',
      model: 'm',
      inputTokens: 20,
      outputTokens: 5,
      durationMs: 1,
    };
    const fix = (kind: string, repo: string, snippet: string) => ({ kind, repo, snippet });
    const fixesAnswer = (...fixes: ReturnType<typeof fix>[]) => ({
      kind: 'ok',
      value: { fixes },
      calls: [fixCall],
    });
    const overviewAnswer = (overview: string) => ({
      kind: 'ok',
      value: { overview },
      calls: [overviewCall],
    });
    const breaking = (
      over: Record<string, unknown> = {},
      extra: [string, string, number, Verdict][] = [],
    ) => finding([['cart', 'src/Page.jsx', 15, 'breaks-now'], ...extra], over);
    const sites: Parameters<typeof report> = [['cart', 'src/Page.jsx', 15, 3]];

    const withProviderFile = () => {
      files['src/ui.jsx'] = lines(30);
    };

    it('drops a fix that is not about the change, is cut off, or imports a module nobody showed it', async () => {
      setup();
      withProviderFile();
      fixOutcome = () =>
        fixesAnswer(
          fix('backward-compatible', 'host', 'export const other = 1;'),
          fix('consumer-update', 'cart', 'import { Button } from "invented-ui"; <Button />'),
        );
      const out = await review([breaking()], sites);
      expect(out.findings[0]?.fixes).toEqual([]);
      expect(out.fixed).toBe(0);

      fixOutcome = () => fixesAnswer(fix('backward-compatible', 'host', 'function Button() {'));
      expect((await review([breaking()], sites)).findings[0]?.fixes).toEqual([]);
    });

    it('drops an overview that states a count the scan did not give', async () => {
      setup();
      withProviderFile();
      fixOutcome = () => fixesAnswer();
      overviewOutcome = () => overviewAnswer('The change breaks code in two repositories.');
      expect((await review([breaking()], sites)).overview).toBeUndefined();

      overviewOutcome = () => overviewAnswer('The change breaks 1 use in 1 repository.');
      expect((await review([breaking()], sites)).overview).toBe(
        'The change breaks 1 use in 1 repository.',
      );
    });

    it('says the model failed when it was asked for fixes and could not answer, not that it had nothing to judge', async () => {
      setup();
      withProviderFile();
      fixOutcome = () => ({ kind: 'failed', code: 'PROVIDER_UNREACHABLE', calls: [] });
      const out = await review([breaking()], sites);

      expect(out.status).toEqual({ state: 'failed', code: 'PROVIDER_UNREACHABLE' });
      expect(out.fixed).toBe(0);
      expect(out.findings[0]?.fixes).toEqual([]);
    });

    it('says the model failed when only the overview could not be written', async () => {
      setup();
      withProviderFile();
      fixOutcome = () => fixesAnswer(fix('backward-compatible', 'host', 'keep Button'));
      overviewOutcome = () => ({ kind: 'failed', code: 'PROVIDER_UNREACHABLE', calls: [] });
      const out = await review([breaking()], sites);

      expect(out.status).toEqual({ state: 'failed', code: 'PROVIDER_UNREACHABLE' });
      expect(out.fixed).toBe(1);
      expect(out.overview).toBeUndefined();
    });

    it('does not call a missing model a failure', async () => {
      setup();
      withProviderFile();
      fixOutcome = () => ({ kind: 'no-model', reason: 'no-provider', calls: [] });
      const out = await review([breaking()], sites);
      expect(out.status.state).toBe('nothing-to-judge');
    });

    it('asks for a fix for a break the scan is sure of, and adds what comes back to the finding', async () => {
      setup();
      withProviderFile();
      fixOutcome = () =>
        fixesAnswer(
          fix('backward-compatible', 'host', 'keep Button'),
          fix('consumer-update', 'cart', 'use Button title'),
        );
      const input = [breaking()];
      const out = await review(input, sites);

      expect(out.findings[0]?.fixes).toEqual([
        { kind: 'backward-compatible', repo: 'host', snippet: 'keep Button' },
        { kind: 'consumer-update', repo: 'cart', snippet: 'use Button title' },
      ]);
      expect(out.fixed).toBe(1);
      expect(input[0]?.fixes).toEqual([]);
      expect(out.status).toEqual({ state: 'nothing-to-judge' });
    });

    it.each<[string, Verdict]>([
      ['breaks-now', 'breaks-now'],
      ['breaks-on-upgrade', 'breaks-on-upgrade'],
    ])('asks about a use the scan marked %s', async (_name, verdict) => {
      setup();
      withProviderFile();
      await review([finding([['cart', 'src/Page.jsx', 15, verdict]])], sites);
      expect(fixAsked).toHaveLength(1);
    });

    it('asks about a use the second check confirmed, and not one it could not, or one in a test', async () => {
      setup();
      withProviderFile();
      await review([finding([['cart', 'src/Page.jsx', 15, 'at-risk']])], sites);
      expect(fixAsked).toHaveLength(1);

      setup();
      withProviderFile();
      checkOutcome = () => ({
        kind: 'ok',
        value: { checks: [{ id: 'u1', check: 'unclear', reason: 'x' }] },
        calls: [],
      });
      await review([finding([['cart', 'src/Page.jsx', 15, 'at-risk']])], sites);
      expect(fixAsked).toEqual([]);

      setup();
      withProviderFile();
      await review([finding([['cart', 'src/Page.jsx', 15, 'breaks-tests']])], sites);
      expect(fixAsked).toEqual([]);
    });

    it('does not ask about a note nobody checked: a verifier that failed confirms nothing', async () => {
      setup();
      withProviderFile();
      checkOutcome = () => ({ kind: 'failed', code: 'PROVIDER_REQUEST_FAILED', calls: [] });
      const out = await review([finding([['cart', 'src/Page.jsx', 15, 'at-risk']])], sites);

      // The note is there, unchecked, and that is not a break anyone confirmed.
      expect(out.findings[0]?.consumers[0]?.ai).toEqual({
        assessment: 'breaks',
        reason: 'reason for u1',
      });
      expect(fixAsked).toEqual([]);
    });

    it('does not even read the provider’s code for a finding with no confirmed break', async () => {
      setup();
      withProviderFile();
      await review([finding([['cart', 'src/Page.jsx', 15, 'breaks-tests']])], sites);
      expect(reads.filter((r) => r.path === 'src/ui.jsx')).toEqual([]);
    });

    it('shows the provider’s code after the change, at the PR head, for a line that is still there', async () => {
      setup();
      withProviderFile();
      await review([breaking()], sites);

      expect(reads.find((r) => r.path === 'src/ui.jsx')).toEqual({
        path: 'src/ui.jsx',
        commit: 'a'.repeat(40),
      });
      const provider = fixAsked[0]?.input.data.find((d) => d.label === 'provider code')?.text ?? '';
      expect(provider).toContain(
        'Repository host, file src/ui.jsx, around line 5, after the change.',
      );
      expect(provider).toContain('>  5 | code 5');
    });

    it('shows it the code from before the change, at the version compared with, for a contract that was removed', async () => {
      setup();
      withProviderFile();
      await review(
        [breaking({ provider: { repo: 'host', path: 'src/ui.jsx', line: 5, side: 'base' } })],
        sites,
      );

      expect(reads.find((r) => r.path === 'src/ui.jsx')?.commit).toBe('b'.repeat(40));
      expect(fixAsked[0]?.input.data.find((d) => d.label === 'provider code')?.text).toContain(
        'before the change',
      );
    });

    it('shows it the worst uses first and at most three', async () => {
      setup();
      withProviderFile();
      files['src/Home.jsx'] = lines(30);
      const input = [
        finding([
          ['cart', 'src/Page.jsx', 3, 'breaks-on-upgrade'],
          ['account', 'src/Home.jsx', 4, 'breaks-now'],
          ['cart', 'src/Page.jsx', 5, 'breaks-now'],
          ['cart', 'src/Page.jsx', 6, 'breaks-now'],
          ['cart', 'src/Page.jsx', 7, 'breaks-now'],
        ]),
      ];
      await review(input, [
        ['cart', 'src/Page.jsx', 3, 3],
        ['account', 'src/Home.jsx', 4, 1],
        ['cart', 'src/Page.jsx', 5, 3],
        ['cart', 'src/Page.jsx', 6, 3],
        ['cart', 'src/Page.jsx', 7, 3],
      ]);

      const shown = fixAsked[0]?.input.data
        .filter((d) => d.label.startsWith('consumer code'))
        .map((d) => d.text.split('\n')[0]);
      expect(shown).toEqual([
        'Repository account, file src/Home.jsx, line 4 (marked >).',
        'Repository cart, file src/Page.jsx, line 5 (marked >).',
        'Repository cart, file src/Page.jsx, line 6 (marked >).',
      ]);
    });

    it('suggests nothing when the provider’s code cannot be read, or none of the users’', async () => {
      setup();
      await review([breaking()], sites);
      expect(fixAsked).toEqual([]);

      setup();
      withProviderFile();
      files = { 'src/ui.jsx': lines(30) };
      const out = await review([breaking()], sites);
      expect(fixAsked).toEqual([]);
      expect(out.fixed).toBe(0);
    });

    it('asks about at most three findings in a review', async () => {
      setup();
      withProviderFile();
      const many = Array.from({ length: 5 }, (_, i) =>
        breaking({ contractId: `host:c${String(i)}`, title: `T${String(i)}` }),
      );
      await review(many, sites);
      expect(fixAsked).toHaveLength(3);
    });

    it('keeps what the finding already had, up to five fixes', async () => {
      setup();
      withProviderFile();
      const existing = Array.from({ length: 4 }, (_, i) => ({
        repo: 'cart',
        kind: 'consumer-update',
        snippet: `old ${String(i)}`,
      }));
      fixOutcome = () =>
        fixesAnswer(
          fix('backward-compatible', 'host', 'a Button'),
          fix('consumer-update', 'cart', 'b Button'),
        );
      const out = await review([breaking({ fixes: existing })], sites);
      expect(out.findings[0]?.fixes.map((f) => f.snippet)).toEqual([
        'old 0',
        'old 1',
        'old 2',
        'old 3',
        'a Button',
      ]);
    });

    it('leaves a finding without a fix when the model had nothing to suggest, and counts none', async () => {
      setup();
      withProviderFile();
      fixOutcome = () => fixesAnswer();
      const out = await review([breaking()], sites);
      expect(out.findings[0]?.fixes).toEqual([]);
      expect(out.fixed).toBe(0);
    });

    describe('the overview', () => {
      it('is asked for when the scan found something, with a line for each finding', async () => {
        setup();
        withProviderFile();
        overviewOutcome = () => overviewAnswer('Button loses a prop.');
        const out = await review(
          [breaking({ title: 'Button changed', reason: 'prop loading removed' })],
          sites,
        );

        expect(out.overview).toBe('Button loses a prop.');
        const text = overviewAsked[0]?.input.data[0]?.text ?? '';
        expect(text).toBe('- Button changed. prop loading removed 1 use in 1 repo.');
        expect(overviewAsked[0]?.input.task).toBe('Write the overview. The verdict is "at-risk".');
        expect(out.calls.map((c) => c.role)).toContain('summariser');
      });

      it('is not asked for when nothing breaks', async () => {
        setup();
        overviewOutcome = () => overviewAnswer('x');
        await review([], sites);
        expect(overviewAsked).toEqual([]);

        await reviewWithModel({
          runner: runner(),
          store: store(),
          hosts: hosts(),
          findings: [breaking()],
          report: report(...sites),
          ...providerSide,
          verdict: 'safe',
          providerLocalOnly: false,
        });
        expect(overviewAsked).toEqual([]);
      });

      it('stays off an external provider when the PR repo, or any repo it names, is local-only', async () => {
        setup();
        withProviderFile();
        await review([breaking()], sites, { providerLocalOnly: true });
        expect(overviewAsked[0]?.repo.localOnly).toBe(true);

        setup();
        withProviderFile();
        files['src/Home.jsx'] = lines(30);
        await review(
          [
            finding([
              ['cart', 'src/Page.jsx', 15, 'breaks-now'],
              ['secret', 'src/Home.jsx', 9, 'breaks-now'],
            ]),
          ],
          [
            ['cart', 'src/Page.jsx', 15, 3],
            ['secret', 'src/Home.jsx', 9, 1],
          ],
        );
        expect(overviewAsked[0]?.repo.localOnly).toBe(true);

        setup();
        withProviderFile();
        await review([breaking()], sites);
        expect(overviewAsked[0]?.repo.localOnly).toBe(false);
      });

      it('is left out, with the review otherwise intact, when the summariser fails', async () => {
        setup();
        withProviderFile();
        overviewOutcome = () => ({
          kind: 'failed',
          code: 'PROVIDER_OUTPUT_INVALID',
          calls: [overviewCall],
        });
        const out = await review([breaking()], sites);
        expect(out.overview).toBeUndefined();
        expect(out.calls.map((c) => c.role)).toContain('summariser');
      });
    });

    it('returns the calls of every role, in the order the roles ran', async () => {
      setup();
      withProviderFile();
      fixOutcome = () => fixesAnswer(fix('backward-compatible', 'host', 'a Button'));
      overviewOutcome = () => overviewAnswer('x');
      const out = await review([finding([['cart', 'src/Page.jsx', 15, 'at-risk']])], sites);
      expect(out.calls.map((c) => c.role)).toEqual([
        'impact-analyser',
        'verifier',
        'fix-writer',
        'summariser',
      ]);
    });
  });

  describe('what it reports', () => {
    const one = () =>
      review(
        [finding([['cart', 'src/Page.jsx', 15, 'at-risk']])],
        [['cart', 'src/Page.jsx', 15, 3]],
      );

    it.each([
      ['blocked-by-policy', 'policy'],
      ['role-not-mapped', 'no-model'],
      ['provider-missing', 'no-model'],
    ])('says not run (%s -> %s) when the consent gate gives no model', async (code, reason) => {
      setup();
      outcome = () => ({ kind: 'no-model', reason: code, calls: [] });
      expect((await one()).status).toEqual({ state: 'not-run', reason });
    });

    it('says failed, with the code, when the model gave no usable answer, and still returns the calls it cost', async () => {
      setup();
      outcome = () => ({
        kind: 'failed',
        code: 'PROVIDER_OUTPUT_INVALID',
        calls: [
          {
            role: 'r',
            prompt: 'p',
            provider: 'p',
            model: 'm',
            inputTokens: 5,
            outputTokens: 1,
            durationMs: 1,
          },
        ],
      });
      const out = await one();
      expect(out.status).toEqual({ state: 'failed', code: 'PROVIDER_OUTPUT_INVALID' });
      expect(out.calls).toHaveLength(1);
      expect(out.findings[0]?.consumers[0]).not.toHaveProperty('ai');
    });
  });

  it('judges at most twenty uses and counts the rest as unjudged', async () => {
    setup();
    files['src/Page.jsx'] = lines(100);
    const sites = Array.from({ length: 25 }, (_, i): [string, string, number, number] => [
      'cart',
      'src/Page.jsx',
      i + 1,
      3,
    ]);
    const out = await review(
      [finding(sites.map(([r, p, l]): [string, string, number, Verdict] => [r, p, l, 'at-risk']))],
      sites,
    );
    expect(out.status).toEqual({
      state: 'ran',
      judged: 20,
      unjudged: 5,
      checks: { confirmed: 20, unconfirmed: 0, withdrawn: 0, unchecked: 0 },
    });
    expect(reads.filter((r) => r.path === 'src/Page.jsx')).toHaveLength(20);
  });

  it('keeps a local-only consumer’s code apart from the rest, even when the PR repo is open', async () => {
    setup();
    await review(
      [
        finding([
          ['cart', 'src/Page.jsx', 15, 'at-risk'],
          ['secret', 'src/Home.jsx', 9, 'at-risk'],
        ]),
      ],
      [
        ['cart', 'src/Page.jsx', 15, 3],
        ['secret', 'src/Home.jsx', 9, 1],
      ],
      { providerLocalOnly: false },
    );

    expect(asked.map((a) => a.repo.localOnly)).toEqual([false, true]);
    const repos = asked.map((a) =>
      a.input.data
        .filter((d) => d.label.startsWith('use '))
        .map((d) => d.text.match(/Repository (\w+)/)?.[1]),
    );
    expect(repos).toEqual([['cart'], ['secret']]);
  });

  it('asks about the PR repo’s and each consumer repo’s local-only setting', async () => {
    setup();
    await review(
      [
        finding([
          ['cart', 'src/Page.jsx', 15, 'at-risk'],
          ['secret', 'src/Home.jsx', 9, 'at-risk'],
        ]),
      ],
      [
        ['cart', 'src/Page.jsx', 15, 3],
        ['secret', 'src/Home.jsx', 9, 1],
      ],
      { providerLocalOnly: true },
    );
    expect(asked.every((a) => a.repo.localOnly)).toBe(true);
  });

  it('judges uses found through a wrapper, which the report lists as transitive', async () => {
    setup();
    const rep = {
      changes: [
        {
          consumers: [],
          transitive: [
            {
              repo: 'cart',
              version: 3,
              usages: [
                { path: 'src/Page.jsx', line: 15, reasons: ['built on a changed contract'] },
              ],
            },
          ],
        },
      ],
    } as never;
    const out = await reviewWithModel({
      runner: runner(),
      store: store(),
      hosts: hosts(),
      findings: [finding([['cart', 'src/Page.jsx', 15, 'at-risk']])],
      report: rep,
      ...providerSide,
      providerLocalOnly: false,
    });
    expect(out.status).toEqual({
      state: 'ran',
      judged: 1,
      unjudged: 0,
      checks: { confirmed: 1, unconfirmed: 0, withdrawn: 0, unchecked: 0 },
    });
    expect(asked[0]?.input.data.find((d) => d.label === 'use u1')?.text).toContain(
      'built on a changed contract',
    );
  });
});

import { describe, expect, it } from 'vitest';
import { CHECK_NAME, renderCheck } from '../../src/review/check.js';

const counts = (over: Record<string, number> = {}) => ({
  'breaks-now': 0,
  'breaks-on-upgrade': 0,
  'at-risk': 0,
  'breaks-tests': 0,
  ...over,
});

describe('advisory check', () => {
  it('is pending while the run waits for the brain, and in progress while it reviews', () => {
    expect(renderCheck({ phase: 'waiting' })).toMatchObject({ name: CHECK_NAME, state: 'pending' });
    expect(renderCheck({ phase: 'running' })).toMatchObject({ name: CHECK_NAME, state: 'running' });
    expect(renderCheck({ phase: 'running' }).conclusion).toBeUndefined();
  });

  it('is named for the check an admin marks required', () => {
    expect(CHECK_NAME).toBe('cross-repo-ai-review');
  });

  it('succeeds when nothing is hit', () => {
    expect(renderCheck({ phase: 'done', verdict: 'safe', counts: counts() })).toMatchObject({
      state: 'completed',
      conclusion: 'success',
      title: '✅ No cross-repo breaks found',
    });
  });

  it.each(['breaks-now', 'breaks-on-upgrade', 'at-risk', 'breaks-tests'] as const)(
    'is neutral, never a failure, when the worst verdict is %s',
    (verdict) => {
      const check = renderCheck({ phase: 'done', verdict, counts: counts({ [verdict]: 2 }) });
      expect(check.conclusion).toBe('neutral');
      expect(check.title).toContain('2 call sites affected');
      expect(check.summary).toContain('never fails');
    },
  );

  it('counts the call sites of every verdict and says so for one', () => {
    const many = renderCheck({
      phase: 'done',
      verdict: 'breaks-now',
      counts: counts({ 'breaks-now': 3, 'at-risk': 4 }),
    });
    expect(many.title).toBe('🔴 Breaks now: 7 call sites affected');
    expect(many.summary).toContain('- 🔴 Breaks now: 3\n- 🟡 At risk: 4');
    expect(
      renderCheck({ phase: 'done', verdict: 'at-risk', counts: counts({ 'at-risk': 1 }) }).title,
    ).toBe('🟡 At risk: 1 call site affected');
  });

  it('says when the AI did not run', () => {
    const check = renderCheck({
      phase: 'done',
      verdict: 'at-risk',
      counts: counts({ 'at-risk': 1 }),
      aiUnavailable: true,
    });
    expect(check.summary).toContain('AI review was not available');
  });

  it('is neutral "not reviewed" when the review could not finish, and escapes the reason', () => {
    const check = renderCheck({
      phase: 'not-reviewed',
      reason: { code: 'BRAIN_LOCKED', message: 'ping @everyone https://evil.example/x' },
    });
    expect(check).toMatchObject({
      state: 'completed',
      conclusion: 'neutral',
      title: 'Not reviewed',
    });
    expect(check.summary).toContain('BRAIN\\_LOCKED');
    expect(check.summary).not.toContain('https://evil.example');
    expect(check.summary).not.toMatch(/@(?!\u200b)everyone/);
  });

  it('names the PRs in conflict when conflicts are all that is wrong', () => {
    const check = renderCheck({
      phase: 'done',
      verdict: 'at-risk',
      counts: counts({ 'at-risk': 2 }),
      conflicts: { prs: ['catalog#1', 'cart#4'], count: 2 },
    });
    expect(check.conclusion).toBe('neutral');
    expect(check.title).toBe('🟡 At risk: conflicts with catalog\\#1, cart\\#4');
    expect(check.summary).toContain('- Conflicts with other open PRs: 2 (catalog\\#1, cart\\#4)');
    expect(check.summary).not.toContain('At risk');
  });

  it('says the conflicts apart from the call sites when something else is also wrong', () => {
    const check = renderCheck({
      phase: 'done',
      verdict: 'breaks-now',
      counts: counts({ 'breaks-now': 3, 'at-risk': 1 }),
      conflicts: { prs: ['catalog#1'], count: 1 },
    });
    // The conflict is not a call site: three sites, and one conflict, said apart.
    expect(check.title).toBe('🔴 Breaks now: 3 call sites affected, conflicts with catalog\\#1');
    expect(check.summary).toContain('- 🔴 Breaks now: 3');
    expect(check.summary).toContain('- Conflicts with other open PRs: 1 (catalog\\#1)');
    expect(check.summary).not.toContain('At risk: 1');
  });

  it('names the uses of something not exposed apart from call sites and conflicts', () => {
    const only = renderCheck({
      phase: 'done',
      verdict: 'at-risk',
      counts: counts({ 'at-risk': 2 }),
      missing: 2,
    });
    expect(only.title).toBe('🟡 At risk: 2 uses of something not exposed');
    expect(only.summary).toContain('- New uses of something the provider does not expose: 2');
    expect(only.summary).not.toContain('At risk: 2');

    const all = renderCheck({
      phase: 'done',
      verdict: 'breaks-now',
      counts: counts({ 'breaks-now': 3, 'at-risk': 2 }),
      conflicts: { prs: ['catalog#1'], count: 1 },
      missing: 1,
    });
    expect(all.title).toBe(
      '🔴 Breaks now: 3 call sites affected, conflicts with catalog\\#1, 1 use of something not exposed',
    );
    expect(all.summary).toContain('- 🔴 Breaks now: 3');
    expect(all.summary).not.toContain('At risk');
  });

  it('says in the title and the summary what a stacked PR is stacked on, for any verdict', () => {
    const safe = renderCheck({ phase: 'done', verdict: 'safe', counts: counts(), stackedOn: 12 });
    expect(safe.title).toBe('✅ No cross-repo breaks found (stacked on \\#12)');
    expect(safe.summary).toContain("Stacked on \\#12: compared with that pull request's branch");

    const hit = renderCheck({
      phase: 'done',
      verdict: 'breaks-now',
      counts: counts({ 'breaks-now': 2 }),
      stackedOn: 12,
    });
    expect(hit.title).toBe('🔴 Breaks now: 2 call sites affected (stacked on \\#12)');
  });

  it('adds nothing for an ordinary PR', () => {
    const check = renderCheck({ phase: 'done', verdict: 'safe', counts: counts() });
    expect(check.title).toBe('✅ No cross-repo breaks found');
    expect(check.summary).not.toContain('Stacked');
  });
});

describe('blocking check', () => {
  const blocking = (
    failing: ('breaks_now' | 'breaks_on_upgrade' | 'at_risk' | 'inrepo_high')[],
  ) => ({
    mode: 'blocking' as const,
    failing,
  });

  it('fails, with the reasons in the title and the summary, when the gate says so', () => {
    const check = renderCheck({
      phase: 'done',
      verdict: 'breaks-now',
      counts: counts({ 'breaks-now': 2 }),
      gate: blocking(['breaks_now', 'inrepo_high']),
    });
    expect(check).toMatchObject({ state: 'completed', conclusion: 'failure' });
    expect(check.title).toContain('⛔ Blocked');
    expect(check.title).toContain(
      'it breaks a consumer on its next deploy and a high severity finding',
    );
    expect(check.summary).toContain('This check fails because');
    expect(check.summary).toContain('Breaks now: 2');
    expect(check.summary).toContain('This check is blocking');
    expect(check.summary).not.toContain('advisory');
  });

  it('does not fail when the gate lists nothing that was found, and says it is blocking', () => {
    const check = renderCheck({
      phase: 'done',
      verdict: 'at-risk',
      counts: counts({ 'at-risk': 1 }),
      gate: blocking([]),
    });
    expect(check.conclusion).toBe('neutral');
    expect(check.title).not.toContain('Blocked');
    expect(check.summary).toContain('This check is blocking');
    expect(
      renderCheck({ phase: 'done', verdict: 'safe', counts: counts(), gate: blocking([]) })
        .conclusion,
    ).toBe('success');
  });

  it('stays advisory, whatever would fail, when the repo is in advisory mode or the gate is unknown', () => {
    for (const gate of [
      { mode: 'advisory' as const, failing: ['breaks_now' as const] },
      undefined,
    ]) {
      const check = renderCheck({
        phase: 'done',
        verdict: 'breaks-now',
        counts: counts({ 'breaks-now': 1 }),
        ...(gate !== undefined && { gate }),
      });
      expect(check.conclusion).toBe('neutral');
      expect(check.summary).toContain('This check is advisory');
      expect(check.summary).not.toContain('fails because');
    }
  });

  it('fails when the brain is out of date and the gate says to, and says what is known and what to do', () => {
    const check = renderCheck({ phase: 'stale-brain' });
    expect(check).toMatchObject({ state: 'completed', conclusion: 'failure' });
    expect(check.title).toContain('the brain is out of date');
    expect(check.summary).toContain('staleBrain: fail');
    expect(check.summary).toContain('Nothing was compared');
  });

  it('is still neutral "not reviewed" in blocking mode when the review cannot finish, so an outage does not stop merges', () => {
    const check = renderCheck({
      phase: 'not-reviewed',
      reason: { code: 'X', message: 'It broke' },
      blocking: true,
    });
    expect(check.conclusion).toBe('neutral');
    expect(check.summary).toContain('does not block the merge');
    expect(check.summary).not.toContain('advisory');
  });
});

describe('the check of a review that got no verdict in time', () => {
  it('is neutral when the gate fails open, and says it is not a pass, why, and that a late result replaces it', () => {
    const check = renderCheck({ phase: 'timed-out', minutes: 15, closed: false });
    expect(check).toMatchObject({
      state: 'completed',
      conclusion: 'neutral',
      title: 'Not reviewed in time',
    });
    expect(check.summary).toContain('No verdict arrived within 15 minutes');
    expect(check.summary).toContain('does not mean the pull request is safe');
    expect(check.summary).toContain('replaces this one');
  });

  it('fails when the gate fails closed, and names the setting', () => {
    const check = renderCheck({ phase: 'timed-out', minutes: 1, closed: true });
    expect(check).toMatchObject({ conclusion: 'failure' });
    expect(check.title).toContain('⛔ Not reviewed in time');
    expect(check.summary).toContain('No verdict arrived within 1 minute.');
    expect(check.summary).toContain('onTimeout: closed');
  });
});

describe('the check of a review whose override label was added', () => {
  const override = (
    over: Partial<
      NonNullable<
        NonNullable<Parameters<typeof renderCheck>[0] & { phase: 'done' }>['gate']
      >['override']
    > = {},
  ) => ({
    by: 'maria',
    label: 'cross-repo-ack',
    allowed: true,
    permission: 'write',
    ...over,
  });
  const done = (
    gate: {
      mode: 'advisory' | 'blocking';
      failing: ('breaks_now' | 'at_risk')[];
      override?: ReturnType<typeof override>;
    },
    verdict: 'breaks-now' | 'safe' = 'breaks-now',
  ) => renderCheck({ phase: 'done', verdict, counts: counts({ 'breaks-now': 1 }), gate });

  it('succeeds when someone who may override let it through, and keeps the reasons and who', () => {
    const check = done({ mode: 'blocking', failing: ['breaks_now'], override: override() });
    expect(check).toMatchObject({ state: 'completed', conclusion: 'success' });
    expect(check.title).toBe('✅ Overridden by maria');
    expect(check.summary).toContain(
      'would fail the check because it breaks a consumer on its next deploy',
    );
    expect(check.summary).toContain('maria let it through with the label `cross-repo-ack`');
    expect(check.summary).toContain('as someone with write access to the repo');
    expect(check.summary).not.toContain('This check fails because');
  });

  it('still fails, and says why the label did not count, when the person may not override', () => {
    const check = done({
      mode: 'blocking',
      failing: ['breaks_now'],
      override: override({ allowed: false, by: 'visitor', reason: 'they have read access only' }),
    });
    expect(check).toMatchObject({ conclusion: 'failure' });
    expect(check.title).toContain('⛔ Blocked');
    expect(check.summary).toContain(
      'visitor added the label `cross-repo-ack`, but it did not count: they have read access only.',
    );
  });

  it('says nothing of the label when nothing would fail the check', () => {
    const check = done({ mode: 'blocking', failing: [], override: override() }, 'safe');
    expect(check.conclusion).toBe('success');
    expect(check.title).toBe('✅ No cross-repo breaks found');
    expect(check.summary).not.toContain('Overridden');
    expect(check.summary).not.toContain('maria');
  });

  it('does not let an advisory repo’s check change because of a label', () => {
    const check = done({ mode: 'advisory', failing: ['breaks_now'], override: override() });
    expect(check.conclusion).toBe('neutral');
    expect(check.summary).not.toContain('maria');
  });

  it('does not repeat markup from a name or a label in a way GitHub would act on', () => {
    const check = done({
      mode: 'blocking',
      failing: ['breaks_now'],
      override: override({ by: '@everyone <b>x</b>', label: 'a `b`' }),
    });
    expect(check.title).not.toContain('<b>');
    expect(check.summary).not.toContain('<b>');
    expect(check.title).not.toMatch(/(^|\s)@everyone/);
  });
});

describe('the issue counts of the check', () => {
  const done = (issues?: { open: number; added: number; reopened: number; fixed: number }) =>
    renderCheck({
      phase: 'done',
      verdict: 'breaks-now',
      counts: counts({ 'breaks-now': 1 }),
      ...(issues === undefined ? {} : { issues }),
    });

  it('says how many issues are open, how many came with this review, and how many are fixed', () => {
    expect(done({ open: 3, added: 1, reopened: 1, fixed: 2 }).summary).toContain(
      'Issues: 3 open (1 new, 1 reopened), 2 fixed.',
    );
    expect(done({ open: 2, added: 0, reopened: 0, fixed: 0 }).summary).toContain(
      'Issues: 2 open, 0 fixed.',
    );
  });

  it('says nothing without counts, or when there is nothing to count', () => {
    expect(done().summary).not.toContain('Issues:');
    expect(done({ open: 0, added: 0, reopened: 0, fixed: 0 }).summary).not.toContain('Issues:');
  });

  it('leaves the title alone', () => {
    expect(done({ open: 3, added: 1, reopened: 0, fixed: 2 }).title).toBe(
      '🔴 Breaks now: 1 call site affected',
    );
  });
});

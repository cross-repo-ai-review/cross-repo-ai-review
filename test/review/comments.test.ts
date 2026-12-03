import { describe, expect, it } from 'vitest';
import {
  findingMarker,
  fingerprintOfComment,
  MAX_INLINE_COMMENTS,
  planInline,
  renderInline,
  renderSummary,
  REPO_REVIEW_MARKER,
  RETIRED_MARKER,
  retirement,
  SUMMARY_MARKER,
  toInlineInput,
  type SummaryInput,
} from '../../src/review/comments.js';
import { agentFindingSchema, fingerprintOf, type AgentFinding } from '../../src/review/findings.js';

const finding = (over: Record<string, unknown> = {}): AgentFinding =>
  agentFindingSchema.parse({
    category: 'cross_repo_breaking',
    severity: 'high',
    title: 'Card was removed: 2 uses affected',
    contractId: 'host:./ui#Card',
    provider: { repo: 'host', path: 'src/ui.jsx', line: 12 },
    consumers: [
      { repo: 'cart', path: 'src/App.jsx', line: 3, verdict: 'breaks-now' },
      { repo: 'account', path: 'src/Home.jsx', line: 9, verdict: 'at-risk' },
    ],
    reason: 'The export was removed.',
    ...over,
  });

const input = (over: Partial<SummaryInput> = {}): SummaryInput => ({
  repo: 'host',
  pr: 7,
  headSha: 'abcdef0123456789abcdef0123456789abcdef01',
  verdict: 'breaks-now',
  mode: 'advisory',
  changes: [{ name: './ui#Card', change: 'removed', severity: 'breaking' }],
  findings: [finding()],
  brainVersions: [
    { repoId: 'host', version: 3 },
    { repoId: 'cart', version: 2 },
  ],
  ownerOf: (repo) => (repo === 'cart' ? 'team-cart' : undefined),
  repoReview: 'skipped',
  ...over,
});

describe('the consumer review line', () => {
  const read = { files: 6, repos: 3, leftOut: [] };
  const line = (over: Partial<SummaryInput>) =>
    renderSummary(input(over))
      .split('\n')
      .find((l) => l.startsWith('**Other repos read:**'));

  it('says no other line when the scan already found uses', () => {
    expect(line({ consumerReview: { ...read, found: 0 } })).toContain('found no other line likely');
  });

  it('says no line when the scan found none', () => {
    expect(line({ findings: [], consumerReview: { ...read, found: 0 } })).toContain(
      'found no line likely',
    );
  });

  it('counts what the model found beyond the scan, and not its own findings as the scan’s', () => {
    expect(line({ consumerReview: { ...read, found: 2 } })).toContain('found 2 more lines likely');
    const own = finding({ contractId: undefined });
    expect(line({ findings: [own], consumerReview: { ...read, found: 1 } })).toContain(
      'found 1 line likely',
    );
  });
});

describe('summary comment', () => {
  it('lists the brain versions of the repos the comment is about, not every tracked repo', () => {
    const body = renderSummary(
      input({
        brainVersions: [
          { repoId: 'host', version: 3 },
          { repoId: 'cart', version: 2 },
          { repoId: 'unrelated', version: 9 },
        ],
      }),
    );
    expect(body).toContain('Brain versions read: host v3, cart v2.');
    expect(body).not.toContain('unrelated');
  });

  it('renders the whole comment: verdict, mode, changes, affected repos, repo review, versions', () => {
    expect(renderSummary(input())).toBe(
      [
        SUMMARY_MARKER,
        '## Cross-repo review: 🔴 Breaks now',
        'Mode: **advisory** (this review does not block the merge). Commit `abcdef012345`.',
        '**Changed contracts**\n\n| Contract | Change | Severity |\n| --- | --- | --- |\n| `./ui#Card` | removed | breaking |',
        '**Affected repos**\n\n| Repo | File | Verdict | Owner |\n| --- | --- | --- | --- |\n| cart | `src/App.jsx:3` | 🔴 Breaks now | team-cart |\n| account | `src/Home.jsx:9` | 🟡 At risk | – |',
        '**Repo review:** skipped, this repo has no review prompt. An admin can add one in Setup.',
        '<sub>Brain versions read: host v3, cart v2.</sub>',
      ].join('\n\n'),
    );
  });

  it('adds one line to a skipped repo review when a recommended prompt is available', () => {
    const body = renderSummary(input({ recommendedPromptAvailable: true }));
    expect(body).toContain(
      '**Repo review:** skipped, this repo has no review prompt. An admin can add one in Setup. A recommended review prompt is available in the hub, on the Repos screen.',
    );
  });

  it("links the note to the Repos screen of the hub when it knows the hub's address", () => {
    const body = renderSummary(
      input({ recommendedPromptAvailable: true, hubUrl: 'https://hub.example.com/' }),
    );
    expect(body).toContain(
      'An admin can add one in Setup. A recommended review prompt is available in the hub, on [the Repos screen](https://hub.example.com/repos).',
    );
  });

  it.each([
    'javascript:alert(1)',
    'https://hub.example.com/x) [click](https://evil.example',
    'https://hub example.com',
    'https://hub.example.com/<b>',
    '',
  ])('names the Repos screen without a link when the address is %j', (hubUrl) => {
    const body = renderSummary(input({ recommendedPromptAvailable: true, hubUrl }));
    expect(body).toContain('available in the hub, on the Repos screen.');
    expect(body).not.toContain('](');
  });

  it('does not add the line to a repo review that did not skip', () => {
    const body = renderSummary(input({ repoReview: 'pending', recommendedPromptAvailable: true }));
    expect(body).not.toContain('recommended review prompt');
  });

  it('starts with the marker the next push uses to edit it in place', () => {
    expect(renderSummary(input()).startsWith(`${SUMMARY_MARKER}\n`)).toBe(true);
  });

  describe('the AI review line', () => {
    const none = { confirmed: 0, unconfirmed: 0, withdrawn: 0, unchecked: 0 };
    const line = (ai: SummaryInput['ai']) =>
      renderSummary(input(ai === undefined ? {} : { ai })).match(/\*\*AI review:\*\*[^\n]*/)?.[0];

    it('says nothing when there was nothing for the model to judge, or when it was not asked', () => {
      expect(line(undefined)).toBeUndefined();
      expect(line({ state: 'nothing-to-judge' })).toBeUndefined();
    });

    it('says how many uses were judged and that the verdicts are the scan’s', () => {
      expect(line({ state: 'ran', judged: 2, unjudged: 1, checks: none })).toBe(
        "**AI review:** judged 2 uses the scan was unsure about, 1 left unjudged. The verdicts are the scan's; the AI notes are a second opinion and never change them.",
      );
      expect(line({ state: 'ran', judged: 1, unjudged: 0, checks: none })).toContain(
        'judged 1 use the scan',
      );
      expect(line({ state: 'ran', judged: 0, unjudged: 3, checks: none })).toContain(
        'gave no judgement',
      );
    });

    it('says what the second check made of the notes, and which could not be double-checked', () => {
      const checks = { confirmed: 2, unconfirmed: 1, withdrawn: 1, unchecked: 0 };
      expect(line({ state: 'ran', judged: 4, unjudged: 0, checks })).toContain(
        'A second check confirmed 2, could not confirm 1, withdrew 1.',
      );
      expect(
        line({ state: 'ran', judged: 2, unjudged: 0, checks: { ...none, unchecked: 2 } }),
      ).toContain('2 could not be double-checked.');
      expect(line({ state: 'ran', judged: 1, unjudged: 0, checks: none })).not.toContain(
        'second check',
      );
    });

    it.each([
      ['no-model', 'no model is set up'],
      ['policy', 'local-only, or the provider is not allowed'],
      ['unreadable', 'could not be read'],
    ] as const)('says why it did not run: %s', (reason, text) => {
      const said = line({ state: 'not-run', reason });
      expect(said).toContain('not run');
      expect(said).toContain(text);
      expect(said).toContain('from the scan alone');
    });

    it('says it failed, with the code, and that the verdicts are from the scan alone', () => {
      expect(line({ state: 'failed', code: 'PROVIDER_OUTPUT_INVALID' })).toBe(
        '**AI review:** failed (`PROVIDER_OUTPUT_INVALID`). The verdicts are from the scan alone.',
      );
    });
  });

  describe('the overview and the fixes line', () => {
    it('shows an overview under a label that says an AI wrote it and the tables are authoritative, escaped', () => {
      const out = renderSummary(
        input({
          overview: 'Button loses its label prop.\n\nPing @everyone at https://evil.example now.',
        }),
      );
      expect(out).toContain(
        '> **Overview** (written by an AI; the tables below are what the scan found): Button loses its label prop. Ping @\u200beveryone at [link removed] now.',
      );
      expect(out.indexOf('**Overview**')).toBeLessThan(out.indexOf('**Changed contracts**'));
      expect(renderSummary(input())).not.toContain('Overview');
    });

    it('says how many findings were given a fix, with or without a judgement of the uncertain uses', () => {
      const none = { confirmed: 0, unconfirmed: 0, withdrawn: 0, unchecked: 0 };
      expect(renderSummary(input({ fixed: 2 }))).toContain(
        '**AI review:** Suggested a fix for 2 findings; they are not applied and not tested.',
      );
      expect(
        renderSummary(
          input({ fixed: 1, ai: { state: 'ran', judged: 1, unjudged: 0, checks: none } }),
        ),
      ).toMatch(
        /never change them\. Suggested a fix for 1 finding; they are not applied and not tested\./,
      );
      expect(
        renderSummary(input({ fixed: 1, ai: { state: 'not-run', reason: 'no-model' } })),
      ).toContain('from the scan alone. Suggested a fix for 1 finding');
      expect(renderSummary(input({ fixed: 0 }))).not.toContain('Suggested a fix');
    });
  });

  describe('the model’s notes on a use', () => {
    const noted = (ai: { assessment: 'breaks' | 'safe' | 'unsure'; reason: string }) =>
      finding({
        consumers: [
          { repo: 'cart', path: 'src/App.jsx', line: 3, verdict: 'at-risk', ai },
          { repo: 'account', path: 'src/Home.jsx', line: 9, verdict: 'at-risk' },
        ],
      });

    it('adds an AI column to the table only when a use has a note, and a dash for the others', () => {
      const plain = renderSummary(input());
      expect(plain).not.toContain('| AI |');
      const out = renderSummary(
        input({ findings: [noted({ assessment: 'safe', reason: 'The prop is optional.' })] }),
      );
      expect(out).toContain('| Repo | File | Verdict | AI | Owner |');
      expect(out).toContain('| cart | `src/App.jsx:3` | 🟡 At risk | 🤖 likely safe | team-cart |');
      expect(out).toContain('| account | `src/Home.jsx:9` | 🟡 At risk | – | – |');
    });

    it('says in the table and on the inline comment whether a second check stood behind the note', () => {
      const f = (check?: 'confirmed' | 'unconfirmed', assessment: 'breaks' | 'unsure' = 'breaks') =>
        finding({
          consumers: [
            {
              repo: 'cart',
              path: 'src/App.jsx',
              line: 3,
              verdict: 'at-risk',
              ai: { assessment, reason: 'because', ...(check && { check }) },
            },
          ],
        });
      expect(renderSummary(input({ findings: [f('confirmed')] }))).toContain(
        '🤖 likely breaks (checked)',
      );
      expect(renderSummary(input({ findings: [f('unconfirmed', 'unsure')] }))).toContain(
        '🤖 unsure (not confirmed)',
      );
      expect(renderSummary(input({ findings: [f()] }))).not.toContain('(checked)');
      expect(renderInline([f('confirmed')])[0]?.body).toContain(
        '🤖 likely breaks (checked): because',
      );
    });

    it('never changes the verdict shown: a use judged safe is still at risk', () => {
      const out = renderSummary(
        input({ findings: [noted({ assessment: 'safe', reason: 'fine' })] }),
      );
      expect(out).toContain('🟡 At risk | 🤖 likely safe');
      expect(out).not.toContain('✅ Safe |');
    });

    it('puts the reason on the inline comment, escaped', () => {
      const [comment] = renderInline([
        noted({
          assessment: 'breaks',
          reason: 'It passes `loading`, which @everyone can see: https://evil.example',
        }),
      ]);
      expect(comment?.body).toContain('🟡 At risk · 🤖 likely breaks: It passes');
      expect(comment?.body).not.toContain('https://evil.example');
      expect(comment?.body).not.toMatch(/@(?!\u200b)everyone/);
      expect(comment?.body).toContain('[link removed]');
    });
  });

  it('has a word and an icon for every verdict, and says safe when nothing is hit', () => {
    const out = renderSummary(input({ verdict: 'safe', changes: [], findings: [] }));
    expect(out).toContain('✅ Safe');
    expect(out).toContain('**Changed contracts:** none.');
    expect(out).toContain('**Affected repos:** none found.');
  });

  it('explains a skipped, unreadable or finished repo review', () => {
    expect(renderSummary(input({ repoReview: 'unreadable' }))).toContain(
      'prompt could not be read',
    );
    expect(renderSummary(input({ repoReview: 'ran', findings: [] }))).toContain(
      '**Repo review:** no findings.',
    );
    expect(
      renderSummary(
        input({ repoReview: 'ran', findings: [], repoReviewScope: { reviewed: 3, total: 9 } }),
      ),
    ).toContain('**Repo review:** no findings, 3 of 9 changed files read.');
    expect(
      renderSummary(
        input({
          repoReview: 'ran',
          findings: [],
          repoReviewScope: { reviewed: 3, total: 9, planned: true },
        }),
      ),
    ).toContain('3 of 9 changed files read, chosen by an AI planner.');
    expect(renderSummary(input({ repoReview: 'pending' }))).toContain(
      '**Repo review:** in progress.',
    );
    expect(
      renderSummary(input({ repoReview: 'not-run', repoReviewNote: 'no model is set up' })),
    ).toContain('**Repo review:** not run (no model is set up).');
    expect(renderSummary(input({ repoReview: 'failed', repoReviewNote: 'AGENT_X' }))).toContain(
      '**Repo review:** failed (AGENT_X). The scan',
    );
    const own = finding({
      category: 'security',
      severity: 'medium',
      contractId: undefined,
      consumers: [],
      title: 'Token logged',
      provider: { repo: 'host', path: 'src/log.js', line: 4 },
    });
    const out = renderSummary(input({ repoReview: 'ran', findings: [own] }));
    expect(out).toContain('- 🟠 Medium: Token logged (`src/log.js:4`)');
    expect(out).toContain(
      "(written by an AI against this repo's review prompt, then looked at again by an AI; it can still be wrong)",
    );
    // Not looked at (older findings, or no second look): the plain label.
    expect(renderInline([own])[0]?.body).toContain('a second look could not confirm it');
    expect(renderInline([{ ...own, check: 'confirmed' }])[0]?.body).toContain(
      'a second look at the code supports it',
    );
    expect(renderInline([finding()])[0]?.body).not.toContain('AI review against this repo');
    expect(
      renderSummary(input({ repoReview: 'ran', findings: [{ ...own, check: 'unconfirmed' }] })),
    ).toContain('Token logged (`src/log.js:4`), not confirmed');
    expect(
      renderSummary(input({ repoReview: 'ran', findings: [{ ...own, check: 'confirmed' }] })),
    ).not.toContain('not confirmed');
    expect(
      renderSummary(
        input({
          repoReview: 'ran',
          findings: [],
          repoReviewScope: { reviewed: 3, total: 9, withdrawn: 2 },
        }),
      ),
    ).toContain('3 of 9 changed files read, 2 withdrawn after a second look.');
  });

  it('lists every suggested fix, grouped by the repo it would change, in collapsed sections', () => {
    const withFix = finding({
      fixes: [
        { repo: 'cart', kind: 'consumer-update', snippet: '<Panel />' },
        { repo: 'host', kind: 'backward-compatible', snippet: 'export { Panel as Card };' },
      ],
    });
    const out = renderSummary(input({ findings: [withFix] }));
    expect(out).toContain('**Suggested fixes** (written by an AI; not applied and not tested');
    expect(out).toContain('<details><summary>cart</summary>');
    expect(out).toContain('```\n<Panel />\n```');
    expect(out).toContain('<details><summary>host</summary>');
    expect(out).toContain('```\nexport { Panel as Card };\n```');
  });

  it('says nothing about fixes when there are none', () => {
    expect(renderSummary(input())).not.toContain('Suggested fix');
  });

  it('cuts long tables and says how many are missing', () => {
    const consumers = Array.from({ length: 80 }, (_, i) => ({
      repo: 'cart',
      path: `src/f${String(i)}.jsx`,
      line: 1,
      verdict: 'at-risk',
    }));
    const out = renderSummary(input({ findings: [finding({ consumers })] }));
    expect(out).toContain('…and 30 more.');
    expect(out.match(/\| cart \|/g)).toHaveLength(50);
  });

  it('stays under the size GitHub accepts, whatever the content', () => {
    const huge = 'x'.repeat(2_000);
    const many = Array.from({ length: 100 }, (_, i) =>
      finding({
        contractId: `host:c${String(i)}`,
        title: `t${String(i)}`,
        fixes: [{ repo: `r${String(i)}`, kind: 'consumer-update', snippet: huge.repeat(2) }],
      }),
    );
    expect(renderSummary(input({ findings: many })).length).toBeLessThanOrEqual(60_000);
  });

  it('escapes everything that came from the repo or the model', () => {
    const hostile = finding({
      title: 'Ping @everyone and see https://evil.example/x',
      consumers: [{ repo: 'cart', path: 'src/`x`.jsx', line: 1, verdict: 'at-risk' }],
    });
    const out = renderSummary(
      input({
        findings: [hostile],
        changes: [{ name: 'a|b\n# Heading', change: 'changed', severity: '<b>x</b>' }],
        ownerOf: () => '@owner',
      }),
    );
    expect(out).not.toContain('https://evil.example');
    expect(out).not.toMatch(/@(?!\u200b)(everyone|owner)/);
    expect(out).not.toContain('<b>');
    expect(out).not.toMatch(/^# Heading/m);
    expect(out).toContain('``src/`x`.jsx:1``');
  });
});

describe('inline comments', () => {
  it('puts one comment on the provider line with the marker, reason and consumers', () => {
    const [comment, ...rest] = renderInline([finding()]);
    expect(rest).toEqual([]);
    expect(comment).toMatchObject({
      path: 'src/ui.jsx',
      line: 12,
      fingerprint: fingerprintOf(finding()),
    });
    expect(comment?.body).toBe(
      [
        findingMarker(fingerprintOf(finding())),
        '**🔴 High: Card was removed: 2 uses affected**',
        'The export was removed.',
        '- cart `src/App.jsx:3`: 🔴 Breaks now\n- account `src/Home.jsx:9`: 🟡 At risk',
      ].join('\n\n'),
    );
  });

  it('shows this repo’s backward-compatible fix as plain code, labelled, and no other fix', () => {
    const [comment] = renderInline([
      finding({
        fixes: [
          { repo: 'cart', kind: 'consumer-update', snippet: '<Panel />' },
          { repo: 'host', kind: 'backward-compatible', snippet: 'export { Panel as Card };' },
        ],
      }),
    ]);
    expect(comment?.body).toContain(
      '**Suggested fix** (written by an AI; not applied and not tested, check it first)\n\n```\nexport { Panel as Card };\n```',
    );
    expect(comment?.body).not.toContain('<Panel />');
  });

  it('never uses a suggestion block: one click must not put a model’s code over the provider’s', () => {
    for (const side of ['head', 'base'] as const) {
      const [comment] = renderInline([
        finding({
          provider: { repo: 'host', path: 'src/ui.jsx', line: 12, side },
          fixes: [{ repo: 'host', kind: 'backward-compatible', snippet: 'export const x = 1;' }],
        }),
      ]);
      expect(comment?.body).not.toContain('suggestion');
      expect(comment?.body).toContain('export const x = 1;');
    }
  });

  it('never suggests a change to a file of another repo on this PR', () => {
    const [comment] = renderInline([
      finding({
        fixes: [{ repo: 'cart', kind: 'backward-compatible', snippet: 'other repo code' }],
      }),
    ]);
    expect(comment?.body).not.toContain('Suggested fix');
    expect(comment?.body).not.toContain('other repo code');
  });

  it('says which side of the diff a comment belongs to', () => {
    const removed = finding({
      provider: { repo: 'host', path: 'src/ui.jsx', line: 12, side: 'base' },
      fixes: [{ repo: 'host', kind: 'backward-compatible', snippet: 'export const Card = 1;' }],
    });
    const [base] = renderInline([removed]);
    expect(base).toMatchObject({ side: 'base', line: 12 });
    expect(base?.body).not.toContain('suggestion');
    expect(renderInline([finding()])[0]?.side).toBe('head');
  });

  it('maps a comment to what the host adapter takes, found again by its marker', () => {
    const [comment] = renderInline([finding()]);
    if (comment === undefined) throw new Error('no comment');
    const input = toInlineInput(comment);
    expect(input).toMatchObject({
      key: comment.fingerprint,
      marker: findingMarker(comment.fingerprint),
      path: 'src/ui.jsx',
      line: 12,
      side: 'head',
    });
    expect(input.body.startsWith(input.marker)).toBe(true);
  });

  it('passes the fallback files on, and leaves the key out when there are none', () => {
    const [comment] = renderInline([finding()]);
    if (comment === undefined) throw new Error('no comment');
    expect(toInlineInput(comment, ['src/ui/index.js']).fallbackPaths).toEqual(['src/ui/index.js']);
    expect(toInlineInput(comment)).not.toHaveProperty('fallbackPaths');
  });

  it('lists a few consumers and points at the summary for the rest', () => {
    const consumers = Array.from({ length: 8 }, (_, i) => ({
      repo: 'cart',
      path: `f${String(i)}.js`,
      line: 1,
      verdict: 'at-risk',
    }));
    const body = renderInline([finding({ consumers })])[0]?.body ?? '';
    expect(body.match(/^- cart/gm)).toHaveLength(5);
    expect(body).toContain('- and 3 more, see the summary');
  });

  it('cannot be closed or hijacked by the content of a fix', () => {
    const body =
      renderInline([
        finding({
          fixes: [
            { repo: 'host', kind: 'backward-compatible', snippet: 'a\n```\n@everyone\n````\nb' },
          ],
        }),
      ])[0]?.body ?? '';
    // The fence is longer than any run of backticks inside, so the content cannot close it.
    expect(body).toContain('`````\na\n```\n@everyone\n````\nb\n`````');
  });
});

describe('retiring the comment of a finding that is no longer reported', () => {
  const own = finding({
    category: 'security',
    severity: 'medium',
    contractId: undefined,
    consumers: [],
    title: 'Token logged',
    provider: { repo: 'host', path: 'src/log.js', line: 4 },
  });
  const crossRepo = finding();
  const bodyOf = (f: ReturnType<typeof finding>) => renderInline([f])[0]?.body ?? '';
  const fp = (f: ReturnType<typeof finding>) => renderInline([f])[0]?.fingerprint ?? '';
  const sha = 'abcdef0123456789abcdef0123456789abcdef01';
  const retire = (active: string[], repoReviewRan = true) =>
    retirement({ active: new Set(active), repoReviewRan, headSha: sha });

  it('reads the fingerprint from the marker of a comment, and only from ours', () => {
    expect(fingerprintOfComment(bodyOf(crossRepo))).toBe(fp(crossRepo));
    expect(fingerprintOfComment('Looks good to me')).toBeUndefined();
    expect(fingerprintOfComment('<!-- cross-repo-ai-review:summary -->\n\n## x')).toBeUndefined();
  });

  it('marks a comment as the repo reviewer’s, and not a cross-repo one', () => {
    expect(bodyOf(own)).toContain(REPO_REVIEW_MARKER);
    expect(bodyOf(crossRepo)).not.toContain(REPO_REVIEW_MARKER);
  });

  it('leaves the comment of a finding that is still reported', () => {
    expect(retire([fp(crossRepo)])(bodyOf(crossRepo))).toBeUndefined();
  });

  it('turns the comment of a finding that is gone into a note, keeping its marker and what it said', () => {
    const old = bodyOf(crossRepo);
    const out = retire([])(old) ?? '';
    expect(out.startsWith(findingMarker(fp(crossRepo)))).toBe(true);
    expect(out).toContain(RETIRED_MARKER);
    expect(out).toContain('**No longer reported** in the latest review (commit `abcdef012345`).');
    expect(out).toContain('<details><summary>What this comment said</summary>');
    expect(out).toContain(crossRepo.title.split(' ')[0] ?? '');
    // The old text is under the fold, once, without a second copy of the marker line.
    expect(out.split(findingMarker(fp(crossRepo)))).toHaveLength(2);
  });

  it('does not retire a comment twice', () => {
    const once = retire([])(bodyOf(crossRepo)) ?? '';
    expect(retire([])(once)).toBeUndefined();
  });

  it('can be found again by its marker, so a finding that comes back edits the same comment', () => {
    const out = retire([])(bodyOf(crossRepo)) ?? '';
    expect(out.startsWith(toInlineInput(renderInline([crossRepo])[0] as never).marker)).toBe(true);
  });

  it('retires the repo reviewer’s comments only when the repo review ran', () => {
    expect(retire([], false)(bodyOf(own))).toBeUndefined();
    expect(retire([], true)(bodyOf(own))).toContain(RETIRED_MARKER);
    // The scan always judges its own findings.
    expect(retire([], false)(bodyOf(crossRepo))).toContain(RETIRED_MARKER);
  });

  it('leaves a body that is not a finding comment of ours', () => {
    expect(retire([])('A human reply')).toBeUndefined();
    expect(retire([])('<!-- cross-repo-ai-review:summary -->\n\nx')).toBeUndefined();
  });

  it('stays within the size a comment may have', () => {
    const long = `${findingMarker('sha256:x')}\n\n${'a'.repeat(200_000)}`;
    expect((retire([])(long) ?? '').length).toBeLessThanOrEqual(60_000);
  });
});

describe('a conflict with another open PR', () => {
  const conflict = finding({
    category: 'pr_conflict',
    severity: 'medium',
    contractId: undefined,
    consumers: [],
    title: 'Conflicts with catalog#1: it starts using formatPrice',
    reason: 'catalog#1 starts using formatPrice from host, which this pull request breaks.',
    provider: { repo: 'host', path: 'vite.config.js', line: 12, side: 'head' },
  });

  it('is its own section of the summary, with the PR named so GitHub does not link it to an issue', () => {
    const out = renderSummary(input({ verdict: 'at-risk', findings: [conflict] }));
    expect(out).toContain('**Conflicts with other open PRs**');
    expect(out).toContain(
      '- Conflicts with catalog\\#1: it starts using formatPrice. catalog\\#1 starts using',
    );
  });

  it('is not listed with the repo review, and the repo review is not changed by it', () => {
    const out = renderSummary(
      input({ verdict: 'at-risk', findings: [conflict], repoReview: 'ran' }),
    );
    expect(out).toContain('**Repo review:** no findings.');
    expect(out).not.toContain('written by an AI against this repo');
  });

  it('is not in the summary when there is none', () => {
    expect(renderSummary(input())).not.toContain('Conflicts with other open PRs');
  });

  it('has an inline comment that is not labelled as an AI review, nor marked as the repo reviewer’s', () => {
    const body = renderInline([conflict])[0]?.body ?? '';
    expect(body).toContain('Conflicts with catalog\\#1');
    expect(body).not.toContain('AI review');
    expect(body).not.toContain(REPO_REVIEW_MARKER);
  });

  it('has a stable fingerprint, so a later push edits the same comment', () => {
    expect(fingerprintOf(conflict)).toBe(fingerprintOf({ ...conflict, reason: 'other words' }));
  });
});

describe('a new use of something the provider does not expose', () => {
  const missing = finding({
    category: 'missing_use',
    severity: 'medium',
    contractId: undefined,
    consumers: [],
    title: 'Uses formatPrice from host, which does not expose it',
    reason: 'This pull request starts using formatPrice from host, and host does not expose it.',
    provider: { repo: 'catalog', path: 'src/PriceTag.jsx', line: 3, side: 'head' },
  });

  it('is its own section of the summary, apart from conflicts and the repo review', () => {
    const out = renderSummary(
      input({ verdict: 'at-risk', findings: [missing], repoReview: 'ran' }),
    );
    expect(out).toContain('**Uses of something the provider does not expose**');
    expect(out).toContain(
      '- Uses formatPrice from host, which does not expose it. This pull request',
    );
    expect(out).not.toContain('Conflicts with other open PRs');
    expect(out).toContain('**Repo review:** no findings.');
  });

  it('is not in the summary when there is none', () => {
    expect(renderSummary(input())).not.toContain('does not expose');
  });

  it('has an inline comment that is not labelled as an AI review', () => {
    const body = renderInline([missing])[0]?.body ?? '';
    expect(body).toContain('Uses formatPrice from host');
    expect(body).not.toContain('AI review');
    expect(body).not.toContain(REPO_REVIEW_MARKER);
  });
});

describe('a stacked PR', () => {
  it('says at the top what it was compared with, and the PR number is not left to become a link', () => {
    const out = renderSummary(input({ stackedOn: 12 }));
    expect(out).toContain(
      "**Stacked on \\#12.** This pull request was compared with that pull request's branch",
    );
    expect(out).toContain('what \\#12 changes is not counted here');
    expect(out.indexOf('Stacked on')).toBeLessThan(out.indexOf('**Changed contracts'));
  });

  it('says nothing of the kind for an ordinary PR', () => {
    expect(renderSummary(input())).not.toContain('Stacked on');
  });
});

describe('the summary of a blocking review', () => {
  it('says it is blocked, why, and that the check only stops a merge if it is required', () => {
    const text = renderSummary(input({ mode: 'blocking', gateFailing: ['breaks_now', 'at_risk'] }));
    expect(text).toContain('Mode: **blocking**.');
    expect(text).not.toContain('does not block the merge)');
    expect(text).toContain('**⛔ Blocked:** this review fails the check because');
    expect(text).toContain('it breaks a consumer on its next deploy and it puts uses at risk');
    expect(text).toContain('`cross-repo-ai-review`');
    expect(text).toContain('required check');
  });

  it('says nothing about blocking when nothing fails the check', () => {
    for (const over of [
      { mode: 'blocking' as const, gateFailing: [] },
      { mode: 'blocking' as const },
      { mode: 'advisory' as const, gateFailing: ['breaks_now' as const] },
    ])
      expect(renderSummary(input(over))).not.toContain('Blocked');
  });

  it('says when the brain was behind, in any mode, and not otherwise', () => {
    expect(renderSummary(input({ brainBehind: true }))).toContain(
      'was behind the pull request’s base'.replace('’', "'"),
    );
    expect(renderSummary(input({ brainBehind: true, mode: 'blocking' }))).toContain(
      'last good version',
    );
    expect(renderSummary(input())).not.toContain('behind');
  });
});

describe('the summary when the override label was added', () => {
  const gateFailing = ['breaks_now' as const];
  const who = { by: 'maria', label: 'cross-repo-ack', allowed: true, permission: 'write' };

  it('says it was overridden, by whom and how, and that a new commit needs the label again', () => {
    const text = renderSummary(input({ mode: 'blocking', gateFailing, override: who }));
    expect(text).toContain('**✅ Overridden by maria:**');
    expect(text).toContain('would fail the check because it breaks a consumer on its next deploy');
    expect(text).toContain(
      'maria, who has write access to the repo, let it through with the label `cross-repo-ack`',
    );
    expect(text).toContain('needs the label again');
    expect(text).not.toContain('Blocked');
  });

  it('stays blocked and says why a label did not count', () => {
    const text = renderSummary(
      input({
        mode: 'blocking',
        gateFailing,
        override: { ...who, allowed: false, by: 'visitor', reason: 'they have read access only' },
      }),
    );
    expect(text).toContain('**⛔ Blocked:**');
    expect(text).toContain(
      'visitor added the label `cross-repo-ack`, but it did not count: they have read access only.',
    );
    expect(text).not.toContain('Overridden');
  });

  it('says nothing about a label when nothing fails the check or the repo is advisory', () => {
    for (const over of [
      { mode: 'blocking' as const, gateFailing: [], override: who },
      { mode: 'advisory' as const, gateFailing, override: who },
    ]) {
      const text = renderSummary(input(over));
      expect(text).not.toContain('Overridden');
      expect(text).not.toContain('maria');
    }
  });
});

describe('the issue list of the summary', () => {
  const issue = (over: Record<string, unknown> = {}) => ({
    fingerprint: 'sha256:aaa',
    title: 'Card was removed',
    severity: 'high' as const,
    foundIn: 1,
    uses: 2,
    ...over,
  });
  const fixed = (over: Record<string, unknown> = {}) => ({
    ...issue(),
    fixedInSha: 'abcdef0123456789abcdef0123456789abcdef01',
    fixedInReview: 2,
    ...over,
  });
  const section = (ledger: SummaryInput['issues']) =>
    renderSummary(input(ledger === undefined ? {} : { issues: ledger }));

  it('says nothing when the run has no review number, so older reviews read as before', () => {
    expect(section(undefined)).not.toContain('Open issues');
    expect(section(undefined)).not.toContain('Fixed issues');
  });

  it('says nothing for a PR with no issues at all', () => {
    const out = section({ review: 1, open: [], fixed: [], moreFixed: 0 });
    expect(out).not.toContain('Open issues');
    expect(out).not.toContain('<details>');
  });

  it('lists an issue with the review that found it, and does not call anything new in review 1', () => {
    const out = section({ review: 1, open: [issue()], fixed: [], moreFixed: 0 });
    expect(out).toContain('| Issue | Found | Uses |');
    expect(out).toContain('| Card was removed | Review 1 | 2 |');
    expect(out).not.toContain('🆕');
  });

  it('tags an issue that came in with a later review, and keeps the review of an older one', () => {
    const out = section({
      review: 3,
      open: [issue({ title: 'Old one' }), issue({ title: 'Fresh one', foundIn: 3 })],
      fixed: [],
      moreFixed: 0,
    });
    expect(out).toContain('| Old one | Review 1 | 2 |');
    expect(out).toContain('| Fresh one | 🆕 New, found in review 3 | 2 |');
  });

  it('says an issue is reopened, and when it was first found', () => {
    const out = section({
      review: 3,
      open: [issue({ foundIn: 1, reopened: true })],
      fixed: [],
      moreFixed: 0,
    });
    expect(out).toContain('🔁 Reopened in review 3 (first found in review 1)');
  });

  it('folds the fixed issues under the open ones with the commit and review that saw them gone', () => {
    const out = section({
      review: 2,
      open: [issue({ title: 'Still here' })],
      fixed: [fixed()],
      moreFixed: 0,
    });
    expect(out).toContain('<details><summary>Fixed issues (1)</summary>');
    expect(out).toContain(
      '- Card was removed: found in review 1, fixed in `abcdef012345` (review 2)',
    );
    expect(out.indexOf('Open issues')).toBeLessThan(out.indexOf('Fixed issues'));
  });

  it('says there is nothing open when all are fixed, and counts the older ones it did not list', () => {
    const out = section({ review: 4, open: [], fixed: [fixed()], moreFixed: 3 });
    expect(out).toContain('**Open issues:** none.');
    expect(out).toContain('Fixed issues (4)');
    expect(out).toContain('…and 3 older fixed issues.');
  });

  it('escapes an issue title like the rest of the summary', () => {
    const out = section({
      review: 1,
      open: [issue({ title: '<img src=x onerror=alert(1)> @team #12' })],
      fixed: [],
      moreFixed: 0,
    });
    // Every `<` is backslash-escaped (shown as text, never a tag), and an @ cannot mention anyone.
    expect(out).not.toMatch(/(?<!\\)<img/);
    expect(out).toContain('\\<img');
    expect(out).not.toContain(' @team');
  });
});

describe('inline comments and the review lifecycle', () => {
  const ledger = (over: Record<string, unknown> = {}, review = 2) => {
    const f = finding();
    return {
      review,
      open: [
        {
          fingerprint: fingerprintOf(f),
          title: f.title,
          severity: f.severity,
          foundIn: review,
          uses: f.consumers.length,
          ...over,
        },
      ],
      fixed: [],
      moreFixed: 0,
    };
  };

  it('says nothing about the review without a ledger, in the first review, or for an older issue', () => {
    const [plain] = renderInline([finding()]);
    expect(plain?.body).not.toContain('found in review');
    expect(renderInline([finding()], ledger({ foundIn: 1 }, 1))[0]?.body).not.toContain('found in');
    expect(renderInline([finding()], ledger({ foundIn: 1 }, 3))[0]?.body).not.toContain('found in');
  });

  it('says an issue is new when this review found it, after the first review', () => {
    const [c] = renderInline([finding()], ledger({}, 3));
    expect(c?.body).toContain('_🆕 New, found in review 3._');
    // The marker is still first, so the comment is found and edited in place.
    expect(c?.body.startsWith(findingMarker(fingerprintOf(finding())))).toBe(true);
  });

  it('says an issue is reopened, and when it was first found', () => {
    const [c] = renderInline([finding()], ledger({ foundIn: 1, reopened: true }, 4));
    expect(c?.body).toContain('Reopened in review 4 (first found in review 1)');
  });

  describe('a comment whose issue was fixed', () => {
    const body = renderInline([finding()])[0]?.body ?? '';
    const active = new Set<string>();

    it('says where it was fixed, with the review, and keeps what it said under a fold', () => {
      const out = retirement({ active, repoReviewRan: true, headSha: 'abc'.repeat(14), review: 3 })(
        body,
      );
      expect(out).toContain('**✅ Fixed in `abcabcabcabc`** (review 3)');
      expect(out).toContain('<summary>What this comment said</summary>');
      expect(out).toContain(RETIRED_MARKER);
      expect(out).toContain('Card was removed');
    });

    it('keeps the older wording without a review number', () => {
      const out = retirement({ active, repoReviewRan: true, headSha: 'abc'.repeat(14) })(body);
      expect(out).toContain('**No longer reported**');
    });

    it('does not edit it again once it says so', () => {
      const once = retirement({ active, repoReviewRan: true, headSha: 'a'.repeat(40), review: 3 })(
        body,
      );
      expect(
        retirement({ active, repoReviewRan: true, headSha: 'b'.repeat(40), review: 4 })(once ?? ''),
      ).toBeUndefined();
    });
  });

  describe('which findings get an inline comment', () => {
    const many = (n: number, severity: 'high' | 'medium' | 'low' = 'medium') =>
      Array.from({ length: n }, (_, i) => ({ id: `${severity}${String(i)}`, severity }));

    it('is every finding up to the cap, and says nothing', () => {
      const plan = planInline(many(MAX_INLINE_COMMENTS), [], 'enabled');
      expect(plan.findings).toHaveLength(MAX_INLINE_COMMENTS);
      expect(plan.note).toBeUndefined();
      expect(plan.create).toBe(true);
    });

    it('is the most severe ones past the cap, in their own order, and says how many', () => {
      const list = [...many(8, 'low'), ...many(5, 'high'), ...many(4, 'medium')];
      const plan = planInline(list, [], 'enabled');
      expect(plan.findings).toHaveLength(10);
      expect(plan.findings.filter((f) => f.severity === 'high')).toHaveLength(5);
      expect(plan.findings.filter((f) => f.severity === 'medium')).toHaveLength(4);
      expect(plan.findings.filter((f) => f.severity === 'low')).toHaveLength(1);
      // Original order is kept among those chosen: the low one first, then the highs, then the mediums.
      expect(plan.findings.map((f) => f.severity).join('')).toBe(
        'low' + 'high'.repeat(5) + 'medium'.repeat(4),
      );
      expect(plan.note).toEqual({ state: 'capped', placed: 10, total: 17 });
    });

    it('keeps what goes with a finding attached to it when others are dropped', () => {
      const list = [
        { id: 'a', severity: 'low' as const },
        ...many(10, 'high'),
        { id: 'z', severity: 'low' as const },
      ];
      const fallbacks = list.map((f) => [`files-of-${f.id}`]);
      const plan = planInline(list, fallbacks, 'enabled');
      expect(plan.findings.some((f) => 'id' in f && (f as { id: string }).id === 'a')).toBe(false);
      plan.findings.forEach((f, i) => {
        expect(plan.fallbacks[i]).toEqual([`files-of-${(f as { id: string }).id}`]);
      });
    });

    it('when the repo turned them off, creates none, still offers all of them, and says so', () => {
      const plan = planInline(many(15), [], 'disabled');
      expect(plan.create).toBe(false);
      expect(plan.findings).toHaveLength(15);
      expect(plan.note).toEqual({ state: 'off' });
    });
  });

  describe('what the summary says about them', () => {
    it('says the repo turned them off, or how many of the findings got one', () => {
      expect(renderSummary(input({ inline: { state: 'off' } }))).toContain(
        'Inline comments are turned off for this repo.',
      );
      expect(
        renderSummary(input({ inline: { state: 'capped', placed: 10, total: 14 } })),
      ).toContain('for the 10 most severe of 14 findings');
      expect(renderSummary(input())).not.toContain('Inline comments are');
    });
  });
});

import type { Verdict } from '../brain/impact.js';
import type { FailOn } from '../config/gate-values.js';
import type { InlineCommentInput } from '../hosts/types.js';
import { VERDICTS } from '../brain/impact.js';
import type { AgentFinding } from './findings.js';
import { fingerprintOf } from './findings.js';
import type { AiStatus } from './ai-review.js';
import type { TypeCheckSummary } from './type-check/step.js';
import type { ConsumerReviewSummary } from './consumer-step.js';
import { foundLabel, type Issue, type IssueLedger } from './issues.js';
import { CHECK_NAME } from './check-name.js';
import { failReasons, type ReviewOverride } from './gate.js';
import { codeBlock, codeSpan, escapeText, truncate } from './markdown.js';

/** GitHub refuses a comment body past 65,536 characters; stay well under. */
const MAX_BODY = 60_000;
const MAX_ROWS = 50;
const MAX_INLINE_CONSUMERS = 5;

/** Finds our summary again on the next push so it is edited in place, not posted twice. */
export const SUMMARY_MARKER = '<!-- cross-repo-ai-review:summary -->';
const FINDING_PREFIX = '<!-- cross-repo-ai-review:finding:';
export const findingMarker = (fingerprint: string) => `${FINDING_PREFIX}${fingerprint} -->`;
/** On a comment that is the repo reviewer's, so a later run knows whether it judged that kind of finding. */
export const REPO_REVIEW_MARKER = '<!-- cross-repo-ai-review:repo-review -->';
/** On a comment that was edited because its finding is no longer reported. */
export const RETIRED_MARKER = '<!-- cross-repo-ai-review:retired -->';

/** The fingerprint a finding comment was written for, or `undefined` if the body is not one of ours. */
export function fingerprintOfComment(body: string): string | undefined {
  if (!body.startsWith(FINDING_PREFIX)) return undefined;
  const end = body.indexOf(' -->');
  return end === -1 ? undefined : body.slice(FINDING_PREFIX.length, end);
}

/**
 * What to do with the comments of an earlier run: those whose finding is not in `active` are edited
 * to say it is no longer reported, with what they said kept under a fold, so the thread and its
 * replies stay and the reader can see the finding was resolved, not ignored. The reviewer's own
 * comments (`repoReviewRan`) are retired only by a run in which the repo review ran: a run that
 * could not judge them says nothing about them.
 */
export function retirement(input: {
  active: ReadonlySet<string>;
  repoReviewRan: boolean;
  headSha: string;
  /** The review this is: says "Fixed in" with it. Without it the older wording is used. */
  review?: number;
}): (body: string) => string | undefined {
  return (body) => {
    const fingerprint = fingerprintOfComment(body);
    if (fingerprint === undefined || input.active.has(fingerprint)) return undefined;
    if (body.includes(RETIRED_MARKER)) return undefined;
    if (body.includes(REPO_REVIEW_MARKER) && !input.repoReviewRan) return undefined;
    const lines = body.split('\n');
    const marker = lines[0] ?? '';
    const said = lines.slice(1).join('\n').trim();
    const retired = [
      marker,
      RETIRED_MARKER,
      input.review === undefined
        ? `**No longer reported** in the latest review (commit ${codeSpan(input.headSha.slice(0, 12))}). It is kept here for the history.`
        : `**✅ Fixed in ${codeSpan(input.headSha.slice(0, 12))}** (review ${String(input.review)}). It is no longer found, and what it said is kept here for the history.`,
      `<details><summary>What this comment said</summary>\n\n${said}\n\n</details>`,
    ].join('\n\n');
    return truncate(retired, MAX_BODY);
  };
}

/** Colour is never the only signal: each verdict has a word and an icon. */
export const VERDICT_LABEL: Record<Verdict, string> = {
  'breaks-now': '🔴 Breaks now',
  'breaks-on-upgrade': '🟠 Breaks on upgrade',
  'at-risk': '🟡 At risk',
  'breaks-tests': '🧪 Breaks tests',
  safe: '✅ Safe',
};
const SEVERITY_LABEL = { high: '🔴 High', medium: '🟠 Medium', low: '🟡 Low' } as const;

export interface SummaryInput {
  repo: string;
  pr: number;
  headSha: string;
  verdict: Verdict;
  mode: 'advisory' | 'blocking';
  /** The PR this one is stacked on: it was compared with that PR's branch, not with the tracked one. */
  stackedOn?: number;
  /** What the type-checks of uses at risk did. */
  typeChecks?: TypeCheckSummary;
  /** What the consumer review read and found; absent when it did not run. */
  consumerReview?: ConsumerReviewSummary;
  /** Changed contracts, as the PR diff found them. */
  changes: readonly { name: string; change: 'removed' | 'added' | 'changed'; severity: string }[];
  findings: readonly AgentFinding[];
  /** The issues of this PR's reviews and what became of each. Absent for a run that has no review number. */
  issues?: IssueLedger;
  /** Said when this review leaves some issues out of the inline comments: the repo turned them off, or there are more than the cap. */
  inline?: { state: 'off' } | { state: 'capped'; placed: number; total: number };
  /** Brain versions the review read. */
  brainVersions: readonly { repoId: string; version: number }[];
  /** Who to ask about a repo; omitted repos show a dash. */
  ownerOf?: (repo: string) => string | undefined;
  /** What the model did, when it had uses to judge; the comment says when it did not run. */
  ai?: AiStatus;
  /** How many findings were given a suggested fix. */
  fixed?: number;
  /** A few sentences on the review, written by the summariser. */
  overview?: string;
  /** The run's token budget, when it stopped a model step: some model steps did not run. */
  budgetLimit?: number;
  /** In blocking mode, what fails the check. Empty or absent: nothing does. */
  gateFailing?: readonly FailOn[];
  /** The override label was added at this head. It only counts when something fails the check. */
  override?: ReviewOverride;
  /** The repo's brain was behind the PR base when the review ran, so it was compared with the last good version. */
  brainBehind?: boolean;
  /** The repo review step: skipped when the repo has no review prompt, unreadable when it could not be read. */
  repoReview: 'ran' | 'skipped' | 'unreadable' | 'pending' | 'not-run' | 'failed';
  /** For `ran`: how many of the PR's files the review could read. */
  repoReviewScope?: { reviewed: number; total: number; planned?: boolean; withdrawn?: number };
  /** Why the prompt could not be read; shown with the warning. Never holds a path or a query. */
  repoReviewNote?: string;
  /** For `skipped`: the hub can offer a recommended review prompt for this repo. One line in this comment, never a comment of its own. */
  recommendedPromptAvailable?: boolean;
  /** Where the hub is reached (`PUBLIC_URL`), so the note can link to its Repos screen. Without it the note names the screen only. */
  hubUrl?: string;
}

/** The one summary comment (architecture: Merge gate, What the PR shows). Updated in place on each push. */
/** Said at the top of a stacked PR's comment: what it was compared with. The number is escaped so GitHub does not link it to an issue. */
function stackedNote(parent: number): string {
  const n = `\\#${String(parent)}`;
  return `**Stacked on ${n}.** This pull request was compared with that pull request's branch, not with the tracked branch, so what ${n} changes is not counted here. It is reviewed again against the tracked branch once it is retargeted.`;
}

/** What the summary says about the gate: blocked, let through by the override label, or a label that did not count. */
function gateLines(input: SummaryInput): string[] {
  const failing = input.gateFailing ?? [];
  if (input.mode !== 'blocking' || failing.length === 0) return [];
  const override = input.override;
  if (override?.allowed === true) {
    const access =
      override.permission === undefined
        ? ''
        : `, who has ${escapeText(override.permission)} access to the repo,`;
    return [
      `**✅ Overridden by ${escapeText(override.by)}:** this review would fail the check because ${failReasons(failing)}, and ${escapeText(override.by)}${access} let it through with the label ${codeSpan(override.label)}. The findings below are unchanged. A new commit is reviewed afresh and needs the label again.`,
    ];
  }
  return [
    `**⛔ Blocked:** this review fails the check because ${failReasons(failing)}. Fix what is listed below, or ask an admin to change the gate of this repo. The check only stops a merge if the repo marks \`${CHECK_NAME}\` as a required check.`,
    ...(override === undefined
      ? []
      : [
          `${escapeText(override.by)} added the label ${codeSpan(override.label)}, but it did not count: ${escapeText(override.reason ?? 'they may not override')}.`,
        ]),
  ];
}

/**
 * The brain versions of the repos this comment is about: the PR's own repo and every repo a shown
 * finding names. A review pins every tracked repo so its reads are consistent, but listing them all
 * is noise; the run keeps the full list.
 */
function versionsUsed(input: SummaryInput): SummaryInput['brainVersions'] {
  const used = new Set([input.repo]);
  for (const f of input.findings) {
    used.add(f.provider.repo);
    for (const c of f.consumers) used.add(c.repo);
  }
  return input.brainVersions.filter((v) => used.has(v.repoId));
}

export function renderSummary(input: SummaryInput): string {
  const sections = [
    SUMMARY_MARKER,
    `## Cross-repo review: ${VERDICT_LABEL[input.verdict]}`,
    `Mode: **${input.mode}**${input.mode === 'advisory' ? ' (this review does not block the merge)' : ''}. ` +
      `Commit ${codeSpan(input.headSha.slice(0, 12))}.`,
    ...gateLines(input),
    ...(input.brainBehind === true
      ? [
          "**Note:** the brain of this repo was behind the pull request's base when the review ran, so it was compared with the last good version. Changes in the commits the brain had not read yet are not counted.",
        ]
      : []),
    ...(input.stackedOn === undefined ? [] : [stackedNote(input.stackedOn)]),
    ...(input.overview === undefined
      ? []
      : [
          `> **Overview** (written by an AI; the tables below are what the scan found): ${escapeText(input.overview)}`,
        ]),
    changesSection(input.changes),
    issuesSection(input.issues),
    inlineNote(input.inline),
    affectedSection(input),
    ...typeCheckLines(input.typeChecks),
    ...consumerReviewLines(
      input.consumerReview,
      input.findings.some(
        (f) => f.category === 'cross_repo_breaking' && f.contractId !== undefined,
      ),
    ),
    aiSection(input.ai, input.fixed ?? 0),
    budgetSection(input.budgetLimit),
    conflictsSection(input.findings),
    missingSection(input.findings),
    unlinkedSection(input.findings),
    repoSection(input),
    fixesSection(input.findings),
    `<sub>Brain versions read: ${
      versionsUsed(input)
        .map((v) => `${escapeText(v.repoId)} v${String(v.version)}`)
        .join(', ') || 'none'
    }.</sub>`,
  ].filter((section) => section !== '');
  return truncate(sections.join('\n\n'), MAX_BODY);
}

function changesSection(changes: SummaryInput['changes']): string {
  if (changes.length === 0) return '**Changed contracts:** none.';
  const rows = changes
    .slice(0, MAX_ROWS)
    .map((c) => `| ${codeSpan(c.name)} | ${c.change} | ${escapeText(c.severity)} |`);
  return [
    '**Changed contracts**',
    '',
    '| Contract | Change | Severity |',
    '| --- | --- | --- |',
    ...rows,
    ...more(changes.length),
  ].join('\n');
}

/**
 * The issue list: each issue with the review that found it (new in this one, reopened, or older),
 * and the ones that are fixed, folded under the open ones with the commit and review that saw them
 * gone. Said nothing for a PR with no issues at all.
 */
function issuesSection(ledger: IssueLedger | undefined): string {
  if (ledger === undefined || (ledger.open.length === 0 && ledger.fixed.length === 0)) return '';
  const open =
    ledger.open.length === 0
      ? ['**Open issues:** none.']
      : [
          '**Open issues**',
          '',
          '| Issue | Found | Uses |',
          '| --- | --- | --- |',
          ...ledger.open
            .slice(0, MAX_ROWS)
            .map(
              (i) =>
                `| ${escapeText(i.title)} | ${foundLabel(i, ledger.review)} | ${String(i.uses)} |`,
            ),
          ...more(ledger.open.length),
        ];
  const total = ledger.fixed.length + ledger.moreFixed;
  const fixed =
    total === 0
      ? []
      : [
          '',
          `<details><summary>Fixed issues (${String(total)})</summary>`,
          '',
          ...ledger.fixed.map(
            (i) =>
              `- ${escapeText(i.title)}: found in review ${String(i.foundIn)}, fixed in ${codeSpan((i.fixedInSha ?? '').slice(0, 12))} (review ${String(i.fixedInReview ?? ledger.review)})`,
          ),
          ...(ledger.moreFixed > 0
            ? [
                `- …and ${String(ledger.moreFixed)} older fixed issue${ledger.moreFixed === 1 ? '' : 's'}.`,
              ]
            : []),
          '',
          '</details>',
        ];
  return [...open, ...fixed].join('\n');
}

function inlineNote(inline: SummaryInput['inline']): string {
  if (inline === undefined) return '';
  return inline.state === 'off'
    ? '_Inline comments are turned off for this repo. The findings are in this comment._'
    : `_Inline comments are placed for the ${String(inline.placed)} most severe of ${String(inline.total)} findings. The rest are in this comment._`;
}

function affectedSection(input: SummaryInput): string {
  const sites = input.findings
    .filter((f) => f.category === 'cross_repo_breaking')
    .flatMap((f) => f.consumers);
  if (sites.length === 0) return '**Affected repos:** none found.';
  const worst = (verdict: Verdict) => VERDICTS.indexOf(verdict);
  const withAi = sites.some((s) => s.ai !== undefined);
  const rows = [...sites]
    .sort((a, b) => worst(a.verdict) - worst(b.verdict))
    .slice(0, MAX_ROWS)
    .map(
      (s) =>
        `| ${escapeText(s.repo)} | ${codeSpan(`${s.path}:${String(s.line)}`)} | ${VERDICT_LABEL[s.verdict]}${s.verified === undefined ? '' : ' (verified by the compiler)'} |${withAi ? ` ${s.ai === undefined ? '–' : aiLabel(s.ai)} |` : ''} ${escapeText(input.ownerOf?.(s.repo) ?? '–')} |`,
    );
  return [
    '**Affected repos**',
    '',
    `| Repo | File | Verdict |${withAi ? ' AI |' : ''} Owner |`,
    `| --- | --- | --- |${withAi ? ' --- |' : ''} --- |`,
    ...rows,
    ...more(sites.length),
  ].join('\n');
}

/**
 * What the consumer review read and found, when it read anything or left a repo out.
 * When the scan found uses (`scanFound`), what the model found is beyond those.
 */
function consumerReviewLines(c: ConsumerReviewSummary | undefined, scanFound: boolean): string[] {
  if (c === undefined || (c.files === 0 && c.leftOut.length === 0)) return [];
  const n = (count: number, word: string) => `${String(count)} ${word}${count === 1 ? '' : 's'}`;
  const parts =
    c.files === 0
      ? []
      : [
          `**Other repos read:** a model read ${n(c.files, 'file')} in ${n(c.repos, 'repo')} that talk to this one, with the diff, and found ${c.found === 0 ? (scanFound ? 'no other line' : 'no line') : n(c.found, scanFound ? 'more line' : 'line')} likely to break (🤖, checked a second time, at risk at most).`,
        ];
  if (c.incomplete === true) parts.push('Not every part of it got an answer from the model.');
  if (c.leftOut.length > 0)
    parts.push(
      `${c.files === 0 ? '**Other repos read:** none. ' : ''}Left out because they are local-only and no local model is set up: ${c.leftOut.map(escapeText).join(', ')}.`,
    );
  return [parts.join(' ')];
}

/** What the type-checks did, when there were uses at risk to check. */
function typeCheckLines(t: TypeCheckSummary | undefined): string[] {
  if (t === undefined || t.checked + t.notChecked === 0) return [];
  const uses = (n: number) => `${String(n)} use${n === 1 ? '' : 's'}`;
  if (t.off === 'disabled')
    return [`**Type-checks:** off for this hub, so ${uses(t.notChecked)} at risk stay at risk.`];
  if (t.off === 'excluded')
    return [
      `**Type-checks:** this repo is left out of them, so ${uses(t.notChecked)} at risk stay at risk.`,
    ];
  const parts = [
    `**Type-checks:** ${uses(t.checked)} at risk ${t.checked === 1 ? 'was' : 'were'} type-checked (TypeScript, mypy) and ${String(t.confirmed)} confirmed as ${t.confirmed === 1 ? 'a break' : 'breaks'}.`,
    ...(t.notChecked === 0
      ? []
      : [
          `${uses(t.notChecked)} could not be checked (the time or consumer budget, a limit of the check, or a file it does not read) and stay at risk.`,
        ]),
  ];
  return [parts.join(' ')];
}

/** The model only ever adds a note to a use; it never changes a verdict, so the label says "likely". */
const AI_LABEL = {
  breaks: '🤖 likely breaks',
  safe: '🤖 likely safe',
  unsure: '🤖 unsure',
} as const;

/** The note's label, and whether a second check stood behind it. */
function aiLabel(ai: {
  assessment: keyof typeof AI_LABEL;
  check?: 'confirmed' | 'unconfirmed' | undefined;
}): string {
  const base = AI_LABEL[ai.assessment];
  return ai.check === 'confirmed'
    ? `${base} (checked)`
    : ai.check === 'unconfirmed'
      ? `${base} (not confirmed)`
      : base;
}

function checksSentence(c: {
  confirmed: number;
  unconfirmed: number;
  withdrawn: number;
  unchecked: number;
}): string {
  const parts = [
    ...(c.confirmed > 0 ? [`confirmed ${String(c.confirmed)}`] : []),
    ...(c.unconfirmed > 0 ? [`could not confirm ${String(c.unconfirmed)}`] : []),
    ...(c.withdrawn > 0 ? [`withdrew ${String(c.withdrawn)}`] : []),
  ];
  const checked = parts.length > 0 ? ` A second check ${parts.join(', ')}.` : '';
  const loose = c.unchecked > 0 ? ` ${String(c.unchecked)} could not be double-checked.` : '';
  return `${checked}${loose}`;
}

function budgetSection(limit: number | undefined): string {
  return limit === undefined
    ? ''
    : `**Token budget:** this review reached its limit of ${limit.toLocaleString('en-US')} tokens, so some model steps did not run. The verdicts are from the scan, and what the model did before the limit is shown above.`;
}

function aiSection(ai: AiStatus | undefined, fixed: number): string {
  const fixes =
    fixed > 0
      ? ` Suggested a fix for ${String(fixed)} finding${fixed === 1 ? '' : 's'}; they are not applied and not tested.`
      : '';
  if (ai === undefined || ai.state === 'nothing-to-judge')
    return fixes === '' ? '' : `**AI review:**${fixes}`;
  switch (ai.state) {
    case 'ran':
      return `${
        ai.judged === 0
          ? '**AI review:** ran, but gave no judgement on the uses the scan was unsure about.'
          : `**AI review:** judged ${String(ai.judged)} use${ai.judged === 1 ? '' : 's'} the scan was unsure about${ai.unjudged > 0 ? `, ${String(ai.unjudged)} left unjudged` : ''}.${checksSentence(ai.checks)} The verdicts are the scan's; the AI notes are a second opinion and never change them.`
      }${fixes}`;
    case 'not-run':
      return `${
        ai.reason === 'policy'
          ? "**AI review:** not run, no model provider may be given this repo's code (the repo is local-only, or the provider is not allowed). The verdicts are from the scan alone."
          : ai.reason === 'unreadable'
            ? '**AI review:** not run, the code around the uncertain uses could not be read. The verdicts are from the scan alone.'
            : '**AI review:** not run, no model is set up for this. The verdicts are from the scan alone.'
      }${fixes}`;
    case 'failed':
      return `**AI review:** failed (${codeSpan(ai.code)}). The verdicts are from the scan alone.${fixes}`;
  }
}

/** The categories the repo reviewer gives; the others are made by code from the scan or the stored deltas. */
const REPO_REVIEW_CATEGORIES: ReadonlySet<AgentFinding['category']> = new Set([
  'static',
  'security',
  'unit_test',
  'integration',
]);
const isRepoReview = (finding: AgentFinding) => REPO_REVIEW_CATEGORIES.has(finding.category);

/** Open PRs that break together with this one, made by code; they are not a model's opinion. */
function conflictsSection(findings: readonly AgentFinding[]): string {
  const conflicts = findings.filter((f) => f.category === 'pr_conflict');
  if (conflicts.length === 0) return '';
  return [
    '**Conflicts with other open PRs** (found by comparing what each pull request changes and starts using; each is fine alone, and whichever merges second breaks)',
    '',
    ...conflicts.map((f) => `- ${escapeText(f.title)}. ${escapeText(f.reason)}`),
  ].join('\n');
}

/** New uses of something the provider does not expose, made by code from the delta. */
function missingSection(findings: readonly AgentFinding[]): string {
  const missing = findings.filter((f) => f.category === 'missing_use');
  if (missing.length === 0) return '';
  return [
    '**Uses of something the provider does not expose** (found by comparing what this pull request starts using with what the provider exposes on its tracked branch)',
    '',
    ...missing.map((f) => `- ${escapeText(f.title)}. ${escapeText(f.reason)}`),
  ].join('\n');
}

/**
 * Places in other repos that name what the PR takes away, after everything the
 * scan verified: they are worth a look, and nothing more is claimed.
 */
function unlinkedSection(findings: readonly AgentFinding[]): string {
  const found = findings.filter((f) => f.category === 'unlinked_reference');
  if (found.length === 0) return '';
  return [
    '**May also be affected** (other repos still name what this pull request takes away; the scan could not link these places, so it cannot tell whether they break)',
    '',
    ...found.map(
      (f) =>
        `- ${escapeText(f.title)}: ${f.consumers
          .slice(0, 5)
          .map((c) => `${escapeText(c.repo)}/${escapeText(c.path)}:${String(c.line)}`)
          .join(', ')}${f.consumers.length > 5 ? ', …' : ''}`,
    ),
  ].join('\n');
}

/**
 * The Repos screen of the hub as a link, when the hub's address is one that is safe to put in a
 * link (a scheme and a host, nothing that could end the link early). Otherwise only its name.
 */
export function reposScreen(hubUrl: string | undefined): string {
  const base = hubUrl?.replace(/\/+$/, '');
  return base !== undefined && /^https?:\/\/[^\s()<>[\]]+$/.test(base)
    ? `[the Repos screen](${base}/repos)`
    : 'the Repos screen';
}

function repoSection(input: SummaryInput): string {
  if (input.repoReview === 'skipped')
    return `**Repo review:** skipped, this repo has no review prompt. An admin can add one in Setup.${input.recommendedPromptAvailable === true ? ` A recommended review prompt is available in the hub, on ${reposScreen(input.hubUrl)}.` : ''}`;
  if (input.repoReview === 'pending') return '**Repo review:** in progress.';
  if (input.repoReview === 'not-run')
    return `**Repo review:** not run${input.repoReviewNote === undefined ? '' : ` (${input.repoReviewNote})`}.`;
  if (input.repoReview === 'failed')
    return `**Repo review:** failed${input.repoReviewNote === undefined ? '' : ` (${input.repoReviewNote})`}. The scan's findings above are unaffected.`;
  if (input.repoReview === 'unreadable')
    return `**Repo review:** skipped, the review prompt could not be read${input.repoReviewNote === undefined ? '' : ` (${input.repoReviewNote})`}. An admin can check it in Setup.`;
  const own = input.findings.filter((f) => REPO_REVIEW_CATEGORIES.has(f.category));
  const scope =
    input.repoReviewScope === undefined
      ? ''
      : `, ${String(input.repoReviewScope.reviewed)} of ${String(input.repoReviewScope.total)} changed files read${input.repoReviewScope.planned === true ? ', chosen by an AI planner' : ''}${input.repoReviewScope.withdrawn === undefined ? '' : `, ${String(input.repoReviewScope.withdrawn)} withdrawn after a second look`}`;
  if (own.length === 0) return `**Repo review:** no findings${scope}.`;
  return [
    `**Repo review** (written by an AI against this repo's review prompt, then looked at again by an AI; it can still be wrong${scope})`,
    '',
    ...own.map(
      (f) =>
        `- ${SEVERITY_LABEL[f.severity]}: ${escapeText(f.title)} (${codeSpan(`${f.provider.path}:${String(f.provider.line)}`)})${f.check === 'unconfirmed' ? ', not confirmed' : ''}`,
    ),
  ].join('\n');
}

const FIX_NOTE = '**Suggested fix** (written by an AI; not applied and not tested, check it first)';

/**
 * Every suggested fix, grouped by the repo it would change: consumer fixes cannot be inline
 * comments on this PR, and a fix for this repo whose line is outside the diff has no other place.
 */
function fixesSection(findings: readonly AgentFinding[]): string {
  const byRepo = new Map<string, string[]>();
  for (const finding of findings)
    for (const fix of finding.fixes)
      byRepo.set(fix.repo, [
        ...(byRepo.get(fix.repo) ?? []),
        `${escapeText(finding.title)}\n\n${codeBlock(fix.snippet)}`,
      ]);
  if (byRepo.size === 0) return '';
  return [
    '**Suggested fixes** (written by an AI; not applied and not tested, check them first)',
    ...[...byRepo].map(
      ([repo, items]) =>
        `<details><summary>${escapeText(repo)}</summary>\n\n${items.join('\n\n')}\n\n</details>`,
    ),
  ].join('\n\n');
}

export interface InlineComment {
  path: string;
  line: number;
  side: 'base' | 'head';
  body: string;
  fingerprint: string;
}

/**
 * One inline comment per finding, on the provider line. A suggested fix for this repo is shown as
 * plain code, never as a `suggestion` block: that block replaces the lines it is placed on with one
 * click, and a model's unchecked snippet must not be one click from the provider's code. The
 * consumer list is cut short because the summary has the full table.
 */
export function renderInline(
  findings: readonly AgentFinding[],
  ledger?: IssueLedger,
): InlineComment[] {
  const issues = new Map((ledger?.open ?? []).map((i) => [i.fingerprint, i] as const));
  return findings.map((finding) => {
    const fingerprint = fingerprintOf(finding);
    const found = lifecycleLine(issues.get(fingerprint), ledger?.review);
    const own = finding.fixes.find(
      (f) => f.kind === 'backward-compatible' && f.repo === finding.provider.repo,
    );
    const shown = finding.consumers.slice(0, MAX_INLINE_CONSUMERS);
    const body = [
      findingMarker(fingerprint),
      ...(isRepoReview(finding) ? [REPO_REVIEW_MARKER] : []),
      `**${SEVERITY_LABEL[finding.severity]}: ${escapeText(finding.title)}**`,
      ...(found === undefined ? [] : [found]),
      escapeText(finding.reason),
      ...(!isRepoReview(finding)
        ? []
        : [
            finding.check === 'confirmed'
              ? "_AI review against this repo's review prompt; a second look at the code supports it. Check it before acting._"
              : "_AI review against this repo's review prompt; a second look could not confirm it, so its severity is limited. Check it before acting._",
          ]),
      ...(shown.length > 0
        ? [
            shown
              .map(
                (c) =>
                  `- ${escapeText(c.repo)} ${codeSpan(`${c.path}:${String(c.line)}`)}: ${VERDICT_LABEL[c.verdict]}${c.ai === undefined ? '' : ` · ${aiLabel(c.ai)}: ${escapeText(c.ai.reason)}`}`,
              )
              .join('\n') +
              (finding.consumers.length > shown.length
                ? `\n- and ${String(finding.consumers.length - shown.length)} more, see the summary`
                : ''),
          ]
        : []),
      ...(own ? [`${FIX_NOTE}\n\n${codeBlock(own.snippet)}`] : []),
    ].join('\n\n');
    return {
      path: finding.provider.path,
      line: finding.provider.line,
      side: finding.provider.side ?? 'head',
      body: truncate(body, MAX_BODY),
      fingerprint,
    };
  });
}

/**
 * What an inline comment says about where the issue stands: new in this review, or
 * back after being fixed. An issue from an earlier review says nothing, so its comment reads as
 * it did. Nothing at all for the first review or a run with no review number.
 */
function lifecycleLine(issue: Issue | undefined, review: number | undefined): string | undefined {
  if (issue === undefined || review === undefined) return undefined;
  if (issue.reopened === true) return `_${foundLabel(issue, review)}._`;
  return review > 1 && issue.foundIn === review ? `_${foundLabel(issue, review)}._` : undefined;
}

/** At most this many inline comments are placed per review, the most severe first; the rest are only in the summary. */
export const MAX_INLINE_COMMENTS = 10;

/**
 * What a review does about inline comments. Enabled: the most severe findings up to
 * the cap get one, and the summary says so when some are left out. Disabled: none is created, and
 * every finding is still offered so the comments already placed are kept up to date, and the summary
 * says the repo turned them off. What goes with each finding (the files to fall back to) stays with it.
 */
export function planInline<T extends { severity: AgentFinding['severity'] }>(
  shown: readonly T[],
  fallbacks: readonly (readonly string[])[],
  mode: 'enabled' | 'disabled',
): {
  findings: T[];
  fallbacks: (readonly string[])[];
  create: boolean;
  note?: NonNullable<SummaryInput['inline']>;
} {
  const order = ['high', 'medium', 'low'];
  const chosen =
    mode === 'disabled'
      ? shown.map((_, i) => i)
      : shown
          .map((f, i) => ({ severity: f.severity, i }))
          .sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity) || a.i - b.i)
          .slice(0, MAX_INLINE_COMMENTS)
          .map(({ i }) => i)
          .sort((a, b) => a - b);
  return {
    findings: chosen.flatMap((i) => (shown[i] === undefined ? [] : [shown[i]])),
    fallbacks: chosen.map((i) => fallbacks[i] ?? []),
    create: mode !== 'disabled',
    ...(mode === 'disabled'
      ? { note: { state: 'off' as const } }
      : shown.length > chosen.length
        ? { note: { state: 'capped' as const, placed: chosen.length, total: shown.length } }
        : {}),
  };
}

const more = (total: number) =>
  total > MAX_ROWS ? ['', `…and ${String(total - MAX_ROWS)} more.`] : [];

/** What the host adapter takes: the comment, keyed by its fingerprint and found again by its marker. */
export const toInlineInput = (
  comment: InlineComment,
  fallbackPaths: readonly string[] = [],
): InlineCommentInput => ({
  key: comment.fingerprint,
  marker: findingMarker(comment.fingerprint),
  path: comment.path,
  line: comment.line,
  side: comment.side,
  body: comment.body,
  ...(fallbackPaths.length > 0 && { fallbackPaths }),
});

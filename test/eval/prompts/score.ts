import { TOLERANCE, plantedLines, type CaseKind, type PromptCase } from './cases.js';

/** One finding the reviewer kept, as far as the evaluation needs it. */
export interface SeenFinding {
  line: number;
  severity: string;
  category: string;
  title: string;
}

/** What one fixture pull request got from one run of the reviewer. */
export interface CaseRun {
  stackId: string;
  caseId: string;
  kind: CaseKind;
  title: string;
  /** False when the model step did not run or failed: such a run counts in no rate. */
  ran: boolean;
  note?: string;
  findings: SeenFinding[];
  /** For a problem: a finding names a planted line. Absent for the other kinds. */
  found?: boolean;
  /** Findings that are not about a planted line. For a safe or tempting change, all of them. */
  falseFindings: number;
  /** What the reviewer was given back by the model and dropped, and why. */
  dropped: string[];
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

/** Scores the findings of one run against what the case plants. */
export function scoreCase(
  c: PromptCase,
  findings: readonly SeenFinding[],
): Pick<CaseRun, 'found' | 'falseFindings'> {
  if (c.kind !== 'problem') return { falseFindings: findings.length };
  const planted = plantedLines(c);
  const near = (f: SeenFinding) => planted.some((line) => Math.abs(f.line - line) <= TOLERANCE);
  return {
    found: findings.some(near),
    falseFindings: findings.filter((f) => !near(f)).length,
  };
}

export interface Tally {
  /** Runs that reached the model and came back. */
  ran: number;
  /** Runs that did not (no model, a failure). */
  notRun: number;
  problems: number;
  problemsFound: number;
  /** Runs of a safe or tempting change, and how many got a finding. */
  cleanRuns: number;
  cleanWithFinding: number;
  falseFindings: number;
  findingsTotal: number;
  findingsMax: number;
}

export function tally(runs: readonly CaseRun[]): Tally {
  const done = runs.filter((r) => r.ran);
  const problems = done.filter((r) => r.kind === 'problem');
  const clean = done.filter((r) => r.kind !== 'problem');
  return {
    ran: done.length,
    notRun: runs.length - done.length,
    problems: problems.length,
    problemsFound: problems.filter((r) => r.found === true).length,
    cleanRuns: clean.length,
    cleanWithFinding: clean.filter((r) => r.findings.length > 0).length,
    falseFindings: done.reduce((sum, r) => sum + r.falseFindings, 0),
    findingsTotal: done.reduce((sum, r) => sum + r.findings.length, 0),
    findingsMax: done.reduce((max, r) => Math.max(max, r.findings.length), 0),
  };
}

/** What was built for a stack: the first line of the prompt says which blocks, this adds the size. */
export interface PromptInfo {
  stackId: string;
  marker: string;
  chars: number;
  leftOut: string[];
}

export interface Evaluation {
  model: string;
  date: string;
  /** How many times each case was run. */
  runs: number;
  window: number;
  maxFindings: number;
  prompts: PromptInfo[];
  results: CaseRun[];
}

const mean = (total: number, count: number) => (count === 0 ? '0' : (total / count).toFixed(1));

/** The report: one table per stack, then the totals, and what the numbers do and do not say. */
export function report(e: Evaluation): string {
  const out: string[] = [
    `# Evaluation of the recommended review prompts`,
    '',
    `Model: \`${e.model}\`, window ${String(e.window)} tokens. Date: ${e.date}. Each pull request was run ${String(e.runs)} time${e.runs === 1 ? '' : 's'}.`,
    '',
    "Each stack is a prompt built the way the hub builds it, and three fixture pull requests: a real problem in the repo's own code, a safe change, and a change that tempts a false alarm. A problem counts as found when a kept finding names one of its planted lines (within 2 lines). A false finding is any other kept finding.",
    '',
    '| Stack | Prompt | Problems found | Clean changes with a finding | False findings | Findings per PR (mean, most) | Not run |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  const stackIds = [...new Set(e.results.map((r) => r.stackId))];
  for (const id of stackIds) {
    const t = tally(e.results.filter((r) => r.stackId === id));
    const prompt = e.prompts.find((p) => p.stackId === id);
    out.push(
      `| ${id} | ${String(prompt?.chars ?? 0)} characters | ${String(t.problemsFound)} of ${String(t.problems)} | ${String(t.cleanWithFinding)} of ${String(t.cleanRuns)} | ${String(t.falseFindings)} | ${mean(t.findingsTotal, t.ran)}, ${String(t.findingsMax)} | ${String(t.notRun)} |`,
    );
  }
  const all = tally(e.results);
  out.push(
    `| **All** | | **${String(all.problemsFound)} of ${String(all.problems)}** | **${String(all.cleanWithFinding)} of ${String(all.cleanRuns)}** | **${String(all.falseFindings)}** | **${mean(all.findingsTotal, all.ran)}, ${String(all.findingsMax)}** | **${String(all.notRun)}** |`,
    '',
    `The reviewer keeps at most ${String(e.maxFindings)} findings per pull request.`,
    '',
    '## Prompts',
    '',
    ...e.prompts.map(
      (p) =>
        `- ${p.stackId}: \`${p.marker}\`${p.leftOut.length === 0 ? '' : `, left out to fit: ${p.leftOut.join(', ')}`}`,
    ),
    '',
    '## Every pull request',
    '',
  );
  for (const r of e.results) {
    const verdict = !r.ran
      ? 'NOT RUN'
      : r.kind === 'problem'
        ? r.found === true
          ? 'found'
          : 'MISSED'
        : r.findings.length === 0
          ? 'quiet'
          : 'FALSE ALARM';
    out.push(
      `- ${verdict} · ${r.stackId} · ${r.kind} · ${r.title} (${String(r.inputTokens)} in, ${String(r.outputTokens)} out, ${String(r.ms)} ms)`,
    );
    if (r.note !== undefined) out.push(`  - ${r.note}`);
    for (const f of r.findings)
      out.push(`  - line ${String(f.line)}, ${f.severity} ${f.category}: ${f.title}`);
    for (const d of r.dropped) out.push(`  - not kept: ${d}`);
  }
  out.push(
    '',
    '## What this does and does not say',
    '',
    `It is ${String(all.problems)} problems and ${String(all.cleanRuns)} clean changes read by one model on one day. A model answers differently each time, and a small set of hand-written files says little about real repos. Read it as a first measurement of these prompts with this model, not as a rate and not as a bar. Nothing here gates a build.`,
  );
  return out.join('\n');
}

import type { CheckInput, PostAction } from '../types.js';
import { truncate } from '../../lib/text.js';

export type Call = (
  route: string,
  parameters: Record<string, unknown>,
) => Promise<{ data: unknown }>;

interface CheckRun {
  id: number;
  status?: string;
  conclusion?: string | null;
  output?: { title?: string | null; summary?: string | null };
  app?: { id?: number } | null;
}

const MAX_TITLE = 200;
const MAX_SUMMARY = 60_000;

/**
 * Creates the check run for a commit, or updates the App's own run of the same name on it.
 * Updating nothing when nothing changed keeps a retried job from rewriting the check.
 */
export async function upsertCheckRun(
  call: Call,
  appId: number,
  headSha: string,
  check: CheckInput,
): Promise<{ checkId: number; action: PostAction }> {
  const body = payload(check);
  const listed = await call('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', {
    ref: headSha,
    check_name: check.name,
    per_page: 100,
  });
  const runs = (listed.data as { check_runs?: CheckRun[] }).check_runs ?? [];
  const ours = runs.find((run) => run.app?.id === appId);
  if (ours === undefined) {
    const created = await call('POST /repos/{owner}/{repo}/check-runs', {
      name: check.name,
      head_sha: headSha,
      ...body,
    });
    return { checkId: idOf(created.data), action: 'created' };
  }
  if (same(ours, body)) return { checkId: ours.id, action: 'unchanged' };
  await call('PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}', {
    check_run_id: ours.id,
    ...body,
  });
  return { checkId: ours.id, action: 'updated' };
}

function payload(check: CheckInput) {
  return {
    status:
      check.state === 'pending'
        ? 'queued'
        : check.state === 'running'
          ? 'in_progress'
          : 'completed',
    ...(check.state === 'completed' &&
      check.conclusion !== undefined && { conclusion: check.conclusion }),
    output: {
      title: truncate(check.title, MAX_TITLE),
      summary: truncate(check.summary, MAX_SUMMARY),
    },
  };
}

function same(run: CheckRun, wanted: ReturnType<typeof payload>): boolean {
  return (
    run.status === wanted.status &&
    (run.conclusion ?? undefined) === ('conclusion' in wanted ? wanted.conclusion : undefined) &&
    run.output?.title === wanted.output.title &&
    run.output.summary === wanted.output.summary
  );
}

function idOf(data: unknown): number {
  const id = (data as { id?: unknown }).id;
  if (typeof id !== 'number') throw new Error('GitHub answered with something unexpected');
  return id;
}

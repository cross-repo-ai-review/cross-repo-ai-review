import type { BrainStore } from '../brain/store.js';
import type { ScanJobs } from '../jobs/scan-jobs.js';
import type { ReviewRunDoc } from './runs.js';

/**
 * Where the PR repo's brain stands against the base of the PR (architecture: PR review flow,
 * step 3). `waiting`: it is behind and its update is on the way, so the run holds. `behind`: it
 * is behind and nothing is updating it, so waiting would not help; the run uses the last
 * committed version and says so.
 */
export type BaseState = 'ready' | 'waiting' | 'behind';

export async function baseState(
  store: BrainStore,
  jobs: ScanJobs,
  run: Pick<ReviewRunDoc, 'repo' | 'baseSha'>,
): Promise<BaseState> {
  const { baseSha } = run;
  if (baseSha === undefined) return 'ready';
  const brain = await store.getBrain(run.repo);
  if (brain?.commitSha === baseSha) return 'ready';
  if (brain?.targetSha === baseSha) return 'waiting';
  let state: BaseState = 'behind';
  for (const type of ['incremental', 'full'] as const) {
    const job = await jobs.get({ repoId: run.repo, sha: baseSha, type });
    // A scan that succeeded means the brain has reached the base or gone past it.
    if (job?.status === 'succeeded') return 'ready';
    if (job?.status === 'queued' || job?.status === 'running') state = 'waiting';
  }
  return state;
}

/** The current version of every repo with a brain: the snapshot one run reads, however the brains move on. */
export async function pinVersions(
  store: BrainStore,
): Promise<{ repoId: string; version: number }[]> {
  const headers = await store.currentHeaders();
  return headers.map(({ repoId, version }) => ({ repoId, version }));
}

/**
 * The versions a run reads. The first time, the current version of every repo. When a finished
 * review is run again, the PR's own repo stays on the version it was first reviewed against: the
 * branch has moved since, and the PR's head does not have what was merged meanwhile, so a diff
 * against the newer version would blame the PR for undoing it. Everything else is refreshed, which
 * is the point of running it again. If that version has been pruned, the current one is used.
 */
export async function pinForRun(
  store: BrainStore,
  run: Pick<ReviewRunDoc, 'repo' | 'brainVersions' | 'reruns'>,
): Promise<{ repoId: string; version: number }[]> {
  const current = await pinVersions(store);
  const first = run.brainVersions?.find((v) => v.repoId === run.repo);
  if (run.reruns === undefined || first === undefined) return current;
  if ((await store.getVersion(run.repo, first.version)) === undefined) return current;
  return current.map((pin) => (pin.repoId === run.repo ? first : pin));
}

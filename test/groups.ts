/**
 * The test groups CI runs side by side, one job each (`pnpm test --project <name>`). A group is a
 * set of folders under `test/`. They are split by folder, not at random, so a failed job says
 * where to look, and the sums are balanced by measured time (about 85 s, 75 s and 85 s of test
 * file time when added). A new folder under `test/` must be added here: the test in
 * `test/config/groups.test.ts` fails otherwise, so no test can be left out of CI unseen.
 */
export const TEST_GROUPS: Readonly<Record<string, readonly string[]>> = {
  // The brain store and the scanning engine: the largest single area.
  brain: ['brain', 'db', 'extractors', 'conformance', 'eval'],
  // Reviews, the queue, the git host and the background jobs.
  review: [
    'review',
    'analytics',
    'jobs',
    'hosts',
    'webhooks',
    'maintenance',
    'providers',
    'notices',
    'golden',
  ],
  // The HTTP API, the services behind it, sign-in, secrets, and the small areas.
  api: [
    'api',
    'services',
    'auth',
    'secrets',
    'users',
    'mail',
    'github-app',
    'system',
    'settings',
    'audit',
    'git',
    'config',
    'lib',
    'eslint',
    'release',
    'repo-config',
  ],
};

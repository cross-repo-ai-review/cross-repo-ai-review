import { defineConfig } from 'vitest/config';
import { TEST_GROUPS } from './test/groups.js';

export default defineConfig({
  test: {
    globalSetup: ['test/global-setup.ts'],
    environment: 'node',
    testTimeout: 10_000,
    // Stopping an in-memory replica set takes longer than 10 s when many test files run at once.
    hookTimeout: 60_000,
    // One project per group, so CI can run them in parallel jobs: `pnpm test --project brain`.
    // `pnpm test` with no flag runs every project, which is the whole suite.
    projects: Object.entries(TEST_GROUPS).map(([name, folders]) => ({
      extends: true,
      test: { name, include: folders.map((folder) => `test/${folder}/**/*.test.ts`) },
    })),
    // `pnpm test:coverage`. A guide, not a gate (CLAUDE.md: about 80% in brain/, review/ and extractors/).
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'json-summary'],
    },
  },
});

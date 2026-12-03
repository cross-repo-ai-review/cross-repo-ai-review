import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SETTINGS } from '../../src/settings/registry.js';
import { settingsReference } from '../../src/settings/docs.js';

describe('the settings reference', () => {
  it('matches the committed docs/admin/settings.md (run `pnpm settings:docs` after a change to the registry)', () => {
    expect(readFileSync('docs/admin/settings.md', 'utf8')).toBe(settingsReference());
  });

  it('lists every setting with its key, its default and its environment variable', () => {
    const text = settingsReference();
    for (const s of SETTINGS) {
      expect(text, s.key).toContain(`\`${s.key}\``);
      expect(text, s.env).toContain(`\`${s.env}\``);
    }
    expect(text).toContain(
      '| Scans at Once per Worker | `scan.concurrency` | 2 | 1 to 32 | At once | `SCAN_CONCURRENCY` |',
    );
    expect(text).toContain(
      '| Longest Scan | `scan.jobTimeoutMs` | 600,000 milliseconds | 1,000 to no limit | At once | `SCAN_JOB_TIMEOUT_MS` |',
    );
    expect(text).toContain(
      '| Check Branches Every | `sync.pollIntervalMs` | 300,000 milliseconds | 0 (off) or 60,000 and more | At once | `POLL_INTERVAL_MS` |',
    );
  });

  it('never has a semicolon in its sentences', () => {
    expect(settingsReference().replace(/<!--[\s\S]*?-->/g, '')).not.toContain(';');
  });
});

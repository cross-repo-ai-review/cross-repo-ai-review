import { describe, expect, it } from 'vitest';
import { LOCK_TTL_MS, HEARTBEAT_MS } from '../../src/brain/lock.js';
import { lockWait } from '../../src/jobs/scan-worker.js';

const NOW = Date.UTC(2026, 10, 26, 12, 0, 0);
const later = (ms: number) => new Date(NOW + ms);

describe('how long a scan waits for a locked brain', () => {
  it('looks again soon and backs off to 15 seconds while the holder is alive', () => {
    // A live holder's lease is always about two minutes away.
    expect([0, 1, 2, 3, 4, 5, 6, 39].map((w) => lockWait(w, later(LOCK_TTL_MS), NOW))).toEqual([
      2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000, 15_000,
    ]);
  });

  it('never waits past the end of the lease, so a holder that died is taken over at once', () => {
    expect(lockWait(5, later(10_000), NOW)).toBe(11_000);
    expect(lockWait(2, later(3_000), NOW)).toBe(4_000);
    expect(lockWait(0, later(-5_000), NOW)).toBe(1_000);
    expect(lockWait(2, undefined, NOW)).toBe(8_000);
  });

  it('keeps the lease at a few heartbeats', () => {
    expect(LOCK_TTL_MS).toBe(4 * HEARTBEAT_MS);
  });
});

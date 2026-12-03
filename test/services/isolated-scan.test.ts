import { afterAll, describe, expect, it } from 'vitest';
import { canonicalJson } from '../../src/lib/hash.js';
import { isolatedScanTree } from '../../src/services/isolated-scan.js';
import { scanDirectory } from '../../src/services/scan-directory.js';
import { removeTrees, writeTree } from '../helpers/fixture-dir.js';
import { mfeHost, mfeRemote } from '../helpers/scan.js';

const entry = (name: string) => new URL(`../helpers/scan-threads/${name}.ts`, import.meta.url);
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A scan runs in a thread of its own, so a parser that hangs or exhausts memory is stopped from
// outside and the worker (its lock heartbeats, its other scans) is not taken with it.
describe('scanning in a thread of its own', () => {
  afterAll(removeTrees);

  it('finds exactly what a scan in this process finds', async () => {
    const dir = await writeTree({
      ...mfeHost(['Button', 'Card'], ['cart']),
      ...Object.fromEntries(
        Object.entries(mfeRemote('cart', ['Button'], true)).map(([f, c]) => [`cart/${f}`, c]),
      ),
    });
    const inProcess = await scanDirectory('host', dir);
    const isolated = await isolatedScanTree({ memoryMb: 1024 })('host', dir);
    // What the scan found, not how long each step took.
    const found = ({ profile, result }: typeof inProcess) =>
      canonicalJson({
        profile,
        exposes: result.exposes,
        consumes: result.consumes,
        problems: result.problems,
      });
    expect(found(isolated)).toBe(found(inProcess));
    expect(isolated.result.exposes.length).toBeGreaterThan(0);
  }, 60_000);

  it('stops a scan that never yields when the signal aborts, and the caller stays responsive', async () => {
    const controller = new AbortController();
    const scan = isolatedScanTree({ memoryMb: 256, entry: entry('hang') })(
      'host',
      '/unused',
      controller.signal,
    );
    const outcome = scan.then(
      () => undefined,
      (error: unknown) => error,
    );
    // This process keeps running timers while the thread spins.
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 20);
    await tick(400);
    controller.abort();
    const error = await outcome;
    clearInterval(timer);
    expect(error).toMatchObject({ code: 'SCAN_ABORTED' });
    expect(ticks).toBeGreaterThan(5);
  }, 30_000);

  it('refuses to start when the signal has already aborted', async () => {
    await expect(
      isolatedScanTree({ memoryMb: 256, entry: entry('hang') })(
        'host',
        '/unused',
        AbortSignal.abort(),
      ),
    ).rejects.toMatchObject({ code: 'SCAN_ABORTED' });
  });

  it('stops a scan that needs more memory than its limit, without retrying being any use', async () => {
    await expect(
      isolatedScanTree({ memoryMb: 64, entry: entry('memory') })('host', '/unused'),
    ).rejects.toMatchObject({ code: 'SCAN_OUT_OF_MEMORY' });
  }, 60_000);

  it('reads the memory limit again for each scan, so a change applies to the next one', async () => {
    let limitMb = 64;
    const scan = isolatedScanTree({ memoryMb: () => limitMb, entry: entry('memory') });
    await expect(scan('host', '/unused')).rejects.toMatchObject({
      code: 'SCAN_OUT_OF_MEMORY',
      message: expect.stringContaining('more than 64 MB') as string,
    });
    limitMb = 96;
    await expect(scan('host', '/unused')).rejects.toMatchObject({
      code: 'SCAN_OUT_OF_MEMORY',
      message: expect.stringContaining('more than 96 MB') as string,
    });
  }, 120_000);

  it('keeps the code of an error the scan reports', async () => {
    await expect(
      isolatedScanTree({ memoryMb: 256, entry: entry('refuse') })('host', '/unused'),
    ).rejects.toMatchObject({ code: 'BRAIN_TOO_LARGE', status: 422 });
  }, 30_000);

  it('turns a crash in the thread into an error the job can retry', async () => {
    await expect(
      isolatedScanTree({ memoryMb: 256, entry: entry('crash') })('host', '/unused'),
    ).rejects.toMatchObject({ code: 'SCAN_WORKER_CRASHED' });
  }, 30_000);
});

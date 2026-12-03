import { performance } from 'node:perf_hooks';
import { cloneRepo } from '../src/git/clone.js';
import { isolatedScanTree } from '../src/services/isolated-scan.js';

// A large monorepo, the way a scan worker takes it: cloned with
// the production limits (500 MB, two minutes, shallow), then scanned by the real extractors in the
// isolated thread with the production heap (2 GB), within the scan job's ten minutes. It reports
// what it costs and where a limit stops it. It clones a public repo from GitHub and sends nothing.
//   pnpm load-check:monorepo [--url https://github.com/babel/babel] [--ref main]
//     [--max-mb 500] [--clone-seconds 120] [--memory-mb 2048] [--json]

const value = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
};
const num = (name: string, fallback: number) => {
  const v = Number(value(name));
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const url = value('url') ?? 'https://github.com/babel/babel';
const ref = value('ref');
const MAX_MB = num('max-mb', 500);
const CLONE_S = num('clone-seconds', 120);
const MEMORY_MB = num('memory-mb', 2048);
const JOB_MINUTES = 10;
const JSON_OUT = process.argv.includes('--json');
const say = (line: string) => {
  if (!JSON_OUT) console.log(line);
};

interface Report {
  url: string;
  ref?: string;
  cloneSeconds?: number;
  cloneRefused?: string;
  scanSeconds?: number;
  scanFailed?: string;
  packages?: number;
  exposes?: number;
  consumes?: number;
  problems?: number;
  filesScanned?: number;
  notFullyRead?: number;
  problemKinds?: Record<string, number>;
  problemFiles?: number;
  topProblemFiles?: Record<string, number>;
  problemsInTests?: number;
  peakRssMb?: number;
  withinJob?: boolean;
}
const report: Report = { url, ...(ref === undefined ? {} : { ref }) };
const started = performance.now();
say(`Cloning ${url} (at most ${String(MAX_MB)} MB, ${String(CLONE_S)} s)…`);
let checkout: Awaited<ReturnType<typeof cloneRepo>> | undefined;
try {
  checkout = await cloneRepo({
    url,
    ...(ref === undefined ? {} : { ref }),
    maxBytes: MAX_MB * 1024 * 1024,
    timeoutMs: CLONE_S * 1000,
    policy: { allowedGitHosts: ['github.com'] },
  });
  report.cloneSeconds = Math.round((performance.now() - started) / 100) / 10;
  say(`Cloned in ${String(report.cloneSeconds)} s.`);
} catch (error) {
  report.cloneSeconds = Math.round((performance.now() - started) / 100) / 10;
  report.cloneRefused = error instanceof Error ? error.message : String(error);
  say(`The clone stopped after ${String(report.cloneSeconds)} s: ${report.cloneRefused}`);
}

if (checkout !== undefined) {
  try {
    say(`Scanning in the isolated thread (heap ${String(MEMORY_MB)} MB)…`);
    const scanStarted = performance.now();
    const scan = isolatedScanTree({ memoryMb: () => MEMORY_MB });
    const signal = AbortSignal.timeout(JOB_MINUTES * 60_000);
    try {
      const { profile, result } = await scan('monorepo', checkout.dir, signal);
      report.scanSeconds = Math.round((performance.now() - scanStarted) / 100) / 10;
      report.packages = profile.packages.length;
      report.exposes = result.exposes.length;
      report.consumes = result.consumes.length;
      report.problems = result.problems.length;
      report.filesScanned = result.scanCoverage.files;
      report.notFullyRead = result.scanCoverage.notFullyRead;
      // What the problems are, grouped by their message with names and numbers taken out.
      const kinds = new Map<string, number>();
      for (const p of result.problems) {
        const kind = p.message.replace(/'[^']*'|"[^"]*"|`[^`]*`|\d+/g, '…').slice(0, 90);
        kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
      }
      report.problemKinds = Object.fromEntries([...kinds].sort((a, b) => b[1] - a[1]).slice(0, 6));
      // The files with the most problems: a few files can account for most of them.
      const byFile = new Map<string, number>();
      for (const p of result.problems) byFile.set(p.path, (byFile.get(p.path) ?? 0) + 1);
      report.problemFiles = byFile.size;
      report.topProblemFiles = Object.fromEntries(
        [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 5),
      );
      // Where they are: in test or fixture folders, or in the code that ships.
      report.problemsInTests = result.problems.filter((p) =>
        /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|spec|e2e)\//.test(p.path),
      ).length;
    } catch (error) {
      report.scanSeconds = Math.round((performance.now() - scanStarted) / 100) / 10;
      report.scanFailed = error instanceof Error ? error.message : String(error);
    }
  } finally {
    await checkout.dispose();
  }
}
// The peak resident memory of this process and its threads, the scan's included.
report.peakRssMb = Math.round(process.resourceUsage().maxRSS / 1024);
report.withinJob =
  report.scanFailed === undefined &&
  report.cloneRefused === undefined &&
  ((report.cloneSeconds ?? 0) + (report.scanSeconds ?? 0)) / 60 < JOB_MINUTES;

if (JSON_OUT) console.log(JSON.stringify(report));
else {
  if (report.scanSeconds !== undefined && report.scanFailed === undefined)
    say(
      `Scanned in ${String(report.scanSeconds)} s: ${String(report.packages)} packages, ${String(report.filesScanned ?? '?')} files (${String(report.notFullyRead ?? 0)} not fully read), ${String(report.exposes)} contracts offered, ${String(report.consumes)} used, ${String(report.problems)} problems.`,
    );
  if (report.problemKinds !== undefined) {
    say(
      `Problems in test or fixture folders: ${String(report.problemsInTests)} of ${String(report.problems)}. The kinds:`,
    );
    for (const [kind, n] of Object.entries(report.problemKinds))
      say(`  ${String(n).padStart(6)}  ${kind}`);
    say(`In ${String(report.problemFiles)} files; the most:`);
    for (const [file, n] of Object.entries(report.topProblemFiles as Record<string, number>))
      say(`  ${String(n).padStart(6)}  ${file}`);
  }
  if (report.scanFailed !== undefined) say(`The scan failed: ${report.scanFailed}`);
  say(
    `Peak memory ${String(report.peakRssMb)} MB. Within a scan job's ${String(JOB_MINUTES)} minutes: ${report.withinJob ? 'yes' : 'no'}.`,
  );
}

import type { Logger } from 'pino';
import { withTimeout } from '../lib/timeout.js';

export interface ReadinessProbe {
  readonly name: string;
  check(): Promise<void>;
}

export interface ReadinessReport {
  status: 'ready' | 'not_ready';
  checks: { name: string; status: 'up' | 'down' }[];
}

export interface ReadinessService {
  check(): Promise<ReadinessReport>;
}

export function createReadinessService(
  probes: readonly ReadinessProbe[],
  options: { timeoutMs: number; logger: Logger },
): ReadinessService {
  return {
    async check() {
      const checks = await Promise.all(
        probes.map(async (probe) => {
          try {
            await withTimeout(probe.check(), options.timeoutMs, `${probe.name} readiness probe`);
            return { name: probe.name, status: 'up' as const };
          } catch (err) {
            // The reason is logged, not returned: /readyz is unauthenticated.
            options.logger.warn({ err, probe: probe.name }, 'readiness probe failed');
            return { name: probe.name, status: 'down' as const };
          }
        }),
      );
      const ready = checks.every((c) => c.status === 'up');
      return { status: ready ? 'ready' : 'not_ready', checks };
    },
  };
}

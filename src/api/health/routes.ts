import { Router } from 'express';
import type { ReadinessService } from '../../services/readiness.js';

export function createHealthRouter(readiness: ReadinessService): Router {
  const router = Router();

  // Liveness: the process is up. Never touches dependencies, so a database outage
  // does not make the orchestrator restart healthy hub containers.
  router.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });

  router.get('/readyz', async (_req, res) => {
    const report = await readiness.check();
    res.status(report.status === 'ready' ? 200 : 503).json(report);
  });

  return router;
}

import type { FastifyInstance } from 'fastify';
import { pingDb } from '../db/client';
import { noteReadiness } from '../lib/readiness-watch';
import { collectFallbackMetrics, collectMetrics } from '../services/metrics';

export default async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health/live', async () => ({ status: 'ok' }));

  app.get('/health/ready', async (_req, reply) => {
    try {
      await pingDb();
      noteReadiness(true);
      return { status: 'ready' };
    } catch {
      noteReadiness(false);
      reply.code(503);
      return { status: 'not_ready' };
    }
  });

  app.get('/metrics', async (_req, reply) => {
    reply.header('content-type', 'text/plain; version=0.0.4');
    try {
      return await collectMetrics();
    } catch {
      // An unavailable database must not fail the scrape itself: "alive but not answering with
      // data" is the state monitoring exists for. `/health/ready` reports the database; this answer
      // keeps what is known without it and marks itself partial (`technic_metrics_database_ok 0`).
      reply.header('content-type', 'text/plain; version=0.0.4');
      return collectFallbackMetrics();
    }
  });
}

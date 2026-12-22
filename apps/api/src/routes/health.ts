import type { FastifyInstance } from 'fastify';
import { pingDb } from '../db/client';
import { noteReadiness } from '../lib/readiness-watch';
import { collectFallbackMetrics, collectMetrics } from '../services/metrics';
import { ssoReadiness } from '../services/sso/oidc';

export default async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health/live', async () => ({ status: 'ok' }));

  /*
   * `sso` (ADR 0266, plan A8) is information and nothing else: whether the su10 sign-in is usable
   * right now, without an address or a secret. It never touches the status code or `noteReadiness`
   * — that verdict drives the container healthcheck and the ADR 0233 self-restart, and a Keycloak
   * outage must not take password sign-in down with it. The field is absent when su10 is not
   * configured, so the answer of a portal without it is what it always was.
   */
  app.get('/health/ready', async (_req, reply) => {
    const sso = ssoReadiness();
    try {
      await pingDb();
      noteReadiness(true);
      return sso ? { status: 'ready', sso } : { status: 'ready' };
    } catch {
      noteReadiness(false);
      reply.code(503);
      return sso ? { status: 'not_ready', sso } : { status: 'not_ready' };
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

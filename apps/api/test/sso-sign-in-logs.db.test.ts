import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { realmUser, sessionRows, startHarness, type Harness } from './sso-signin-harness';

/**
 * The row «Журнал» of the standard's table (ADR 0266, stage 3; prompt §2.7): a sign-in leaves no
 * authorization code, state, PKCE verifier, token, secret or session cookie in a log, and the
 * request line of `/api/auth/*` carries no query string.
 *
 * The test reads what the REAL request path logs — Fastify's own request lines through the app's
 * logger, and the portal's own services through the shared one — at `info` level, which is more
 * than production writes, and then looks for every secret the flow produced.
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@127.0.0.1:55813/postgres \
 *     pnpm check:db sso-sign-in-logs.db
 */

const DB_URL = process.env.TEST_DATABASE_URL;

let h: Harness;
const appLines: string[] = [];
const serviceLines: string[] = [];
let restoreLevel: string | undefined;

describe.skipIf(!DB_URL)('su10 sign-in leaves no secret in the logs (live schema)', () => {
  beforeAll(async () => {
    restoreLevel = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = 'info';
    h = await startHarness('logs', { captureLogs: appLines });
    const { logger } = await import('../src/logger');
    for (const level of ['info', 'warn', 'error'] as const) {
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        serviceLines.push(JSON.stringify(args));
      }) as never);
    }
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    if (restoreLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = restoreLevel;
    if (h) await h.cleanup();
  });

  it('a complete sign-in, a Keycloak refusal and a state error write none of the secrets', async () => {
    const user = realmUser();
    const account = await h.makeUser();
    await h.linkUser(account.id, user);
    const secrets: string[] = [];

    const started = await h.start({ returnUrl: '/garage' });
    const stateCookie = Object.entries(started.cookies)[0]!;
    const opened = JSON.parse(h.crypto.decryptSso(stateCookie[1], stateCookie[0])!) as {
      nonce: string;
      verifier: string;
    };
    const code = h.stand.authorize(started.authorizationUrl, user);
    secrets.push(code, started.state, opened.nonce, opened.verifier, stateCookie[1]);
    const query = new URLSearchParams({ code, state: started.state, iss: h.stand.issuer });
    const callback = await h.app.inject({
      method: 'GET',
      url: `/api/auth/oidc/callback?${query}`,
      cookies: started.cookies,
    });
    expect(callback.headers.location).toBe(`${h.config.publicOrigin}/garage`);
    // A cleared cookie has an empty value; what matters are the ones that carry something.
    for (const c of callback.cookies) if (c.value) secrets.push(c.value);

    const [row] = await sessionRows(h, account.id);
    secrets.push(
      h.crypto.decryptSso(row!.kc_refresh_token_enc!, row!.id)!,
      h.crypto.decryptSso(row!.kc_id_token_enc!, row!.id)!,
      row!.kc_refresh_token_enc!,
    );
    secrets.push(h.config.sso.oidc.clientSecret, h.config.sso.oidc.encryptionKey);

    // A refusal and a state error, with parameters that must not be echoed or logged.
    await h.signIn(realmUser(), {
      query: { error: 'access_denied', code: null, session_state: 'session-state-value-777' },
    });
    await h.app.inject({
      method: 'GET',
      url: '/api/auth/oidc/callback?code=leaked-code-123&state=leaked-state-456&session_state=leaked-session-789',
    });
    secrets.push(
      'session-state-value-777',
      'leaked-code-123',
      'leaked-state-456',
      'leaked-session-789',
    );

    // A bad recheck path logs a warning too.
    h.stand.refreshMode = 'http500';
    await h.db.execute(sql`UPDATE portal_sessions SET kc_checked_at = now() - interval '10 minutes',
      kc_attempt_at = NULL WHERE user_id = ${account.id}`);

    const everything = [...appLines, ...serviceLines].join('\n');
    expect(appLines.length).toBeGreaterThan(0);
    for (const secret of secrets) {
      expect(secret.length).toBeGreaterThan(5);
      expect(
        everything,
        `a log line contains a secret starting ${secret.slice(0, 8)}`,
      ).not.toContain(secret);
    }
    // The serializer is in effect and not vacuous: the callback's request line is there, without a query.
    const urls = appLines
      .map((line) => (JSON.parse(line) as { req?: { url?: string } }).req?.url)
      .filter((url): url is string => typeof url === 'string');
    expect(urls).toContain('/api/auth/oidc/callback');
    expect(urls).toContain('/api/auth/oidc/login');
    expect(urls.filter((url) => url.startsWith('/api/auth/') && url.includes('?'))).toEqual([]);
  });

  it('the query of other routes is kept: an operator reads a slow list by it', async () => {
    const { loggedUrl } = await import('../src/logger');

    expect(loggedUrl('/api/v1/vehicles?status=active')).toBe('/api/v1/vehicles?status=active');
    expect(loggedUrl('/api/auth/oidc/callback?code=1&state=2')).toBe('/api/auth/oidc/callback');
    expect(loggedUrl('/api/auth?x=1')).toBe('/api/auth');
    expect(loggedUrl('/api/authors?x=1')).toBe('/api/authors?x=1');
  });
});

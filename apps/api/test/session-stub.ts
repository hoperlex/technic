import type * as PortalSessions from '../src/auth/portal-sessions';
import { type CookieSession, withCookieSession } from './cookie-session';

/**
 * The session half of the non-db API tests that mock `loadPrincipal` and the database client (the
 * access sweeps, the readings and maintenance route tests). Since stage 1b of ADR 0261 the guard
 * knows one credential, the session cookie, and `authenticateSession` reads its row from the
 * database; a test that has no database stubs exactly that read and nothing else.
 *
 * **The seam is `findPortalSessionByToken`, not `authenticate`.** Everything the guard does around
 * the lookup stays real here: `Sec-Fetch-Site`, the `Origin` check, the expiry and revocation
 * verdict (`portalSessionRefusal`), `X-Expected-User`, the CSRF comparison, the slide of the
 * deadline and `X-Auth-Changed`. A test that mocked `authenticate` would pass whatever the guard
 * required, and a change to the session path would go unnoticed by every one of them. The principal
 * stays the test's own business (its `vi.mock('../src/auth/principal')`).
 *
 * **What the stubbed row promises, and why.**
 *  - It is live: not revoked, idle deadline far ahead, no absolute cap.
 *  - `lastActivityAt` is the moment of the lookup, so `touchPortalSession` finds the row touched
 *    within its throttle and answers from the snapshot. A stale value would send the slide to the
 *    mocked database client, which has no row to update.
 *  - `reportedAuthVersion` is above any version a test principal carries, so the guard never adds
 *    `X-Auth-Changed`: these tests are about rights, not about the tab being told of a change.
 *
 * Only the token this file issues resolves; any other cookie value is "no such session", which is
 * what a test of a refused request wants.
 *
 * Usage, in the test file:
 *
 *     vi.mock('../src/auth/portal-sessions', async (importOriginal) => {
 *       const { stubPortalSessions } = await import('./session-stub');
 *       return stubPortalSessions(await importOriginal<typeof PortalSessions>());
 *     });
 *     ...
 *     session = await stubCookieSession(); // after the environment is set, before the first request
 *     app.inject({ ..., ...session.auth() });
 *
 * The factory goes through a dynamic import because `vi.mock` is hoisted above this file's static
 * imports; `stubCookieSession` is a function and not a constant because the CSRF value needs the
 * server's config, which a test reads only after it has set its environment.
 */

export const STUB_SESSION_TOKEN = 'stub-session-token';
/** The id of the stubbed `portal_sessions` row: the input of the CSRF value. */
export const STUB_SESSION_ID = '5e5510a7-0000-4000-8000-000000000001';

const FAR_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * The module of `findPortalSessionByToken` with that one lookup answered from memory. `userId` is
 * the account the row belongs to; a test whose principal has a different id passes it, so that an
 * `X-Expected-User` check would compare the ids the test itself uses.
 */
export function stubPortalSessions(
  original: typeof PortalSessions,
  userId: string = 'user-1',
): typeof PortalSessions {
  return {
    ...original,
    findPortalSessionByToken: async (rawToken) => {
      if (rawToken !== STUB_SESSION_TOKEN) return undefined;
      const now = new Date();
      return {
        id: STUB_SESSION_ID,
        userId,
        tokenHash: 'stub',
        method: 'password',
        createdAt: now,
        lastActivityAt: now,
        idleExpiresAt: new Date(now.getTime() + FAR_AHEAD_MS),
        absoluteExpiresAt: null,
        revokedAt: null,
        refreshFamilyId: null,
        reportedAuthVersion: 2_147_483_647,
        ip: null,
        userAgent: null,
        kcSubject: null,
        kcSid: null,
        kcRefreshTokenEnc: null,
        kcIdTokenEnc: null,
        kcCheckedAt: null,
        kcAttemptAt: null,
        kcLeaseUntil: null,
      };
    },
  };
}

/**
 * What the browser of the stubbed session sends: its cookie and the CSRF header. The CSRF value is
 * the server's own `csrfTokenFor`, so the test cannot drift from the derivation the guard checks.
 */
export async function stubCookieSession(): Promise<CookieSession> {
  const { csrfTokenFor } = await import('../src/lib/cookies');
  return withCookieSession(
    { sessionToken: STUB_SESSION_TOKEN, csrfToken: csrfTokenFor(STUB_SESSION_ID) },
    // The tests run with NODE_ENV=test: the plain cookie names, no `__Host-` prefix.
    false,
  );
}

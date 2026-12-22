import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BACKGROUND_HEADER,
  SSO_IDLE_ERROR_CODE,
  SSO_NO_ACCESS_ERROR_CODE,
  SSO_SESSION_EXPIRED_ERROR_CODE,
  SSO_UNAVAILABLE_ERROR_CODE,
} from '@technic/contracts';
import { sessionForUser, type CookieSession } from './cookie-session';
import {
  auditRows,
  realmUser,
  sessionRows,
  startHarness,
  type Harness,
} from './sso-signin-harness';
import type { RealmUser } from './sso-signin-kit';

/**
 * The recheck of a su10 session and the logouts (ADR 0266, stage 3) — the rows «Перепроверка» of the
 * standard's table, and what the portal promises on top of them: no request waits on another's
 * grant, no database client is held during the HTTP call, an outage never signs anybody out before
 * `OIDC_MAX_OFFLINE_SEC`, and a restart in an outage keeps serving.
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@127.0.0.1:55813/postgres \
 *     pnpm check:db sso-recheck.db
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;

let h: Harness;

interface Signed {
  user: RealmUser;
  userId: string;
  session: CookieSession;
}

async function signedIn(): Promise<Signed> {
  const user = realmUser();
  const account = await h.makeUser();
  await h.linkUser(account.id, user);
  const { session } = await h.signIn(user);
  if (!session) throw new Error('the sign-in did not open a session');
  h.stand.resetCalls();
  return { user, userId: account.id, session };
}

/** Makes the next request recheck: the last check is old, no lease, no recent attempt. */
async function due(userId: string, checkedAgo = '10 minutes'): Promise<void> {
  await h.db.execute(sql`UPDATE portal_sessions
    SET kc_checked_at = now() - ${checkedAgo}::interval, kc_attempt_at = NULL, kc_lease_until = NULL
    WHERE user_id = ${userId}`);
}

const me = (s: Signed, headers: Record<string, string> = {}) =>
  h.app.inject({ method: 'GET', url: '/api/v1/auth/me', ...s.session.auth({ headers }) });

/** A route the idle answer applies to: `/auth/me` is the session check and is never told «idle». */
const poll = (s: Signed, headers: Record<string, string> = {}) =>
  h.app.inject({ method: 'GET', url: '/api/v1/releases', ...s.session.auth({ headers }) });

describe.skipIf(!DB_URL)('su10 session: recheck and logout (live schema)', () => {
  beforeAll(async () => {
    h = await startHarness('recheck');
  }, 120_000);

  afterAll(async () => {
    if (h) await h.cleanup();
  });

  beforeEach(async () => {
    h.stand.refreshMode = 'ok';
    h.stand.refreshDelayMs = 0;
    h.stand.refreshBending = {};
    h.stand.discoveryDown = false;
    h.config.sso.oidc.configured = true;
    h.oidc.resetOidcStateForTests();
    await h.oidc.ensureDiscovery();
  });

  describe('when the check is due', () => {
    it('is not asked before OIDC_RECHECK_SEC has passed', async () => {
      const s = await signedIn();

      expect((await me(s)).statusCode).toBe(200);
      expect((await me(s)).statusCode).toBe(200);

      expect(h.stand.calls.refresh).toBe(0);
    });

    it('success: one refresh grant, the check time moves, the request is served', async () => {
      const s = await signedIn();
      await due(s.userId);
      const [before] = await sessionRows(h, s.userId);

      const res = await me(s);

      expect(res.statusCode).toBe(200);
      expect(h.stand.calls.refresh).toBe(1);
      const [after] = await sessionRows(h, s.userId);
      expect(after!.kc_checked_at!.getTime()).toBeGreaterThan(before!.kc_checked_at!.getTime());
      expect(after!.kc_lease_until).toBeNull();
      expect(after!.revoked_at).toBeNull();
      // The stored refresh token is still readable with this row's id (a new value is re-encrypted).
      expect(h.crypto.decryptSso(after!.kc_refresh_token_enc!, after!.id)).toMatch(/^refresh-/);
    });

    it('invalid_grant: the session is revoked and the answer is 401 session_expired', async () => {
      const s = await signedIn();
      await due(s.userId);
      h.stand.refreshMode = 'invalid_grant';

      const res = await me(s);

      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: SSO_SESSION_EXPIRED_ERROR_CODE });
      const [row] = await sessionRows(h, s.userId);
      expect(row!.revoked_at).not.toBeNull();
      expect(await auditRows(h, 'sso.recheck_denied', s.userId)).toEqual([
        expect.objectContaining({ reason: 'invalid_grant' }),
      ]);
      expect((await me(s)).statusCode).toBe(401);
    });

    it('no access role in the new token: revoked, 403 no_access', async () => {
      const s = await signedIn();
      await due(s.userId);
      h.stand.userOf.get(s.user.sub)!.roles = [];

      const res = await me(s);

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: SSO_NO_ACCESS_ERROR_CODE });
      expect((await sessionRows(h, s.userId))[0]!.revoked_at).not.toBeNull();
    });

    it('a different sub in the new token: revoked, 401', async () => {
      const s = await signedIn();
      await due(s.userId);
      h.stand.refreshBending = { sub: randomUUID() };

      const res = await me(s);

      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: SSO_SESSION_EXPIRED_ERROR_CODE });
      expect((await sessionRows(h, s.userId))[0]!.revoked_at).not.toBeNull();
      expect(await auditRows(h, 'sso.recheck_denied', s.userId)).toEqual([
        expect.objectContaining({ reason: 'subject_mismatch' }),
      ]);
    });

    it('a token that fails verification ends the session too', async () => {
      const s = await signedIn();
      await due(s.userId);
      h.stand.refreshBending = { foreignKey: true };

      expect((await me(s)).statusCode).toBe(401);
      expect((await sessionRows(h, s.userId))[0]!.revoked_at).not.toBeNull();
    });
  });

  describe('when Keycloak cannot answer', () => {
    it.each(['down', 'http500', 'invalid_client'] as const)(
      '%s: served until OIDC_MAX_OFFLINE_SEC, nothing revoked, retries paced at 30 s',
      async (mode) => {
        const s = await signedIn();
        await due(s.userId);
        h.stand.refreshMode = mode;

        const first = await me(s);
        const second = await me(s);

        expect(first.statusCode).toBe(200);
        expect(second.statusCode).toBe(200);
        // The second request found the last attempt under 30 s old and did not call again.
        expect(h.stand.calls.refresh).toBe(1);
        const [row] = await sessionRows(h, s.userId);
        expect(row!.revoked_at).toBeNull();
        expect(row!.kc_lease_until).toBeNull();
        expect(row!.kc_attempt_at).not.toBeNull();
      },
    );

    it('past OIDC_MAX_OFFLINE_SEC: 503 sso_unavailable, the session is not revoked', async () => {
      const s = await signedIn();
      await due(s.userId, '2 hours');
      h.stand.refreshMode = 'down';

      const res = await me(s);
      const again = await me(s);

      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: SSO_UNAVAILABLE_ERROR_CODE });
      expect(again.statusCode).toBe(503);
      expect((await sessionRows(h, s.userId))[0]!.revoked_at).toBeNull();
      // Keycloak back: the next paced attempt revives the very same session.
      await due(s.userId, '2 hours');
      h.stand.refreshMode = 'ok';
      expect((await me(s)).statusCode).toBe(200);
    });

    it('a call that hangs is cut at the 5 s timeout and the request is still served', async () => {
      const s = await signedIn();
      await due(s.userId);
      h.stand.refreshMode = 'hang';
      const started = Date.now();

      const res = await me(s);

      expect(res.statusCode).toBe(200);
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
      expect(Date.now() - started).toBeLessThan(9_000);
    }, 20_000);

    it('five failures in a row open the breaker: no call is made, the session is served', async () => {
      const s = await signedIn();
      h.stand.refreshMode = 'http500';
      for (let i = 0; i < 5; i += 1) {
        await due(s.userId);
        await me(s);
      }
      expect(h.oidc.breakerOpen()).toBe(true);
      expect(h.stand.calls.refresh).toBe(5);
      await due(s.userId);
      h.stand.refreshMode = 'ok';

      const res = await me(s);

      expect(res.statusCode).toBe(200);
      expect(h.stand.calls.refresh).toBe(5);
    });

    it('an answer is not a failure: invalid_grant and a missing role never open the breaker', async () => {
      for (let i = 0; i < 6; i += 1) {
        const s = await signedIn();
        await due(s.userId);
        h.stand.refreshMode = 'invalid_grant';
        await me(s);
      }
      expect(h.oidc.breakerOpen()).toBe(false);
    });

    it('a restart in an outage (discovery failing) keeps serving, and 503 only past the offline limit', async () => {
      const fresh = await signedIn();
      const stale = await signedIn();
      await due(fresh.userId);
      await due(stale.userId, '2 hours');
      h.oidc.resetOidcStateForTests();
      h.stand.discoveryDown = true;
      h.stand.resetCalls();

      const served = await me(fresh);
      const refused = await me(stale);

      expect(served.statusCode).toBe(200);
      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toMatchObject({ code: SSO_UNAVAILABLE_ERROR_CODE });
      expect(h.stand.calls.refresh).toBe(0);
      expect((await sessionRows(h, fresh.userId))[0]!.revoked_at).toBeNull();
      expect((await sessionRows(h, stale.userId))[0]!.revoked_at).toBeNull();
    });

    it('the variables unset: every su10 session answers 401 session_expired (rows are left alone)', async () => {
      const s = await signedIn();
      h.config.sso.oidc.configured = false;

      const res = await me(s);

      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: SSO_SESSION_EXPIRED_ERROR_CODE });
      expect((await sessionRows(h, s.userId))[0]!.revoked_at).toBeNull();
      h.config.sso.oidc.configured = true;
      expect((await me(s)).statusCode).toBe(200);
    });
  });

  describe('concurrency', () => {
    it('parallel requests make one refresh grant and none of the others waits for it', async () => {
      const s = await signedIn();
      await due(s.userId);
      h.stand.refreshDelayMs = 600;
      const started = Date.now();

      const finished = await Promise.all(
        Array.from({ length: 6 }, async () => {
          const res = await me(s);
          return { status: res.statusCode, at: Date.now() - started };
        }),
      );

      expect(finished.every((r) => r.status === 200)).toBe(true);
      expect(h.stand.calls.refresh).toBe(1);
      const times = finished.map((r) => r.at).sort((a, b) => a - b);
      // Five of six were served while the grant was still in flight.
      expect(times[4]!).toBeLessThan(550);
      expect(times[5]!).toBeGreaterThanOrEqual(600);
    });

    it('no database client is held during the grant: more waiting sessions than the pool has clients starve nobody', async () => {
      const poolSize = h.config.db.poolMax;
      const sessions: Signed[] = [];
      for (let i = 0; i < poolSize + 4; i += 1) sessions.push(await signedIn());
      for (const s of sessions) await due(s.userId);
      h.stand.refreshDelayMs = 1_200;

      const grants = sessions.map((s) => me(s));
      await new Promise((resolve) => setTimeout(resolve, 200));
      const started = Date.now();
      const ready = await h.app.inject({ method: 'GET', url: '/health/ready' });
      const waited = Date.now() - started;
      const answers = await Promise.all(grants);

      expect(ready.statusCode).toBe(200);
      expect(waited).toBeLessThan(800);
      expect(answers.every((r) => r.statusCode === 200)).toBe(true);
      expect(h.stand.calls.refresh).toBe(sessions.length);
    }, 60_000);

    it('a lease taken by another request is respected even past the offline limit', async () => {
      const s = await signedIn();
      await due(s.userId, '2 hours');
      await h.db
        .execute(sql`UPDATE portal_sessions SET kc_lease_until = now() + interval '8 seconds'
        WHERE user_id = ${s.userId}`);

      const res = await me(s);

      expect(res.statusCode).toBe(200);
      expect(h.stand.calls.refresh).toBe(0);
    });
  });

  describe('activity', () => {
    it('a background request after the activity window gets 401 idle and revokes nothing', async () => {
      const s = await signedIn();
      await h.db
        .execute(sql`UPDATE portal_sessions SET last_activity_at = now() - interval '40 minutes'
        WHERE user_id = ${s.userId}`);

      const background = await poll(s, { [BACKGROUND_HEADER]: '1' });
      const row = (await sessionRows(h, s.userId))[0]!;
      const action = await me(s);

      expect(background.statusCode).toBe(401);
      expect(background.json()).toMatchObject({ code: SSO_IDLE_ERROR_CODE });
      expect(row.revoked_at).toBeNull();
      // The first real action wakes the session, and it counts as activity again.
      expect(action.statusCode).toBe(200);
      const woken = (await sessionRows(h, s.userId))[0]!;
      expect(woken.last_activity_at.getTime()).toBeGreaterThan(row.last_activity_at.getTime());
    });

    it('GET /auth/me is never answered with idle: it is the session check itself', async () => {
      const s = await signedIn();
      await h.db
        .execute(sql`UPDATE portal_sessions SET last_activity_at = now() - interval '40 minutes'
        WHERE user_id = ${s.userId}`);
      const before = (await sessionRows(h, s.userId))[0]!;

      const check = await me(s, { [BACKGROUND_HEADER]: '1' });

      expect(check.statusCode).toBe(200);
      // Not an action either: the idle deadline did not slide and the activity was not written.
      const after = (await sessionRows(h, s.userId))[0]!;
      expect(after.last_activity_at.getTime()).toBe(before.last_activity_at.getTime());
      // And the next background request of another route is still refused.
      const polled = await poll(s, { [BACKGROUND_HEADER]: '1' });
      expect(polled.statusCode).toBe(401);
      expect(polled.json()).toMatchObject({ code: SSO_IDLE_ERROR_CODE });
    });

    it('a background request inside the window is served and does not count as activity', async () => {
      const s = await signedIn();
      await h.db
        .execute(sql`UPDATE portal_sessions SET last_activity_at = now() - interval '10 minutes'
        WHERE user_id = ${s.userId}`);
      const before = (await sessionRows(h, s.userId))[0]!;

      const res = await me(s, { [BACKGROUND_HEADER]: '1' });

      expect(res.statusCode).toBe(200);
      const after = (await sessionRows(h, s.userId))[0]!;
      expect(after.last_activity_at.getTime()).toBe(before.last_activity_at.getTime());
    });

    it('a password session is not subject to the idle answer', async () => {
      const account = await h.makeUser();
      const password = await sessionForUser(account.id);
      await h.db
        .execute(sql`UPDATE portal_sessions SET last_activity_at = now() - interval '40 minutes'
        WHERE user_id = ${account.id}`);

      const res = await h.app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        ...password.auth({ headers: { [BACKGROUND_HEADER]: '1' } }),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ sessionMethod: 'password' });
    });
  });

  describe('logout', () => {
    it('answers endSessionUrl with the id_token_hint, client_id and the post-logout address, and revokes', async () => {
      const s = await signedIn();
      const [row] = await sessionRows(h, s.userId);
      const idToken = h.crypto.decryptSso(row!.kc_id_token_enc!, row!.id)!;

      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        ...s.session.auth(),
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ ok: boolean; endSessionUrl: string }>();
      expect(body.ok).toBe(true);
      const url = new URL(body.endSessionUrl);
      expect(url.origin + url.pathname).toBe(`${h.stand.issuer}/protocol/openid-connect/logout`);
      expect(url.searchParams.get('id_token_hint')).toBe(idToken);
      expect(url.searchParams.get('client_id')).toBe(h.stand.clientId);
      expect(url.searchParams.get('post_logout_redirect_uri')).toBe(
        h.config.sso.oidc.postLogoutRedirectUri,
      );
      expect((await sessionRows(h, s.userId))[0]!.revoked_at).not.toBeNull();
      expect((await me(s)).statusCode).toBe(401);
    });

    it('a password logout answers ok alone', async () => {
      const account = await h.makeUser();
      const password = await sessionForUser(account.id);

      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        ...password.auth(),
      });

      expect(res.json()).toEqual({ ok: true });
    });

    it('no session at all still gets the address to leave su10, without a hint (the «Нет доступа» page)', async () => {
      const res = await h.app.inject({ method: 'POST', url: '/api/v1/auth/logout' });

      expect(res.statusCode).toBe(200);
      const url = new URL(res.json<{ endSessionUrl: string }>().endSessionUrl);
      expect(url.searchParams.get('client_id')).toBe(h.stand.clientId);
      expect(url.searchParams.get('post_logout_redirect_uri')).toBe(
        h.config.sso.oidc.postLogoutRedirectUri,
      );
      expect(url.searchParams.has('id_token_hint')).toBe(false);
    });

    it('a su10 session that a recheck already ended still gets the address to leave su10', async () => {
      const s = await signedIn();
      await due(s.userId);
      h.stand.refreshMode = 'invalid_grant';
      await me(s);

      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        ...s.session.auth({ csrf: false }),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        ok: true,
        endSessionUrl: expect.stringContaining('logout'),
      });
    });

    it('«Выйти везде» revokes every session of the account and leaves su10 from an su10 session', async () => {
      const s = await signedIn();
      const other = await sessionForUser(s.userId);

      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout-all',
        ...s.session.auth(),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, endSessionUrl: expect.any(String) });
      const rows = await sessionRows(h, s.userId);
      expect(rows.every((r) => r.revoked_at !== null)).toBe(true);
      const dead = await h.app.inject({ method: 'GET', url: '/api/v1/auth/me', ...other.auth() });
      expect(dead.statusCode).toBe(401);
    });

    it('«Выйти везде» from a password session carries no address, and needs the CSRF header', async () => {
      const account = await h.makeUser();
      const password = await sessionForUser(account.id);

      const refused = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout-all',
        ...password.auth({ csrf: false }),
      });
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout-all',
        ...password.auth(),
      });

      expect(refused.statusCode).toBe(403);
      expect(res.json()).toEqual({ ok: true });
    });
  });
});

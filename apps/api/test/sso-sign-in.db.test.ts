import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  auditRows,
  realmUser,
  sessionRows,
  startHarness,
  type Harness,
} from './sso-signin-harness';

/**
 * The su10 sign-in itself (ADR 0266, stage 3): `GET /api/auth/oidc/login` and `/callback` on a live
 * schema, against a stand-in realm with a local RS256 key set. The rows of the standard's table
 * «Вход» and «Токен», plus the hybrid cases of this portal (two tabs, a password session replaced,
 * the e-mail auto-link rule, the refusals that must not bounce back to su10).
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@127.0.0.1:55813/postgres \
 *     pnpm check:db sso-sign-in.db
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;

let h: Harness;

async function linkOf(userId: string) {
  const res = await h.db.execute<{
    subject: string;
    source: string;
    access_revoked_at: Date | null;
    last_login_at: Date | null;
    kc_email: string | null;
  }>(sql`SELECT * FROM identity_links WHERE user_id = ${userId}`);
  return res.rows[0];
}

async function requestOf(subject: string) {
  const res = await h.db.execute<{
    id: string;
    status: string;
    origin: string;
    decided_by: string | null;
    first_seen_at: Date | null;
    last_seen_at: Date | null;
    email: string;
  }>(
    sql`SELECT * FROM identity_requests WHERE issuer = ${h.config.sso.oidc.issuer} AND subject = ${subject}`,
  );
  return res.rows[0];
}

describe.skipIf(!DB_URL)('su10 sign-in: login and callback (live schema)', () => {
  beforeAll(async () => {
    h = await startHarness('signin');
  }, 120_000);

  afterAll(async () => {
    if (h) await h.cleanup();
  });

  beforeEach(() => {
    h.stand.refreshMode = 'ok';
    h.stand.resetCalls();
    h.config.maintenance.enabled = false;
  });

  describe('GET /login', () => {
    it('redirects to the authorization endpoint with PKCE S256, state, nonce and the encrypted state cookie', async () => {
      const started = await h.start({ returnUrl: '/requests/1' });

      expect(started.location.origin + started.location.pathname).toBe(
        `${h.stand.issuer}/protocol/openid-connect/auth`,
      );
      const q = started.location.searchParams;
      expect(q.get('response_type')).toBe('code');
      expect(q.get('client_id')).toBe(h.stand.clientId);
      expect(q.get('redirect_uri')).toBe(h.stand.redirectUri);
      expect(q.get('scope')).toBe('openid email profile');
      expect(q.get('code_challenge_method')).toBe('S256');
      expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(q.get('state')!.length).toBeGreaterThanOrEqual(24);
      expect(q.get('nonce')!.length).toBeGreaterThanOrEqual(24);

      const res = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
      const cookie = res.cookies.find((c) => c.name.startsWith('technic_oidc_'))!;
      expect(cookie.name).toMatch(/^technic_oidc_[0-9a-f]{16}$/);
      expect(cookie.httpOnly).toBe(true);
      expect(cookie.sameSite).toBe('Lax');
      expect(cookie.path).toBe('/');
      expect(cookie.maxAge).toBe(600);
      // The value is ciphertext: neither the verifier, the nonce nor the return URL is readable.
      expect(cookie.value.startsWith('v1.')).toBe(true);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('keeps at most five state cookies and drops the oldest', async () => {
      let cookies: Record<string, string> = {};
      const names: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        const started = await h.start({ cookies });
        const added = Object.keys(started.cookies).filter((n) => !names.includes(n));
        names.push(...added);
        // What the browser holds after this response: the response drops cookies it cleared.
        cookies = started.cookies;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // The harness merges, so check the server's clearing directly: a login with five live cookies
      // clears exactly the oldest.
      const res = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login', cookies });
      const cleared = res.cookies.filter(
        (c) => c.name.startsWith('technic_oidc_') && c.value === '',
      );
      expect(Object.keys(cookies).length).toBeGreaterThanOrEqual(5);
      expect(cleared.length).toBeGreaterThanOrEqual(Object.keys(cookies).length - 4);
      expect(
        res.cookies.filter((c) => c.value !== '' && c.name.startsWith('technic_oidc_')),
      ).toHaveLength(1);
    });

    it.each([
      ['https://evil.example/x'],
      ['//evil.example/x'],
      ['/\\evil.example/x'],
      ['relative/without/slash'],
      ['/ok\r\nSet-Cookie: x=1'],
      [`/${'a'.repeat(2000)}`],
    ])('a returnUrl that is not a path of this portal becomes /: %s', async (returnUrl) => {
      const user = realmUser();
      const account = await h.makeUser({ email: user.email });
      await h.linkUser(account.id, user);

      const result = await h.signIn(user, { returnUrl });

      expect(result.location).toBe(`${h.config.publicOrigin}/`);
    });

    it('keeps a relative returnUrl through the round trip', async () => {
      const user = realmUser();
      const account = await h.makeUser({ email: user.email });
      await h.linkUser(account.id, user);

      const result = await h.signIn(user, { returnUrl: '/service-requests?tab=open' });

      expect(result.location).toBe(`${h.config.publicOrigin}/service-requests?tab=open`);
    });
  });

  describe('GET /callback: a sign-in that works', () => {
    it('opens an su10 session for a linked account, keeps the tokens encrypted and skips the forced password change', async () => {
      const user = realmUser();
      const account = await h.makeUser({
        email: `other-${randomUUID()}@example.invalid`,
        mustChange: true,
      });
      await h.linkUser(account.id, user);

      const { response, session, location } = await h.signIn(user, { returnUrl: '/garage' });

      expect(response.statusCode).toBe(302);
      expect(location).toBe(`${h.config.publicOrigin}/garage`);
      expect(session).not.toBeNull();
      const me = await h.app.inject({ method: 'GET', url: '/api/v1/auth/me', ...session!.auth() });
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({
        id: account.id,
        sessionMethod: 'sso',
        mustChangePassword: false,
      });

      const [row] = await sessionRows(h, account.id);
      expect(row).toMatchObject({ method: 'sso', kc_subject: user.sub });
      expect(row!.kc_sid).toBe(`sid-${user.sub.slice(0, 8)}`);
      expect(row!.kc_checked_at).not.toBeNull();
      const absolute = row!.absolute_expires_at!.getTime() - row!.created_at.getTime();
      expect(Math.abs(absolute - 30 * 86_400_000)).toBeLessThan(5_000);
      const idle = row!.idle_expires_at!.getTime() - row!.created_at.getTime();
      expect(Math.abs(idle - 48 * 3_600_000)).toBeLessThan(5_000);

      // Encrypted with the session id as AAD: opens for this row only.
      const refresh = h.crypto.decryptSso(row!.kc_refresh_token_enc!, row!.id);
      expect(refresh).toMatch(/^refresh-/);
      expect(row!.kc_refresh_token_enc).not.toContain(refresh!);
      expect(h.crypto.decryptSso(row!.kc_refresh_token_enc!, randomUUID())).toBeNull();
      expect(h.crypto.decryptSso(row!.kc_id_token_enc!, row!.id)).toMatch(/^eyJ/);

      const link = await linkOf(account.id);
      expect(link!.last_login_at).not.toBeNull();
      expect(await auditRows(h, 'sso.login', account.id)).toHaveLength(1);
    });

    it('links by e-mail when the su10 address is verified and the account is the only active one', async () => {
      const user = realmUser();
      const account = await h.makeUser({ email: user.email });

      const { location, session } = await h.signIn(user);

      expect(location).toBe(`${h.config.publicOrigin}/`);
      expect(session).not.toBeNull();
      expect(await linkOf(account.id)).toMatchObject({ subject: user.sub, source: 'email' });
      expect(await requestOf(user.sub)).toMatchObject({
        status: 'linked',
        decided_by: 'auto:email',
      });
      expect(await auditRows(h, 'sso.link', account.id)).toEqual([
        expect.objectContaining({ source: 'email', via: 'login' }),
      ]);
    });

    it('does not link by e-mail when su10 does not vouch for the address: a request instead', async () => {
      const user = realmUser({ emailVerified: false });
      const account = await h.makeUser({ email: user.email });

      const { location, session } = await h.signIn(user);

      expect(location).toBe('/access-requested');
      expect(session).toBeNull();
      expect(await linkOf(account.id)).toBeUndefined();
      expect(await requestOf(user.sub)).toMatchObject({ status: 'pending', origin: 'login' });
    });

    it('never links by e-mail an account that holds users.manage, even with a verified address', async () => {
      // The role matrix says who holds `users.manage`; an administrator's account is a hint for the
      // administrator, never a target of the automatic link — whoever can create an su10 account with
      // that address would otherwise sign in as the portal's administrator without a password.
      const user = realmUser({ emailVerified: true });
      const admin = await h.makeUser({ email: user.email, role: 'admin' });

      const result = await h.signIn(user);

      expect(result.location).toBe('/access-requested');
      expect(result.session).toBeNull();
      expect(await linkOf(admin.id)).toBeUndefined();
      expect(await requestOf(user.sub)).toMatchObject({ status: 'pending', origin: 'login' });
      expect(await sessionRows(h, admin.id)).toHaveLength(0);
    });

    it('a person nobody knows becomes a pending request, once, with first and last seen set', async () => {
      const user = realmUser();

      const first = await h.signIn(user);
      const second = await h.signIn(user);

      expect(first.location).toBe('/access-requested');
      expect(second.location).toBe('/access-requested');
      const request = await requestOf(user.sub);
      expect(request).toMatchObject({ status: 'pending', origin: 'login', email: user.email });
      expect(request!.first_seen_at).not.toBeNull();
      expect(request!.last_seen_at).not.toBeNull();
      expect(await auditRows(h, 'sso.request.create', request!.id)).toHaveLength(1);
    });

    it('a rejected request goes to /no-access and is never reopened by signing in', async () => {
      const user = realmUser();
      await h.signIn(user);
      await h.db
        .execute(sql`UPDATE identity_requests SET status = 'rejected', decided_by = 'someone'
        WHERE issuer = ${h.config.sso.oidc.issuer} AND subject = ${user.sub}`);

      const result = await h.signIn(user);

      expect(result.location).toBe('/no-access');
      expect(result.session).toBeNull();
      expect((await requestOf(user.sub))!.status).toBe('rejected');
    });

    it('an access role missing from the token ends at /no-access: no session, no request', async () => {
      const user = realmUser({ roles: [] });

      const result = await h.signIn(user);

      expect(result.location).toBe('/no-access');
      expect(result.session).toBeNull();
      expect(await requestOf(user.sub)).toBeUndefined();
    });

    it('lifts the revocation mark of a returning person (D7) and audits it', async () => {
      const user = realmUser();
      const account = await h.makeUser();
      await h.linkUser(account.id, user, true);

      const { session } = await h.signIn(user);

      expect(session).not.toBeNull();
      expect((await linkOf(account.id))!.access_revoked_at).toBeNull();
      expect(await auditRows(h, 'sso.restore', account.id)).toEqual([
        expect.objectContaining({ via: 'login' }),
      ]);
    });

    it('an inactive account is refused at /no-access, an archived one counts as unlinked', async () => {
      const inactive = realmUser();
      const sleeping = await h.makeUser({ active: false });
      await h.linkUser(sleeping.id, inactive);
      const archived = realmUser();
      const gone = await h.makeUser();
      await h.linkUser(gone.id, archived);
      await h.db.execute(sql`UPDATE users SET deleted_at = now() WHERE id = ${gone.id}`);

      expect((await h.signIn(inactive)).location).toBe('/no-access');
      // Unlinked, no e-mail match among live accounts (the archived row is skipped): a request.
      expect((await h.signIn(archived)).location).toBe('/access-requested');
    });

    it('a dismissed driver is refused with driver_closed and not sent back to su10', async () => {
      const user = realmUser();
      const person = await h.db.execute<{ id: string }>(
        sql`INSERT INTO persons (last_name, first_name) VALUES ('Водителев', 'Закрытый') RETURNING id`,
      );
      const personId = person.rows[0]!.id;
      const driver = await h.makeUser({ role: 'driver', personId });
      await h.linkUser(driver.id, user);
      await h.db.execute(sql`UPDATE persons SET deleted_at = now() WHERE id = ${personId}`);

      const result = await h.signIn(user);

      expect(result.location).toBe('/login?sso_error=driver_closed');
      expect(result.session).toBeNull();
      await h.db.execute(sql`DELETE FROM users WHERE id = ${driver.id}`);
      await h.db.execute(sql`DELETE FROM persons WHERE id = ${personId}`);
    });
  });

  describe('GET /callback: state, errors and sessions', () => {
    it('two tabs: each tab returns with its own state and both sign-ins complete', async () => {
      const user = realmUser();
      const account = await h.makeUser();
      await h.linkUser(account.id, user);
      const tabA = await h.start({ returnUrl: '/a' });
      const tabB = await h.start({ returnUrl: '/b' });
      expect(tabA.state).not.toBe(tabB.state);
      const cookies = { ...tabA.cookies, ...tabB.cookies };
      const query = (started: typeof tabA) =>
        new URLSearchParams({
          code: h.stand.authorize(started.authorizationUrl, user),
          state: started.state,
          iss: h.stand.issuer,
        });

      const b = await h.app.inject({
        method: 'GET',
        url: `/api/auth/oidc/callback?${query(tabB)}`,
        cookies,
      });
      const a = await h.app.inject({
        method: 'GET',
        url: `/api/auth/oidc/callback?${query(tabA)}`,
        cookies,
      });

      expect(b.headers.location).toBe(`${h.config.publicOrigin}/b`);
      expect(a.headers.location).toBe(`${h.config.publicOrigin}/a`);
    });

    it('a state cookie is single-use: replaying the callback is a state error', async () => {
      const user = realmUser();
      const account = await h.makeUser();
      await h.linkUser(account.id, user);
      const started = await h.start();
      const url = `/api/auth/oidc/callback?${new URLSearchParams({
        code: h.stand.authorize(started.authorizationUrl, user),
        state: started.state,
        iss: h.stand.issuer,
      })}`;

      const first = await h.app.inject({ method: 'GET', url, cookies: started.cookies });
      const cleared = first.cookies.find((c) => c.name.startsWith('technic_oidc_'));
      expect(cleared?.value).toBe('');
      const replay = await h.app.inject({ method: 'GET', url });

      expect(first.headers.location).toBe(`${h.config.publicOrigin}/`);
      expect(replay.headers.location).toBe('/login?sso_error=state');
    });

    it('without a state cookie: the form with sso_error=state, or the start page for a live session', async () => {
      const user = realmUser();
      const account = await h.makeUser();
      await h.linkUser(account.id, user);

      const anonymous = await h.app.inject({
        method: 'GET',
        url: `/api/auth/oidc/callback?code=x&state=${'a'.repeat(32)}`,
      });
      const { session } = await h.signIn(user);
      const live = await h.app.inject({
        method: 'GET',
        url: `/api/auth/oidc/callback?code=x&state=${'b'.repeat(32)}`,
        cookies: session!.auth().cookies,
      });

      expect(anonymous.headers.location).toBe('/login?sso_error=state');
      expect(live.headers.location).toBe(`${h.config.publicOrigin}/`);
    });

    it('Keycloak error maps to access_denied or failed and nothing of the query is echoed', async () => {
      const denied = await h.signIn(realmUser(), {
        query: { error: 'access_denied', code: null, error_description: 'secret-detail-123' },
      });
      const broken = await h.signIn(realmUser(), {
        query: { error: 'server_error', code: null, error_description: 'secret-detail-123' },
      });

      expect(denied.location).toBe('/login?sso_error=access_denied');
      expect(broken.location).toBe('/login?sso_error=failed');
      expect(broken.location).not.toContain('server_error');
      expect(h.stand.calls.code).toBe(0);
    });

    it('the iss response parameter is checked (RFC 9207): a foreign one and a missing one are refused', async () => {
      const foreign = await h.signIn(realmUser(), {
        query: { iss: 'https://evil.example/realms/x' },
      });
      const missing = await h.signIn(realmUser(), { query: { iss: null } });
      // One trailing slash is tolerated, the same way the issuer is normalised everywhere.
      const user = realmUser();
      const account = await h.makeUser();
      await h.linkUser(account.id, user);
      const slashed = await h.signIn(user, { query: { iss: `${h.stand.issuer}/` } });

      expect(foreign.location).toBe('/login?sso_error=failed');
      expect(missing.location).toBe('/login?sso_error=failed');
      expect(slashed.location).toBe(`${h.config.publicOrigin}/`);
    });

    it('a new session revokes the one this browser held (fixation), and the old cookie stops working', async () => {
      const user = realmUser();
      const account = await h.makeUser();
      await h.linkUser(account.id, user);
      const first = await h.signIn(user);

      const second = await h.signIn(user, { cookies: first.session!.auth().cookies });

      const rows = await sessionRows(h, account.id);
      expect(rows).toHaveLength(2);
      expect(rows[0]!.revoked_at).not.toBeNull();
      expect(rows[1]!.revoked_at).toBeNull();
      const old = await h.app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        ...first.session!.auth(),
      });
      const fresh = await h.app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        ...second.session!.auth(),
      });
      expect(old.statusCode).toBe(401);
      expect(fresh.statusCode).toBe(200);
    });

    it('a password session of the browser is replaced too', async () => {
      const user = realmUser();
      const account = await h.makeUser();
      await h.linkUser(account.id, user);
      const { sessionForUser } = await import('./cookie-session');
      const password = await sessionForUser(account.id);

      await h.signIn(user, { cookies: password.auth().cookies });

      const rows = await sessionRows(h, account.id);
      expect(rows.find((r) => r.method === 'password')!.revoked_at).not.toBeNull();
    });
  });

  describe('GET /callback: the tokens are verified', () => {
    const bad: Array<[string, { access?: object; id?: object }]> = [
      ['an access token whose aud lacks the client', { access: { aud: 'account' } }],
      ['an access token with a foreign azp', { access: { azp: 'another-client' } }],
      [
        'an access token from a forged issuer',
        { access: { iss: 'https://evil.example/realms/x' } },
      ],
      ['an expired access token', { access: { expiresIn: -600 } }],
      ['an access token signed by a foreign key', { access: { foreignKey: true } }],
      ['an access token whose sub is not a UUID', { access: { sub: 'not-a-uuid' } }],
      ['an id_token with another nonce', { id: { nonce: 'someone-elses-nonce' } }],
      ['an id_token whose aud lacks the client', { id: { aud: 'another-client' } }],
      ['an id_token from a forged issuer', { id: { iss: 'https://evil.example/realms/x' } }],
      ['an expired id_token', { id: { expiresIn: -600 } }],
      ['an id_token signed by a foreign key', { id: { foreignKey: true } }],
    ];

    it.each(bad)(
      '%s is refused: no session, and the person is sent to the form',
      async (_name, bending) => {
        const user = realmUser();
        const account = await h.makeUser();
        await h.linkUser(account.id, user);
        h.stand.nextCode = {
          access: (bending.access ?? {}) as never,
          id: (bending.id ?? {}) as never,
          omitRefreshToken: false,
        };
        // `nextCode` is consumed by `authorize`, which `signIn` calls after `start`.
        const result = await h.signIn(user);

        expect(result.location).toBe('/login?sso_error=failed');
        expect(result.session).toBeNull();
        expect(await sessionRows(h, account.id)).toHaveLength(0);
      },
    );

    it('an access token and an id_token for different people are refused', async () => {
      const user = realmUser();
      const account = await h.makeUser();
      await h.linkUser(account.id, user);
      h.stand.nextCode = { access: {}, id: { sub: randomUUID() }, omitRefreshToken: false };

      const result = await h.signIn(user);

      expect(result.location).toBe('/login?sso_error=failed');
    });

    it('a code exchange without a refresh token is refused', async () => {
      const user = realmUser();
      h.stand.nextCode = { access: {}, id: {}, omitRefreshToken: true };

      expect((await h.signIn(user)).location).toBe('/login?sso_error=failed');
    });

    it('an unknown kid refetches the key set (rotation), but not more often than every 10 s', async () => {
      const user = realmUser();
      const account = await h.makeUser();
      await h.linkUser(account.id, user);
      h.oidc.resetOidcStateForTests();
      await h.oidc.ensureDiscovery();
      await h.signIn(user); // loads the key set once
      await h.stand.rotateKeys(true);
      h.stand.resetCalls();

      // Within the pacing window the new key is unknown and nothing is refetched: a stream of forged
      // kids must not become a stream of requests to Keycloak.
      const early = await h.signIn(user);
      expect(early.location).toBe('/login?sso_error=failed');
      expect(h.stand.calls.jwks).toBe(0);

      // Past it, the unknown kid refetches once and the sign-in verifies.
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 11_000);
      try {
        const late = await h.signIn(user);
        expect(late.location).toBe(`${h.config.publicOrigin}/`);
        expect(h.stand.calls.jwks).toBe(1);
      } finally {
        clock.mockRestore();
      }
    });
  });

  describe('availability', () => {
    it('maintenance mode answers before the database or Keycloak is touched', async () => {
      h.config.maintenance.enabled = true;
      h.oidc.resetOidcStateForTests();
      h.stand.resetCalls();

      const login = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
      const callback = await h.app.inject({
        method: 'GET',
        url: `/api/auth/oidc/callback?code=x&state=${'c'.repeat(32)}`,
      });

      expect(login.headers.location).toBe('/login?sso_error=maintenance');
      expect(callback.headers.location).toBe('/login?sso_error=maintenance');
      expect(h.stand.calls.discovery).toBe(0);
      await h.oidc.ensureDiscovery();
    });

    it('with discovery unreachable the entry answers unavailable, and recovers when Keycloak does', async () => {
      h.oidc.resetOidcStateForTests();
      h.stand.discoveryDown = true;
      const down = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
      const settings = await h.app.inject({ method: 'GET', url: '/api/v1/auth/sso' });

      h.stand.discoveryDown = false;
      h.oidc.resetOidcStateForTests();
      const up = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
      const settingsUp = await h.app.inject({ method: 'GET', url: '/api/v1/auth/sso' });

      expect(down.headers.location).toBe('/login?sso_error=unavailable');
      expect(settings.json()).toMatchObject({ enabled: false });
      expect(up.statusCode).toBe(302);
      expect(String(up.headers.location)).toContain('/protocol/openid-connect/auth');
      expect(settingsUp.json()).toEqual({
        enabled: true,
        loginPath: '/api/auth/oidc/login',
        entryOrigins: ['https://sso.example.invalid'],
        accountUrl: `${h.stand.issuer}/account`,
      });
    });

    it('readiness reports su10 as information only: the status stays 200 whatever Keycloak does', async () => {
      const ok = await h.app.inject({ method: 'GET', url: '/health/ready' });
      h.oidc.resetOidcStateForTests();
      h.stand.discoveryDown = true;
      const down = await h.app.inject({ method: 'GET', url: '/health/ready' });
      h.stand.discoveryDown = false;

      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ status: 'ready', sso: 'ok' });
      expect(down.statusCode).toBe(200);
      expect(down.json()).toEqual({ status: 'ready', sso: 'unavailable' });
      h.oidc.resetOidcStateForTests();
      await h.oidc.ensureDiscovery();
    });

    it('with the variables unset both routes answer unavailable, never 404', async () => {
      const configured = h.config.sso.oidc.configured;
      h.config.sso.oidc.configured = false;
      try {
        const login = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
        const callback = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/callback' });
        const settings = await h.app.inject({ method: 'GET', url: '/api/v1/auth/sso' });
        expect(login.headers.location).toBe('/login?sso_error=unavailable');
        expect(callback.headers.location).toBe('/login?sso_error=unavailable');
        expect(settings.json()).toMatchObject({
          enabled: false,
          entryOrigins: [],
          accountUrl: null,
        });
      } finally {
        h.config.sso.oidc.configured = configured;
      }
    });

    it('an open breaker sends the entry to unavailable without calling Keycloak', async () => {
      h.stand.refreshMode = 'http500';
      const user = realmUser();
      const account = await h.makeUser();
      await h.linkUser(account.id, user);
      const { session } = await h.signIn(user);
      // Five failures in a row open the breaker; each recheck needs a due session and a free lease.
      for (let i = 0; i < 5; i += 1) {
        await h.db
          .execute(sql`UPDATE portal_sessions SET kc_checked_at = now() - interval '10 minutes',
          kc_attempt_at = NULL, kc_lease_until = NULL WHERE user_id = ${account.id}`);
        await h.app.inject({ method: 'GET', url: '/api/v1/auth/me', ...session!.auth() });
      }
      expect(h.oidc.breakerOpen()).toBe(true);
      h.stand.resetCalls();

      const login = await h.app.inject({ method: 'GET', url: '/api/auth/oidc/login' });

      expect(login.headers.location).toBe('/login?sso_error=unavailable');
      h.oidc.resetOidcStateForTests();
      await h.oidc.ensureDiscovery();
    });
  });
});

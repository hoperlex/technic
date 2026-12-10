import { createHmac, generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_CHANGED_HEADER,
  CSRF_HEADER,
  EXPECTED_USER_HEADER,
  PORTAL_CSRF_COOKIE,
  PORTAL_SESSION_COOKIE,
  PORTAL_SESSION_ERROR_CODES,
  portalCookieName,
} from '@technic/contracts';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values of these modules are taken by `await import` after the environment is set,
// because the config validates it at import and fails without it.
import type { buildApp } from '../src/app';
import type { config as Config } from '../src/config';
import type { db as AppDb } from '../src/db/client';
import type * as SchemaNs from '../src/db/schema';
import type * as SessionsNs from '../src/auth/sessions';
import type * as StoreNs from '../src/auth/portal-sessions';
import {
  loginWithCookies,
  nextAddress,
  withCookieSession,
  withRefreshToken,
  type CookieSession,
} from './cookie-session';

/**
 * The portal cookie session on a live schema (ADR 0261, stage 1b): the guard's order of checks,
 * the sign-in and sign-out routes, the refusal of `Authorization: Bearer`, the retired
 * `/auth/refresh`, and the revocations that must reach the new table.
 *
 * **What is asserted and what is not.** The guard is exercised through real routes with real rows,
 * because its promises are about ORDER (a refused request writes nothing, a CSRF refusal comes
 * before the handler) and an order cannot be checked against a mock. The exchange of a refresh
 * cookie has its own file (`portal-session-exchange.db.test.ts`); the lock-order pairs are in
 * `portal-session-locking.db.test.ts`.
 *
 * Refresh rows are planted (`createRefreshSession`): since 1b nothing issues one, and a browser that
 * did not visit during 1a is the only holder of such a token.
 *
 * **How a refused request is told from an accepted one without side effects.** The probe is
 * `POST /auth/change-password` with a WRONG current password: a request that passes the guard
 * reaches the handler and answers 400 "wrong password", changing nothing; a request the guard
 * refuses answers 401 or 403. That separates "reached the handler" from "stopped earlier" with no
 * fixture to undo.
 *
 * Run (the migrations are applied by the test itself):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/technic_test \
 *     pnpm check:db portal-session.db
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;

/** The mark of this file's rows; cleanup goes by it, never "by the latest rows". */
const PREFIX = 'db-portal-session';
const RUN = `${Date.now().toString(36)}${randomUUID().slice(0, 4)}`.replace(/[^a-z0-9]/gu, '');

const PASSWORD = 'db-session-secret-123';
const NEW_PASSWORD = 'db-session-secret-456';
const CSRF_SECRET = 'test-csrf-secret-0123456789abcdef';

interface Ctx {
  store: typeof StoreNs;
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  schema: typeof SchemaNs;
  sessions: typeof SessionsNs;
  config: typeof Config;
  sha256hex: (value: string) => string;
  closeDb: () => Promise<void>;
}

let ctx: Ctx;
let seq = 0;
/** The config as the file found it, restored after every test that bends it. */
const original = { isProd: false, publicOrigin: '' };

function prepareEnv(databaseUrl: string): void {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  process.env.DATABASE_URL = databaseUrl;
  process.env.PUBLIC_ORIGIN = 'https://portal.test';
  process.env.COOKIE_SECRET ??= 'test-cookie-secret-0123456789abcdef';
  process.env.CSRF_SECRET = CSRF_SECRET;
  process.env.JWT_PRIVATE_KEY_PEM = String(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  process.env.JWT_PUBLIC_KEY_PEM = String(publicKey.export({ type: 'spki', format: 'pem' }));
  process.env.S3_ENDPOINT ??= 'http://localhost:9000';
  process.env.S3_BUCKET ??= 'test';
  process.env.S3_ACCESS_KEY_ID ??= 'test';
  process.env.S3_SECRET_ACCESS_KEY ??= 'test-secret';
  process.env.LOG_LEVEL ??= 'error';
  process.env.MAIL_ENABLED = 'false';
  // The file sends hundreds of requests from one address; the global limit is not under test here.
  process.env.RATE_LIMIT_MAX = '100000';
}

async function migrate(databaseUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await applyMigrations(client);
  } finally {
    await client.end();
  }
}

/** Sessions go by cascade with the account; the audit rows do not, and sign-in writes them. */
async function cleanup(db: typeof AppDb): Promise<void> {
  await db.execute(sql`DELETE FROM audit_log WHERE entity_type = 'user' AND entity_id IN (
    SELECT id::text FROM users WHERE email LIKE ${`${PREFIX}%`})`);
  await db.execute(sql`DELETE FROM users WHERE email LIKE ${`${PREFIX}%`}`);
}

async function newUser(): Promise<{ id: string; email: string }> {
  seq += 1;
  const email = `${PREFIX}-${RUN}-${seq}@example.invalid`;
  const { hashPassword } = await import('../src/auth/password');
  const [created] = await ctx.db
    .insert(ctx.schema.users)
    .values({
      email,
      lastName: 'Тестовый',
      firstName: 'Сессионный',
      middleName: `Портала ${seq}`,
      passwordHash: await hashPassword(PASSWORD),
      role: 'admin',
      isActive: true,
      emailVerifiedAt: new Date(),
    })
    .returning({ id: ctx.schema.users.id });
  return { id: created!.id, email };
}

async function signIn(email: string): Promise<CookieSession> {
  return loginWithCookies(ctx.app, { email, password: PASSWORD });
}

/** The portal row behind a cookie, read by the hash of its token. */
async function rowOf(session: CookieSession) {
  const [row] = await ctx.db
    .select()
    .from(ctx.schema.portalSessions)
    .where(eq(ctx.schema.portalSessions.tokenHash, ctx.sha256hex(session.sessionToken)));
  return row!;
}

async function portalRowsOf(userId: string) {
  return ctx.db
    .select()
    .from(ctx.schema.portalSessions)
    .where(eq(ctx.schema.portalSessions.userId, userId));
}

async function refreshRowsOf(userId: string) {
  return ctx.db
    .select()
    .from(ctx.schema.refreshSessions)
    .where(eq(ctx.schema.refreshSessions.userId, userId));
}

/** A refresh row of a browser that did not visit during 1a: the only kind that exists after 1b. */
async function plantRefresh(userId: string, familyId?: string) {
  return ctx.sessions.createRefreshSession(userId, { familyId });
}

/** What a stage 1a login recorded: the session is bound to the family of its refresh token. */
async function bindToFamily(session: CookieSession, familyId: string): Promise<void> {
  await ctx.db
    .update(ctx.schema.portalSessions)
    .set({ refreshFamilyId: familyId })
    .where(eq(ctx.schema.portalSessions.tokenHash, ctx.sha256hex(session.sessionToken)));
}

/** A real, still-valid access token of the kind stage 1a issued: the guard must refuse it all the same. */
async function accessTokenOf(userId: string): Promise<string> {
  const { signAccessToken } = await import('../src/auth/tokens');
  return signAccessToken({ sub: userId, role: 'admin', av: await authVersionOf(userId) });
}

async function authVersionOf(userId: string): Promise<number> {
  const [row] = await ctx.db
    .select({ authVersion: ctx.schema.users.authVersion })
    .from(ctx.schema.users)
    .where(eq(ctx.schema.users.id, userId));
  return row!.authVersion;
}

/** What an administrator's scope edit does: the counter and the revoke, in one transaction. */
async function changeScope(userId: string): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await tx
      .update(ctx.schema.users)
      .set({ authVersion: sql`${ctx.schema.users.authVersion} + 1`, updatedAt: new Date() })
      .where(eq(ctx.schema.users.id, userId));
    await ctx.sessions.revokeAllForUsersTx(tx, [userId]);
  });
}

type Method = 'GET' | 'POST';

function send(
  method: Method,
  url: string,
  session: CookieSession | null,
  options: Parameters<CookieSession['auth']>[0] & { payload?: unknown } = {},
) {
  const { payload, ...authOptions } = options;
  const auth = session ? session.auth(authOptions) : { cookies: {}, headers: authOptions.headers };
  return ctx.app.inject({
    method,
    url,
    remoteAddress: nextAddress(),
    cookies: auth.cookies,
    headers: auth.headers,
    payload: payload as Record<string, unknown> | undefined,
  });
}

const me = (session: CookieSession | null, options: Parameters<CookieSession['auth']>[0] = {}) =>
  send('GET', '/api/v1/auth/me', session, options);

/** A cheap authenticated GET that is not `/auth/me`, which has duties of its own. */
const objects = (
  session: CookieSession | null,
  options: Parameters<CookieSession['auth']>[0] = {},
) => send('GET', '/api/v1/objects', session, options);

/** The write probe: reaches the handler (400) or is stopped by the guard (401 or 403). */
const probe = (session: CookieSession | null, options: Parameters<CookieSession['auth']>[0] = {}) =>
  send('POST', '/api/v1/auth/change-password', session, {
    ...options,
    payload: { currentPassword: 'not-the-password-0', newPassword: NEW_PASSWORD },
  });

const codeOf = (res: { json: <T>() => T }): string => res.json<{ code: string }>().code;

function setCookiesOf(res: { cookies: { name: string }[] }): string[] {
  return res.cookies.map((c) => c.name);
}

describe.skipIf(!DB_URL)('portal cookie session (ADR 0261, stage 1b)', () => {
  beforeAll(async () => {
    prepareEnv(DB_URL!);
    await migrate(DB_URL!);

    const { db, closeDb } = await import('../src/db/client');
    const schema = await import('../src/db/schema');
    const sessions = await import('../src/auth/sessions');
    const store = await import('../src/auth/portal-sessions');
    const { config } = await import('../src/config');
    const { sha256hex } = await import('../src/lib/crypto');
    await cleanup(db);

    const { buildApp } = await import('../src/app');
    const app = await buildApp();
    await app.ready();
    ctx = { store, app, db, schema, sessions, config, sha256hex, closeDb };
    original.isProd = config.isProd;
    original.publicOrigin = config.publicOrigin;
  }, 180_000);

  afterAll(async () => {
    if (!ctx) return;
    await cleanup(ctx.db);
    await ctx.app.close();
    await ctx.closeDb();
  });

  /** Tests that switch the config to production put it back, whatever happens in them. */
  afterEach(() => {
    if (!ctx) return;
    ctx.config.isProd = original.isProd;
    ctx.config.publicOrigin = original.publicOrigin;
  });

  describe('sign-in', () => {
    it('login sets the session and CSRF cookies and nothing else, and a cookie-only GET works', async () => {
      const { id, email } = await newUser();
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        remoteAddress: nextAddress(),
        payload: { email, password: PASSWORD },
      });
      expect(res.statusCode, res.body).toBe(200);
      // The answer is the user and nothing else: no access token, no lifetime of one.
      const body = res.json<Record<string, unknown>>();
      expect(Object.keys(body)).toEqual(['user']);
      expect(body).not.toHaveProperty('accessToken');
      expect(body).not.toHaveProperty('expiresIn');
      // The two cookies of the cookie session, and a refresh cookie that only CLEARS: login issues
      // none, and whichever one the browser still holds must not outlive the sign-in.
      expect(res.cookies.map((c) => c.name).sort()).toEqual(
        [PORTAL_CSRF_COOKIE, PORTAL_SESSION_COOKIE, 'refresh_token'].sort(),
      );
      const byName = new Map(res.cookies.map((c) => [c.name, c]));
      expect(byName.get('refresh_token')).toMatchObject({ value: '', path: '/api/v1/auth' });

      const session = byName.get(PORTAL_SESSION_COOKIE);
      const csrf = byName.get(PORTAL_CSRF_COOKIE);
      expect(session, 'session cookie').toBeDefined();
      expect(csrf, 'csrf cookie').toBeDefined();
      expect(session!.httpOnly).toBe(true);
      // Script must be able to read the CSRF cookie: that is the whole point of the double submit.
      expect(csrf!.httpOnly).toBeFalsy();
      for (const cookie of [session!, csrf!]) {
        expect(cookie.path).toBe('/');
        expect(String(cookie.sameSite).toLowerCase()).toBe('lax');
        // Development and the stand serve plain HTTP: no `Secure`, no `__Host-` prefix.
        expect(cookie.secure).toBeFalsy();
      }

      const [row] = await portalRowsOf(id);
      expect(row).toMatchObject({ method: 'password', absoluteExpiresAt: null, revokedAt: null });
      // The CSRF value is derived from the id of the row, with a key nobody but the server holds.
      expect(csrf!.value).toBe(
        createHmac('sha256', CSRF_SECRET).update(row!.id).digest('base64url'),
      );
      // The cookies live exactly as long as the row, not "until the end of the session".
      expect(Math.floor(session!.expires!.getTime() / 1000)).toBe(
        Math.floor(row!.idleExpiresAt.getTime() / 1000),
      );
      expect(Math.floor(csrf!.expires!.getTime() / 1000)).toBe(
        Math.floor(row!.idleExpiresAt.getTime() / 1000),
      );
      // No refresh row was issued, so the session has no family; it starts from the version of the
      // rights it was told about.
      expect(await refreshRowsOf(id)).toEqual([]);
      expect(row!.refreshFamilyId).toBeNull();
      expect(row!.reportedAuthVersion).toBe(await authVersionOf(id));

      const signedIn = withCookieSession(
        { sessionToken: session!.value, csrfToken: csrf!.value },
        false,
      );
      const got = await me(signedIn);
      expect(got.statusCode, got.body).toBe(200);
      expect(got.json<{ email: string }>().email).toBe(email);
    });

    it('production cookies are Secure and carry the __Host- prefix', async () => {
      const { email } = await newUser();
      ctx.config.isProd = true;
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        remoteAddress: nextAddress(),
        payload: { email, password: PASSWORD },
      });
      expect(res.statusCode, res.body).toBe(200);
      const byName = new Map(res.cookies.map((c) => [c.name, c]));
      const session = byName.get(portalCookieName(PORTAL_SESSION_COOKIE, true));
      const csrf = byName.get(portalCookieName(PORTAL_CSRF_COOKIE, true));
      expect(session?.secure).toBe(true);
      expect(session?.httpOnly).toBe(true);
      expect(csrf?.secure).toBe(true);
      expect(csrf?.httpOnly).toBeFalsy();
      // A `__Host-` cookie must have `Path=/` and no `Domain`, or the browser drops it.
      expect(session?.path).toBe('/');
      expect(session?.domain).toBeUndefined();
      expect(byName.has(PORTAL_SESSION_COOKIE)).toBe(false);
    });

    it('without any credentials a request is a plain 401', async () => {
      const res = await me(null);
      expect(res.statusCode).toBe(401);
      expect(codeOf(res)).toBe('unauthorized');
    });
  });

  describe('CSRF', () => {
    it('an unsafe method without X-CSRF-Token is refused before the handler', async () => {
      const { email } = await newUser();
      const session = await signIn(email);

      const refused = await probe(session, { csrf: false });
      expect(refused.statusCode).toBe(403);
      expect(codeOf(refused)).toBe(PORTAL_SESSION_ERROR_CODES.csrfFailed);

      // The same request with the token reaches the handler, which refuses the wrong password.
      const reached = await probe(session);
      expect(reached.statusCode, reached.body).toBe(400);
    });

    it('a CSRF value of another session is refused, whoever owns that session', async () => {
      const { email } = await newUser();
      const first = await signIn(email);
      const second = await signIn(email);
      const stranger = await signIn((await newUser()).email);

      for (const foreign of [second, stranger]) {
        const res = await probe(first, { csrf: foreign.csrfToken });
        expect(res.statusCode).toBe(403);
        expect(codeOf(res)).toBe(PORTAL_SESSION_ERROR_CODES.csrfFailed);
      }
      // Garbage and a prefix of the right value are refused too, without throwing on length.
      for (const bad of ['x', first.csrfToken.slice(0, 10), `${first.csrfToken}0`]) {
        expect((await probe(first, { csrf: bad })).statusCode).toBe(403);
      }
    });

    it('a safe method needs no CSRF header', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      expect((await objects(session, { csrf: false })).statusCode).toBe(200);
    });
  });

  describe('Origin (production only)', () => {
    it('a foreign or missing Origin on an unsafe method answers origin_mismatch', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      ctx.config.isProd = true;
      ctx.config.publicOrigin = 'https://portal.test';

      for (const headers of [{ origin: 'https://evil.example' }, {}]) {
        const res = await probe(session, { secure: true, headers });
        expect(res.statusCode).toBe(403);
        // A code of its own: a drifted PUBLIC_ORIGIN must not read as a lost CSRF cookie.
        expect(codeOf(res)).toBe(PORTAL_SESSION_ERROR_CODES.originMismatch);
      }
      // The right Origin passes this check and the token check, and reaches the handler.
      const ok = await probe(session, { secure: true, headers: { origin: 'https://portal.test' } });
      expect(ok.statusCode, ok.body).toBe(400);
      // A GET carries no Origin duty.
      expect((await objects(session, { secure: true })).statusCode).toBe(200);
    });

    it('is not checked outside production', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const res = await probe(session, { headers: { origin: 'https://evil.example' } });
      expect(res.statusCode, res.body).toBe(400);
    });
  });

  describe('Sec-Fetch-Site', () => {
    it.each([
      ['cross-site', 403],
      ['same-site', 403],
      ['same-origin', 200],
      ['none', 200],
    ])('on a GET, %s answers %i', async (site, status) => {
      const { email } = await newUser();
      const session = await signIn(email);
      const res = await objects(session, { headers: { 'sec-fetch-site': site } });
      expect(res.statusCode).toBe(status);
      if (status === 403) expect(codeOf(res)).toBe(PORTAL_SESSION_ERROR_CODES.crossSiteRefused);
    });

    it('applies to unsafe methods too, and an absent header passes', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const refused = await probe(session, { headers: { 'sec-fetch-site': 'cross-site' } });
      expect(refused.statusCode).toBe(403);
      expect(codeOf(refused)).toBe(PORTAL_SESSION_ERROR_CODES.crossSiteRefused);
      // No header at all: the accepted gap of the ADR (a browser before Safari 16.4).
      expect((await objects(session)).statusCode).toBe(200);
    });
  });

  describe('X-Expected-User: the tab names its account', () => {
    const EXPECTED = EXPECTED_USER_HEADER.toLowerCase();

    it('passes when the id matches the session, on a read and on a write', async () => {
      const { id, email } = await newUser();
      const session = await signIn(email);
      const read = await objects(session, { headers: { [EXPECTED]: id } });
      expect(read.statusCode, read.body).toBe(200);
      // Reaches the handler, which refuses the wrong current password: the guard let it through.
      const write = await probe(session, { headers: { [EXPECTED]: id } });
      expect(write.statusCode, write.body).toBe(400);
      // Case and surrounding spaces of the id are not a mismatch.
      const spaced = await objects(session, { headers: { [EXPECTED]: ` ${id.toUpperCase()} ` } });
      expect(spaced.statusCode).toBe(200);
    });

    it('refuses another account on a GET and on a POST, writing and sliding nothing', async () => {
      const mine = await newUser();
      const other = await newUser();
      const session = await signIn(mine.email);
      const hash = ctx.sha256hex(session.sessionToken);
      const aged = new Date(Date.now() - 120_000);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ lastActivityAt: aged })
        .where(eq(ctx.schema.portalSessions.tokenHash, hash));

      const read = await objects(session, { headers: { [EXPECTED]: other.id } });
      expect(read.statusCode).toBe(403);
      expect(codeOf(read)).toBe(PORTAL_SESSION_ERROR_CODES.accountMismatch);
      const write = await probe(session, { headers: { [EXPECTED]: other.id } });
      expect(write.statusCode).toBe(403);
      expect(codeOf(write)).toBe(PORTAL_SESSION_ERROR_CODES.accountMismatch);
      // Not an empty claim either: present means "I believe I am this account".
      const empty = await objects(session, { headers: { [EXPECTED]: '' } });
      expect(empty.statusCode).toBe(403);

      // No slide, no cookies: the request was refused before anything was written.
      expect(setCookiesOf(read)).toEqual([]);
      const [row] = await ctx.db
        .select()
        .from(ctx.schema.portalSessions)
        .where(eq(ctx.schema.portalSessions.tokenHash, hash));
      expect(row!.lastActivityAt.getTime()).toBe(aged.getTime());
    });

    it('is decided before the CSRF check, and after a dead session is a plain 401', async () => {
      const mine = await newUser();
      const other = await newUser();
      const session = await signIn(mine.email);
      // The other tab shares the CSRF cookie, so the CSRF check alone would pass: the mismatch must
      // win over it, and over a missing token alike.
      const noCsrf = await probe(session, { csrf: false, headers: { [EXPECTED]: other.id } });
      expect(codeOf(noCsrf)).toBe(PORTAL_SESSION_ERROR_CODES.accountMismatch);
      // The matching claim does not excuse a wrong token.
      const wrongCsrf = await probe(session, { csrf: 'wrong', headers: { [EXPECTED]: mine.id } });
      expect(codeOf(wrongCsrf)).toBe(PORTAL_SESSION_ERROR_CODES.csrfFailed);

      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ revokedAt: new Date() })
        .where(eq(ctx.schema.portalSessions.tokenHash, ctx.sha256hex(session.sessionToken)));
      const dead = await objects(session, { headers: { [EXPECTED]: other.id } });
      expect(dead.statusCode).toBe(401);
    });

    it('is not asked of a request without the header', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      expect((await me(session)).statusCode).toBe(200);
      expect((await objects(session)).statusCode).toBe(200);
    });
  });

  describe('what ends a session', () => {
    it('idle expiry', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ idleExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(ctx.schema.portalSessions.tokenHash, ctx.sha256hex(session.sessionToken)));
      const res = await me(session);
      expect(res.statusCode).toBe(401);
      // A 401 must not clear the cookies: another tab may have replaced them (ADR 0261, decision 9).
      expect(setCookiesOf(res)).toEqual([]);
    });

    it('the absolute deadline', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ absoluteExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(ctx.schema.portalSessions.tokenHash, ctx.sha256hex(session.sessionToken)));
      expect((await me(session)).statusCode).toBe(401);
    });

    it('a revoked row, an unknown token and an sso row', async () => {
      const { id, email } = await newUser();
      const revoked = await signIn(email);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ revokedAt: new Date() })
        .where(eq(ctx.schema.portalSessions.tokenHash, ctx.sha256hex(revoked.sessionToken)));
      expect((await me(revoked)).statusCode).toBe(401);

      const unknown = withCookieSession(
        { sessionToken: 'no-such-token', csrfToken: 'x', refreshToken: null, accessToken: '' },
        false,
      );
      expect((await me(unknown)).statusCode).toBe(401);

      // A `sso` row cannot exist before stage 3 and nothing handles one yet: it must not be served as
      // a password session.
      const ssoToken = `sso-${RUN}-${seq}`;
      await ctx.db.insert(ctx.schema.portalSessions).values({
        userId: id,
        tokenHash: ctx.sha256hex(ssoToken),
        method: 'sso',
        idleExpiresAt: new Date(Date.now() + 3_600_000),
        reportedAuthVersion: await authVersionOf(id),
      });
      const sso = withCookieSession(
        { sessionToken: ssoToken, csrfToken: 'x', refreshToken: null, accessToken: '' },
        false,
      );
      expect((await me(sso)).statusCode).toBe(401);
    });

    it('a scope change ends the next request, without a refresh dance', async () => {
      const { id, email } = await newUser();
      const session = await signIn(email);
      await plantRefresh(id);
      expect((await me(session)).statusCode).toBe(200);
      await changeScope(id);
      expect((await me(session)).statusCode).toBe(401);
      // Both tables, in the same transaction as the counter: a refresh row left from before 1b must
      // not be exchangeable for a new session after the scope change.
      expect((await portalRowsOf(id)).every((row) => row.revokedAt)).toBe(true);
      const refreshRows = await refreshRowsOf(id);
      expect(refreshRows).toHaveLength(1);
      expect(refreshRows.every((row) => row.revokedAt)).toBe(true);
    });

    it('revokeAllForUser reaches the portal sessions of the account and no other', async () => {
      const mine = await newUser();
      const other = await newUser();
      const a = await signIn(mine.email);
      const b = await signIn(mine.email);
      const stranger = await signIn(other.email);
      await ctx.sessions.revokeAllForUser(mine.id);
      expect((await me(a)).statusCode).toBe(401);
      expect((await me(b)).statusCode).toBe(401);
      expect((await me(stranger)).statusCode).toBe(200);
    });

    it('the epoch of ADR 0157 does not end a cookie session', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      ctx.config.auth.epochSince = Math.floor(Date.now() / 1000) + 3600;
      try {
        // No token to kill: the session is read on every request, and the refresh token that
        // survives a window by design is not used by this path.
        expect((await me(session)).statusCode).toBe(200);
        expect((await probe(session)).statusCode).toBe(400);
      } finally {
        ctx.config.auth.epochSince = 0;
      }
    });
  });

  describe('Authorization: Bearer is refused (stage 1b)', () => {
    it('a valid access token alone is a 401, on a read and on a write', async () => {
      const { id } = await newUser();
      const token = await accessTokenOf(id);
      for (const [method, url] of [
        ['GET', '/api/v1/auth/me'],
        ['GET', '/api/v1/objects'],
        ['POST', '/api/v1/auth/change-password'],
      ] as const) {
        const res = await send(method, url, null, {
          headers: { authorization: `Bearer ${token}` },
          payload:
            method === 'POST'
              ? { currentPassword: 'not-the-password-0', newPassword: NEW_PASSWORD }
              : undefined,
        });
        expect(res.statusCode, `${method} ${url}`).toBe(401);
        // A code of its own: the deploy smoke tells a 1b server from a 1a one (`unauthorized`) by it.
        expect(codeOf(res)).toBe('bearer_refused');
        expect(res.body).toContain('"code":"bearer_refused"');
      }
    });

    it('never falls back to a live session cookie, whoever the cookie belongs to', async () => {
      const mine = await newUser();
      const other = await newUser();
      const session = await signIn(mine.email);
      const bearerOfOther = await accessTokenOf(other.id);
      for (const authorization of [
        `Bearer ${await accessTokenOf(mine.id)}`,
        `Bearer ${bearerOfOther}`,
        'Bearer not-a-token',
        'Bearer ',
      ]) {
        const read = await send('GET', '/api/v1/auth/me', session, { headers: { authorization } });
        expect(read.statusCode, authorization).toBe(401);
        expect(codeOf(read), authorization).toBe('bearer_refused');
        // A write is refused by the guard, not by the CSRF check, and nothing is slid or set.
        const write = await probe(session, { headers: { authorization } });
        expect(write.statusCode, authorization).toBe(401);
        expect(codeOf(write), authorization).toBe('bearer_refused');
        expect(setCookiesOf(write)).toEqual([]);
      }
      // The cookie session itself is untouched by the refusals.
      expect((await me(session)).statusCode).toBe(200);
    });

    it('only the Bearer scheme is refused: another Authorization header is ignored', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const res = await send('GET', '/api/v1/auth/me', session, {
        headers: { authorization: 'Basic dXNlcjpwYXNz' },
      });
      expect(res.statusCode, res.body).toBe(200);
    });
  });

  describe('/auth/refresh is retired (stage 1b)', () => {
    const refreshWith = (
      options: { refresh?: string; session?: CookieSession; headers?: Record<string, string> } = {},
    ) => {
      const auth = options.session
        ? options.session.auth({ csrf: false, headers: options.headers })
        : { cookies: {}, headers: options.headers ?? {} };
      return ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        remoteAddress: nextAddress(),
        cookies: {
          ...auth.cookies,
          ...(options.refresh ? { refresh_token: options.refresh } : {}),
        },
        headers: auth.headers,
      });
    };

    it('answers 401 for a valid refresh cookie, rotates nothing and mints nothing', async () => {
      const { id } = await newUser();
      const t0 = await plantRefresh(id);
      const before = await refreshRowsOf(id);

      const res = await refreshWith({ refresh: t0.token });
      expect(res.statusCode, res.body).toBe(401);
      expect(codeOf(res)).toBe('unauthorized');
      expect(res.body).not.toContain('accessToken');
      // The cookie is dropped: after 1b it is only theft surface.
      expect(res.cookies.find((c) => c.name === 'refresh_token')?.value).toBe('');
      // No rotation, no successor, nothing revoked: the row is as it was planted.
      expect(await refreshRowsOf(id)).toEqual(before);
      expect(before).toHaveLength(1);
      expect(before[0]!.revokedAt).toBeNull();
      expect(before[0]!.replacedBy).toBeNull();
    });

    it('answers 401 for a live session cookie, and for both together', async () => {
      const { id, email } = await newUser();
      const session = await signIn(email);
      const t0 = await plantRefresh(id);

      for (const options of [{ session }, { session, refresh: t0.token }]) {
        const res = await refreshWith(options);
        expect(res.statusCode, res.body).toBe(401);
        expect(res.body).not.toContain('accessToken');
        // No mint from the session, so no slide and no session cookies either.
        expect(setCookiesOf(res).filter((name) => name !== 'refresh_token')).toEqual([]);
      }
      expect((await refreshRowsOf(id))[0]!.revokedAt).toBeNull();
      expect((await me(session)).statusCode).toBe(200);
    });

    it('answers 401 for no credentials at all', async () => {
      expect((await refreshWith()).statusCode).toBe(401);
    });

    it('keeps the exact Origin check first: a foreign or missing Origin is 403 in production', async () => {
      const { id } = await newUser();
      const t0 = await plantRefresh(id);
      ctx.config.isProd = true;
      ctx.config.publicOrigin = 'https://portal.test';

      for (const headers of [{ origin: 'https://evil.example' }, {}]) {
        const res = await refreshWith({ refresh: t0.token, headers });
        expect(res.statusCode).toBe(403);
        expect(codeOf(res)).toBe(PORTAL_SESSION_ERROR_CODES.originMismatch);
        // Refused before anything was read or cleared.
        expect(res.cookies).toEqual([]);
      }
      // The right Origin (the deploy smoke's probe) reaches the 401, with no credentials too.
      const ok = await refreshWith({ headers: { origin: 'https://portal.test' } });
      expect(ok.statusCode).toBe(401);
      expect(codeOf(ok)).toBe('unauthorized');
      expect((await refreshRowsOf(id))[0]!.revokedAt).toBeNull();
    });
  });

  describe('logout', () => {
    const logout = (
      session: CookieSession | null,
      options: Parameters<CookieSession['auth']>[0] = {},
    ) => send('POST', '/api/v1/auth/logout', session, options);

    const THREE_COOKIES = ['refresh_token', PORTAL_CSRF_COOKIE, PORTAL_SESSION_COOKIE].sort();

    it('with a live session needs the CSRF header: missing or wrong is a 403 and nothing is revoked', async () => {
      const { id, email } = await newUser();
      const session = await signIn(email);

      for (const options of [
        { csrf: false },
        { csrf: 'wrong' },
        { csrf: `${session.csrfToken}0` },
      ]) {
        const res = await logout(session, options);
        expect(res.statusCode).toBe(403);
        expect(codeOf(res)).toBe(PORTAL_SESSION_ERROR_CODES.csrfFailed);
        // A refused request clears no cookie either: the session is still the browser's.
        expect(setCookiesOf(res)).toEqual([]);
      }
      expect((await portalRowsOf(id)).every((row) => row.revokedAt === null)).toBe(true);
      expect((await me(session)).statusCode).toBe(200);
    });

    it("with the CSRF header revokes that session, leaves the account's others and clears all three cookies", async () => {
      const { id, email } = await newUser();
      const first = await signIn(email);
      const second = await signIn(email);

      const res = await logout(first);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      expect(setCookiesOf(res).sort()).toEqual(THREE_COOKIES);
      // Cleared, not renewed: an empty value that is already expired.
      for (const cookie of res.cookies) expect(cookie.value).toBe('');

      expect((await rowOf(first)).revokedAt).not.toBeNull();
      expect((await rowOf(second)).revokedAt).toBeNull();
      expect((await me(first)).statusCode).toBe(401);
      expect((await me(second)).statusCode).toBe(200);
      expect((await portalRowsOf(id)).filter((row) => row.revokedAt === null)).toHaveLength(1);
    });

    it('ends the refresh family a stage 1a session was born with, and the sessions of that family', async () => {
      const { id, email } = await newUser();
      const family = randomUUID();
      const t0 = await plantRefresh(id, family);
      const t1 = await plantRefresh(id, family);
      const born = await signIn(email);
      const sibling = await signIn(email);
      const elsewhere = await signIn(email);
      await bindToFamily(born, family);
      await bindToFamily(sibling, family);
      const bystanderRefresh = await plantRefresh(id);

      const res = await logout(born);
      expect(res.statusCode, res.body).toBe(200);

      const refreshRows = new Map((await refreshRowsOf(id)).map((r) => [r.id, r]));
      expect(refreshRows.get(t0.sessionId)!.revokedAt).not.toBeNull();
      expect(refreshRows.get(t1.sessionId)!.revokedAt).not.toBeNull();
      // Another browser of the same person is another family: untouched.
      expect(refreshRows.get(bystanderRefresh.sessionId)!.revokedAt).toBeNull();
      expect((await me(born)).statusCode).toBe(401);
      expect((await me(sibling)).statusCode).toBe(401);
      expect((await me(elsewhere)).statusCode).toBe(200);
    });

    it('also ends a session exchanged from a token of that family: the victim logout reaches the thief', async () => {
      const { id, email } = await newUser();
      const family = randomUUID();
      // A's pre-1b refresh token, stolen; A's own session of stage 1a is born with its family.
      const stolen = await plantRefresh(id, family);
      const victim = await signIn(email);
      await bindToFamily(victim, family);
      const bystander = await signIn(email);

      // The thief exchanges it first: a session with NO family, so no family revoke can reach it.
      const thief = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/session',
        remoteAddress: nextAddress(),
        cookies: { refresh_token: stolen.token },
      });
      expect(thief.statusCode, thief.body).toBe(204);
      const thiefSession = withCookieSession(
        {
          sessionToken: thief.cookies.find((c) => c.name === PORTAL_SESSION_COOKIE)!.value,
          csrfToken: thief.cookies.find((c) => c.name === PORTAL_CSRF_COOKIE)!.value,
        },
        false,
      );
      expect((await rowOf(thiefSession)).refreshFamilyId).toBeNull();
      expect((await me(thiefSession)).statusCode).toBe(200);

      // The victim logs out: the consumed row names the thief's session, and the logout follows it.
      expect((await logout(victim)).statusCode).toBe(200);
      expect((await me(victim)).statusCode).toBe(401);
      expect((await me(thiefSession)).statusCode).toBe(401);
      // A session of the same account that was not born with this family is not part of it.
      expect((await me(bystander)).statusCode).toBe(200);
    });

    it('does not revoke a session by a replaced_by that names a refresh row (a stage 1a rotation)', async () => {
      const { id, email } = await newUser();
      const family = randomUUID();
      const t0 = await plantRefresh(id, family);
      const t1 = await plantRefresh(id, family);
      await ctx.db
        .update(ctx.schema.refreshSessions)
        .set({ revokedAt: new Date(), replacedBy: t1.sessionId })
        .where(eq(ctx.schema.refreshSessions.id, t0.sessionId));
      const victim = await signIn(email);
      await bindToFamily(victim, family);
      const bystander = await signIn(email);

      expect((await logout(victim)).statusCode).toBe(200);
      expect((await me(bystander)).statusCode).toBe(200);
      expect((await refreshRowsOf(id)).every((r) => r.revokedAt !== null)).toBe(true);
    });

    it('a session born after 1b has no family: only itself ends, and a foreign refresh cookie is not read', async () => {
      const { id, email } = await newUser();
      const session = await signIn(email);
      const unrelated = await plantRefresh(id);

      // The refresh cookie travels with the request and is not the logout's business.
      const res = await logout(withRefreshToken(session, unrelated.token), { refresh: true });
      expect(res.statusCode, res.body).toBe(200);
      expect(setCookiesOf(res).sort()).toEqual(THREE_COOKIES);
      expect((await me(session)).statusCode).toBe(401);
      expect((await refreshRowsOf(id))[0]!.revokedAt).toBeNull();
    });

    it('without a live session it clears the cookies, revokes nothing and succeeds', async () => {
      const { id, email } = await newUser();
      const live = await signIn(email);
      const dead = await signIn(email);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ revokedAt: new Date(Date.now() - 1000) })
        .where(eq(ctx.schema.portalSessions.tokenHash, ctx.sha256hex(dead.sessionToken)));
      const t0 = await plantRefresh(id);
      const refreshBefore = await refreshRowsOf(id);
      const portalBefore = await portalRowsOf(id);

      const unknown = withCookieSession({ sessionToken: 'no-such-token', csrfToken: 'x' }, false);
      const attempts: [string, CookieSession | null, Parameters<CookieSession['auth']>[0]][] = [
        ['no cookie at all', null, {}],
        // A dead cookie needs no CSRF header: there is no session to protect.
        ['a revoked session cookie', dead, { csrf: false }],
        ['an unknown session cookie', unknown, { csrf: false }],
        [
          'only a refresh cookie',
          withRefreshToken(unknown, t0.token),
          { csrf: false, refresh: true },
        ],
      ];
      for (const [label, session, options] of attempts) {
        const res = await logout(session, options);
        expect(res.statusCode, `${label}: ${res.body}`).toBe(200);
        expect(res.json()).toEqual({ ok: true });
        expect(setCookiesOf(res).sort(), label).toEqual(THREE_COOKIES);
      }
      // Nothing was revoked: not the refresh row, not the live session of the account.
      expect(await refreshRowsOf(id)).toEqual(refreshBefore);
      expect(await portalRowsOf(id)).toEqual(portalBefore);
      expect((await me(live)).statusCode).toBe(200);
    });

    it('refuses a cross-site request that carries a live session, and revokes nothing', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const res = await logout(session, { headers: { 'sec-fetch-site': 'cross-site' } });
      expect(res.statusCode).toBe(403);
      expect(codeOf(res)).toBe(PORTAL_SESSION_ERROR_CODES.crossSiteRefused);
      expect((await me(session)).statusCode).toBe(200);
    });

    it('keeps the exact Origin check in production, with or without a session', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      ctx.config.isProd = true;
      ctx.config.publicOrigin = 'https://portal.test';

      for (const withSession of [session, null]) {
        const refused = await logout(withSession, {
          secure: true,
          headers: { origin: 'https://evil.example' },
        });
        expect(refused.statusCode).toBe(403);
        expect(codeOf(refused)).toBe(PORTAL_SESSION_ERROR_CODES.originMismatch);
      }
      // The right Origin still needs the CSRF header when the session is live.
      const noCsrf = await logout(session, {
        secure: true,
        csrf: false,
        headers: { origin: 'https://portal.test' },
      });
      expect(noCsrf.statusCode).toBe(403);
      expect(codeOf(noCsrf)).toBe(PORTAL_SESSION_ERROR_CODES.csrfFailed);
      const ok = await logout(session, {
        secure: true,
        headers: { origin: 'https://portal.test' },
      });
      expect(ok.statusCode, ok.body).toBe(200);
      // And with no session at all the right Origin is enough.
      expect((await logout(null, { headers: { origin: 'https://portal.test' } })).statusCode).toBe(
        200,
      );
    });
  });

  describe('the rights-changed signal', () => {
    it('appears after a direct bump of auth_version and stops after /auth/me', async () => {
      const { id, email } = await newUser();
      const session = await signIn(email);
      expect((await objects(session)).headers[AUTH_CHANGED_HEADER.toLowerCase()]).toBeUndefined();

      // The one bump that does not revoke sessions in the portal: restoring from the archive.
      await ctx.db
        .update(ctx.schema.users)
        .set({ authVersion: sql`${ctx.schema.users.authVersion} + 1` })
        .where(eq(ctx.schema.users.id, id));

      const changed = await objects(session);
      // Never refused for it: the principal is always read fresh.
      expect(changed.statusCode).toBe(200);
      expect(changed.headers[AUTH_CHANGED_HEADER.toLowerCase()]).toBe('1');

      const reported = await me(session);
      expect(reported.statusCode).toBe(200);
      // This response is itself the report.
      expect(reported.headers[AUTH_CHANGED_HEADER.toLowerCase()]).toBeUndefined();
      expect((await rowOf(session)).reportedAuthVersion).toBe(await authVersionOf(id));

      expect((await objects(session)).headers[AUTH_CHANGED_HEADER.toLowerCase()]).toBeUndefined();
    });
  });

  describe('/auth/me re-sets the cookies', () => {
    it('sets both again with Expires at the idle deadline of the row', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const res = await me(session);
      const row = await rowOf(session);
      const byName = new Map(res.cookies.map((c) => [c.name, c]));
      expect([...byName.keys()].sort()).toEqual([PORTAL_CSRF_COOKIE, PORTAL_SESSION_COOKIE].sort());
      for (const cookie of byName.values()) {
        expect(Math.floor(cookie.expires!.getTime() / 1000)).toBe(
          Math.floor(row.idleExpiresAt.getTime() / 1000),
        );
      }
      // The token comes back as it is: only the browser's copy of its lifetime is renewed.
      expect(byName.get(PORTAL_SESSION_COOKIE)!.value).toBe(session.sessionToken);
      expect(byName.get(PORTAL_CSRF_COOKIE)!.value).toBe(session.csrfToken);
    });
  });

  describe('the slide of the idle deadline', () => {
    const SESSIONS = () => ctx.schema.portalSessions;

    it('is written at most once a minute and re-sets the cookies only when written', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const hash = ctx.sha256hex(session.sessionToken);
      const readRow = async () =>
        (await ctx.db.select().from(SESSIONS()).where(eq(SESSIONS().tokenHash, hash)))[0]!;

      // Just created: inside the minute, nothing is written and no cookie is sent.
      const fresh = await objects(session);
      expect(setCookiesOf(fresh)).toEqual([]);

      // Make it look idle for two minutes and shorten the deadline, so the slide is visible.
      const aged = new Date(Date.now() - 120_000);
      const shortDeadline = new Date(Date.now() + 86_400_000);
      await ctx.db
        .update(SESSIONS())
        .set({ lastActivityAt: aged, idleExpiresAt: shortDeadline })
        .where(eq(SESSIONS().tokenHash, hash));

      const slid = await objects(session);
      expect(slid.statusCode).toBe(200);
      const after = await readRow();
      expect(after.lastActivityAt.getTime()).toBeGreaterThan(aged.getTime() + 60_000);
      expect(after.idleExpiresAt.getTime()).toBeGreaterThan(shortDeadline.getTime() + 86_400_000);
      expect(setCookiesOf(slid).sort()).toEqual([PORTAL_CSRF_COOKIE, PORTAL_SESSION_COOKIE].sort());
      for (const cookie of slid.cookies) {
        expect(Math.floor(cookie.expires!.getTime() / 1000)).toBe(
          Math.floor(after.idleExpiresAt.getTime() / 1000),
        );
      }

      // The next request in the same minute writes nothing.
      const again = await objects(session);
      expect(setCookiesOf(again)).toEqual([]);
      const unchanged = await readRow();
      expect(unchanged.lastActivityAt.getTime()).toBe(after.lastActivityAt.getTime());
      expect(unchanged.idleExpiresAt.getTime()).toBe(after.idleExpiresAt.getTime());
    });

    it('a refused request writes no slide', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const hash = ctx.sha256hex(session.sessionToken);
      const aged = new Date(Date.now() - 120_000);
      await ctx.db
        .update(SESSIONS())
        .set({ lastActivityAt: aged })
        .where(eq(SESSIONS().tokenHash, hash));

      for (const options of [
        { csrf: false },
        { csrf: 'wrong' },
        { headers: { 'sec-fetch-site': 'cross-site' } },
      ]) {
        const res = await probe(session, options);
        expect(res.statusCode).toBe(403);
      }
      const [row] = await ctx.db
        .select()
        .from(SESSIONS())
        .where(and(eq(SESSIONS().tokenHash, hash)));
      expect(row!.lastActivityAt.getTime()).toBe(aged.getTime());
    });
  });

  describe('change-password', () => {
    it('ends the other sessions and issues one new session: no token, no refresh row, no refresh cookie', async () => {
      const { id, email } = await newUser();
      const current = await signIn(email);
      const elsewhere = await signIn(email);
      // A refresh token left from before 1b: the password change must kill it too.
      const leftover = await plantRefresh(id);

      const res = await send('POST', '/api/v1/auth/change-password', current, {
        payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json<Record<string, unknown>>();
      expect(Object.keys(body)).toEqual(['user']);
      // The two cookies of the session and a refresh cookie that only clears.
      expect(res.cookies.map((c) => c.name).sort()).toEqual(
        [PORTAL_CSRF_COOKIE, PORTAL_SESSION_COOKIE, 'refresh_token'].sort(),
      );
      const byName = new Map(res.cookies.map((c) => [c.name, c]));
      expect(byName.get('refresh_token')?.value).toBe('');
      const newSession = byName.get(PORTAL_SESSION_COOKIE);
      const newCsrf = byName.get(PORTAL_CSRF_COOKIE);
      expect(newSession?.value).toBeTruthy();
      expect(newSession!.value).not.toBe(current.sessionToken);

      // The old cookies, this tab's included, are dead; the new ones live.
      expect((await me(current)).statusCode).toBe(401);
      expect((await me(elsewhere)).statusCode).toBe(401);
      const renewed = withCookieSession(
        { sessionToken: newSession!.value, csrfToken: newCsrf!.value },
        false,
      );
      expect((await me(renewed)).statusCode).toBe(200);

      // Born without a family and from the bumped version; the only refresh row is the leftover,
      // now revoked, and nothing new was issued.
      const row = await rowOf(renewed);
      expect(row.refreshFamilyId).toBeNull();
      expect(row.reportedAuthVersion).toBe(await authVersionOf(id));
      const refreshRows = await refreshRowsOf(id);
      expect(refreshRows).toHaveLength(1);
      expect(refreshRows[0]).toMatchObject({ id: leftover.sessionId });
      expect(refreshRows[0]!.revokedAt).not.toBeNull();
      expect((await portalRowsOf(id)).filter((r) => r.revokedAt === null)).toHaveLength(1);
    });
  });

  describe('login ends the session its own request carried', () => {
    /** A login that also sends the cookies the browser already holds. */
    function loginWithCookiesOf(
      email: string,
      held: CookieSession | null,
      token?: string,
      refresh?: string,
    ) {
      const cookies: Record<string, string> = {};
      if (held) cookies[portalCookieName(PORTAL_SESSION_COOKIE, false)] = held.sessionToken;
      if (token) cookies[portalCookieName(PORTAL_SESSION_COOKIE, false)] = token;
      if (refresh) cookies.refresh_token = refresh;
      return ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        remoteAddress: nextAddress(),
        cookies,
        payload: { email, password: PASSWORD },
      });
    }

    it("revokes the browser's previous session of the same account, in the same answer", async () => {
      const { id, email } = await newUser();
      const previous = await signIn(email);
      await plantRefresh(id);

      const res = await loginWithCookiesOf(email, previous);
      expect(res.statusCode, res.body).toBe(200);
      const fresh = res.cookies.find((c) => c.name === PORTAL_SESSION_COOKIE)!.value;
      expect(fresh).not.toBe(previous.sessionToken);

      // The row the cookie named is revoked, not left to idle out for 14 days, and nothing else of
      // the account was touched: a refresh row left from before 1b lives, and login issued none.
      expect((await rowOf(previous)).revokedAt).not.toBeNull();
      expect((await me(previous)).statusCode).toBe(401);
      const live = (await portalRowsOf(id)).filter((r) => r.revokedAt === null);
      expect(live).toHaveLength(1);
      const refreshRows = await refreshRowsOf(id);
      expect(refreshRows).toHaveLength(1);
      expect(refreshRows[0]!.revokedAt).toBeNull();
    });

    it('revokes the previous session of ANOTHER account that signs in over it', async () => {
      const a = await newUser();
      const b = await newUser();
      const ofA = await signIn(a.email);

      const res = await loginWithCookiesOf(b.email, ofA);
      expect(res.statusCode, res.body).toBe(200);
      // Revoked after the sign-in's commit and not awaited by it (a session of another account is
      // never touched while the signing-in account's row is held — see `revokeReplacedPortalSession`),
      // so the answer can come first.
      await vi.waitFor(async () => {
        expect((await me(ofA)).statusCode).toBe(401);
      });
      expect((await portalRowsOf(b.id)).filter((r) => r.revokedAt === null)).toHaveLength(1);
    });

    it('ignores a dead or unknown session cookie', async () => {
      const { email } = await newUser();
      const dead = await signIn(email);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ revokedAt: new Date(Date.now() - 1000) })
        .where(eq(ctx.schema.portalSessions.tokenHash, ctx.sha256hex(dead.sessionToken)));
      for (const token of [dead.sessionToken, 'no-such-session-token']) {
        const res = await loginWithCookiesOf(email, null, token);
        expect(res.statusCode, res.body).toBe(200);
      }
    });
  });

  describe('login and the refresh cookie the browser holds', () => {
    /** The browser's jar after an answer: a cookie with an empty value is a deletion. */
    function applyCookies(
      jar: Record<string, string>,
      cookies: { name: string; value: string }[],
    ): Record<string, string> {
      const next = { ...jar };
      for (const cookie of cookies) {
        if (cookie.value === '') delete next[cookie.name];
        else next[cookie.name] = cookie.value;
      }
      return next;
    }

    const refreshRowOf = async (id: string) =>
      (
        await ctx.db
          .select()
          .from(ctx.schema.refreshSessions)
          .where(eq(ctx.schema.refreshSessions.id, id))
      )[0]!;

    const login = (email: string, jar: Record<string, string>) =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        remoteAddress: nextAddress(),
        cookies: jar,
        payload: { email, password: PASSWORD },
      });

    it('consumes a live refresh token of the SAME account and clears the cookie', async () => {
      const { id, email } = await newUser();
      const t0 = await plantRefresh(id);

      const res = await login(email, { refresh_token: t0.token });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.cookies.find((c) => c.name === 'refresh_token')?.value).toBe('');
      // Used up: revoked, `replaced_by` the session this sign-in created.
      const fresh = (await portalRowsOf(id)).filter((r) => r.revokedAt === null);
      expect(fresh).toHaveLength(1);
      const row = await refreshRowOf(t0.sessionId);
      expect(row.revokedAt).not.toBeNull();
      expect(row.replacedBy).toBe(fresh[0]!.id);
      // Consumed like an exchange's token: the 30 s rule answers in flight, not a family revoke.
      const again = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/session',
        remoteAddress: nextAddress(),
        cookies: { refresh_token: t0.token },
      });
      expect(again.statusCode).toBe(401);
      expect(codeOf(again)).toBe(PORTAL_SESSION_ERROR_CODES.refreshInFlight);
    });

    it('leaves a revoked or expired token of the same account as it is', async () => {
      const { id, email } = await newUser();
      const revoked = await plantRefresh(id);
      await ctx.db
        .update(ctx.schema.refreshSessions)
        .set({ revokedAt: new Date(Date.now() - 3_600_000) })
        .where(eq(ctx.schema.refreshSessions.id, revoked.sessionId));
      const expired = await plantRefresh(id);
      await ctx.db.execute(
        sql`UPDATE refresh_sessions SET expires_at = now() - interval '1 hour' WHERE id = ${expired.sessionId}`,
      );
      const before = await refreshRowsOf(id);

      for (const token of [revoked.token, expired.token]) {
        const res = await login(email, { refresh_token: token });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.cookies.find((c) => c.name === 'refresh_token')?.value).toBe('');
      }
      expect(await refreshRowsOf(id)).toEqual(before);
    });

    it('clears the cookie of ANOTHER account and does not touch its row', async () => {
      const a = await newUser();
      const b = await newUser();
      const tA = await plantRefresh(a.id);

      const res = await login(b.email, { refresh_token: tA.token });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.cookies.find((c) => c.name === 'refresh_token')?.value).toBe('');
      // A's row is A's: not consumed, not locked by B's sign-in, left to expire on its own.
      const row = await refreshRowOf(tA.sessionId);
      expect(row.revokedAt).toBeNull();
      expect(row.replacedBy).toBeNull();
    });

    it('B signing in over A, then B ending without a logout, never lands the tab in A', async () => {
      const a = await newUser();
      const b = await newUser();
      // A, as stage 1a left the browser: a refresh token of a family and a session born with it.
      const family = randomUUID();
      const tA = await plantRefresh(a.id, family);
      const sA = await signIn(a.email);
      await bindToFamily(sA, family);
      let jar: Record<string, string> = {
        [portalCookieName(PORTAL_SESSION_COOKIE, false)]: sA.sessionToken,
        refresh_token: tA.token,
      };

      // B signs in over it: the server revokes A's session and the answer clears the refresh cookie.
      const res = await login(b.email, jar);
      expect(res.statusCode, res.body).toBe(200);
      jar = applyCookies(jar, res.cookies);
      expect(jar.refresh_token).toBeUndefined();
      await vi.waitFor(async () => expect((await me(sA)).statusCode).toBe(401));
      // A's token itself is alive: nothing but the cleared cookie stands between the next 401 and A.
      expect((await refreshRowOf(tA.sessionId)).revokedAt).toBeNull();

      // B's session ends without a logout (an administrator's edit, say): the web's re-check goes to
      // the exchange with what the jar holds.
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ revokedAt: new Date() })
        .where(eq(ctx.schema.portalSessions.userId, b.id));
      const exchange = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/session',
        remoteAddress: nextAddress(),
        cookies: jar,
      });
      expect(exchange.statusCode).toBe(401);
      expect(codeOf(exchange)).toBe(PORTAL_SESSION_ERROR_CODES.noSession);
      expect(exchange.cookies.find((c) => c.name === PORTAL_SESSION_COOKIE)).toBeUndefined();
      // And A has no new session anywhere.
      expect((await portalRowsOf(a.id)).filter((r) => r.revokedAt === null)).toEqual([]);
    });

    it('change-password clears the refresh cookie of another account too', async () => {
      const a = await newUser();
      const b = await newUser();
      const tA = await plantRefresh(a.id);
      const session = await signIn(b.email);

      const res = await send('POST', '/api/v1/auth/change-password', session, {
        refresh: false,
        payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
        headers: {},
      });
      expect(res.statusCode, res.body).toBe(200);
      // The request itself carried no refresh cookie; the answer clears one all the same, because the
      // browser may hold what the server cannot see.
      expect(res.cookies.find((c) => c.name === 'refresh_token')?.value).toBe('');
      expect((await refreshRowOf(tA.sessionId)).revokedAt).toBeNull();
    });
  });

  describe('the slide and the report write only when there is news', () => {
    const xminOf = async (sessionId: string): Promise<string> => {
      const res = await ctx.db.execute<{ x: string }>(
        sql`SELECT xmin::text AS x FROM portal_sessions WHERE id = ${sessionId}`,
      );
      return res.rows[0]!.x;
    };

    it('a request on a session touched within the minute writes nothing at all', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const row = await rowOf(session);
      const before = await xminOf(row.id);
      // `/auth/me` slides and reports: on a fresh session with an unchanged version it has no news.
      expect((await me(session)).statusCode).toBe(200);
      expect((await objects(session)).statusCode).toBe(200);
      expect(await xminOf(row.id)).toBe(before);
    });

    it('answers from the row it was given: a recent snapshot costs no query', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const row = await rowOf(session);
      const aged = new Date(Date.now() - 600_000);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ lastActivityAt: aged })
        .where(eq(ctx.schema.portalSessions.id, row.id));

      // The snapshot says "touched a moment ago", the database says otherwise: the answer follows the
      // snapshot, so no write can have happened.
      const skipped = await ctx.store.touchPortalSession(
        { id: row.id, lastActivityAt: new Date() },
        new Date(),
      );
      expect(skipped).toBeNull();
      expect((await rowOf(session)).lastActivityAt.getTime()).toBe(aged.getTime());
    });

    it('slides after the window, and the conditional UPDATE lets only one of two racers write', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const row = await rowOf(session);
      const aged = new Date(Date.now() - 600_000);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ lastActivityAt: aged })
        .where(eq(ctx.schema.portalSessions.id, row.id));

      // Both racers hold a snapshot that is old enough, as two parallel requests would.
      const snapshot = { id: row.id, lastActivityAt: aged };
      const now = new Date();
      const [one, two] = await Promise.all([
        ctx.store.touchPortalSession(snapshot, now),
        ctx.store.touchPortalSession(snapshot, now),
      ]);
      expect([one, two].filter((d) => d !== null)).toHaveLength(1);
      const after = await rowOf(session);
      expect(after.lastActivityAt.getTime()).toBe(now.getTime());

      // A stale snapshot against a row somebody has just touched: the guard writes nothing.
      expect(
        await ctx.store.touchPortalSession(snapshot, new Date(now.getTime() + 1000)),
      ).toBeNull();
    });

    it('markReportedAuthVersion writes only a newer version', async () => {
      const { id, email } = await newUser();
      const session = await signIn(email);
      const row = await rowOf(session);
      const current = row.reportedAuthVersion;
      expect(current).toBe(await authVersionOf(id));
      const before = await xminOf(row.id);

      await ctx.store.markReportedAuthVersion(row.id, current);
      await ctx.store.markReportedAuthVersion(row.id, current - 1);
      expect(await xminOf(row.id)).toBe(before);
      expect((await rowOf(session)).reportedAuthVersion).toBe(current);

      await ctx.store.markReportedAuthVersion(row.id, current + 1);
      expect(await xminOf(row.id)).not.toBe(before);
      expect((await rowOf(session)).reportedAuthVersion).toBe(current + 1);
    });
  });

  describe('the CSRF header name', () => {
    it('is the one of the shared contract', () => {
      // The server reads the lowercased name; a typo on either side would fail every write.
      expect(CSRF_HEADER.toLowerCase()).toBe('x-csrf-token');
    });
  });
});

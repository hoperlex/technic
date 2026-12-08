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
  type CookieSession,
} from './cookie-session';

/**
 * The portal cookie session on a live schema (ADR 0261, stage 1a): the guard's order of checks,
 * the sign-in and sign-out routes, and the revocations that must reach the new table.
 *
 * **What is asserted and what is not.** The guard is exercised through real routes with real rows,
 * because its promises are about ORDER (a refused request writes nothing, a CSRF refusal comes
 * before the handler) and an order cannot be checked against a mock. The exchange of a refresh
 * cookie and the refresh fallback are stage 1a's second half and have their own file; the lock-order
 * pairs are in `portal-session-locking.db.test.ts`.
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

/** Moves the birth of a refresh row into the past: the 30 s rule measures from it. */
async function ageRefreshRow(sessionId: string, seconds: number): Promise<void> {
  await ctx.db.execute(
    sql`UPDATE refresh_sessions SET created_at = now() - ${seconds}::double precision * interval '1 second' WHERE id = ${sessionId}`,
  );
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

describe.skipIf(!DB_URL)('portal cookie session (ADR 0261, stage 1a)', () => {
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
    it('login sets both cookies next to the refresh token, and a cookie-only GET works', async () => {
      const { id, email } = await newUser();
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        remoteAddress: nextAddress(),
        payload: { email, password: PASSWORD },
      });
      expect(res.statusCode, res.body).toBe(200);
      // Old tabs: the answer is what it was.
      expect(res.json<{ accessToken: string }>().accessToken).toEqual(expect.any(String));
      const byName = new Map(res.cookies.map((c) => [c.name, c]));
      expect(byName.get('refresh_token')?.httpOnly).toBe(true);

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
      // The session records the family of the refresh session login created in the same transaction,
      // and the version of the rights it was told about.
      const [refreshRow] = await refreshRowsOf(id);
      expect(row!.refreshFamilyId).toBe(refreshRow!.familyId);
      expect(row!.reportedAuthVersion).toBe(await authVersionOf(id));

      const signedIn = withCookieSession(
        {
          sessionToken: session!.value,
          csrfToken: csrf!.value,
          refreshToken: null,
          accessToken: '',
        },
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

    it('does not concern a Bearer request, which is not ambient', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const res = await send('GET', '/api/v1/objects', null, {
        headers: {
          authorization: `Bearer ${session.accessToken}`,
          'sec-fetch-site': 'cross-site',
        },
      });
      expect(res.statusCode).toBe(200);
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

    it('is not asked of a request without the header, and not of a Bearer request', async () => {
      const mine = await newUser();
      const other = await newUser();
      const session = await signIn(mine.email);
      expect((await me(session)).statusCode).toBe(200);
      expect((await objects(session)).statusCode).toBe(200);
      const bearer = await send('GET', '/api/v1/objects', null, {
        headers: { authorization: `Bearer ${session.accessToken}`, [EXPECTED]: other.id },
      });
      expect(bearer.statusCode).toBe(200);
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
      expect((await me(session)).statusCode).toBe(200);
      await changeScope(id);
      expect((await me(session)).statusCode).toBe(401);
      // Both tables, in the same transaction as the counter.
      expect((await portalRowsOf(id)).every((row) => row.revokedAt)).toBe(true);
      expect((await refreshRowsOf(id)).every((row) => row.revokedAt)).toBe(true);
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
        // The access token of the same login is dead by the epoch, the cookie session is not.
        const bearer = await send('GET', '/api/v1/auth/me', null, {
          headers: { authorization: `Bearer ${session.accessToken}` },
        });
        expect(bearer.statusCode).toBe(401);
        expect((await me(session)).statusCode).toBe(200);
      } finally {
        ctx.config.auth.epochSince = 0;
      }
    });
  });

  describe('coexistence with old tabs (Bearer)', () => {
    it('a Bearer request that also carries a session cookie passes on POST without CSRF', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const res = await send('POST', '/api/v1/auth/change-password', session, {
        csrf: false,
        headers: { authorization: `Bearer ${session.accessToken}` },
        payload: { currentPassword: 'not-the-password-0', newPassword: NEW_PASSWORD },
      });
      // Reached the handler: a Bearer header is not ambient, so CSRF does not apply.
      expect(res.statusCode, res.body).toBe(400);
    });

    it('the Bearer token decides alone: the cookie of another account is ignored', async () => {
      const mine = await newUser();
      const other = await newUser();
      const bearerOf = await signIn(mine.email);
      const cookieOf = await signIn(other.email);
      const res = await send('GET', '/api/v1/auth/me', cookieOf, {
        headers: { authorization: `Bearer ${bearerOf.accessToken}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ email: string }>().email).toBe(mine.email);
      // A Bearer `/me` neither reports a version nor re-sets cookies: it has no session.
      expect(setCookiesOf(res)).toEqual([]);
    });

    it('a bad Bearer token is a 401 even with a valid cookie: there is no fallback', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const res = await send('GET', '/api/v1/auth/me', session, {
        headers: { authorization: 'Bearer not-a-token' },
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('logout', () => {
    it('an old tab logs out with the refresh cookie and no CSRF: both families die', async () => {
      const { id, email } = await newUser();
      const session = await signIn(email);
      const res = await send('POST', '/api/v1/auth/logout', session, {
        csrf: false,
        refresh: true,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      // All three cookies are cleared.
      expect(setCookiesOf(res).sort()).toEqual(
        ['refresh_token', PORTAL_CSRF_COOKIE, PORTAL_SESSION_COOKIE].sort(),
      );
      expect((await portalRowsOf(id)).every((row) => row.revokedAt)).toBe(true);
      expect((await refreshRowsOf(id)).every((row) => row.revokedAt)).toBe(true);
      expect((await me(session)).statusCode).toBe(401);
      const refresh = await send('POST', '/api/v1/auth/refresh', session, {
        csrf: false,
        refresh: true,
      });
      expect(refresh.statusCode).toBe(401);
    });

    it('the refresh cookie alone ends the portal sessions born with its family', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      const sameBrowserOtherTab = session;
      // An old tab: only the refresh cookie travels with the request.
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        remoteAddress: nextAddress(),
        cookies: { refresh_token: session.refreshToken! },
      });
      expect(res.statusCode).toBe(200);
      expect((await me(sameBrowserOtherTab)).statusCode).toBe(401);
    });

    it('the session cookie alone ends that session and leaves the others of the account', async () => {
      const { email } = await newUser();
      const first = await signIn(email);
      const second = await signIn(email);
      const res = await send('POST', '/api/v1/auth/logout', first, { csrf: false });
      expect(res.statusCode).toBe(200);
      expect((await me(first)).statusCode).toBe(401);
      expect((await me(second)).statusCode).toBe(200);
    });

    it('logout without any cookie is still a clean answer', async () => {
      const res = await send('POST', '/api/v1/auth/logout', null);
      expect(res.statusCode).toBe(200);
    });

    it('keeps the exact Origin check in production and needs no CSRF header', async () => {
      const { email } = await newUser();
      const session = await signIn(email);
      ctx.config.isProd = true;
      ctx.config.publicOrigin = 'https://portal.test';
      const refused = await send('POST', '/api/v1/auth/logout', session, {
        secure: true,
        csrf: false,
        headers: { origin: 'https://evil.example' },
      });
      expect(refused.statusCode).toBe(403);
      expect(codeOf(refused)).toBe(PORTAL_SESSION_ERROR_CODES.originMismatch);
      const ok = await send('POST', '/api/v1/auth/logout', session, {
        secure: true,
        csrf: false,
        headers: { origin: 'https://portal.test' },
      });
      expect(ok.statusCode).toBe(200);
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
    it('ends the other sessions, issues a new one for this tab and keeps the old-tab answer', async () => {
      const { id, email } = await newUser();
      const current = await signIn(email);
      const elsewhere = await signIn(email);

      const res = await send('POST', '/api/v1/auth/change-password', current, {
        payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      });
      expect(res.statusCode, res.body).toBe(200);
      // Old tabs: the access token and the refresh cookie still come with the answer.
      expect(res.json<{ accessToken: string }>().accessToken).toEqual(expect.any(String));
      const byName = new Map(res.cookies.map((c) => [c.name, c]));
      expect(byName.has('refresh_token')).toBe(true);
      const newSession = byName.get(PORTAL_SESSION_COOKIE);
      const newCsrf = byName.get(PORTAL_CSRF_COOKIE);
      expect(newSession?.value).toBeTruthy();
      expect(newSession!.value).not.toBe(current.sessionToken);

      // The old cookies, this tab's included, are dead; the new ones live.
      expect((await me(current)).statusCode).toBe(401);
      expect((await me(elsewhere)).statusCode).toBe(401);
      const renewed = withCookieSession(
        {
          sessionToken: newSession!.value,
          csrfToken: newCsrf!.value,
          refreshToken: byName.get('refresh_token')!.value,
          accessToken: '',
        },
        false,
      );
      expect((await me(renewed)).statusCode).toBe(200);

      // The new session is bound to the NEW refresh family and starts from the bumped version.
      const row = await rowOf(renewed);
      const familyOfNewRefresh = (await refreshRowsOf(id)).find((r) => !r.revokedAt)!.familyId;
      expect(row.refreshFamilyId).toBe(familyOfNewRefresh);
      expect(row.reportedAuthVersion).toBe(await authVersionOf(id));
    });
  });

  describe('revoking a refresh family reaches the cookie sessions born with it', () => {
    it('reuse detection ends the family and its portal sessions, and only those', async () => {
      const { id } = await newUser();
      const stolen = await ctx.sessions.issueSignInSessions(id);
      const bystander = await ctx.sessions.issueSignInSessions(id);

      // The legitimate holder rotates; the thief presents the old token, later than the 30 s window
      // of ADR 0261 (inside it the answer is `refresh_in_flight` and nothing is revoked).
      const rotated = await ctx.sessions.rotateRefreshSession(stolen.refresh.token);
      await ageRefreshRow(rotated.sessionId, 120);
      await expect(ctx.sessions.rotateRefreshSession(stolen.refresh.token)).rejects.toMatchObject({
        statusCode: 401,
      });

      const rows = await portalRowsOf(id);
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(stolen.portal.id)!.revokedAt).not.toBeNull();
      // Another browser of the same person is another family: untouched.
      expect(byId.get(bystander.portal.id)!.revokedAt).toBeNull();
      const refreshRows = await refreshRowsOf(id);
      expect(
        refreshRows.filter((r) => r.familyId === stolen.refresh.familyId).every((r) => r.revokedAt),
      ).toBe(true);
      expect(
        refreshRows
          .filter((r) => r.familyId === bystander.refresh.familyId)
          .some((r) => !r.revokedAt),
      ).toBe(true);
    });
  });

  describe('login ends the session its own request carried', () => {
    /** A login that also sends the cookies the browser already holds. */
    function loginWithCookiesOf(email: string, held: CookieSession | null, token?: string) {
      const cookies: Record<string, string> = {};
      if (held) cookies[portalCookieName(PORTAL_SESSION_COOKIE, false)] = held.sessionToken;
      if (token) cookies[portalCookieName(PORTAL_SESSION_COOKIE, false)] = token;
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

      const res = await loginWithCookiesOf(email, previous);
      expect(res.statusCode, res.body).toBe(200);
      const fresh = res.cookies.find((c) => c.name === PORTAL_SESSION_COOKIE)!.value;
      expect(fresh).not.toBe(previous.sessionToken);

      // The row the cookie named is revoked, not left to idle out for 14 days, and nothing else of
      // the account was touched: the previous family's refresh session lives.
      expect((await rowOf(previous)).revokedAt).not.toBeNull();
      expect((await me(previous)).statusCode).toBe(401);
      const live = (await portalRowsOf(id)).filter((r) => r.revokedAt === null);
      expect(live).toHaveLength(1);
      expect((await refreshRowsOf(id)).filter((r) => r.revokedAt === null)).toHaveLength(2);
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

import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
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
import {
  loginWithCookies,
  nextAddress,
  withCookieSession,
  type CookieSession,
} from './cookie-session';

/**
 * The exchange `POST /auth/session` and the fallbacks of `POST /auth/refresh` (ADR 0261, decision 6,
 * rules 2 and 3, and «The 30 s rule, in one place»), on a live schema.
 *
 * **The scenarios that carry the decision** are the ones where two parties act on one refresh
 * family:
 *
 *   · an old tab and a new tab rotate the same token in parallel — the loser must be told
 *     `refresh_in_flight`, and NOTHING may be revoked, or a harmless race signs the person out;
 *   · an attacker exchanges a stolen token and the victim presents it later — the exchange rotated
 *     it, so the victim's use is reuse and ends the attacker's session with the family. Were the
 *     token only read, the attacker would hold a session in a family no reuse event reaches.
 *
 * The 30 s window is measured by the database from the successor's `created_at`, so the tests move
 * that column instead of sleeping.
 *
 * Run (the migrations are applied by the test itself):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/technic_test \
 *     pnpm check:db portal-session-exchange
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const PREFIX = 'db-portal-exchange';
const RUN = `${Date.now().toString(36)}${randomUUID().slice(0, 4)}`.replace(/[^a-z0-9]/gu, '');
const PASSWORD = 'db-session-secret-123';

interface Ctx {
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
const original = { isProd: false, publicOrigin: '' };

function prepareEnv(databaseUrl: string): void {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  process.env.DATABASE_URL = databaseUrl;
  process.env.PUBLIC_ORIGIN = 'https://portal.test';
  process.env.COOKIE_SECRET ??= 'test-cookie-secret-0123456789abcdef';
  process.env.CSRF_SECRET ??= 'test-csrf-secret-0123456789abcdef';
  process.env.JWT_PRIVATE_KEY_PEM = String(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  process.env.JWT_PUBLIC_KEY_PEM = String(publicKey.export({ type: 'spki', format: 'pem' }));
  process.env.S3_ENDPOINT ??= 'http://localhost:9000';
  process.env.S3_BUCKET ??= 'test';
  process.env.S3_ACCESS_KEY_ID ??= 'test';
  process.env.S3_SECRET_ACCESS_KEY ??= 'test-secret';
  process.env.LOG_LEVEL ??= 'error';
  process.env.MAIL_ENABLED = 'false';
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
      firstName: 'Обменный',
      middleName: `Портала ${seq}`,
      passwordHash: await hashPassword(PASSWORD),
      role: 'admin',
      isActive: true,
      emailVerifiedAt: new Date(),
    })
    .returning({ id: ctx.schema.users.id });
  return { id: created!.id, email };
}

const SESSION_COOKIE = portalCookieName(PORTAL_SESSION_COOKIE, false);
const CSRF_COOKIE = portalCookieName(PORTAL_CSRF_COOKIE, false);

interface Sent {
  /** The refresh cookie an old tab or an unexchanged browser holds. */
  refresh?: string;
  /** The session cookie of the new client. */
  session?: string;
  headers?: Record<string, string>;
}

function send(method: 'GET' | 'POST', url: string, sent: Sent = {}) {
  const cookies: Record<string, string> = {};
  if (sent.refresh) cookies.refresh_token = sent.refresh;
  if (sent.session) cookies[SESSION_COOKIE] = sent.session;
  return ctx.app.inject({
    method,
    url,
    remoteAddress: nextAddress(),
    cookies,
    headers: sent.headers,
  });
}

const exchange = (sent: Sent) => send('POST', '/api/v1/auth/session', sent);
const refresh = (sent: Sent) => send('POST', '/api/v1/auth/refresh', sent);
const me = (session: string) => send('GET', '/api/v1/auth/me', { session });

type Reply = Awaited<ReturnType<typeof exchange>>;

const cookieNamed = (res: Reply, name: string) => res.cookies.find((c) => c.name === name);
/** The refresh cookie was told to go away (an emptied value is how `clearCookie` writes it). */
const refreshCleared = (res: Reply) => cookieNamed(res, 'refresh_token')?.value === '';
const refreshTouched = (res: Reply) => cookieNamed(res, 'refresh_token') !== undefined;
const codeOf = (res: Reply): string => res.json<{ code: string }>().code;

async function refreshRowsOf(userId: string) {
  return ctx.db
    .select()
    .from(ctx.schema.refreshSessions)
    .where(eq(ctx.schema.refreshSessions.userId, userId));
}

async function portalRowsOf(userId: string) {
  return ctx.db
    .select()
    .from(ctx.schema.portalSessions)
    .where(eq(ctx.schema.portalSessions.userId, userId));
}

async function authVersionOf(userId: string): Promise<number> {
  const [row] = await ctx.db
    .select({ authVersion: ctx.schema.users.authVersion })
    .from(ctx.schema.users)
    .where(eq(ctx.schema.users.id, userId));
  return row!.authVersion;
}

/** Moves the birth of a refresh row into the past: the 30 s rule measures from it. */
async function ageRefreshRow(sessionId: string, seconds: number): Promise<void> {
  await ctx.db.execute(
    sql`UPDATE refresh_sessions SET created_at = now() - ${seconds}::double precision * interval '1 second' WHERE id = ${sessionId}`,
  );
}

/** The row a raw token belongs to; for a successor, its `created_at` is the moment of the rotation. */
async function rowOfToken(token: string) {
  const rows = await ctx.db
    .select()
    .from(ctx.schema.refreshSessions)
    .where(eq(ctx.schema.refreshSessions.tokenHash, ctx.sha256hex(token)));
  return rows[0]!;
}

/** A browser that holds only a refresh cookie: what the first visit after the 1a deploy looks like. */
async function unexchangedBrowser(userId: string) {
  return ctx.sessions.createRefreshSession(userId);
}

describe.skipIf(!DB_URL)('exchange and refresh fallbacks (ADR 0261, decision 6)', () => {
  beforeAll(async () => {
    prepareEnv(DB_URL!);
    await migrate(DB_URL!);
    const { db, closeDb } = await import('../src/db/client');
    const schema = await import('../src/db/schema');
    const sessions = await import('../src/auth/sessions');
    const { config } = await import('../src/config');
    const { sha256hex } = await import('../src/lib/crypto');
    await cleanup(db);
    const { buildApp } = await import('../src/app');
    const app = await buildApp();
    await app.ready();
    ctx = { app, db, schema, sessions, config, sha256hex, closeDb };
    original.isProd = config.isProd;
    original.publicOrigin = config.publicOrigin;
  }, 180_000);

  afterAll(async () => {
    if (!ctx) return;
    await cleanup(ctx.db);
    await ctx.app.close();
    await ctx.closeDb();
  });

  afterEach(() => {
    if (!ctx) return;
    ctx.config.isProd = original.isProd;
    ctx.config.publicOrigin = original.publicOrigin;
  });

  describe('the exchange', () => {
    it('rotates the token within its family and creates a session bound to it', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);

      const res = await exchange({ refresh: t0.token });
      expect(res.statusCode, res.body).toBe(204);
      expect(res.body).toBe('');

      // A successor in the SAME family, on the same cookie path the old tabs read from.
      const next = cookieNamed(res, 'refresh_token');
      expect(next?.value).toBeTruthy();
      expect(next!.value).not.toBe(t0.token);
      expect(next!.path).toBe('/api/v1/auth');
      expect(next!.httpOnly).toBe(true);
      const rows = await refreshRowsOf(id);
      const old = rows.find((r) => r.id === t0.sessionId)!;
      const successor = rows.find((r) => r.id !== t0.sessionId)!;
      expect(old.revokedAt).not.toBeNull();
      expect(old.replacedBy).toBe(successor.id);
      expect(successor.familyId).toBe(t0.familyId);
      expect(successor.revokedAt).toBeNull();

      // The session is bound to the family and starts from the rights version read under the lock.
      const [portal] = await portalRowsOf(id);
      expect(portal).toMatchObject({
        method: 'password',
        refreshFamilyId: t0.familyId,
        absoluteExpiresAt: null,
        revokedAt: null,
        reportedAuthVersion: await authVersionOf(id),
      });
      const session = cookieNamed(res, SESSION_COOKIE);
      expect(session?.httpOnly).toBe(true);
      expect(cookieNamed(res, CSRF_COOKIE)?.httpOnly).toBeFalsy();
      expect((await me(session!.value)).statusCode).toBe(200);
    });

    it('leaves the old tabs working: they pick the successor from the cookie jar', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      const res = await exchange({ refresh: t0.token });
      const t1 = cookieNamed(res, 'refresh_token')!.value;

      // The old tab's next refresh carries T1 and rotates it as always.
      const next = await refresh({ refresh: t1 });
      expect(next.statusCode, next.body).toBe(200);
      expect(next.json<{ accessToken: string }>().accessToken).toEqual(expect.any(String));
      expect(cookieNamed(next, 'refresh_token')?.value).not.toBe(t1);
      // The exchange revoked no earlier session of the family: the new session still lives.
      const [portal] = await portalRowsOf(id);
      expect(portal!.revokedAt).toBeNull();
    });

    it('a live session of the same user is a no-op: 204, no rotation, no new row', async () => {
      const { id, email } = await newUser();
      const signedIn = await loginWithCookies(ctx.app, { email, password: PASSWORD });
      const refreshBefore = await refreshRowsOf(id);
      const portalBefore = await portalRowsOf(id);

      const res = await exchange({
        refresh: signedIn.refreshToken!,
        session: signedIn.sessionToken,
      });
      expect(res.statusCode, res.body).toBe(204);
      expect(res.cookies).toEqual([]);
      expect(await refreshRowsOf(id)).toEqual(refreshBefore);
      expect(await portalRowsOf(id)).toEqual(portalBefore);
    });

    it('a dead or unknown session cookie counts as absent', async () => {
      const { id, email } = await newUser();
      const dead = await loginWithCookies(ctx.app, { email, password: PASSWORD });
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ revokedAt: new Date() })
        .where(eq(ctx.schema.portalSessions.tokenHash, ctx.sha256hex(dead.sessionToken)));

      for (const session of [dead.sessionToken, 'no-such-session-token']) {
        const t0 = await unexchangedBrowser(id);
        const res = await exchange({ refresh: t0.token, session });
        expect(res.statusCode, res.body).toBe(204);
        expect(cookieNamed(res, SESSION_COOKIE)?.value).toBeTruthy();
      }
    });

    it('a live session of ANOTHER user does not block it, and the exchange replaces it', async () => {
      const mine = await newUser();
      const stranger = await newUser();
      const strangers = await loginWithCookies(ctx.app, {
        email: stranger.email,
        password: PASSWORD,
      });
      const t0 = await unexchangedBrowser(mine.id);

      const res = await exchange({ refresh: t0.token, session: strangers.sessionToken });
      expect(res.statusCode, res.body).toBe(204);
      const replaced = cookieNamed(res, SESSION_COOKIE)!.value;
      expect(replaced).not.toBe(strangers.sessionToken);
      const asMe = await me(replaced);
      expect(asMe.json<{ id: string }>().id).toBe(mine.id);
      // The cookies the browser held are overwritten, so the row they named is revoked instead of
      // living on as an orphan — after the exchange's commit and not awaited by it, because it is
      // another account's row (see `revokeReplacedPortalSession`), so the answer can come first. The
      // other account's refresh sessions and anything it holds elsewhere are not touched.
      await vi.waitFor(async () => {
        expect((await portalRowsOf(stranger.id)).every((r) => r.revokedAt !== null)).toBe(true);
      });
      expect((await me(strangers.sessionToken)).statusCode).toBe(401);
      expect((await refreshRowsOf(stranger.id)).every((r) => r.revokedAt === null)).toBe(true);
    });

    it('a live session of the same user is never revoked by the exchange: it is a no-op', async () => {
      const { id, email } = await newUser();
      const signedIn = await loginWithCookies(ctx.app, { email, password: PASSWORD });
      const res = await exchange({
        refresh: signedIn.refreshToken!,
        session: signedIn.sessionToken,
      });
      expect(res.statusCode).toBe(204);
      expect((await portalRowsOf(id)).every((r) => r.revokedAt === null)).toBe(true);
    });

    it('answers no_session without a usable refresh cookie, and clears a dead one', async () => {
      const { id } = await newUser();

      const absent = await exchange({});
      expect(absent.statusCode).toBe(401);
      expect(codeOf(absent)).toBe(PORTAL_SESSION_ERROR_CODES.noSession);
      expect(refreshTouched(absent)).toBe(false);

      const unknown = await exchange({ refresh: 'no-such-refresh-token' });
      expect(unknown.statusCode).toBe(401);
      expect(codeOf(unknown)).toBe(PORTAL_SESSION_ERROR_CODES.noSession);
      expect(refreshCleared(unknown)).toBe(true);

      const t0 = await unexchangedBrowser(id);
      await ctx.db.execute(
        sql`UPDATE refresh_sessions SET expires_at = now() - interval '1 hour' WHERE id = ${t0.sessionId}`,
      );
      const expired = await exchange({ refresh: t0.token });
      expect(expired.statusCode).toBe(401);
      expect(codeOf(expired)).toBe(PORTAL_SESSION_ERROR_CODES.noSession);
      expect(refreshCleared(expired)).toBe(true);
      expect(await portalRowsOf(id)).toEqual([]);
    });

    it('does not rotate for an account that refresh would refuse', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      await ctx.db
        .update(ctx.schema.users)
        .set({ isActive: false })
        .where(eq(ctx.schema.users.id, id));

      const res = await exchange({ refresh: t0.token });
      expect(res.statusCode).toBe(401);
      expect(refreshCleared(res)).toBe(true);
      // Nothing happened to the token: no successor, no session.
      const rows = await refreshRowsOf(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.revokedAt).toBeNull();
      expect(await portalRowsOf(id)).toEqual([]);
    });

    it('is guarded by Sec-Fetch-Site and, in production, by the exact Origin', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);

      const cross = await exchange({
        refresh: t0.token,
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      expect(cross.statusCode).toBe(403);
      expect(codeOf(cross)).toBe(PORTAL_SESSION_ERROR_CODES.crossSiteRefused);
      const same = await exchange({
        refresh: t0.token,
        headers: { 'sec-fetch-site': 'same-origin' },
      });
      expect(same.statusCode).toBe(204);

      ctx.config.isProd = true;
      ctx.config.publicOrigin = 'https://portal.test';
      const t1 = await unexchangedBrowser(id);
      for (const headers of [{ origin: 'https://evil.example' }, {}]) {
        const res = await exchange({ refresh: t1.token, headers });
        expect(res.statusCode).toBe(403);
        expect(codeOf(res)).toBe(PORTAL_SESSION_ERROR_CODES.originMismatch);
      }
      // Refused before anything was read: the token is as it was.
      expect((await refreshRowsOf(id)).find((r) => r.id === t1.sessionId)!.revokedAt).toBeNull();
    });
  });

  describe('the 30 s rule, in one place', () => {
    it('a token replaced a moment ago answers refresh_in_flight from the exchange and revokes nothing', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      // The old tab rotates T0 first.
      const rotated = await refresh({ refresh: t0.token });
      expect(rotated.statusCode).toBe(200);
      const t1 = cookieNamed(rotated, 'refresh_token')!.value;

      const res = await exchange({ refresh: t0.token });
      expect(res.statusCode).toBe(401);
      expect(codeOf(res)).toBe(PORTAL_SESSION_ERROR_CODES.refreshInFlight);
      // The cookie stays: the successor is on its way from the tab that rotated.
      expect(refreshTouched(res)).toBe(false);
      expect(await portalRowsOf(id)).toEqual([]);
      // The family is alive: T1 still rotates.
      expect((await refresh({ refresh: t1 })).statusCode).toBe(200);
      expect((await refreshRowsOf(id)).some((r) => r.revokedAt === null)).toBe(true);
    });

    it('/auth/refresh answers 503 refresh_in_flight for the same token, keeping the cookie', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      const exchanged = await exchange({ refresh: t0.token });
      const t1 = cookieNamed(exchanged, 'refresh_token')!.value;

      // An old tab that still holds T0 refreshes just after the new tab exchanged it.
      const res = await refresh({ refresh: t0.token });
      expect(res.statusCode).toBe(503);
      expect(codeOf(res)).toBe(PORTAL_SESSION_ERROR_CODES.refreshInFlight);
      expect(refreshTouched(res)).toBe(false);
      // Nothing was revoked: the exchanged session and T1 live, and T1 rotates.
      expect((await portalRowsOf(id)).every((r) => r.revokedAt === null)).toBe(true);
      expect((await refresh({ refresh: t1 })).statusCode).toBe(200);
    });

    it('a parallel exchange and old-tab rotation of one token: one wins, the other is told in flight, the family lives', async () => {
      for (let round = 0; round < 3; round += 1) {
        const { id } = await newUser();
        const t0 = await unexchangedBrowser(id);

        const [viaExchange, viaRefresh] = await Promise.all([
          exchange({ refresh: t0.token }),
          refresh({ refresh: t0.token }),
        ]);

        const exchangeWon = viaExchange.statusCode === 204;
        const refreshWon = viaRefresh.statusCode === 200;
        expect(
          exchangeWon !== refreshWon,
          `${viaExchange.statusCode} / ${viaRefresh.statusCode}`,
        ).toBe(true);
        if (exchangeWon) {
          expect(viaRefresh.statusCode).toBe(503);
          expect(codeOf(viaRefresh)).toBe(PORTAL_SESSION_ERROR_CODES.refreshInFlight);
          expect(refreshTouched(viaRefresh)).toBe(false);
        } else {
          expect(viaExchange.statusCode).toBe(401);
          expect(codeOf(viaExchange)).toBe(PORTAL_SESSION_ERROR_CODES.refreshInFlight);
          expect(refreshTouched(viaExchange)).toBe(false);
        }
        // The point of the window: the loser did not read the winner's rotation as theft.
        const rows = await refreshRowsOf(id);
        expect(rows.filter((r) => r.revokedAt === null)).toHaveLength(1);
        expect(rows.filter((r) => r.revokedAt !== null)).toHaveLength(1);
        expect((await portalRowsOf(id)).every((r) => r.revokedAt === null)).toBe(true);
      }
    });

    it('two exchanges of one token in parallel: one session, the other in flight', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      const results = await Promise.all([
        exchange({ refresh: t0.token }),
        exchange({ refresh: t0.token }),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([204, 401]);
      const loser = results.find((r) => r.statusCode === 401)!;
      expect(codeOf(loser)).toBe(PORTAL_SESSION_ERROR_CODES.refreshInFlight);
      expect(await portalRowsOf(id)).toHaveLength(1);
    });

    it('a token replaced longer ago is reuse: the family and its sessions are revoked', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      const rotated = await refresh({ refresh: t0.token });
      const t1 = cookieNamed(rotated, 'refresh_token')!.value;
      // A session of the family, exchanged from its live token.
      const bound = await exchange({ refresh: t1 });
      expect(bound.statusCode).toBe(204);
      const boundSession = cookieNamed(bound, SESSION_COOKIE)!.value;
      // T0's successor is T1: make the moment of THAT rotation old.
      await ageRefreshRow((await rowOfToken(t1)).id, 120);

      const res = await exchange({ refresh: t0.token });
      expect(res.statusCode).toBe(401);
      expect(codeOf(res)).toBe('unauthorized');
      expect(refreshCleared(res)).toBe(true);
      expect((await refreshRowsOf(id)).every((r) => r.revokedAt !== null)).toBe(true);
      expect((await portalRowsOf(id)).every((r) => r.revokedAt !== null)).toBe(true);
      expect((await me(boundSession)).statusCode).toBe(401);
    });

    it('a token revoked WITHOUT a successor is reuse, never in flight', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      // What a logout or a scope change leaves: revoked, replaced by nobody.
      await ctx.db
        .update(ctx.schema.refreshSessions)
        .set({ revokedAt: new Date() })
        .where(eq(ctx.schema.refreshSessions.id, t0.sessionId));

      const res = await exchange({ refresh: t0.token });
      expect(res.statusCode).toBe(401);
      expect(codeOf(res)).toBe('unauthorized');
      expect(await portalRowsOf(id)).toEqual([]);
    });

    it('the stolen token: the attacker exchanges it, the victim presents it later, and both die', async () => {
      const { id } = await newUser();
      const stolen = await unexchangedBrowser(id);

      // The attacker exchanges the stolen token first and holds a session and the successor T1.
      const attacker = await exchange({ refresh: stolen.token });
      expect(attacker.statusCode).toBe(204);
      const attackerSession = cookieNamed(attacker, SESSION_COOKIE)!.value;
      const attackerT1 = cookieNamed(attacker, 'refresh_token')!.value;
      expect((await me(attackerSession)).statusCode).toBe(200);

      // The victim comes back later than the 30 s window with the token the attacker already spent.
      await ageRefreshRow((await rowOfToken(attackerT1)).id, 120);
      const victim = await refresh({ refresh: stolen.token });
      expect(victim.statusCode).toBe(401);

      // Reuse revoked the family and the portal session the exchange had bound to it.
      expect((await me(attackerSession)).statusCode).toBe(401);
      expect((await refresh({ refresh: attackerT1 })).statusCode).toBe(401);
      expect((await refreshRowsOf(id)).every((r) => r.revokedAt !== null)).toBe(true);
      expect((await portalRowsOf(id)).every((r) => r.revokedAt !== null)).toBe(true);
    });
  });

  describe('/auth/refresh mints from a session cookie', () => {
    /** A session born with a family, and the refresh token of that family still live. */
    async function signedIn() {
      const user = await newUser();
      const session = await loginWithCookies(ctx.app, { email: user.email, password: PASSWORD });
      return { ...user, session };
    }

    it('with no refresh cookie at all, from a live password session: no refresh cookie, no rotation', async () => {
      const { id, session } = await signedIn();
      const refreshBefore = await refreshRowsOf(id);

      const res = await refresh({ session: session.sessionToken });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json<{ accessToken: string; user: { id: string } }>();
      expect(body.user.id).toBe(id);
      expect(refreshTouched(res)).toBe(false);
      expect(await refreshRowsOf(id)).toEqual(refreshBefore);
      // The minted token is an ordinary access token.
      const bearer = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        remoteAddress: nextAddress(),
        headers: { authorization: `Bearer ${body.accessToken}` },
      });
      expect(bearer.statusCode).toBe(200);
    });

    it('with an unknown or an expired refresh cookie, from a live session', async () => {
      const { id, session } = await signedIn();
      const unknown = await refresh({
        refresh: 'no-such-refresh-token',
        session: session.sessionToken,
      });
      expect(unknown.statusCode, unknown.body).toBe(200);
      // The dead cookie is dropped all the same, as today.
      expect(refreshCleared(unknown)).toBe(true);

      const t0 = await unexchangedBrowser(id);
      await ctx.db.execute(
        sql`UPDATE refresh_sessions SET expires_at = now() - interval '1 hour' WHERE id = ${t0.sessionId}`,
      );
      const expired = await refresh({ refresh: t0.token, session: session.sessionToken });
      expect(expired.statusCode, expired.body).toBe(200);
    });

    it('with both cookies it uses the refresh cookie first: today’s rotation', async () => {
      const { session } = await signedIn();
      const res = await refresh({ refresh: session.refreshToken!, session: session.sessionToken });
      expect(res.statusCode).toBe(200);
      expect(cookieNamed(res, 'refresh_token')?.value).toBeTruthy();
      expect(cookieNamed(res, 'refresh_token')!.value).not.toBe(session.refreshToken);
    });

    it('refuses without a live password session: none, revoked, expired, sso', async () => {
      const { id, session } = await signedIn();
      expect((await refresh({})).statusCode).toBe(401);
      expect((await refresh({ session: 'no-such-session-token' })).statusCode).toBe(401);

      const hash = ctx.sha256hex(session.sessionToken);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ idleExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(ctx.schema.portalSessions.tokenHash, hash));
      expect((await refresh({ session: session.sessionToken })).statusCode).toBe(401);

      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ idleExpiresAt: new Date(Date.now() + 3_600_000), revokedAt: new Date() })
        .where(eq(ctx.schema.portalSessions.tokenHash, hash));
      expect((await refresh({ session: session.sessionToken })).statusCode).toBe(401);

      // Never from an su10 session: the Bearer guard does not read the session row, so a token
      // minted here would dodge everything stage 3 puts on that row.
      const ssoToken = `sso-${RUN}-${seq}`;
      await ctx.db.insert(ctx.schema.portalSessions).values({
        userId: id,
        tokenHash: ctx.sha256hex(ssoToken),
        method: 'sso',
        idleExpiresAt: new Date(Date.now() + 3_600_000),
        reportedAuthVersion: await authVersionOf(id),
      });
      expect((await refresh({ session: ssoToken })).statusCode).toBe(401);
    });

    it('never after reuse detection, even with a live session of the same user', async () => {
      const { id, session } = await signedIn();
      const t0 = await unexchangedBrowser(id);
      const rotated = await refresh({ refresh: t0.token });
      await ageRefreshRow((await rowOfToken(cookieNamed(rotated, 'refresh_token')!.value)).id, 120);

      // `session` belongs to ANOTHER family of the same user and is live: reuse still gets a 401.
      const res = await refresh({ refresh: t0.token, session: session.sessionToken });
      expect(res.statusCode).toBe(401);
      expect(refreshCleared(res)).toBe(true);
    });

    it('in flight, mints only from a live session of the SAME family', async () => {
      const { id, email } = await newUser();
      const t0 = await unexchangedBrowser(id);
      const exchanged = await exchange({ refresh: t0.token });
      const bound = cookieNamed(exchanged, SESSION_COOKIE)!.value;
      // A session of the same user born with ANOTHER family (a second sign-in).
      const other = await loginWithCookies(ctx.app, { email, password: PASSWORD });

      // T0 was just replaced by the exchange. The session of its family mints; the session of
      // another family of the same user does not, and the answer is the 503.
      const minted = await refresh({ refresh: t0.token, session: bound });
      expect(minted.statusCode, minted.body).toBe(200);
      // The refresh cookie is KEPT: its successor is on its way from the tab that rotated.
      expect(refreshTouched(minted)).toBe(false);

      const foreign = await refresh({ refresh: t0.token, session: other.sessionToken });
      expect(foreign.statusCode).toBe(503);
      expect(codeOf(foreign)).toBe(PORTAL_SESSION_ERROR_CODES.refreshInFlight);
      expect(refreshTouched(foreign)).toBe(false);
    });

    it('is a cookie request: refused cross-site, and in production refused for a foreign Origin', async () => {
      const { session } = await signedIn();
      const cross = await refresh({
        session: session.sessionToken,
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      expect(cross.statusCode).toBe(403);
      expect(codeOf(cross)).toBe(PORTAL_SESSION_ERROR_CODES.crossSiteRefused);

      ctx.config.isProd = true;
      ctx.config.publicOrigin = 'https://portal.test';
      const foreign = await send('POST', '/api/v1/auth/refresh', {
        headers: { origin: 'https://evil.example' },
        session: session.sessionToken,
      });
      // In production the session cookie has another name, so this one is not even read; the
      // refusal comes from the Origin check at the top, before any cookie.
      expect(foreign.statusCode).toBe(403);
      expect(codeOf(foreign)).toBe(PORTAL_SESSION_ERROR_CODES.originMismatch);
    });

    it('slides the session like any cookie request', async () => {
      const { session } = await signedIn();
      const hash = ctx.sha256hex(session.sessionToken);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ lastActivityAt: new Date(Date.now() - 120_000) })
        .where(eq(ctx.schema.portalSessions.tokenHash, hash));
      const res = await refresh({ session: session.sessionToken });
      expect(res.statusCode).toBe(200);
      expect(cookieNamed(res, SESSION_COOKIE)).toBeDefined();
      expect(cookieNamed(res, CSRF_COOKIE)).toBeDefined();
    });
  });

  describe('the shared rotation', () => {
    it('rotateRefreshSession itself answers in flight for a token replaced a moment ago', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      await ctx.sessions.rotateRefreshSession(t0.token);
      await expect(ctx.sessions.rotateRefreshSession(t0.token)).rejects.toMatchObject({
        statusCode: 503,
        code: PORTAL_SESSION_ERROR_CODES.refreshInFlight,
        familyId: t0.familyId,
      });
      expect((await refreshRowsOf(id)).filter((r) => r.revokedAt === null)).toHaveLength(1);
    });

    it('the window is 30 s: just inside is in flight, just outside is reuse', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      const rotated = await ctx.sessions.rotateRefreshSession(t0.token);

      await ageRefreshRow(rotated.sessionId, 25);
      await expect(ctx.sessions.rotateRefreshSession(t0.token)).rejects.toMatchObject({
        statusCode: 503,
      });
      await ageRefreshRow(rotated.sessionId, 35);
      await expect(ctx.sessions.rotateRefreshSession(t0.token)).rejects.toMatchObject({
        statusCode: 401,
      });
      expect((await refreshRowsOf(id)).every((r) => r.revokedAt !== null)).toBe(true);
    });
  });

  describe('the helper agrees with the server', () => {
    it('withCookieSession builds the production names the server sets', () => {
      const session: CookieSession = withCookieSession(
        { sessionToken: 'a', csrfToken: 'b', refreshToken: null, accessToken: '' },
        true,
      );
      expect(Object.keys(session.auth().cookies)).toEqual([
        '__Host-technic_session',
        '__Host-technic_csrf',
      ]);
    });
  });
});

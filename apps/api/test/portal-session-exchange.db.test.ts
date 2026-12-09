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
  withRefreshToken,
  type CookieSession,
} from './cookie-session';

/**
 * The exchange `POST /auth/session` of stage 1b (ADR 0261, decision 10, and «The 30 s rule, in one
 * place» of decision 6), on a live schema. After 1b a refresh token is only ever CONSUMED: revoked,
 * `replaced_by` the new portal session, and the refresh cookie cleared. Nothing issues or rotates
 * one, so every refresh row here is planted (`createRefreshSession`), the way a browser that did not
 * visit during 1a still holds one.
 *
 * **The scenarios that carry the decision** are the ones where two parties present one token:
 *
 *   · two tabs of one browser exchange the same token in parallel — the loser must be told
 *     `refresh_in_flight`, and NOTHING may be revoked, or a harmless race signs the person out;
 *   · a consumed token comes back later than the window — reuse: the family's refresh rows are
 *     revoked, and the session the exchange created is NOT reached, because it has no family (the
 *     accepted price of decision 10: only tokens issued before 1b can still be consumed, they
 *     expire within 14 days, and 1c removes the exchange).
 *
 * The 30 s window is measured by the database from the consumed row's own `revoked_at`, so the
 * tests move that column instead of sleeping.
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

/** Moves the moment a token was consumed into the past: the 30 s rule measures from `revoked_at`. */
async function ageConsumption(sessionId: string, seconds: number): Promise<void> {
  await ctx.db.execute(
    sql`UPDATE refresh_sessions SET revoked_at = now() - ${seconds}::double precision * interval '1 second' WHERE id = ${sessionId}`,
  );
}

async function refreshRowById(id: string) {
  const [row] = await ctx.db
    .select()
    .from(ctx.schema.refreshSessions)
    .where(eq(ctx.schema.refreshSessions.id, id));
  return row!;
}

/** A browser that holds only a refresh cookie issued before stage 1b: the one case the exchange serves. */
async function unexchangedBrowser(userId: string, familyId?: string) {
  return ctx.sessions.createRefreshSession(userId, { familyId });
}

describe.skipIf(!DB_URL)('the exchange of a refresh cookie (ADR 0261, decisions 6 and 10)', () => {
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

  async function signIn(email: string): Promise<CookieSession> {
    return loginWithCookies(ctx.app, { email, password: PASSWORD });
  }

  describe('the exchange', () => {
    it('consumes the token, creates a session without a family and issues no refresh token', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);

      const res = await exchange({ refresh: t0.token });
      expect(res.statusCode, res.body).toBe(204);
      expect(res.body).toBe('');

      // The refresh cookie is told to go away and no successor exists: one row, now used up.
      expect(refreshCleared(res)).toBe(true);
      const rows = await refreshRowsOf(id);
      expect(rows).toHaveLength(1);
      const [portal] = await portalRowsOf(id);
      expect(rows[0]).toMatchObject({ id: t0.sessionId, replacedBy: portal!.id });
      expect(rows[0]!.revokedAt).not.toBeNull();

      // The session has no family (decision 1: «NULL from stage 1b on») and starts from the rights
      // version read under the lock.
      expect(portal).toMatchObject({
        method: 'password',
        refreshFamilyId: null,
        absoluteExpiresAt: null,
        revokedAt: null,
        reportedAuthVersion: await authVersionOf(id),
      });
      const session = cookieNamed(res, SESSION_COOKIE);
      expect(session?.httpOnly).toBe(true);
      expect(cookieNamed(res, CSRF_COOKIE)?.httpOnly).toBeFalsy();
      expect((await me(session!.value)).statusCode).toBe(200);
    });

    it('stamps the consumption with the database clock, which the 30 s rule then reads', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      await exchange({ refresh: t0.token });
      // `revoked_at` is `now()` of the database, not a timestamp of the app: an app instance whose
      // clock is off would otherwise move the edge of the window.
      const age = await ctx.db.execute<{ seconds: number }>(
        sql`SELECT extract(epoch FROM now() - revoked_at)::float8 AS seconds FROM refresh_sessions WHERE id = ${t0.sessionId}`,
      );
      expect(age.rows[0]!.seconds).toBeGreaterThanOrEqual(0);
      expect(age.rows[0]!.seconds).toBeLessThan(30);
    });

    it('a live session of the same user is a no-op that still consumes the token', async () => {
      const { id, email } = await newUser();
      const signedIn = await signIn(email);
      // A browser that held a refresh cookie from before 1b and a session from this one.
      const t0 = await unexchangedBrowser(id);
      const portalBefore = await portalRowsOf(id);
      const live = portalBefore[0]!;

      const res = await exchange({ refresh: t0.token, session: signedIn.sessionToken });
      expect(res.statusCode, res.body).toBe(204);
      // Nothing but the refresh cookie is touched: no session cookie, no new row.
      expect(res.cookies.map((c) => c.name)).toEqual(['refresh_token']);
      expect(refreshCleared(res)).toBe(true);
      expect(await portalRowsOf(id)).toEqual(portalBefore);
      // The token is used up: revoked, `replaced_by` the live session it made unnecessary, and it is
      // no longer theft surface.
      const row = await refreshRowById(t0.sessionId);
      expect(row.revokedAt).not.toBeNull();
      expect(row.replacedBy).toBe(live.id);
      // The session itself is never revoked by the exchange.
      expect((await me(signedIn.sessionToken)).statusCode).toBe(200);
    });

    it('the no-op leaves an already revoked or expired token as it is, and still clears the cookie', async () => {
      const { id, email } = await newUser();
      const signedIn = await signIn(email);

      const revoked = await unexchangedBrowser(id);
      await ctx.db
        .update(ctx.schema.refreshSessions)
        .set({ revokedAt: new Date(Date.now() - 3_600_000) })
        .where(eq(ctx.schema.refreshSessions.id, revoked.sessionId));
      const expired = await unexchangedBrowser(id);
      await ctx.db.execute(
        sql`UPDATE refresh_sessions SET expires_at = now() - interval '1 hour' WHERE id = ${expired.sessionId}`,
      );
      const before = await refreshRowsOf(id);

      for (const token of [revoked.token, expired.token]) {
        const res = await exchange({ refresh: token, session: signedIn.sessionToken });
        expect(res.statusCode, res.body).toBe(204);
        expect(refreshCleared(res)).toBe(true);
      }
      // No reuse verdict is passed where the browser holds a live session of the same account.
      expect(await refreshRowsOf(id)).toEqual(before);
      expect((await me(signedIn.sessionToken)).statusCode).toBe(200);
    });

    it('a dead or unknown session cookie counts as absent', async () => {
      const { id, email } = await newUser();
      const dead = await signIn(email);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ revokedAt: new Date() })
        .where(eq(ctx.schema.portalSessions.tokenHash, ctx.sha256hex(dead.sessionToken)));

      for (const session of [dead.sessionToken, 'no-such-session-token']) {
        const t0 = await unexchangedBrowser(id);
        const res = await exchange({ refresh: t0.token, session });
        expect(res.statusCode, res.body).toBe(204);
        expect(cookieNamed(res, SESSION_COOKIE)?.value).toBeTruthy();
        expect(refreshCleared(res)).toBe(true);
      }
    });

    it('a live session of ANOTHER user does not block it, and the exchange replaces it', async () => {
      const mine = await newUser();
      const stranger = await newUser();
      const strangers = await signIn(stranger.email);
      const t0 = await unexchangedBrowser(mine.id);
      // The stranger's own refresh token, held by someone else: untouched by this exchange.
      const strangersRefresh = await unexchangedBrowser(stranger.id);

      const res = await exchange({ refresh: t0.token, session: strangers.sessionToken });
      expect(res.statusCode, res.body).toBe(204);
      const replaced = cookieNamed(res, SESSION_COOKIE)!.value;
      expect(replaced).not.toBe(strangers.sessionToken);
      const asMe = await me(replaced);
      expect(asMe.json<{ id: string }>().id).toBe(mine.id);
      // The cookies the browser held are overwritten, so the row they named is revoked instead of
      // living on as an orphan — after the exchange's commit and not awaited by it, because it is
      // another account's row (see `revokeReplacedPortalSession`), so the answer can come first. The
      // other account's refresh sessions are not touched.
      await vi.waitFor(async () => {
        expect((await portalRowsOf(stranger.id)).every((r) => r.revokedAt !== null)).toBe(true);
      });
      expect((await me(strangers.sessionToken)).statusCode).toBe(401);
      expect((await refreshRowById(strangersRefresh.sessionId)).revokedAt).toBeNull();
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

    it('consumes nothing for an account that is refused', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      await ctx.db
        .update(ctx.schema.users)
        .set({ isActive: false })
        .where(eq(ctx.schema.users.id, id));

      const res = await exchange({ refresh: t0.token });
      expect(res.statusCode).toBe(401);
      expect(refreshCleared(res)).toBe(true);
      // Nothing happened to the token: not consumed, no session.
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
      expect((await refreshRowById(t0.sessionId)).revokedAt).toBeNull();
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
      expect((await refreshRowById(t1.sessionId)).revokedAt).toBeNull();
    });
  });

  describe('the 30 s rule, measured from the consumption', () => {
    it('a token consumed a moment ago answers refresh_in_flight and revokes nothing', async () => {
      const { id } = await newUser();
      const family = randomUUID();
      const t0 = await unexchangedBrowser(id, family);
      // A live sibling of the family: reuse would revoke it, in flight must not.
      const sibling = await unexchangedBrowser(id, family);
      const first = await exchange({ refresh: t0.token });
      expect(first.statusCode).toBe(204);
      const winner = cookieNamed(first, SESSION_COOKIE)!.value;
      const consumedAt = (await refreshRowById(t0.sessionId)).revokedAt;

      // The second tab of the same browser sent the same cookie before it saw the winner's answer.
      const res = await exchange({ refresh: t0.token });
      expect(res.statusCode).toBe(401);
      expect(codeOf(res)).toBe(PORTAL_SESSION_ERROR_CODES.refreshInFlight);
      expect(refreshTouched(res)).toBe(false);
      expect(res.cookies.map((c) => c.name)).toEqual([]);

      // Nothing was revoked or issued by it.
      expect((await refreshRowById(sibling.sessionId)).revokedAt).toBeNull();
      expect((await refreshRowById(t0.sessionId)).revokedAt).toEqual(consumedAt);
      expect(await portalRowsOf(id)).toHaveLength(1);
      expect((await me(winner)).statusCode).toBe(200);
    });

    it('the window is 30 s: just inside is in flight, just outside is reuse', async () => {
      const { id } = await newUser();
      const family = randomUUID();
      const t0 = await unexchangedBrowser(id, family);
      const sibling = await unexchangedBrowser(id, family);
      expect((await exchange({ refresh: t0.token })).statusCode).toBe(204);

      await ageConsumption(t0.sessionId, 25);
      const inside = await exchange({ refresh: t0.token });
      expect(inside.statusCode).toBe(401);
      expect(codeOf(inside)).toBe(PORTAL_SESSION_ERROR_CODES.refreshInFlight);
      expect((await refreshRowById(sibling.sessionId)).revokedAt).toBeNull();

      await ageConsumption(t0.sessionId, 35);
      const outside = await exchange({ refresh: t0.token });
      expect(outside.statusCode).toBe(401);
      expect(codeOf(outside)).toBe('unauthorized');
      expect(refreshCleared(outside)).toBe(true);
      // The family's refresh rows are revoked by reuse.
      expect((await refreshRowById(sibling.sessionId)).revokedAt).not.toBeNull();
    });

    it('reuse revokes the family rows and no portal session the exchange created', async () => {
      const { id } = await newUser();
      const family = randomUUID();
      const t0 = await unexchangedBrowser(id, family);
      const sibling = await unexchangedBrowser(id, family);
      const bystander = await unexchangedBrowser(id);
      const first = await exchange({ refresh: t0.token });
      const session = cookieNamed(first, SESSION_COOKIE)!.value;
      await ageConsumption(t0.sessionId, 120);

      const res = await exchange({ refresh: t0.token });
      expect(res.statusCode).toBe(401);
      expect(codeOf(res)).toBe('unauthorized');
      expect(refreshCleared(res)).toBe(true);
      expect((await refreshRowById(sibling.sessionId)).revokedAt).not.toBeNull();
      // Another browser of the same person is another family: untouched.
      expect((await refreshRowById(bystander.sessionId)).revokedAt).toBeNull();
      // The session born from the consumed token has no family, so nothing reaches it: the accepted
      // price of decision 10.
      expect((await portalRowsOf(id)).every((r) => r.revokedAt === null)).toBe(true);
      expect((await me(session)).statusCode).toBe(200);
    });

    it('reuse still reaches a session born WITH the family (a stage 1a session)', async () => {
      const { id, email } = await newUser();
      const family = randomUUID();
      const t0 = await unexchangedBrowser(id, family);
      // What 1a login recorded: the session is bound to the family of the refresh token.
      const bound = await signIn(email);
      await ctx.db
        .update(ctx.schema.portalSessions)
        .set({ refreshFamilyId: family })
        .where(eq(ctx.schema.portalSessions.tokenHash, ctx.sha256hex(bound.sessionToken)));
      const other = await signIn(email);
      // Consume T0 from a session-less browser and let the window pass.
      expect((await exchange({ refresh: t0.token })).statusCode).toBe(204);
      await ageConsumption(t0.sessionId, 120);

      const res = await exchange({ refresh: t0.token });
      expect(res.statusCode).toBe(401);
      expect((await me(bound.sessionToken)).statusCode).toBe(401);
      expect((await me(other.sessionToken)).statusCode).toBe(200);
    });

    it('a token revoked WITHOUT a successor is reuse, never in flight', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      // What a logout or a scope change leaves: revoked a moment ago, replaced by nobody.
      await ctx.db
        .update(ctx.schema.refreshSessions)
        .set({ revokedAt: new Date() })
        .where(eq(ctx.schema.refreshSessions.id, t0.sessionId));

      const res = await exchange({ refresh: t0.token });
      expect(res.statusCode).toBe(401);
      expect(codeOf(res)).toBe('unauthorized');
      expect(await portalRowsOf(id)).toEqual([]);
    });

    it('a token rotated by a 1a client is measured from its own revoked_at too', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);
      // What the 1a rotation left: revoked, with a refresh row as its successor.
      const successor = await unexchangedBrowser(id, t0.familyId);
      await ctx.db
        .update(ctx.schema.refreshSessions)
        .set({ revokedAt: new Date(), replacedBy: successor.sessionId })
        .where(eq(ctx.schema.refreshSessions.id, t0.sessionId));

      const inside = await exchange({ refresh: t0.token });
      expect(inside.statusCode).toBe(401);
      expect(codeOf(inside)).toBe(PORTAL_SESSION_ERROR_CODES.refreshInFlight);
      expect((await refreshRowById(successor.sessionId)).revokedAt).toBeNull();

      await ageConsumption(t0.sessionId, 120);
      const outside = await exchange({ refresh: t0.token });
      expect(outside.statusCode).toBe(401);
      expect(codeOf(outside)).toBe('unauthorized');
      expect((await refreshRowById(successor.sessionId)).revokedAt).not.toBeNull();
    });

    it('two exchanges of one token in parallel: one session, the other in flight', async () => {
      for (let round = 0; round < 3; round += 1) {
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
        expect((await portalRowsOf(id)).every((r) => r.revokedAt === null)).toBe(true);
      }
    });

    it('the stolen token: the thief consumes it first, the owner is told in flight, then it is reuse', async () => {
      const { id } = await newUser();
      const stolen = await unexchangedBrowser(id);
      const sibling = await unexchangedBrowser(id, stolen.familyId);

      const thief = await exchange({ refresh: stolen.token });
      expect(thief.statusCode).toBe(204);
      const thiefSession = cookieNamed(thief, SESSION_COOKIE)!.value;

      // The owner's browser comes back with the same cookie within the window: in flight, no harm.
      const early = await exchange({ refresh: stolen.token });
      expect(codeOf(early)).toBe(PORTAL_SESSION_ERROR_CODES.refreshInFlight);
      expect((await refreshRowById(sibling.sessionId)).revokedAt).toBeNull();

      // Later it is reuse: the family's refresh rows die, the refresh path is closed for good. The
      // thief's session is not reached — it has no family. That is the price decision 10 accepts.
      await ageConsumption(stolen.sessionId, 120);
      const late = await exchange({ refresh: stolen.token });
      expect(late.statusCode).toBe(401);
      expect((await refreshRowById(sibling.sessionId)).revokedAt).not.toBeNull();
      expect((await me(thiefSession)).statusCode).toBe(200);
    });
  });

  describe('the consume at the module level', () => {
    it('the exchange names its outcomes: exchanged, in_flight, reused, unknown, expired', async () => {
      const { id } = await newUser();
      const t0 = await unexchangedBrowser(id);

      const exchanged = await ctx.sessions.exchangeRefreshForPortalSession(t0.token);
      expect(exchanged.kind).toBe('exchanged');
      expect(await ctx.sessions.exchangeRefreshForPortalSession(t0.token)).toEqual({
        kind: 'in_flight',
      });
      await ageConsumption(t0.sessionId, 120);
      expect(await ctx.sessions.exchangeRefreshForPortalSession(t0.token)).toEqual({
        kind: 'reused',
      });
      expect(await ctx.sessions.exchangeRefreshForPortalSession('no-such-token')).toEqual({
        kind: 'unknown',
      });

      const old = await unexchangedBrowser(id);
      await ctx.db.execute(
        sql`UPDATE refresh_sessions SET expires_at = now() - interval '1 hour' WHERE id = ${old.sessionId}`,
      );
      expect(await ctx.sessions.exchangeRefreshForPortalSession(old.token)).toEqual({
        kind: 'expired',
      });
    });

    it('consumeRefreshToken consumes a live token only', async () => {
      const { id, email } = await newUser();
      const live = await signIn(email);
      const portalId = (await portalRowsOf(id))[0]!.id;
      const t0 = await unexchangedBrowser(id);

      await ctx.sessions.consumeRefreshToken(t0.token, portalId);
      const consumed = await refreshRowById(t0.sessionId);
      expect(consumed.replacedBy).toBe(portalId);
      expect(consumed.revokedAt).not.toBeNull();

      // A second call leaves the first moment of consumption as it was.
      await ageConsumption(t0.sessionId, 90);
      const aged = (await refreshRowById(t0.sessionId)).revokedAt;
      await ctx.sessions.consumeRefreshToken(t0.token, randomUUID());
      expect(await refreshRowById(t0.sessionId)).toMatchObject({
        revokedAt: aged,
        replacedBy: portalId,
      });
      // An unknown token is no error.
      await ctx.sessions.consumeRefreshToken('no-such-token', portalId);
      expect((await me(live.sessionToken)).statusCode).toBe(200);
    });
  });

  describe('the helper agrees with the server', () => {
    it('withCookieSession builds the production names the server sets', () => {
      const session: CookieSession = withCookieSession(
        { sessionToken: 'a', csrfToken: 'b', refreshToken: null },
        true,
      );
      expect(Object.keys(session.auth().cookies)).toEqual([
        '__Host-technic_session',
        '__Host-technic_csrf',
      ]);
    });

    it('withRefreshToken adds the refresh cookie an old browser holds, on request only', () => {
      const base = withCookieSession({ sessionToken: 'a', csrfToken: 'b' }, false);
      const held = withRefreshToken(base, 'r');
      expect(Object.keys(held.auth().cookies)).toEqual(['technic_session', 'technic_csrf']);
      expect(held.auth({ refresh: true }).cookies.refresh_token).toBe('r');
    });
  });
});

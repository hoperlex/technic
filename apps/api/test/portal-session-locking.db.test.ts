import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values are taken by `await import` after the environment is set.
import type { db as AppDb } from '../src/db/client';
import type * as SchemaNs from '../src/db/schema';
import type * as SessionsNs from '../src/auth/sessions';

/**
 * Lock order of the session tables (ADR 0261, decision 1), as pairs of real transactions. The
 * order is `users` → `refresh_sessions` → `portal_sessions`; this file proves two different things
 * about it, and the pairs of each kind hold a different row.
 *
 * **1. `users` first — pairs on the account row.** The holder keeps the account row; a scope change
 * (`auth_version + 1` and, in the SAME transaction, `revokeAllForUsersTx`, as a department-sites
 * edit does) and one session path queue behind it. Sign-in (both orders of arrival), the exchange
 * (both orders), reuse detection and logout are each paired with the scope change. Every one of
 * these pairs serializes on the `users` row, so they prove that each path TAKES that lock before
 * it touches a session table, and that its end state is right. They cannot show the order of the
 * two session tables: the account lock hides it.
 *
 * **2. `refresh_sessions` before `portal_sessions` — pairs on a refresh row.** The holder keeps the
 * live refresh row of a family, NOT the account row, so `users` is not what the rivals wait for.
 * Reuse detection and logout are each paired with the post-commit `revokeAllForUser`, in both
 * orders. A path that updated the portal table first would hold a portal row while it waits for the
 * refresh row, and the rival, served first, would then need that portal row: a deadlock, which
 * PostgreSQL breaks by rolling one side back, and which the person sees as a random 500. Both
 * orders are needed, because each reveals a different path with the wrong order.
 *
 * **3. Logout of two accounts.** A refresh cookie of one account with a session cookie of another is
 * finished account by account, not in one transaction that would lock two `users` rows: the first
 * account's revoke is committed while the second waits.
 *
 * **4. The previous session of ANOTHER account.** Sign-in and the exchange end the session the
 * request's cookie still names. When it is another account's, they must not touch it inside the
 * transaction that holds the signing-in account's `users` row: a directory import (one transaction
 * over many departments, `users` rows first and then their sessions in both tables) can hold that
 * other account's portal row and wait for ours, while we hold ours and wait for theirs. The holder
 * keeps the other account's PORTAL row; the sign-in (and the exchange) must complete without waiting
 * for it, and the revoke must land after the holder lets go.
 *
 * **What is NOT proved.** The post-commit race of `revokeAllForUser` with a sign-in whose password
 * check ran before it (ADR 0261, decision 1, «One exception, old and unchanged»): that path takes no
 * `users` lock by design. Neither is the database-wide deadlock counter compared — it is shared by
 * every db test file running against the same database. Per pair the assertion is that neither side
 * died with `40P01` or any other error and that the end state keeps the promise "after a scope
 * change or a family revoke no session is alive unless it was born after it".
 *
 * **How a pair is synchronized — and why not `pg_sleep`.** A third session holds the row; both
 * rivals park on their first lock; a barrier waits (by `pg_blocking_pids`, so it counts only the
 * waiters of THIS holder) until both queue; the holder is released. The queue is FIFO, so who wins
 * is who was started first, not who was lucky. The technique is the one of
 * `session-locking.db.test.ts`, which has the full argument.
 *
 * Run (the migrations are applied by the test itself):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/technic_test \
 *     pnpm check:db portal-session-locking
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const EMAIL_PREFIX = 'db-portal-session-locking';
const RUN = `${Date.now().toString(36)}${randomUUID().slice(0, 4)}`.replace(/[^a-z0-9]/gu, '');
const BLOCK_TIMEOUT_MS = 15_000;
/** Above the barrier's own deadline, so a path that never queues fails with the barrier's message, not a bare timeout. */
const TEST_TIMEOUT_MS = 60_000;

interface Ctx {
  db: typeof AppDb;
  /** A second pool for the scope change: through the application's pool it would queue behind the rival. */
  sideDb: typeof AppDb;
  schema: typeof SchemaNs;
  sessions: typeof SessionsNs;
  closeDb: () => Promise<void>;
  closeSide: () => Promise<void>;
}

let ctx: Ctx;
let seq = 0;

function prepareEnv(databaseUrl: string): void {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  process.env.DATABASE_URL = databaseUrl;
  process.env.PUBLIC_ORIGIN ??= 'http://localhost:5173';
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
  await db.execute(sql`DELETE FROM users WHERE email LIKE ${`${EMAIL_PREFIX}%`}`);
}

async function newUser(): Promise<string> {
  seq += 1;
  const [created] = await ctx.db
    .insert(ctx.schema.users)
    .values({
      email: `${EMAIL_PREFIX}-${RUN}-${seq}@example.invalid`,
      lastName: 'Тестовый',
      firstName: 'Держатель',
      middleName: 'Порталов',
      passwordHash: 'db-test-not-a-hash',
      role: 'mechanic',
      isActive: true,
      emailVerifiedAt: new Date(),
    })
    .returning({ id: ctx.schema.users.id });
  return created!.id;
}

async function liveCounts(userId: string): Promise<{ refresh: number; portal: number }> {
  const res = await ctx.db.execute<{ refresh: number; portal: number }>(sql`
    SELECT
      (SELECT count(*) FROM refresh_sessions WHERE user_id = ${userId} AND revoked_at IS NULL)::int AS refresh,
      (SELECT count(*) FROM portal_sessions WHERE user_id = ${userId} AND revoked_at IS NULL)::int AS portal`);
  return { refresh: Number(res.rows[0]!.refresh), portal: Number(res.rows[0]!.portal) };
}

/** An account edit that bumps the counter and revokes the sessions in one transaction. */
async function changeScope(userId: string): Promise<void> {
  await ctx.sideDb.transaction(async (tx) => {
    await tx
      .update(ctx.schema.users)
      .set({ authVersion: sql`${ctx.schema.users.authVersion} + 1`, updatedAt: new Date() })
      .where(eq(ctx.schema.users.id, userId));
    await ctx.sessions.revokeAllForUsersTx(tx, [userId]);
  });
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The row a holder keeps: an account, or a refresh session. A closed list, so it is safe in SQL. */
interface HolderTarget {
  table: 'users' | 'refresh_sessions' | 'portal_sessions';
  id: string;
  /** Default `FOR NO KEY UPDATE`; `FOR UPDATE` is the strongest lock a revoke can meet. */
  lock?: 'FOR NO KEY UPDATE' | 'FOR UPDATE';
}

/** A third session that holds a row while the rivals queue behind it. */
async function openHolder(
  target: HolderTarget,
): Promise<{ pid: number; release: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
  const pid = Number(
    (await client.query<{ pid: string }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid,
  );
  await client.query('BEGIN');
  // `FOR NO KEY UPDATE` is what an `UPDATE` of the row takes: it conflicts with the `FOR SHARE` of
  // issuing sessions and with the update of a revoke, and not with the `FOR KEY SHARE` of the
  // foreign keys, so it parks the code under test on ITS lock and not on a foreign-key check.
  await client.query(
    `SELECT id FROM ${target.table} WHERE id = $1 ${target.lock ?? 'FOR NO KEY UPDATE'}`,
    [target.id],
  );
  let closed = false;
  return {
    pid,
    release: async () => {
      if (closed) return;
      closed = true;
      try {
        await client.query('COMMIT');
      } finally {
        await client.end();
      }
    },
  };
}

/** Waits until `expected` sessions queue behind the holder — counting only this holder's waiters. */
async function waitBlockedBy(pid: number, expected: number, what: string): Promise<void> {
  const deadline = Date.now() + BLOCK_TIMEOUT_MS;
  for (;;) {
    const rows = await ctx.db.execute<{ n: number }>(sql`
      WITH RECURSIVE waiters AS (
        SELECT a.pid FROM pg_stat_activity a
        WHERE a.datname = current_database() AND ${pid} = ANY(pg_blocking_pids(a.pid))
        UNION
        SELECT a.pid FROM pg_stat_activity a
        JOIN waiters w ON w.pid = ANY(pg_blocking_pids(a.pid))
        WHERE a.datname = current_database()
      )
      SELECT count(*)::int AS n FROM waiters`);
    const seen = Number(rows.rows[0]!.n);
    if (seen >= expected) return;
    if (Date.now() > deadline) {
      throw new Error(
        `${what}: expected ${expected} sessions to queue behind the held row, saw ${seen}. ` +
          'A path that does not take that lock does not queue: on the account row it inserts its ' +
          'session past the snapshot of the scope change (no FOR SHARE), on a refresh row it ' +
          'revokes without waiting for it.',
      );
    }
    await wait(25);
  }
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Observes a promise from the moment it is created, so a refusal cannot escape as unhandled. */
function capture<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ ok: true, value }) as const,
    (error: unknown) => ({ ok: false, error }) as const,
  );
}

/** A broken deadlock, found along the `cause` chain: drizzle wraps the driver's error. */
function deadlockOf(error: unknown): string | null {
  for (let cur: unknown = error, depth = 0; cur && depth < 5; depth += 1) {
    const e = cur as { code?: unknown; message?: unknown; cause?: unknown };
    if (e.code === '40P01') return String(e.message ?? 'deadlock detected');
    if (typeof e.message === 'string' && /deadlock detected/iu.test(e.message)) return e.message;
    cur = e.cause;
  }
  return null;
}

/**
 * Runs two operations against one held row (an account by default): both queue behind the holder in
 * the order given, the holder is released, and both outcomes are returned. `first` queues first and
 * so is served first.
 */
async function race<A, B>(
  target: string | HolderTarget,
  first: () => Promise<A>,
  second: () => Promise<B>,
  what: string,
): Promise<{ first: Outcome<A>; second: Outcome<B> }> {
  const holder = await openHolder(
    typeof target === 'string' ? { table: 'users', id: target } : target,
  );
  try {
    const a = capture(first());
    await waitBlockedBy(holder.pid, 1, `${what}: first`);
    const b = capture(second());
    await waitBlockedBy(holder.pid, 2, `${what}: second`);
    await holder.release();
    return { first: await a, second: await b };
  } finally {
    await holder.release();
  }
}

function expectNoDeadlock(label: string, outcome: Outcome<unknown>): void {
  if (outcome.ok) return;
  const dead = deadlockOf(outcome.error);
  expect(dead, `${label} was a deadlock victim: ${dead}`).toBeNull();
}

describe.skipIf(!DB_URL)('portal sessions in the lock order of ADR 0261', () => {
  beforeAll(async () => {
    prepareEnv(DB_URL!);
    await migrate(DB_URL!);
    const { db, closeDb } = await import('../src/db/client');
    const schema = await import('../src/db/schema');
    const sessions = await import('../src/auth/sessions');
    // The same schema and `casing` as the application's pool: `revokeAllForUsersTx` takes a
    // transaction of exactly that type.
    const sidePool = new pg.Pool({ connectionString: DB_URL!, max: 6 });
    const sideDb = drizzle(sidePool, { schema, casing: 'snake_case' });
    ctx = { db, sideDb, schema, sessions, closeDb, closeSide: () => sidePool.end() };
    await cleanup(db);
  }, 180_000);

  afterAll(async () => {
    if (!ctx) return;
    await cleanup(ctx.db);
    await ctx.closeSide();
    await ctx.closeDb();
  });

  it(
    'sign-in queued first is served first and then revoked by the scope change',
    async () => {
      const userId = await newUser();
      const { first, second } = await race(
        userId,
        () => ctx.sessions.issueSignInSessions(userId),
        () => changeScope(userId),
        'sign-in, then scope change',
      );
      expectNoDeadlock('sign-in', first);
      expectNoDeadlock('scope change', second);
      expect(first.ok, String(!first.ok && first.error)).toBe(true);
      expect(second.ok, String(!second.ok && second.error)).toBe(true);
      // The scope change waited for the sign-in's commit and then revoked what it had just made — in
      // BOTH tables. A portal session surviving here is the cookie-session form of the old promise
      // "all sessions are revoked".
      expect(await liveCounts(userId)).toEqual({ refresh: 0, portal: 0 });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'sign-in queued after the scope change creates its sessions after it, on the new version',
    async () => {
      const userId = await newUser();
      const { first, second } = await race(
        userId,
        () => changeScope(userId),
        () => ctx.sessions.issueSignInSessions(userId),
        'scope change, then sign-in',
      );
      expectNoDeadlock('scope change', first);
      expectNoDeadlock('sign-in', second);
      expect(first.ok, String(!first.ok && first.error)).toBe(true);
      expect(second.ok, String(!second.ok && second.error)).toBe(true);
      expect(await liveCounts(userId)).toEqual({ refresh: 1, portal: 1 });
      // The version was read under the lock, after the change: the new tab was told the NEW rights, so
      // it does not start with a rights-changed header it can do nothing about.
      const [row] = await ctx.db
        .select({ reported: ctx.schema.portalSessions.reportedAuthVersion })
        .from(ctx.schema.portalSessions)
        .where(eq(ctx.schema.portalSessions.userId, userId));
      const [user] = await ctx.db
        .select({ authVersion: ctx.schema.users.authVersion })
        .from(ctx.schema.users)
        .where(eq(ctx.schema.users.id, userId));
      expect(row!.reported).toBe(user!.authVersion);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'reuse detection against a scope change: no deadlock, nothing left alive',
    async () => {
      const userId = await newUser();
      const issued = await ctx.sessions.issueSignInSessions(userId);
      // The first rotation replaces the token; presenting the old one afterwards is reuse.
      const rotated = await ctx.sessions.rotateRefreshSession(issued.refresh.token);
      // Replayed later than the 30 s window of ADR 0261, or it would be a parallel rotation.
      await ctx.db.execute(
        sql`UPDATE refresh_sessions SET created_at = now() - interval '2 minutes' WHERE id = ${rotated.sessionId}`,
      );
      const { first, second } = await race(
        userId,
        () => ctx.sessions.rotateRefreshSession(issued.refresh.token),
        () => changeScope(userId),
        'reuse detection, then scope change',
      );
      expectNoDeadlock('reuse detection', first);
      expectNoDeadlock('scope change', second);
      // Reuse is answered with a 401 by design; the point is that it is not a 500.
      expect(!first.ok && (first.error as { statusCode?: number }).statusCode).toBe(401);
      expect(second.ok, String(!second.ok && second.error)).toBe(true);
      expect(await liveCounts(userId)).toEqual({ refresh: 0, portal: 0 });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'exchange queued first is served first and then revoked by the scope change',
    async () => {
      const userId = await newUser();
      // A browser with a refresh cookie and no session: the exchange takes `users`, then the
      // refresh table (the rotation), then inserts the portal session — in that order.
      const t0 = await ctx.sessions.createRefreshSession(userId);
      const { first, second } = await race(
        userId,
        () => ctx.sessions.exchangeRefreshForPortalSession(t0.token),
        () => changeScope(userId),
        'exchange, then scope change',
      );
      expectNoDeadlock('exchange', first);
      expectNoDeadlock('scope change', second);
      expect(first.ok && first.value.kind, String(!first.ok && first.error)).toBe('exchanged');
      expect(second.ok, String(!second.ok && second.error)).toBe(true);
      // Both the successor and the session the exchange had just made are revoked by the change.
      expect(await liveCounts(userId)).toEqual({ refresh: 0, portal: 0 });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'exchange queued after the scope change finds the token revoked and creates nothing',
    async () => {
      const userId = await newUser();
      const t0 = await ctx.sessions.createRefreshSession(userId);
      const { first, second } = await race(
        userId,
        () => changeScope(userId),
        () => ctx.sessions.exchangeRefreshForPortalSession(t0.token),
        'scope change, then exchange',
      );
      expectNoDeadlock('scope change', first);
      expectNoDeadlock('exchange', second);
      expect(first.ok, String(!first.ok && first.error)).toBe(true);
      // Revoked without a successor, which the 30 s rule never forgives: reuse, and no new session.
      expect(second.ok && second.value.kind, String(!second.ok && second.error)).toBe('reused');
      expect(await liveCounts(userId)).toEqual({ refresh: 0, portal: 0 });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'logout against a scope change: no deadlock, nothing left alive',
    async () => {
      const userId = await newUser();
      const issued = await ctx.sessions.issueSignInSessions(userId);
      const { first, second } = await race(
        userId,
        () =>
          ctx.sessions.revokeSessionsOnLogout({
            refresh: issued.refresh.token,
            portal: issued.portal.token,
          }),
        () => changeScope(userId),
        'logout, then scope change',
      );
      expectNoDeadlock('logout', first);
      expectNoDeadlock('scope change', second);
      expect(first.ok, String(!first.ok && first.error)).toBe(true);
      expect(second.ok, String(!second.ok && second.error)).toBe(true);
      expect(await liveCounts(userId)).toEqual({ refresh: 0, portal: 0 });
    },
    TEST_TIMEOUT_MS,
  );
  /**
   * A family with a live successor that is old enough for the old token to count as stolen, plus a
   * session of another family of the same account (what a second browser would hold).
   */
  async function familyWithLiveRow(userId: string) {
    const issued = await ctx.sessions.issueSignInSessions(userId);
    const live = await ctx.sessions.rotateRefreshSession(issued.refresh.token);
    // Replayed later than the 30 s window of ADR 0261, or the replay would be a parallel rotation.
    await ctx.db.execute(
      sql`UPDATE refresh_sessions SET created_at = now() - interval '2 minutes' WHERE id = ${live.sessionId}`,
    );
    await ctx.sessions.issueSignInSessions(userId);
    return { stolen: issued.refresh.token, liveRefresh: live, portal: issued.portal };
  }

  type SecondLevelPath = 'reuse' | 'logout' | 'revokeAll';
  const SECOND_LEVEL_PAIRS: [SecondLevelPath, SecondLevelPath][] = [
    ['reuse', 'revokeAll'],
    ['revokeAll', 'reuse'],
    ['logout', 'revokeAll'],
    ['revokeAll', 'logout'],
  ];

  /**
   * The holder keeps the LIVE REFRESH ROW, not the account: every path below meets it only in the
   * refresh table (the account lock is shared and free), so what is measured is the order of the
   * two session tables. Each path then goes on to the portal table; the one served first holds the
   * refresh row while it takes the portal rows, and the one served second must not hold a portal
   * row it will need the refresh row after.
   */
  it.each(SECOND_LEVEL_PAIRS)(
    'on the refresh row, %s then %s: no deadlock, nothing left alive',
    async (firstPath, secondPath) => {
      const userId = await newUser();
      const family = await familyWithLiveRow(userId);
      const run = (path: SecondLevelPath): (() => Promise<unknown>) => {
        switch (path) {
          case 'reuse':
            return () => ctx.sessions.rotateRefreshSession(family.stolen);
          case 'logout':
            return () =>
              ctx.sessions.revokeSessionsOnLogout({
                refresh: family.liveRefresh.token,
                portal: family.portal.token,
              });
          case 'revokeAll':
            return () => ctx.sessions.revokeAllForUser(userId);
        }
      };
      const { first, second } = await race(
        { table: 'refresh_sessions', id: family.liveRefresh.sessionId },
        run(firstPath),
        run(secondPath),
        `${firstPath}, then ${secondPath}`,
      );
      for (const [label, path, outcome] of [
        ['first', firstPath, first],
        ['second', secondPath, second],
      ] as const) {
        expectNoDeadlock(`${label} (${path})`, outcome);
        if (path === 'reuse') {
          // Reuse is answered with a 401 by design; the point is that it is not a 500.
          expect(!outcome.ok && (outcome.error as { statusCode?: number }).statusCode).toBe(401);
        } else {
          expect(outcome.ok, String(!outcome.ok && outcome.error)).toBe(true);
        }
      }
      expect(await liveCounts(userId)).toEqual({ refresh: 0, portal: 0 });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'logout with the refresh cookie of one account and the session cookie of another finishes the first account before the second',
    async () => {
      const a = await newUser();
      const b = await newUser();
      const ofA = await ctx.sessions.issueSignInSessions(a);
      const ofB = await ctx.sessions.issueSignInSessions(b);
      // B's account row is held: B's part of the logout must wait. If both accounts were handled in
      // one transaction, A's revoke would not be visible while B's part waits — and the two `users`
      // locks of one transaction are what a scope change on both accounts could turn into a
      // deadlock.
      const holder = await openHolder({ table: 'users', id: b });
      try {
        const logout = capture(
          ctx.sessions.revokeSessionsOnLogout({
            refresh: ofA.refresh.token,
            portal: ofB.portal.token,
          }),
        );
        await waitBlockedBy(holder.pid, 1, 'logout of two accounts');
        // A's family and the portal session bound to it are already committed away.
        expect(await liveCounts(a)).toEqual({ refresh: 0, portal: 0 });
        expect(await liveCounts(b)).toEqual({ refresh: 1, portal: 1 });

        await holder.release();
        const outcome = await logout;
        expect(outcome.ok, String(!outcome.ok && outcome.error)).toBe(true);
        // B's presented session is gone; B's refresh token was not presented, so it lives.
        expect(await liveCounts(b)).toEqual({ refresh: 1, portal: 0 });
      } finally {
        await holder.release();
      }
    },
    TEST_TIMEOUT_MS,
  );

  /** How long a path that does NOT wait for the held row has to finish: its whole run is a few queries. */
  const SETTLE_MS = 8_000;

  /**
   * The browser carries the session cookie of account B, and account A signs in (or exchanges its
   * refresh cookie) over it. B's portal row is held by a third session, as a directory import holds
   * it. The path must finish while B's row is still held — a path that revoked it inside its own
   * transaction would sit on A's `users` row waiting for B's portal row, which is half of the
   * deadlock with the import — and B's session must be revoked once the holder lets go.
   */
  it.each(['sign-in', 'exchange'] as const)(
    '%s over the session cookie of ANOTHER account does not wait for that account row, and revokes it afterwards',
    async (path) => {
      const a = await newUser();
      const b = await newUser();
      const ofB = await ctx.sessions.issueSignInSessions(b);
      // The exchange needs the refresh cookie of a browser that has no session yet; the sign-in does not.
      const refreshOfA = path === 'exchange' ? await ctx.sessions.createRefreshSession(a) : null;
      const revokedAtOfB = async (): Promise<Date | null> => {
        const [row] = await ctx.db
          .select({ revokedAt: ctx.schema.portalSessions.revokedAt })
          .from(ctx.schema.portalSessions)
          .where(eq(ctx.schema.portalSessions.id, ofB.portal.id));
        return row!.revokedAt;
      };

      const holder = await openHolder({
        table: 'portal_sessions',
        id: ofB.portal.id,
        lock: 'FOR UPDATE',
      });
      try {
        const run = capture(
          path === 'sign-in'
            ? ctx.sessions.issueSignInSessions(a, {}, ofB.portal.token)
            : ctx.sessions.exchangeRefreshForPortalSession(refreshOfA!.token, {}, ofB.portal.token),
        );
        const settled = await Promise.race([run, wait(SETTLE_MS).then(() => null)]);
        expect(
          settled,
          `${path} did not finish while another account's portal row was held: it revokes that row ` +
            "inside the transaction that holds its own account's `users` row",
        ).not.toBeNull();
        expectNoDeadlock(path, settled!);
        expect(settled!.ok, String(!settled!.ok && settled!.error)).toBe(true);
        // The sign-in is complete for the person: both of its sessions are alive.
        expect(await liveCounts(a)).toEqual({ refresh: 1, portal: 1 });

        // B's row is still held, so its revoke is queued behind the holder — after the commit, as a
        // separate statement — and has not landed yet.
        await waitBlockedBy(holder.pid, 1, `${path}: the revoke of the other account's session`);
        expect(await revokedAtOfB()).toBeNull();

        await holder.release();
        await vi.waitFor(
          async () => {
            expect(await revokedAtOfB()).not.toBeNull();
          },
          { timeout: BLOCK_TIMEOUT_MS },
        );
        // Only B's cookie session went: B's refresh session is not part of what the cookie named.
        expect(await liveCounts(b)).toEqual({ refresh: 1, portal: 0 });
      } finally {
        await holder.release();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

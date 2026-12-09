import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/db/migration-journal';
// Только типы: значения этих модулей берутся через `await import` уже после того, как выставлено
// окружение, — конфиг проверяет его при импорте и без него падает.
import type { db as AppDb } from '../src/db/client';
import type * as SchemaNs from '../src/db/schema';
import type * as SessionsNs from '../src/auth/sessions';

/**
 * Lock order `users` → `refresh_sessions` (department sites plan, R12), as two parallel
 * transactions. Since stage 1b (ADR 0261, decision 10) the refresh table is read and consumed by
 * the exchange only: nothing issues or rotates a refresh token, so the paths measured here are the
 * exchange (it consumes a refresh row and creates a portal session) and sign-in
 * (`issuePortalSession`) against a scope change.
 *
 * **What counts as a scope change.** Exactly what an edit of a department's sites does: `UPDATE
 * users SET auth_version = auth_version + 1` for the account and, **in the same transaction**,
 * `revokeAllForUsersTx`. The service `replaceDepartmentObjects` is deliberately not called: the
 * subject of the file is the primitives of `auth/sessions.ts`, and they must keep the promise
 * whichever door changes the scope. There will be more than one such door (departments, grants,
 * roles), and their lock order is common.
 *
 * **What the file catches.** Three promises, none of which shows in the code or the logs when it
 * breaks:
 *
 * 1. "All sessions are revoked" is true even under a concurrent exchange and a concurrent sign-in.
 *    Without `FOR SHARE` on the account row both issuers work from a snapshot in which the account
 *    is still the old one and insert a live session past the `UPDATE ... SET revoked_at`, which
 *    never saw that row;
 * 2. there are no counter-locks between issuing sessions and a scope change. The opposite order
 *    ("session, account") never fails a test with a deadlock and is invisible in the code — it
 *    happens to a person who used the portal in the very second their department was edited, and
 *    arrives as a 500;
 * 3. the reuse protection is **committed**: a consumed token presented again revokes the whole
 *    family, and the revoke survives. Before the fix the `throw` stood inside the transaction
 *    callback and rolled back the revoke it had just made; the answer cannot tell the difference —
 *    the 401 came in both cases.
 *
 * **How the transactions are synchronized — and why not `pg_sleep`.** A pause "by eye" measures the
 * speed of the machine, not the lock order: on a loaded run the window drifts and the test goes
 * green or red for nothing. The technique is the one of `user-grants-form-locks.db.test.ts` and
 * `route-locks.db.test.ts`:
 *
 *   1. **a third session (the holder)** takes the contested row — an account row or a session row —
 *      and both rivals park on their first lock. Without a holder the window between their locks is
 *      shorter than a millisecond and the test would measure luck;
 *   2. **a barrier**, `waitBlockedBy`, waits until the rivals REALLY queue, by `pg_blocking_pids`,
 *      so it counts only those that THIS holder holds and not the waiters of a neighbouring db
 *      test in the same database;
 *   3. **the order in the queue sets the outcome**: PostgreSQL's queue behind a row is fair (FIFO),
 *      so "who won the lock" is "who was queued first", not who was lucky. The holder is released
 *      and the code decides from there.
 *
 * The barrier is not only synchronization but a **measurement**: it fails with a clear text when a
 * path does not take the lock at all. That is how the `FOR SHARE` of sign-in is checked (scenario
 * 5): "waited and created" and "did not wait and created" end in the same state — a live session —
 * and only whether the sign-in stood in the queue tells them apart.
 *
 * **Why separate connections.** Two parallel transactions over one connection are sequential: the
 * second `BEGIN` just waits for the first `COMMIT`, the test passes and checks nothing. So the
 * exchange and sign-in go through the application's pool (each transaction has its own connection),
 * the scope change through **its own** pool, and the holder through **its own** client: taking a
 * connection of the application, it would contend with itself.
 *
 * Run (the migrations are applied by the test itself):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/technic_archive_test \
 *     pnpm -C apps/api test -- session-locking
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;

/** The mark of this file's rows: cleanup goes by it, not "by the latest rows". */
const EMAIL_PREFIX = 'db-session-locking';
const RUN = `${Date.now().toString(36)}${randomUUID().slice(0, 4)}`.replace(/[^a-z0-9]/gu, '');

/** How long to wait for a rival to queue behind a row: a barrier, not a pause "by eye". */
const BLOCK_TIMEOUT_MS = 15_000;

interface Ctx {
  db: typeof AppDb;
  /** A second pool, for the scope change. Through the application's pool it would queue behind the rival. */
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

/** Cleanup by the mark: sessions go by cascade with the account, and the file touches no other rows. */
async function cleanup(db: typeof AppDb): Promise<void> {
  await db.execute(sql`DELETE FROM users WHERE email LIKE ${`${EMAIL_PREFIX}%`}`);
}

// ── Subjects ──

async function newUser(): Promise<string> {
  seq += 1;
  const [created] = await ctx.db
    .insert(ctx.schema.users)
    .values({
      email: `${EMAIL_PREFIX}-${RUN}-${seq}@example.invalid`,
      lastName: 'Тестовый',
      firstName: 'Держатель',
      middleName: 'Сессий',
      passwordHash: 'db-test-not-a-hash',
      role: 'mechanic',
      isActive: true,
      emailVerifiedAt: new Date(),
    })
    .returning({ id: ctx.schema.users.id });
  return created!.id;
}

interface SessionRow {
  id: string;
  familyId: string;
  revokedAt: Date | null;
}

async function sessionsOf(userId: string): Promise<SessionRow[]> {
  return ctx.db
    .select({
      id: ctx.schema.refreshSessions.id,
      familyId: ctx.schema.refreshSessions.familyId,
      revokedAt: ctx.schema.refreshSessions.revokedAt,
    })
    .from(ctx.schema.refreshSessions)
    .where(eq(ctx.schema.refreshSessions.userId, userId));
}

async function liveSessionIds(userId: string): Promise<string[]> {
  const rows = await ctx.db
    .select({ id: ctx.schema.refreshSessions.id })
    .from(ctx.schema.refreshSessions)
    .where(
      and(
        eq(ctx.schema.refreshSessions.userId, userId),
        isNull(ctx.schema.refreshSessions.revokedAt),
      ),
    );
  return rows.map((row) => row.id);
}

async function livePortalIds(userId: string): Promise<string[]> {
  const rows = await ctx.db
    .select({ id: ctx.schema.portalSessions.id })
    .from(ctx.schema.portalSessions)
    .where(
      and(
        eq(ctx.schema.portalSessions.userId, userId),
        isNull(ctx.schema.portalSessions.revokedAt),
      ),
    );
  return rows.map((row) => row.id);
}

async function authVersionOf(userId: string): Promise<number> {
  const [row] = await ctx.db
    .select({ authVersion: ctx.schema.users.authVersion })
    .from(ctx.schema.users)
    .where(eq(ctx.schema.users.id, userId));
  return row!.authVersion;
}

/** What a stage 1a login recorded: the portal session is bound to the family of its refresh token. */
async function bindToFamily(portalId: string, familyId: string): Promise<void> {
  await ctx.db.execute(
    sql`UPDATE portal_sessions SET refresh_family_id = ${familyId} WHERE id = ${portalId}`,
  );
}

// ── The scope change ──

interface ScopeChangeOptions {
  /**
   * The signal "the account row is taken, the sessions are revoked, no commit yet", with the backend
   * pid of the transaction: the barrier uses it to see whom exactly the sign-in waits for. Called
   * **after** the revoke — otherwise a rival started by the signal could take the row before the
   * scope change itself.
   */
  onHeld?: (pid: number) => void;
  /** A gate: the transaction keeps the account row open until the promise resolves. */
  hold?: Promise<void>;
}

/**
 * The same as an edit of a department's sites: the counter in the account row, then the revoke of
 * its sessions **in the same transaction**. The order here is the subject of the check — `users`
 * first, then `refresh_sessions`, then `portal_sessions` (R12, ADR 0261): the counter invalidates
 * the issued tokens, the revoke ends the live sessions, and both must be atomic with the edit.
 */
async function changeScope(userId: string, opts: ScopeChangeOptions = {}): Promise<void> {
  await ctx.sideDb.transaction(async (tx) => {
    await tx
      .update(ctx.schema.users)
      .set({ authVersion: sql`${ctx.schema.users.authVersion} + 1`, updatedAt: new Date() })
      .where(eq(ctx.schema.users.id, userId));
    await ctx.sessions.revokeAllForUsersTx(tx, [userId]);
    if (opts.onHeld) {
      const res = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      opts.onHeld(Number(res.rows[0]!.pid));
    }
    if (opts.hold) await opts.hold;
  });
}

// ── The tool: a row holder and a barrier ──

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A third session that keeps the contested row while the rivals queue.
 *
 * Its own connection, not a pool transaction: the pool hands connections to the issuing paths, and a
 * holder that took one would contend with itself. The barrier needs `pid` to see exactly whom is
 * waited for.
 */
async function openHolder(): Promise<{
  pid: number;
  hold: (query: string, params?: unknown[]) => Promise<void>;
  release: () => Promise<void>;
}> {
  const client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
  const pid = Number(
    (await client.query<{ pid: string }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid,
  );
  await client.query('BEGIN');
  let closed = false;
  return {
    pid,
    hold: async (query, params = []) => {
      await client.query(query, params);
    },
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

/**
 * Takes the account row so that the rival queues and the foreign-key checks do not.
 *
 * `FOR NO KEY UPDATE`, not `FOR UPDATE`, and it matters: an insert into `refresh_sessions` or
 * `portal_sessions` checks its foreign key and takes `FOR KEY SHARE` on the account row, which
 * conflicts with `FOR UPDATE`. A holder with `FOR UPDATE` would slow the insert itself — it would
 * test its own lock, not the one the code takes. `FOR NO KEY UPDATE` is exactly what `UPDATE users
 * SET auth_version` takes: it conflicts with the `FOR SHARE` of issuing sessions and does not
 * conflict with the `FOR KEY SHARE` of a foreign key.
 */
function holdUserRow(
  holder: { hold: (q: string, p?: unknown[]) => Promise<void> },
  userId: string,
): Promise<void> {
  return holder.hold('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
}

/** The same for a refresh row: it parks the exchange on its `FOR UPDATE` re-read of the session. */
function holdSessionRow(
  holder: { hold: (q: string, p?: unknown[]) => Promise<void> },
  sessionId: string,
): Promise<void> {
  return holder.hold('SELECT id FROM refresh_sessions WHERE id = $1 FOR NO KEY UPDATE', [
    sessionId,
  ]);
}

/**
 * Waits until exactly the expected number of sessions queue behind the holder's rows.
 *
 * `pg_blocking_pids` instead of `wait_event_type = 'Lock'` on purpose: only those that THIS holder
 * holds are counted — a lock of a neighbouring db test in the shared database would otherwise lift
 * the barrier. The walk is recursive: the second waiter for the same row waits for the first waiter,
 * not for the holder.
 */
async function waitBlockedBy(pid: number, expected: number, what: string): Promise<void> {
  const deadline = Date.now() + BLOCK_TIMEOUT_MS;
  let seen = 0;
  for (;;) {
    const rows = await ctx.db.execute<{ n: number }>(sql`
      WITH RECURSIVE waiters AS (
        SELECT a.pid
        FROM pg_stat_activity a
        WHERE a.datname = current_database() AND ${pid} = ANY(pg_blocking_pids(a.pid))
        UNION
        SELECT a.pid
        FROM pg_stat_activity a
        JOIN waiters w ON w.pid = ANY(pg_blocking_pids(a.pid))
        WHERE a.datname = current_database()
      )
      SELECT count(*)::int AS n FROM waiters`);
    seen = Number(rows.rows[0]!.n);
    if (seen >= expected) return;
    if (Date.now() > deadline) {
      throw new Error(
        `${what}: not every rival queued behind the row (expected ${expected}, saw ${seen}). ` +
          'This is what a path that does not lock the contested row looks like — for example an ' +
          'issuing path without `FOR SHARE` on the account row: it does not wait for the scope ' +
          'change and inserts a session past its snapshot (R12).',
      );
    }
    await wait(25);
  }
}

// ── Outcomes of concurrent calls ──

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * The promise is observed **at creation**, not where its outcome is checked: dozens of loop turns
 * pass between starting a rival and the barrier, and a refusal in that window would otherwise escape
 * as an `unhandledRejection` and fail the file past every check.
 */
function capture<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ ok: true, value }) as const,
    (error: unknown) => ({ ok: false, error }) as const,
  );
}

/** An outcome expected to succeed; it also narrows the type, which `expect(...).toBe(true)` does not. */
function expectOk<T>(label: string, outcome: Outcome<T>): T {
  if (!outcome.ok) {
    throw new Error(
      `${label}: expected success, but the operation refused — ${String(outcome.error)}`,
    );
  }
  return outcome.value;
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

describe.skipIf(!DB_URL)('lock order of sessions: users → refresh_sessions (R12)', () => {
  beforeAll(async () => {
    prepareEnv(DB_URL!);
    await migrate(DB_URL!);

    const { db, closeDb } = await import('../src/db/client');
    const schema = await import('../src/db/schema');
    const sessions = await import('../src/auth/sessions');

    // The same schema and `casing` as the application's pool: `revokeAllForUsersTx` takes a
    // transaction of exactly that type, and an instance built otherwise cannot be passed to it.
    const sidePool = new pg.Pool({ connectionString: DB_URL!, max: 6 });
    const sideDb = drizzle(sidePool, { schema, casing: 'snake_case' });

    ctx = {
      db,
      sideDb,
      schema,
      sessions,
      closeDb,
      closeSide: () => sidePool.end(),
    };
    await cleanup(db);
  }, 180_000);

  afterAll(async () => {
    if (!ctx) return;
    await cleanup(ctx.db);
    await ctx.closeSide();
    await ctx.closeDb();
  });

  /**
   * Scenario 1: the exchange won the lock.
   *
   * The exchange queues first, so it passes whole — it consumes the refresh row, creates the portal
   * session and commits — and the scope change waits for its commit and revokes what the exchange
   * had just made. That is the promise "all sessions are revoked": it is about the end state, not
   * about the snapshot the revoke started from.
   *
   * The barrier works as a check here too: an exchange without `FOR SHARE` on the account row does
   * not queue behind the holder at all, and the test fails on `waitBlockedBy` with an explanation
   * instead of drifting silently in time.
   */
  it('the exchange won the lock — its new session is revoked by the scope change', async () => {
    const userId = await newUser();
    const first = await ctx.sessions.createRefreshSession(userId);
    const versionBefore = await authVersionOf(userId);

    const holder = await openHolder();
    try {
      await holdUserRow(holder, userId);

      const exchange = capture(ctx.sessions.exchangeRefreshForPortalSession(first.token));
      await waitBlockedBy(holder.pid, 1, 'exchange');
      const scope = capture(changeScope(userId));
      await waitBlockedBy(holder.pid, 2, 'scope change');
      await holder.release();

      const exchanged = expectOk('the exchange that won the queue', await exchange);
      expect(exchanged.kind).toBe('exchanged');
      expectOk('scope change', await scope);

      // The refresh row was consumed (no successor row) and the portal session the exchange made is
      // revoked by the scope change: the main claim.
      const rows = await sessionsOf(userId);
      expect(rows.map((row) => row.id)).toEqual([first.sessionId]);
      expect(rows[0]!.revokedAt).not.toBeNull();
      expect(await livePortalIds(userId)).toEqual([]);
      expect(await liveSessionIds(userId)).toEqual([]);
      expect(await authVersionOf(userId)).toBe(versionBefore + 1);
    } finally {
      await holder.release();
    }
  }, 60_000);

  /**
   * Scenario 2: the scope change won the lock.
   *
   * The exchange queues second and gets the account row after the revoke committed. The third step
   * decides from there — **re-reading the session `FOR UPDATE` with a fresh query**: the row of the
   * join, read before the wait, still says "the token is alive", and the exchange would create a
   * session that outlives the scope change. The fresh read sees `revoked_at` and sends the branch to
   * reuse: no session is created, the answer is a 401.
   *
   * Hence the check "no portal row appeared": it goes red exactly when step 3 is again done from a
   * snapshot taken before the lock — and such code looks perfectly harmless ("why read the same
   * thing twice").
   */
  it('the scope change won — the exchange re-reads the revoked token and creates nothing', async () => {
    const userId = await newUser();
    const first = await ctx.sessions.createRefreshSession(userId);

    const holder = await openHolder();
    try {
      await holdUserRow(holder, userId);

      const scope = capture(changeScope(userId));
      await waitBlockedBy(holder.pid, 1, 'scope change');
      const exchange = capture(ctx.sessions.exchangeRefreshForPortalSession(first.token));
      await waitBlockedBy(holder.pid, 2, 'exchange');
      await holder.release();

      expectOk('the scope change that won the queue', await scope);
      // Revoked without a successor, which the 30 s rule never forgives.
      expect(expectOk('the exchange of a revoked token', await exchange)).toEqual({
        kind: 'reused',
      });

      // The token did not survive the scope change in any form.
      expect((await sessionsOf(userId)).map((row) => row.id)).toEqual([first.sessionId]);
      expect(await liveSessionIds(userId)).toEqual([]);
      expect(await livePortalIds(userId)).toEqual([]);
    } finally {
      await holder.release();
    }
  }, 60_000);

  /**
   * Scenario 3: presenting a consumed token again revokes **the whole family**, and the revoke
   * survives the commit. This checks a fixed defect: the 401 used to be thrown inside the
   * transaction callback, and the exception rolled back the revoke the same branch had just made.
   * The difference does not show from outside — the 401 came then and comes now — so the claim here
   * is about the state of the database only.
   *
   * The scenario is concurrent, and the second transaction is not decoration: the thief parks on the
   * re-read of the consumed row `FOR UPDATE`, while the owner meanwhile exchanges the family's LIVE
   * token (both transactions hold `FOR SHARE` on the account, which is shared — they do not wait for
   * each other). While the thief stands, a session appears that did not exist when his transaction
   * began, and the revoke of the family must cover the rows it can still see: its `UPDATE` takes
   * its snapshot at execution, after the owner's commit.
   *
   * The order is set by the holder, not by luck: without it "who reached the row first" would be
   * decided by the scheduler and the load of the machine.
   */
  it('presenting a consumed token again leaves the whole family revoked after the commit', async () => {
    const userId = await newUser();
    const family = randomUUID();
    const first = await ctx.sessions.createRefreshSession(userId, { familyId: family });
    const live = await ctx.sessions.createRefreshSession(userId, { familyId: family });
    // A session of stage 1a, born with the family: the other half of what reuse must revoke.
    const bound = await ctx.sessions.issuePortalSession(userId);
    await bindToFamily(bound.id, family);
    // The first token is consumed, and long enough ago for a replay to count as stolen (ADR 0261: a
    // token used a moment ago is a parallel exchange, not a theft).
    await ctx.sessions.consumeRefreshToken(first.token, bound.id);
    await ctx.db.execute(
      sql`UPDATE refresh_sessions SET revoked_at = now() - interval '2 minutes' WHERE id = ${first.sessionId}`,
    );

    const holder = await openHolder();
    try {
      await holdSessionRow(holder, first.sessionId);

      // The thief presents the consumed first token and stands on the re-read of its row.
      const thief = capture(ctx.sessions.exchangeRefreshForPortalSession(first.token));
      await waitBlockedBy(holder.pid, 1, 'replay of the consumed token');

      // The owner meanwhile exchanges the live token whole: a new session is born while the thief waits.
      const owner = await ctx.sessions.exchangeRefreshForPortalSession(live.token);
      expect(owner.kind).toBe('exchanged');

      await holder.release();
      expect(expectOk('replay of the consumed token', await thief)).toEqual({ kind: 'reused' });

      /*
       * This is where the old code failed: the 401 from the middle of the transaction took its
       * revoke with it, and the family stayed alive — a stolen token led to exactly what the
       * protection was written against. Every refresh row of the family is revoked, and so is the
       * session born with it. The session of the owner's exchange has no family and lives: decision
       * 10 accepts that price.
       */
      const rows = await sessionsOf(userId);
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((row) => row.familyId)).size).toBe(1);
      expect(rows.filter((row) => row.revokedAt === null)).toEqual([]);
      expect(await liveSessionIds(userId)).toEqual([]);
      const livePortal = await livePortalIds(userId);
      expect(livePortal).toHaveLength(1);
      expect(livePortal).not.toContain(bound.id);
    } finally {
      await holder.release();
    }
  }, 60_000);

  /**
   * Scenario 4: no counter-locks.
   *
   * Four exchanges and three scope changes park on the same account row and start together. Were an
   * issuing path to take the session row before the account row (and "as one row" is how it comes
   * out: `FOR SHARE` added to a query that runs after `FOR UPDATE` on the session), the crossing
   * would deadlock and PostgreSQL would break it by killing someone's transaction with `40P01`.
   *
   * The refusals here are expected and honest: a neighbouring scope change managed to revoke
   * someone's token, and the exchange answers `reused` (a 401). Exactly one outcome is dishonest —
   * `40P01` — and it is checked on its own pair, not by the counter `pg_stat_database.deadlocks`,
   * which is shared by the whole database and would turn red on a foreign deadlock.
   *
   * The families of the tokens differ (each was created apart) — as in life: a phone, a laptop, a
   * tablet. That does not cancel the crossing of the exchanges with one another, but it removes an
   * accidental deadlock of two reuse branches on the rows of one family from the measurement: the
   * file checks the pair "issue × scope change", not the family's resistance to itself.
   */
  it('parallel exchanges and scope changes give no deadlocks', async () => {
    const userId = await newUser();
    const issued = await Promise.all(
      [0, 1, 2, 3].map(() => ctx.sessions.createRefreshSession(userId)),
    );

    const holder = await openHolder();
    try {
      await holdUserRow(holder, userId);

      const exchanges = issued.map((session) =>
        capture(ctx.sessions.exchangeRefreshForPortalSession(session.token)),
      );
      const changes = [0, 1, 2].map(() => capture(changeScope(userId)));
      await waitBlockedBy(holder.pid, exchanges.length + changes.length, 'counter transactions');
      await holder.release();

      const exchanged = await Promise.all(exchanges);
      const changed = await Promise.all(changes);

      for (const outcome of [...exchanged, ...changed]) {
        if (!outcome.ok) {
          expect(
            deadlockOf(outcome.error),
            'deadlock: the lock order of issuing sessions diverged from the scope change (R12)',
          ).toBeNull();
          throw new Error(`unexpected refusal: ${String(outcome.error)}`);
        }
      }
      // The one honest result of an exchange that lost to a scope change is `reused`.
      for (const outcome of exchanged) {
        expect(['exchanged', 'reused']).toContain(
          (outcome as { value: { kind: string } }).value.kind,
        );
      }
      // A scope change never refuses, in any order: it has nothing to contend with, only to wait.
      expect(changed.every((outcome) => outcome.ok)).toBe(true);
      expect(await authVersionOf(userId)).toBe(changes.length);
      // Whatever the interleaving, nothing issued before the last scope change survives it.
      expect(await liveSessionIds(userId)).toEqual([]);
      expect(await livePortalIds(userId)).toEqual([]);
    } finally {
      await holder.release();
    }
  }, 60_000);

  /**
   * Scenario 5: sign-in under a lock.
   *
   * The scope change keeps the account row open in a transaction — the counter is raised, the
   * sessions are revoked, no commit yet. Sign-in at that moment must **wait**: it takes `FOR SHARE`
   * on the same row. After the commit it creates a live session, and that is right — the operation
   * happened linearly after the change, the person signed in with the new scope.
   *
   * THIS TEST PROTECTS THE `FOR SHARE` IN `issuePortalSession` FROM A FUTURE REMOVAL AS A
   * "SUPERFLUOUS QUERY" (R12, point 5). The query does look pointless: the row is read, nothing is
   * taken from it, nothing is changed in it — and inserting one row is atomic without a
   * transaction. The end state of both variants is also **the same**: a live session. The only
   * difference is whether it happened inside somebody's uncommitted transaction or after it, and
   * that can be seen in exactly one way — by checking that the sign-in stood in the queue. So the
   * claim here is double: `waitBlockedBy` (without `FOR SHARE` the sign-in does not queue and the
   * barrier fails with an explanation) and `settled === false` (the insert could not happen before
   * the scope change committed). Remove the query and the barrier goes red, not the end state.
   *
   * The foreign key of the insert is no substitute: it takes `FOR KEY SHARE` on the account row,
   * while `UPDATE users SET auth_version` takes `FOR NO KEY UPDATE`, and those two modes do not
   * conflict. The insert would pass through an open scope change without noticing it.
   */
  it('sign-in waits for the scope change and creates a live session after it', async () => {
    const userId = await newUser();
    const before = await ctx.sessions.issuePortalSession(userId);

    let openGate = (): void => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let tellHeld = (_pid: number): void => {};
    const held = new Promise<number>((resolve) => {
      tellHeld = resolve;
    });
    const scope = capture(changeScope(userId, { hold: gate, onHeld: tellHeld }));

    // Sign-in starts only after the signal "row taken, sessions revoked": otherwise it could take the
    // row first, and the opposite order would be checked, not this one.
    const scopePid = await Promise.race([
      held,
      scope.then<number>(() => {
        throw new Error('the scope change ended without reaching the signal');
      }),
    ]);

    let settled = false;
    const login = capture(
      ctx.sessions.issuePortalSession(userId).finally(() => {
        settled = true;
      }),
    );
    try {
      await waitBlockedBy(scopePid, 1, 'sign-in under an open scope change');
      // Sign-in stands in the queue, so the insert has not happened. Without `FOR SHARE` we would not
      // get here: the barrier would fail first.
      expect(
        settled,
        'sign-in inserted a session without waiting for the scope change commit',
      ).toBe(false);
    } finally {
      openGate();
    }

    expectOk('scope change', await scope);
    const fresh = expectOk('sign-in after the scope change commit', await login).id;
    // The session that existed before the scope change is revoked; the one issued after is alive, and alone.
    const rows = await ctx.db
      .select({ id: ctx.schema.portalSessions.id, revokedAt: ctx.schema.portalSessions.revokedAt })
      .from(ctx.schema.portalSessions)
      .where(eq(ctx.schema.portalSessions.userId, userId));
    expect(rows.find((row) => row.id === before.id)!.revokedAt).not.toBeNull();
    expect(await livePortalIds(userId)).toEqual([fresh]);
  }, 60_000);
});

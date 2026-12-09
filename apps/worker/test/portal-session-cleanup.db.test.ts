import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  cleanupPortalSessions,
  PORTAL_SESSION_CLEANUP_BATCH,
  PORTAL_SESSION_CLEANUP_MAX_BATCHES,
  PORTAL_SESSION_RETENTION_DAYS,
} from '../src/portal-session-cleanup';

/**
 * The retention of dead `portal_sessions` rows (ADR 0261) on a live schema.
 *
 * The predicate of selection is the whole decision and it errs silently both ways: forget a
 * deadline and sessions of people who are still signed in vanish; forget one and dead rows pile up
 * for ever. So each of the three ways to be dead (revoked, past the idle deadline, past the absolute
 * deadline) is checked on both sides of the window, and a live row is checked against every
 * predicate.
 *
 * The file calls the worker's own function, not a copy of its SQL. Rows are picked by id, because the
 * database may hold dead rows of other tests (the job takes them too, as it should) and counts over
 * the whole table would depend on them.
 *
 * The schema is not applied by the test: migrations live in `@technic/api`, and the base must
 * already be migrated (the same run as the db tests of the API).
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5432/technic_test \
 *     pnpm --filter @technic/worker test portal-session-cleanup
 *
 * Without `TEST_DATABASE_URL` the file is skipped.
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const MARK = `portal-session-cleanup-${randomUUID().slice(0, 8)}`;
const WINDOW = PORTAL_SESSION_RETENTION_DAYS;

let client: pg.Client;
let userId: string;

/** A timestamp `days` before now, in SQL: the same clock the job compares with. */
const ago = (days: number): string => `now() - interval '${days} days'`;

interface SessionAt {
  /** When the idle deadline falls, in days from now (negative: in the past). */
  idle: number;
  /** The absolute deadline in the same unit; omitted is NULL, a password session. */
  absolute?: number;
  /** When the session was revoked, in days ago; omitted is not revoked. */
  revokedDaysAgo?: number;
}

async function newSession(at: SessionAt, user: string = userId): Promise<string> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO portal_sessions
       (user_id, token_hash, method, idle_expires_at, absolute_expires_at, revoked_at,
        reported_auth_version)
     VALUES ($1, $2, 'password', now() + ($3 || ' days')::interval,
             CASE WHEN $4::numeric IS NULL THEN NULL ELSE now() + ($4 || ' days')::interval END,
             CASE WHEN $5::numeric IS NULL THEN NULL ELSE now() - ($5 || ' days')::interval END,
             0)
     RETURNING id`,
    [
      user,
      `${MARK}-${randomUUID()}`,
      String(at.idle),
      at.absolute === undefined ? null : String(at.absolute),
      at.revokedDaysAgo === undefined ? null : String(at.revokedDaysAgo),
    ],
  );
  return res.rows[0]!.id;
}

async function exists(id: string): Promise<boolean> {
  const res = await client.query('SELECT 1 FROM portal_sessions WHERE id = $1', [id]);
  return res.rowCount === 1;
}

async function presentOf(ids: string[]): Promise<number> {
  const res = await client.query('SELECT 1 FROM portal_sessions WHERE id = ANY($1::uuid[])', [ids]);
  return res.rowCount ?? 0;
}

describe.skipIf(!DB_URL)('retention of dead portal sessions', () => {
  beforeAll(async () => {
    client = new pg.Client({ connectionString: DB_URL });
    await client.connect();
    const user = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, last_name, first_name)
       VALUES ($1, 'x', 'Сессионов', 'Тест') RETURNING id`,
      [`${MARK}@example.invalid`],
    );
    userId = user.rows[0]!.id;
  });

  afterAll(async () => {
    // Sessions go by cascade with the account.
    await client.query('DELETE FROM users WHERE email LIKE $1', [`${MARK}%@example.invalid`]);
    await client?.end();
  });

  afterEach(async () => {
    await client.query('DELETE FROM portal_sessions WHERE token_hash LIKE $1', [`${MARK}-%`]);
    await client.query('DELETE FROM refresh_sessions WHERE token_hash LIKE $1', [`${MARK}-%`]);
  });

  it('the window is 30 days: changing it is a decision, so the number is pinned here', () => {
    expect(PORTAL_SESSION_RETENTION_DAYS).toBe(30);
  });

  describe('revoked', () => {
    it('a session revoked longer ago than the window goes, even if its idle deadline is ahead', async () => {
      const old = await newSession({ idle: 10, revokedDaysAgo: WINDOW + 1 });
      await cleanupPortalSessions(client);
      expect(await exists(old)).toBe(false);
    });

    it('a session revoked inside the window stays: it is what an investigation of a recent sign-in reads', async () => {
      const recent = await newSession({ idle: 10, revokedDaysAgo: WINDOW - 1 });
      const today = await newSession({ idle: 10, revokedDaysAgo: 0 });
      await cleanupPortalSessions(client);
      expect(await exists(recent)).toBe(true);
      expect(await exists(today)).toBe(true);
    });
  });

  describe('idle deadline', () => {
    it('one that passed longer ago than the window goes, revoked or not', async () => {
      const unrevoked = await newSession({ idle: -(WINDOW + 1) });
      const revokedLong = await newSession({ idle: -(WINDOW + 1), revokedDaysAgo: WINDOW + 5 });
      await cleanupPortalSessions(client);
      expect(await exists(unrevoked)).toBe(false);
      expect(await exists(revokedLong)).toBe(false);
    });

    it('one that passed inside the window stays', async () => {
      const lapsed = await newSession({ idle: -(WINDOW - 1) });
      await cleanupPortalSessions(client);
      expect(await exists(lapsed)).toBe(true);
    });
  });

  describe('absolute deadline', () => {
    it('a session past its absolute cap longer ago than the window goes, though its idle deadline is ahead', async () => {
      // What an su10 session of stage 3 looks like when the 30 days cap ends: it may still slide.
      const capped = await newSession({ idle: 1, absolute: -(WINDOW + 1) });
      await cleanupPortalSessions(client);
      expect(await exists(capped)).toBe(false);
    });

    it('past the cap inside the window stays, and a cap in the future or none does not count', async () => {
      const lapsed = await newSession({ idle: 1, absolute: -(WINDOW - 1) });
      const ahead = await newSession({ idle: 1, absolute: 5 });
      const none = await newSession({ idle: 1 });
      await cleanupPortalSessions(client);
      expect(await exists(lapsed)).toBe(true);
      expect(await exists(ahead)).toBe(true);
      expect(await exists(none)).toBe(true);
    });
  });

  it('a live session is never touched, whatever its age', async () => {
    // Created long ago but still sliding: its idle deadline is ahead, and it was never revoked.
    const live = await newSession({ idle: 14 });
    await client.query(`UPDATE portal_sessions SET created_at = ${ago(400)} WHERE id = $1`, [live]);
    await cleanupPortalSessions(client);
    expect(await exists(live)).toBe(true);
  });

  it('a session revoked long ago is not mistaken for a live one by a far idle deadline', async () => {
    const far = await newSession({ idle: 400, revokedDaysAgo: WINDOW + 1 });
    await cleanupPortalSessions(client);
    expect(await exists(far)).toBe(false);
  });

  it('returns how many it deleted and leaves the rest of the account alone', async () => {
    const other = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, last_name, first_name)
       VALUES ($1, 'x', 'Соседов', 'Тест') RETURNING id`,
      [`${MARK}-neighbour@example.invalid`],
    );
    const dead = await newSession({ idle: -100 });
    const live = await newSession({ idle: 10 }, other.rows[0]!.id);

    const removed = await cleanupPortalSessions(client);
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await exists(dead)).toBe(false);
    expect(await exists(live)).toBe(true);
    // The account is not the job's business: only the session rows go.
    const accounts = await client.query('SELECT 1 FROM users WHERE id = ANY($1::uuid[])', [
      [userId, other.rows[0]!.id],
    ]);
    expect(accounts.rowCount).toBe(2);
  });

  it('leaves refresh_sessions alone: stage 1d drops that table whole', async () => {
    const res = await client.query<{ id: string }>(
      `INSERT INTO refresh_sessions (user_id, token_hash, family_id, expires_at, revoked_at)
       VALUES ($1, $2, $3, ${ago(200)}, ${ago(200)}) RETURNING id`,
      [userId, `${MARK}-${randomUUID()}`, randomUUID()],
    );
    await cleanupPortalSessions(client);
    const left = await client.query('SELECT 1 FROM refresh_sessions WHERE id = $1', [
      res.rows[0]!.id,
    ]);
    expect(left.rowCount).toBe(1);
  });

  describe('batches', () => {
    it('loops statement by statement until a short batch, one commit each', async () => {
      const dead: string[] = [];
      for (let i = 0; i < 25; i += 1) dead.push(await newSession({ idle: -(WINDOW + 5) }));
      const live = await newSession({ idle: 10 });

      let statements = 0;
      const counting = {
        query: <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
          statements += 1;
          return client.query<R>(sql, params);
        },
      };
      const removed = await cleanupPortalSessions(counting, { batch: 10 });

      expect(removed).toBeGreaterThanOrEqual(25);
      expect(await presentOf(dead)).toBe(0);
      expect(await exists(live)).toBe(true);
      // 25 rows of ours need three statements of 10 (10, 10, then a short one); rows of other tests
      // in a shared base could only add to that, never take it below.
      expect(statements).toBeGreaterThanOrEqual(3);
    });

    it('a backlog that is an exact multiple of the batch is cleared too', async () => {
      const dead: string[] = [];
      for (let i = 0; i < 20; i += 1) dead.push(await newSession({ idle: -(WINDOW + 5) }));
      await cleanupPortalSessions(client, { batch: 10 });
      expect(await presentOf(dead)).toBe(0);
    });

    it('stops at the cap of statements per pass and the next pass finishes', async () => {
      const dead: string[] = [];
      for (let i = 0; i < 25; i += 1) dead.push(await newSession({ idle: -(WINDOW + 5) }));

      // Two statements of 10: exactly 20 go, whatever else is in the base.
      expect(await cleanupPortalSessions(client, { batch: 10, maxBatches: 2 })).toBe(20);
      // At most 20 rows went, so at least 5 of ours are still there for the next pass.
      expect(await presentOf(dead)).toBeGreaterThanOrEqual(5);

      await cleanupPortalSessions(client, { batch: 10 });
      expect(await presentOf(dead)).toBe(0);
    });

    it('has production limits that bound one pass', () => {
      expect(PORTAL_SESSION_CLEANUP_BATCH).toBe(1000);
      expect(PORTAL_SESSION_CLEANUP_BATCH * PORTAL_SESSION_CLEANUP_MAX_BATCHES).toBeLessThanOrEqual(
        200_000,
      );
    });
  });

  it('skips a row somebody else holds instead of waiting for it, and takes it next time', async () => {
    const held = await newSession({ idle: -(WINDOW + 5) });
    const free = await newSession({ idle: -(WINDOW + 5) });

    // What the API does while it revokes: a row lock on the portal row, held by another transaction.
    const holder = new pg.Client({ connectionString: DB_URL });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM portal_sessions WHERE id = $1 FOR UPDATE', [held]);

      // Must not queue behind the holder: the vitest timeout would show a wait as a hang.
      await cleanupPortalSessions(client);
      expect(await exists(free)).toBe(false);
      expect(await exists(held)).toBe(true);

      await holder.query('COMMIT');
    } finally {
      await holder.end();
    }
    await cleanupPortalSessions(client);
    expect(await exists(held)).toBe(false);
  }, 30_000);

  it('does nothing for a window or batch that is not a positive integer', async () => {
    const dead = await newSession({ idle: -(WINDOW + 5) });
    expect(await cleanupPortalSessions(client, { retentionDays: 0 })).toBe(0);
    expect(await cleanupPortalSessions(client, { retentionDays: -3 })).toBe(0);
    expect(await cleanupPortalSessions(client, { batch: 0 })).toBe(0);
    expect(await exists(dead)).toBe(true);
  });
});

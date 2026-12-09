import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/db/migration-journal';
import { portalSessions } from '../src/db/schema';

/**
 * The portal-sessions table as the database holds it (ADR 0261, stage 1s).
 *
 * The table ships one release ahead of the code that uses it, so nothing in the application
 * exercises it yet; this file is what keeps the migration and the declaration in `schema.ts` honest
 * until stage 1a does. It asserts only what the database enforces and the code will lean on:
 *
 *   · the unique token hash — the lookup key of every request, and a duplicate would let two people
 *     share one session;
 *   · the closed `method` vocabulary, held by a CHECK and not by an enum so that the later `sso`
 *     method needs no type change;
 *   · the cascade from the account, because a session must not outlive the account it belongs to;
 *   · the defaults that make an insert need only the three facts the code knows at sign-in;
 *   · the declaration in `schema.ts` against the real columns — name, type, nullability and
 *     default: no gate compares the two, and a column that differs there would fail only at the
 *     first query of stage 1a;
 *   · the refresh family a session is born with, which carries no foreign key (`family_id` is not a
 *     key of `refresh_sessions`, and that table is dropped on its own later);
 *   · `refresh_sessions.replaced_by` as a bare uuid: since stage 1b (decision 10) the exchange stores
 *     the id of the new PORTAL session there when it consumes a token, and that needs no migration
 *     only while the column has no foreign key.
 *
 * Run (the migrations are applied by the test itself):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/technic_test \
 *     pnpm check:db portal-sessions-schema
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const RUN = randomUUID().slice(0, 8);

let client: pg.Client;
let userId: string;

/** A well-formed row: the three NOT NULL columns without a default, plus what the case varies. */
async function insertSession(
  overrides: { tokenHash?: string; method?: string; user?: string; family?: string } = {},
): Promise<string> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO portal_sessions
       (user_id, token_hash, method, idle_expires_at, reported_auth_version, refresh_family_id)
     VALUES ($1, $2, $3, now() + interval '14 days', 0, $4) RETURNING id`,
    [
      overrides.user ?? userId,
      overrides.tokenHash ?? `hash-${RUN}-${randomUUID()}`,
      overrides.method ?? 'password',
      overrides.family ?? null,
    ],
  );
  return res.rows[0]!.id;
}

/** A refusal by a named constraint: «it failed somehow» would also pass on a typo in the fixture. */
async function rejectedBy(run: () => Promise<unknown>, constraint: string): Promise<void> {
  await client.query('BEGIN');
  try {
    await run();
    throw new Error(`expected ${constraint} to refuse the statement, but it went through`);
  } catch (error) {
    expect((error as { constraint?: string }).constraint ?? String(error)).toBe(constraint);
  } finally {
    await client.query('ROLLBACK');
  }
}

describe.skipIf(!DB_URL)('portal_sessions: what the database enforces', () => {
  beforeAll(async () => {
    client = new pg.Client({ connectionString: DB_URL });
    await client.connect();
    await applyMigrations(client);
    const user = await client.query<{ id: string }>(
      // `full_name` is generated, so the account is made by raw SQL with the parts it is built from.
      `INSERT INTO users (email, password_hash, last_name, first_name)
       VALUES ($1, 'x', 'Sessions', 'Test') RETURNING id`,
      [`portal-sessions-${RUN}@example.test`],
    );
    userId = user.rows[0]!.id;
  }, 120_000);

  afterAll(async () => {
    // The account goes with its sessions (the cascade this file also proves).
    await client?.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => undefined);
    await client?.end().catch(() => undefined);
  }, 30_000);

  it('the declaration in schema.ts matches the table: columns, types, nullability and defaults', async () => {
    const dialect = new PgDialect();
    const declared = getTableConfig(portalSessions).columns.map((c) => ({
      name: c.name,
      type: c.getSQLType(),
      notNull: c.notNull,
      // The text of the default as the database reports it back (`now()`, `gen_random_uuid()`).
      default: c.hasDefault ? dialect.sqlToQuery(c.default as never).sql : null,
    }));
    const actual = await client.query<{
      name: string;
      type: string;
      notNull: boolean;
      default: string | null;
    }>(
      `SELECT column_name AS name, data_type AS type, is_nullable = 'NO' AS "notNull",
              column_default AS "default"
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'portal_sessions'`,
    );
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    expect([...actual.rows].sort(byName)).toEqual([...declared].sort(byName));
  });

  it('has the unique token hash, the user index and the refresh family index', async () => {
    const res = await client.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'portal_sessions'`,
    );
    const byName = new Map(res.rows.map((r) => [r.indexname, r.indexdef]));
    expect(byName.get('portal_sessions_token_hash_unique')).toMatch(
      /UNIQUE INDEX .*\(token_hash\)/,
    );
    expect(byName.get('portal_sessions_user_idx')).toMatch(/\(user_id\)/);
    expect(byName.get('portal_sessions_refresh_family_idx')).toMatch(/\(refresh_family_id\)/);
  });

  it('refuses a second session with the same token hash', async () => {
    const hash = `dup-${RUN}`;
    await insertSession({ tokenHash: hash });
    await rejectedBy(() => insertSession({ tokenHash: hash }), 'portal_sessions_token_hash_unique');
  });

  it('takes the two methods and refuses any other', async () => {
    await insertSession({ method: 'password' });
    await insertSession({ method: 'sso' });
    await rejectedBy(() => insertSession({ method: 'token' }), 'portal_sessions_method_check');
    await rejectedBy(() => insertSession({ method: '' }), 'portal_sessions_method_check');
  });

  it('refuses a session for an account that does not exist', async () => {
    await rejectedBy(() => insertSession({ user: randomUUID() }), 'portal_sessions_user_id_fkey');
  });

  it('keeps the refresh family of a session without a foreign key to refresh_sessions', async () => {
    // A family id that no `refresh_sessions` row carries is accepted: the column names a family and
    // does not point at a row, and the session of an su10 sign-in has none at all.
    const family = randomUUID();
    const id = await insertSession({ family });
    const row = await client.query<{ refresh_family_id: string | null }>(
      'SELECT refresh_family_id FROM portal_sessions WHERE id = $1',
      [id],
    );
    expect(row.rows[0]!.refresh_family_id).toBe(family);
    const fks = await client.query(
      `SELECT 1 FROM information_schema.table_constraints
        WHERE table_schema = 'public' AND table_name = 'portal_sessions'
          AND constraint_type = 'FOREIGN KEY' AND constraint_name <> 'portal_sessions_user_id_fkey'`,
    );
    expect(fks.rowCount).toBe(0);
  });

  it('lets a consumed refresh row name a portal session in replaced_by (decision 10)', async () => {
    const portalId = await insertSession();
    const res = await client.query<{ id: string }>(
      `INSERT INTO refresh_sessions
         (user_id, token_hash, family_id, expires_at, revoked_at, replaced_by)
       VALUES ($1, $2, $3, now() + interval '14 days', now(), $4) RETURNING id`,
      [userId, `consumed-${RUN}-${randomUUID()}`, randomUUID(), portalId],
    );
    const row = await client.query<{ replaced_by: string }>(
      'SELECT replaced_by FROM refresh_sessions WHERE id = $1',
      [res.rows[0]!.id],
    );
    expect(row.rows[0]!.replaced_by).toBe(portalId);
    // No foreign key may appear on the column, or the next exchange would need a migration to land.
    const fks = await client.query(
      `SELECT 1 FROM information_schema.key_column_usage k
         JOIN information_schema.table_constraints c USING (constraint_schema, constraint_name)
        WHERE k.table_schema = 'public' AND k.table_name = 'refresh_sessions'
          AND k.column_name = 'replaced_by' AND c.constraint_type = 'FOREIGN KEY'`,
    );
    expect(fks.rowCount).toBe(0);
  });

  it('fills the defaults and leaves the optional columns empty', async () => {
    const id = await insertSession();
    const row = await client.query<{
      created: boolean;
      activity: boolean;
      absolute_expires_at: Date | null;
      revoked_at: Date | null;
      refresh_family_id: string | null;
      ip: string | null;
      user_agent: string | null;
    }>(
      `SELECT created_at IS NOT NULL AS created, last_activity_at IS NOT NULL AS activity,
              absolute_expires_at, revoked_at, refresh_family_id, ip, user_agent
         FROM portal_sessions WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]).toEqual({
      created: true,
      activity: true,
      absolute_expires_at: null,
      revoked_at: null,
      refresh_family_id: null,
      ip: null,
      user_agent: null,
    });
  });

  it.each(['idle_expires_at', 'reported_auth_version'])(
    'refuses a session without %s',
    async (missing) => {
      // A NOT NULL violation names the column, not a constraint, hence its own assertion.
      const given: Record<string, string> = {
        user_id: `'${userId}'`,
        token_hash: `'missing-${missing}-${RUN}'`,
        method: `'password'`,
        idle_expires_at: 'now()',
        reported_auth_version: '0',
      };
      delete given[missing];
      await client.query('BEGIN');
      try {
        await expect(
          client.query(
            `INSERT INTO portal_sessions (${Object.keys(given).join(', ')})
             VALUES (${Object.values(given).join(', ')})`,
          ),
        ).rejects.toMatchObject({ code: '23502', column: missing });
      } finally {
        await client.query('ROLLBACK');
      }
    },
  );

  it('is deleted with the account', async () => {
    const owner = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, last_name, first_name)
       VALUES ($1, 'x', 'Cascade', 'Test') RETURNING id`,
      [`portal-sessions-cascade-${RUN}@example.test`],
    );
    const ownerId = owner.rows[0]!.id;
    await insertSession({ user: ownerId });
    await insertSession({ user: ownerId });
    const before = await client.query('SELECT 1 FROM portal_sessions WHERE user_id = $1', [
      ownerId,
    ]);
    expect(before.rowCount).toBe(2);

    await client.query('DELETE FROM users WHERE id = $1', [ownerId]);

    const after = await client.query('SELECT 1 FROM portal_sessions WHERE user_id = $1', [ownerId]);
    expect(after.rowCount).toBe(0);
  });
});

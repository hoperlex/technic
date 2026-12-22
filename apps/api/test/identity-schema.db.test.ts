import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import type { PgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/db/migration-journal';
import {
  identityLinks,
  identityRequests,
  identityRevocationHolds,
  mailKindEnum,
  users,
} from '../src/db/schema';

/**
 * The su10 identity tables as the database holds them (ADR 0266, migrations 0446 and 0447).
 *
 * It asserts what the database enforces and the code leans on: the two uniqueness rules of a link
 * (one identity per account and one account per identity — the whole auto-link rule rests on
 * them), the closed vocabularies held by CHECKs, the cascade from the account, and that a request
 * outlives a purged account. It also compares every declaration in `schema.ts` with the real
 * columns, because no gate does and a column that differs there would fail only at the first query
 * of the sync.
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/technic_test \
 *     pnpm check:db identity-schema
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const RUN = randomUUID().slice(0, 8);
const ISSUER = 'https://sso.example.invalid/realms/test';

let client: pg.Client;
let userId: string;

async function makeUser(label: string): Promise<string> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, last_name, first_name)
     VALUES ($1, 'x', 'Identity', $2) RETURNING id`,
    [`identity-${label}-${RUN}-${randomUUID().slice(0, 6)}@example.test`, label],
  );
  return res.rows[0]!.id;
}

async function insertLink(
  overrides: { user?: string; subject?: string; source?: string; issuer?: string } = {},
): Promise<string> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO identity_links (issuer, subject, user_id, source)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [
      overrides.issuer ?? ISSUER,
      overrides.subject ?? randomUUID(),
      overrides.user ?? userId,
      overrides.source ?? 'email',
    ],
  );
  return res.rows[0]!.id;
}

async function insertRequest(
  overrides: { subject?: string; status?: string; origin?: string } = {},
): Promise<string> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO identity_requests (issuer, subject, status, origin)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [
      ISSUER,
      overrides.subject ?? randomUUID(),
      overrides.status ?? 'pending',
      overrides.origin ?? 'kc_sync',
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

/**
 * The text of a declared default the way the database reports it back: `now()` and
 * `gen_random_uuid()` come from SQL objects, a string literal comes back as `'pending'::text` and a
 * boolean as `true`.
 */
function defaultText(value: unknown): string {
  if (typeof value === 'string') return `'${value}'::text`;
  if (typeof value === 'boolean') return String(value);
  return new PgDialect().sqlToQuery(value as never).sql;
}

async function declarationMatches(table: PgTable, name: string): Promise<void> {
  const declared = getTableConfig(table).columns.map((c) => ({
    name: c.name,
    type: c.getSQLType(),
    notNull: c.notNull,
    default: c.hasDefault ? defaultText(c.default) : null,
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
      WHERE table_schema = 'public' AND table_name = $1`,
    [name],
  );
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  expect([...actual.rows].sort(byName)).toEqual([...declared].sort(byName));
}

describe.skipIf(!DB_URL)('su10 identity tables: what the database enforces', () => {
  beforeAll(async () => {
    client = new pg.Client({ connectionString: DB_URL });
    await client.connect();
    await applyMigrations(client);
    userId = await makeUser('owner');
  }, 120_000);

  afterAll(async () => {
    await client?.query(`DELETE FROM identity_requests WHERE issuer = $1`, [ISSUER]);
    await client?.query(`DELETE FROM users WHERE email LIKE $1`, [`identity-%-${RUN}-%`]);
    await client?.end().catch(() => undefined);
  }, 30_000);

  it('the declarations in schema.ts match the tables: columns, types, nullability and defaults', async () => {
    await declarationMatches(identityLinks, 'identity_links');
    await declarationMatches(identityRequests, 'identity_requests');
    await declarationMatches(identityRevocationHolds, 'identity_revocation_holds');
    // The new column of `users` is part of the same declaration as every other column of it.
    const col = await client.query<{ is_nullable: string; data_type: string }>(
      `SELECT is_nullable, data_type FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'temp_password_expires_at'`,
    );
    expect(col.rows).toEqual([{ is_nullable: 'YES', data_type: 'timestamp with time zone' }]);
    expect(users.tempPasswordExpiresAt.name).toBe('temp_password_expires_at');
  });

  it('the enum of the letter has the new value in the database and in schema.ts', async () => {
    const res = await client.query<{ enumlabel: string }>(
      `SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'mail_kind' ORDER BY e.enumsortorder`,
    );
    expect(res.rows.map((r) => r.enumlabel)).toEqual([...mailKindEnum.enumValues]);
    expect(res.rows.map((r) => r.enumlabel)).toContain('sso_access_granted');
  });

  it('one account per identity and one identity per account', async () => {
    const subject = randomUUID();
    const owner = await makeUser('one');
    await insertLink({ user: owner, subject });
    // The same `sub` for another account: the auto-link must never tie one su10 person to two.
    await rejectedBy(
      () => insertLink({ user: userId, subject }),
      'identity_links_issuer_subject_unique',
    );
    // Another `sub` for the same account: an account has one su10 identity.
    await rejectedBy(() => insertLink({ user: owner }), 'identity_links_issuer_user_unique');
    // The same `sub` under another issuer is a different identity.
    await insertLink({ user: userId, subject, issuer: `${ISSUER}-other` });
  });

  it('takes the three link sources and refuses any other', async () => {
    for (const source of ['email', 'request', 'admin']) {
      await insertLink({ user: await makeUser(source), source });
    }
    await rejectedBy(
      async () => insertLink({ user: await makeUser('file'), source: 'link_file' }),
      'identity_links_source_check',
    );
  });

  it('keeps a request unique per identity and its vocabularies closed', async () => {
    const subject = randomUUID();
    await insertRequest({ subject });
    await rejectedBy(() => insertRequest({ subject }), 'identity_requests_issuer_subject_unique');
    await rejectedBy(() => insertRequest({ status: 'approved' }), 'identity_requests_status_check');
    await rejectedBy(() => insertRequest({ origin: 'import' }), 'identity_requests_origin_check');
  });

  it('fills the defaults of a request: pending, in the group, never seen, nobody decided', async () => {
    const id = await insertRequest();
    const row = await client.query(
      `SELECT status, in_group, first_seen_at, last_seen_at, decided_by, auto_link_blocked_at,
              email, full_name FROM identity_requests WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]).toEqual({
      status: 'pending',
      in_group: true,
      first_seen_at: null,
      last_seen_at: null,
      decided_by: null,
      auto_link_blocked_at: null,
      email: '',
      full_name: '',
    });
  });

  it('deletes a link with its account, and the hold with the link', async () => {
    const owner = await makeUser('cascade');
    const linkId = await insertLink({ user: owner });
    await client.query(
      `INSERT INTO identity_revocation_holds (link_id, reason) VALUES ($1, 'mass')`,
      [linkId],
    );
    await client.query('DELETE FROM users WHERE id = $1', [owner]);
    const links = await client.query('SELECT 1 FROM identity_links WHERE id = $1', [linkId]);
    const holds = await client.query('SELECT 1 FROM identity_revocation_holds WHERE link_id = $1', [
      linkId,
    ]);
    expect(links.rowCount).toBe(0);
    expect(holds.rowCount).toBe(0);
  });

  it('keeps a request when the account it was linked to is purged', async () => {
    const owner = await makeUser('purged');
    const id = await insertRequest({ status: 'linked' });
    await client.query('UPDATE identity_requests SET linked_user_id = $1 WHERE id = $2', [
      owner,
      id,
    ]);
    await client.query('DELETE FROM users WHERE id = $1', [owner]);
    const row = await client.query<{ linked_user_id: string | null }>(
      'SELECT linked_user_id FROM identity_requests WHERE id = $1',
      [id],
    );
    expect(row.rows[0]!.linked_user_id).toBeNull();
  });

  it('closes the hold vocabularies', async () => {
    const linkId = await insertLink({ user: await makeUser('hold') });
    await rejectedBy(
      () =>
        client.query(`INSERT INTO identity_revocation_holds (link_id, reason) VALUES ($1, 'x')`, [
          linkId,
        ]),
      'identity_revocation_holds_reason_check',
    );
    await rejectedBy(
      () =>
        client.query(
          `INSERT INTO identity_revocation_holds (link_id, reason, state) VALUES ($1, 'mass', 'x')`,
          [linkId],
        ),
      'identity_revocation_holds_state_check',
    );
  });
});

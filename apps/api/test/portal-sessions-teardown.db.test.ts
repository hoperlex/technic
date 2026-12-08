import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyMigrations,
  diffMigrations,
  listMigrationFiles,
  readMigration,
} from '../src/db/migration-journal';

/**
 * The rollback of the cookie-session migration, rehearsed (ADR 0261, decision 11, exit (a)).
 *
 * The deploy of stages 1s + 1a brings migration `portal_sessions` and cannot be undone by a
 * code-only `--previous` or by `--restore-db`, so the way back is a transaction typed by hand into
 * `psql` at the moment something is already wrong. That is the worst time to learn that it does not
 * run. This file runs it on a database built from nothing by the real migrations, and then runs the
 * migration again, which is what a rolled-back deploy that is deployed once more does.
 *
 * **The SQL is taken from the documents, not retold here.** The same transaction is written in
 * three places a person under pressure may open: the header of the migration, the ADR and the
 * runbook. The test cuts it out of each, requires the three to agree line for line, and runs the
 * copy from the migration header. A fourth copy in this file would stay green after the first edit
 * of the original — and the thing under test is the text a person will paste.
 *
 * Cases, in order (they share one database and each leaves it for the next):
 *   1. the three texts agree, and the name in the DELETE is this migration's file;
 *   2. a journal row that is not there makes the block raise, and `COMMIT` of the aborted
 *      transaction rolls back the `DROP TABLE` too — the safety the block exists for;
 *   3. the real run, with a session row in the table: the table and exactly its journal row go, the
 *      account and everything else stay;
 *   4. the journal is what it was before the deploy, so the old image's start-up check finds
 *      nothing missing;
 *   5. the migration applies cleanly again and the table comes back whole.
 *
 * OWN DATABASE, NOT THE SHARED ONE: `DROP TABLE` takes ACCESS EXCLUSIVE on `users`, which would
 * stall every neighbouring file on the shared base, and the rehearsal must not remove the table
 * from under them. The database is created, migrated from scratch and dropped in `afterAll`.
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/technic_test \
 *     pnpm check:db portal-sessions-teardown
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const OWN_DB_NAME = 'technic_portal_sessions_teardown';
const OWN_DB = DB_URL?.replace(/\/[^/]+$/, `/${OWN_DB_NAME}`);
const ADMIN_DB = DB_URL?.replace(/\/[^/]+$/, '/postgres');

const RUN = randomUUID().slice(0, 8);
/** Found by its name without the number: parallel streams take numbers and a merge renumbers. */
const MIGRATION_SUFFIX = '_portal_sessions.sql';

const DOCS = {
  adr: '../../../docs/adr/0261-portal-session-cookie-and-csrf.md',
  runbook: '../../../docs/runbook.md',
} as const;

function migrationFile(): string {
  const files = listMigrationFiles().filter((f) => f.endsWith(MIGRATION_SUFFIX));
  // Exactly one: zero means the file was renamed and the test would rehearse nothing; two means a
  // copy landed under a second number and the migrator would run it twice.
  if (files.length !== 1) {
    throw new Error(
      `expected one migration *${MIGRATION_SUFFIX}, found: ${files.join(', ') || 'none'}`,
    );
  }
  return files[0]!;
}

/** The transaction as the migration header prints it: `--` and three spaces before every line. */
function teardownFromMigrationHeader(file: string): string[] {
  const lines = readMigration(file).split('\n');
  const begin = lines.indexOf('--   BEGIN;');
  const end = lines.indexOf('--   COMMIT;', begin);
  if (begin < 0 || end < 0) {
    throw new Error(`${file}: no teardown transaction between «--   BEGIN;» and «--   COMMIT;»`);
  }
  return lines.slice(begin, end + 1).map((line) => {
    if (!line.startsWith('--   '))
      throw new Error(`${file}: a teardown line is not a comment: ${line}`);
    return line.slice('--   '.length).trimEnd();
  });
}

/** The first ```sql block of a document that holds `marker`, without the indent of its fence. */
function teardownFromDoc(path: string, marker: string): string[] {
  const lines = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const open = /^(\s*)```sql\s*$/u.exec(lines[i]!);
    if (!open) continue;
    const indent = open[1]!;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length && !/^\s*```\s*$/u.test(lines[j]!); j += 1) {
      body.push(lines[j]!.startsWith(indent) ? lines[j]!.slice(indent.length) : lines[j]!);
    }
    if (body.some((line) => line.includes(marker))) return body.map((line) => line.trimEnd());
  }
  throw new Error(`${path}: no sql block with «${marker}»`);
}

let client: pg.Client;
let file: string;
let userId: string;
let sessionId: string;

async function one<T extends Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T> {
  const { rows } = await client.query<T>(text, params);
  if (!rows[0]) throw new Error(`no row: ${text}`);
  return rows[0];
}

const tableExists = async (): Promise<boolean> =>
  (await one<{ t: string | null }>("SELECT to_regclass('public.portal_sessions') AS t")).t != null;

const journalRows = async (): Promise<number> =>
  Number(
    (await one<{ n: string }>('SELECT count(*) AS n FROM _migrations WHERE name = $1', [file])).n,
  );

/** What `psql` does with the pasted block: the statements go in, and an error stops them. */
const runTeardown = (sql: string) => client.query(sql);

describe.skipIf(!DB_URL)('rollback of the portal_sessions migration, rehearsed', () => {
  beforeAll(async () => {
    file = migrationFile();
    const admin = new pg.Client({ connectionString: ADMIN_DB });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${OWN_DB_NAME}`);
    } finally {
      await admin.end();
    }
    client = new pg.Client({ connectionString: OWN_DB });
    await client.connect();
    // The first migrations expect these extensions and do not create them.
    for (const ext of ['pgcrypto', 'citext', 'pg_trgm']) {
      await client.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
    }
    await applyMigrations(client);

    const user = await one<{ id: string }>(
      // `full_name` is generated, so the account is made by raw SQL with the parts it is built from.
      `INSERT INTO users (email, password_hash, last_name, first_name)
       VALUES ($1, 'x', 'Teardown', 'Test') RETURNING id`,
      [`portal-sessions-teardown-${RUN}@example.test`],
    );
    userId = user.id;
    const session = await one<{ id: string }>(
      `INSERT INTO portal_sessions
         (user_id, token_hash, method, idle_expires_at, reported_auth_version)
       VALUES ($1, $2, 'password', now() + interval '14 days', 0) RETURNING id`,
      [userId, `hash-${RUN}`],
    );
    sessionId = session.id;
  }, 240_000);

  afterAll(async () => {
    await client?.end().catch(() => undefined);
    if (!ADMIN_DB) return;
    const admin = new pg.Client({ connectionString: ADMIN_DB });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }, 60_000);

  it('the migration header, the ADR and the runbook carry the same transaction, naming this migration file', () => {
    const header = teardownFromMigrationHeader(file);
    expect(teardownFromDoc(DOCS.adr, 'DROP TABLE portal_sessions')).toEqual(header);
    expect(teardownFromDoc(DOCS.runbook, 'DROP TABLE portal_sessions')).toEqual(header);
    // «The name in the DELETE follows a renumbering of this file»: a renumbering that forgot the
    // documents would make the real run delete nothing, and the block would refuse and roll back.
    expect(header).toContain(`  DELETE FROM _migrations WHERE name = '${file}';`);
    expect(header[0]).toBe('BEGIN;');
    expect(header).toContain("SET LOCAL lock_timeout = '10s';");
    expect(header.at(-1)).toBe('COMMIT;');
  });

  it('the starting point is the deployed one: the table, its journal row and a session in it', async () => {
    expect(await tableExists()).toBe(true);
    expect(await journalRows()).toBe(1);
    expect((await one<{ n: string }>('SELECT count(*) AS n FROM portal_sessions')).n).toBe('1');
  });

  it('raises and rolls back the DROP TABLE too when the journal has no row of that name', async () => {
    const wrongName = teardownFromMigrationHeader(file)
      .join('\n')
      .replace(`name = '${file}'`, "name = '9999_no_such_migration.sql'");
    await expect(runTeardown(wrongName)).rejects.toThrow(/expected one journal row, deleted 0/u);
    // The block failed inside the transaction, which is now aborted. `psql` goes on to the next
    // statement of the pasted text, and `COMMIT` of an aborted transaction rolls it back.
    await client.query('COMMIT');

    expect(await tableExists()).toBe(true);
    expect(await journalRows()).toBe(1);
    expect((await one<{ n: string }>('SELECT count(*) AS n FROM portal_sessions')).n).toBe('1');
  });

  it('the documented transaction drops the table and exactly its journal row, and nothing else', async () => {
    const journalBefore = Number(
      (await one<{ n: string }>('SELECT count(*) AS n FROM _migrations')).n,
    );
    await runTeardown(teardownFromMigrationHeader(file).join('\n'));

    expect(await tableExists()).toBe(false);
    expect(await journalRows()).toBe(0);
    expect(Number((await one<{ n: string }>('SELECT count(*) AS n FROM _migrations')).n)).toBe(
      journalBefore - 1,
    );
    // Only the cookie sessions are lost: the account stays, and deleting it no longer meets the
    // foreign key of a table that is gone (its triggers on `users` went with `DROP TABLE`).
    expect(
      (await one<{ n: string }>('SELECT count(*) AS n FROM users WHERE id = $1', [userId])).n,
    ).toBe('1');
    const leftovers = await one<{ n: string }>(
      "SELECT count(*) AS n FROM pg_constraint WHERE conname LIKE 'portal_sessions%'",
    );
    expect(leftovers.n).toBe('0');
    await client.query('DELETE FROM users WHERE id = $1', [userId]);
  });

  it('leaves the journal as it was before the deploy: only this migration is pending, none is missing', async () => {
    const diff = await diffMigrations(client);
    // `pending` is what the NEW image would apply; `missing` (the journal naming a file the image
    // does not have) is what makes the OLD image refuse to start, and it must be empty.
    expect(diff.pending).toEqual([file]);
    expect(diff.missing).toEqual([]);
  });

  it('applies the migration cleanly again, and the table comes back whole', async () => {
    const applied = await applyMigrations(client);
    expect(applied).toEqual([file]);

    expect(await tableExists()).toBe(true);
    expect(await journalRows()).toBe(1);
    const indexes = await client.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'portal_sessions' ORDER BY indexname`,
    );
    expect(indexes.rows.map((r) => r.indexname)).toEqual([
      'portal_sessions_pkey',
      'portal_sessions_refresh_family_idx',
      'portal_sessions_token_hash_unique',
      'portal_sessions_user_idx',
    ]);
    // Empty after the rebuild, and usable: the sessions of the first attempt are gone for good.
    const fresh = await one<{ id: string }>(
      `INSERT INTO users (email, password_hash, last_name, first_name)
       VALUES ($1, 'x', 'Teardown', 'Again') RETURNING id`,
      [`portal-sessions-teardown-again-${RUN}@example.test`],
    );
    expect((await one<{ n: string }>('SELECT count(*) AS n FROM portal_sessions')).n).toBe('0');
    const created = await one<{ id: string }>(
      `INSERT INTO portal_sessions
         (user_id, token_hash, method, idle_expires_at, reported_auth_version)
       VALUES ($1, $2, 'password', now() + interval '14 days', 0) RETURNING id`,
      [fresh.id, `hash-again-${RUN}`],
    );
    expect(created.id).not.toBe(sessionId);
  });
});

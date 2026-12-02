import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MODULE_GRANTS, ROLE_ADDON_PERMISSIONS } from '@technic/contracts';
import { applyMigrations, listMigrationFiles, readMigration } from '../src/db/migration-journal';

/**
 * The migration that takes `serviceRequests.assign` off the IT set (ADR 0256), checked by its own
 * text against a real database: the removal, the session refresh of exactly the holders, the
 * hand-built set it must not touch, the rerun, and the guard that stops a release before the
 * restart.
 *
 * WHY ITS OWN DATABASE. The file inserts accounts and grants and re-runs a catalog migration; the
 * shared test database is also read by files that count holders of the system sets. The cluster is
 * taken from `TEST_DATABASE_URL`, the database is created and dropped here.
 *
 * FOUND BY SUFFIX, NOT BY NUMBER: a parallel stream may take the number, and the integrator
 * renumbers. The journal has already applied the file in `beforeAll`, so every case first puts the
 * right back by hand (the state a database had before the release) and then runs the file the way the
 * migrator runs it: one transaction on its own connection.
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const OWN_DB_NAME = 'technic_it_assign_drop_test';
const OWN_DB = DB_URL?.replace(/\/[^/]+$/, `/${OWN_DB_NAME}`);
const ADMIN_DB = DB_URL?.replace(/\/[^/]+$/, '/postgres');

const SUFFIX = '_office_equipment_it_drop_assign.sql';
const IT = 'office_equipment_it_approver';
const OPERATOR = 'office_equipment_operator';
const ASSIGN = 'serviceRequests.assign';

let client: pg.Client;
let runNo = 0;

function migrationSql(): string {
  const files = listMigrationFiles().filter((name) => name.endsWith(SUFFIX));
  expect(files, `exactly one migration *${SUFFIX}`).toHaveLength(1);
  return readMigration(files[0]!);
}

/** The file as the migrator runs it: one transaction on a connection of its own. */
async function runMigration(prepare?: (c: pg.Client) => Promise<void>): Promise<void> {
  const conn = new pg.Client({ connectionString: OWN_DB });
  await conn.connect();
  try {
    await conn.query('BEGIN');
    await prepare?.(conn);
    await conn.query(migrationSql());
    await conn.query('COMMIT');
  } catch (e) {
    await conn.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await conn.end();
  }
}

async function rightsOf(code: string): Promise<string[]> {
  const { rows } = await client.query<{ permission: string }>(
    `SELECT gp.permission FROM grant_permissions gp JOIN grants g ON g.id = gp.grant_id
      WHERE g.code = $1`,
    [code],
  );
  return rows.map((r) => r.permission).sort();
}

async function putAssignBack(): Promise<void> {
  await client.query(
    `INSERT INTO grant_permissions (grant_id, permission)
     SELECT id, $2 FROM grants WHERE code = $1
     ON CONFLICT (grant_id, permission) DO NOTHING`,
    [IT, ASSIGN],
  );
}

async function makeUser(tag: string): Promise<string> {
  runNo += 1;
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO users (email, last_name, first_name, password_hash, role, is_active)
     VALUES ($1, 'Фикстура', $2, 'x', 'shtab'::role, true) RETURNING id`,
    [`it-assign-drop-${tag}-${runNo}@example.invalid`, tag],
  );
  return rows[0]!.id;
}

async function hold(userId: string, code: string): Promise<void> {
  await client.query(
    `INSERT INTO user_grants (user_id, grant_id)
     SELECT $1, id FROM grants WHERE code = $2`,
    [userId, code],
  );
}

async function versionOf(userId: string): Promise<number> {
  const { rows } = await client.query<{ auth_version: number }>(
    'SELECT auth_version FROM users WHERE id = $1',
    [userId],
  );
  return rows[0]!.auth_version;
}

describe.skipIf(!DB_URL)('профиль ИТ без распределения: миграция каталога (ADR 0256)', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: ADMIN_DB });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME}`);
      await admin.query(`CREATE DATABASE ${OWN_DB_NAME}`);
    } finally {
      await admin.end();
    }
    client = new pg.Client({ connectionString: OWN_DB });
    await client.connect();
    for (const ext of ['pgcrypto', 'citext', 'pg_trgm']) {
      await client.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
    }
    await applyMigrations(client);
  }, 300_000);

  afterAll(async () => {
    await client?.end();
    if (!ADMIN_DB) return;
    const admin = new pg.Client({ connectionString: ADMIN_DB });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME}`);
    } finally {
      await admin.end();
    }
  });

  it('база после миграций: у ИТ-набора права распределения нет, у «Ведения» оно есть', async () => {
    expect(await rightsOf(IT)).not.toContain(ASSIGN);
    expect(await rightsOf(OPERATOR)).toContain(ASSIGN);
    // The declaration the catalog guard compares with says the same, and says it without the right.
    expect(ROLE_ADDON_PERMISSIONS[IT]).not.toContain(ASSIGN);
    expect(ROLE_ADDON_PERMISSIONS[OPERATOR]).toContain(ASSIGN);
    // Nobody else's set was holding it (the executor set stays a work-by-hand set).
    expect(MODULE_GRANTS.office_equipment_executor.permissions).not.toContain(ASSIGN);
  });

  it('описание набора больше не обещает ни сквозного взгляда, ни назначения', async () => {
    const { rows } = await client.query<{ description: string }>(
      'SELECT description FROM grants WHERE code = $1',
      [IT],
    );
    const text = rows[0]!.description;
    expect(text).not.toContain('в том числе себя');
    expect(text).not.toContain('всех площадок');
    expect(text).toContain('Исполнителей не назначает');
  });

  it('накат на состояние «до выката»: право снято, держатели набора вышли из старых сессий', async () => {
    await putAssignBack();
    const holder = await makeUser('holder');
    const holderToo = await makeUser('holder-too');
    const operatorOnly = await makeUser('operator-only');
    const nobody = await makeUser('nobody');
    await hold(holder, IT);
    await hold(holderToo, IT);
    await hold(operatorOnly, OPERATOR);
    const before = {
      holder: await versionOf(holder),
      holderToo: await versionOf(holderToo),
      operatorOnly: await versionOf(operatorOnly),
      nobody: await versionOf(nobody),
    };
    const rightsBefore = await rightsOf(IT);
    expect(rightsBefore).toContain(ASSIGN);
    const operatorBefore = await rightsOf(OPERATOR);

    await runMigration();

    expect(await rightsOf(IT)).toEqual(rightsBefore.filter((r) => r !== ASSIGN));
    // «Ведение» is not touched: the distribution moved to it, it was not taken from it.
    expect(await rightsOf(OPERATOR)).toEqual(operatorBefore);
    // Exactly the holders of the IT set refresh their sessions.
    expect(await versionOf(holder)).toBe(before.holder + 1);
    expect(await versionOf(holderToo)).toBe(before.holderToo + 1);
    expect(await versionOf(operatorOnly)).toBe(before.operatorOnly);
    expect(await versionOf(nobody)).toBe(before.nobody);
  });

  it('повторный накат ничего не меняет и никого не выкидывает из сессии', async () => {
    const holder = await makeUser('rerun');
    await hold(holder, IT);
    const version = await versionOf(holder);
    const rights = await rightsOf(IT);
    expect(rights).not.toContain(ASSIGN);

    await runMigration();

    expect(await rightsOf(IT)).toEqual(rights);
    expect(await versionOf(holder)).toBe(version);
  });

  it('набор, собранный руками с этим правом, миграция не трогает', async () => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO grants (code, name, is_system, description)
       VALUES ($1, 'Распределитель (ручной)', false, 'собран администратором')
       RETURNING id`,
      [`it-assign-drop-hand-${Date.now()}`],
    );
    const grantId = rows[0]!.id;
    await client.query(
      `INSERT INTO grant_permissions (grant_id, permission) VALUES ($1, $2), ($1, 'serviceRequests.read')`,
      [grantId, ASSIGN],
    );
    const handHolder = await makeUser('hand');
    await client.query('INSERT INTO user_grants (user_id, grant_id) VALUES ($1, $2)', [
      handHolder,
      grantId,
    ]);
    const version = await versionOf(handHolder);

    await putAssignBack();
    await runMigration();

    const { rows: kept } = await client.query<{ permission: string }>(
      'SELECT permission FROM grant_permissions WHERE grant_id = $1 ORDER BY permission',
      [grantId],
    );
    expect(kept.map((r) => r.permission)).toEqual([ASSIGN, 'serviceRequests.read']);
    // Its holder is not an IT-set holder, so the session of that account is not raised.
    expect(await versionOf(handHolder)).toBe(version);
  });

  it('караул срывает накат словами, если у «Ведения» права распределения нет', async () => {
    await putAssignBack();
    let message = '';
    try {
      await runMigration(async (conn) => {
        await conn.query(
          `DELETE FROM grant_permissions gp USING grants g
            WHERE gp.grant_id = g.id AND g.code = $1 AND gp.permission = $2`,
          [OPERATOR, ASSIGN],
        );
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('the distribution has no owner left');
    // The refusal rolled everything back with it: the IT set still holds the right.
    expect(await rightsOf(IT)).toContain(ASSIGN);
    expect(await rightsOf(OPERATOR)).toContain(ASSIGN);
    // Leave the database in the migrated state for the cases that may follow.
    await runMigration();
    expect(await rightsOf(IT)).not.toContain(ASSIGN);
  });
});

import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values of these modules are taken through `await import` after the environment
// is set, because the config validates it at import time and throws without it.
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';
import { loginWithCookies, type RequestAuth } from './cookie-session';

/**
 * Driver creation with both credential kinds at once (`POST /api/v1/drivers`, `secondLicense`;
 * ADR 0095, decision 9).
 *
 * Why the database. The two documents and the card are one transaction, and what stops the second
 * one is a unique index: only a live schema can show that nothing is left of the first.
 *
 * Run (own database with the pgcrypto, citext and pg_trgm extensions):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/<db> \
 *     npx vitest run driver-create-documents --maxWorkers=1
 *
 * Without `TEST_DATABASE_URL` the file is skipped.
 */

const DB_URL = process.env.TEST_DATABASE_URL;

/** Own suffix per run: the database of db tests is shared and survives a rerun. */
const RUN = randomUUID().slice(0, 8);
const PASSWORD = 'db-test-password-123';
const ADMIN_EMAIL = `db-drvdoc-admin-${RUN}@example.invalid`;

/**
 * SNILS is generated, not taken from the seed: seed numbers in a shared database belong to live
 * cards. The checksum follows the pension fund rules, otherwise parsing rejects the number before
 * the database does.
 */
function makeSnils(): string {
  const nums = Array.from({ length: 9 }, (_, i) =>
    i === 0 ? 1 + Math.floor(Math.random() * 9) : Math.floor(Math.random() * 10),
  );
  const sum = nums.reduce((acc, digit, i) => acc + digit * (9 - i), 0);
  const rest = sum < 100 ? sum : sum % 101;
  const checksum = rest === 100 ? 0 : rest;
  return `${nums.join('')}${String(checksum).padStart(2, '0')}`;
}

interface Ctx {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  closeDb: () => Promise<void>;
  auth: RequestAuth;
}

let ctx: Ctx | undefined;

/** The config is read at import, so the environment is set before the first `import('../src/...')`. */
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

describe.skipIf(!DB_URL)('driver creation with two documents', () => {
  beforeAll(async () => {
    prepareEnv(DB_URL!);
    await migrate(DB_URL!);

    const { db, closeDb } = await import('../src/db/client');
    const { hashPassword } = await import('../src/auth/password');
    const { buildApp } = await import('../src/app');

    await db.execute(sql`
      INSERT INTO users (email, last_name, first_name, middle_name, password_hash, role,
                         is_active, email_verified_at)
      VALUES (${ADMIN_EMAIL}, 'Тестовый', 'Администратор', '',
              ${await hashPassword(PASSWORD)}, 'admin'::role, true, now())`);

    const app = await buildApp();
    const session = await loginWithCookies(app, { email: ADMIN_EMAIL, password: PASSWORD });
    ctx = { app, db, closeDb, auth: session.auth() };
  }, 120_000);

  afterAll(async () => {
    if (!ctx) return;
    await ctx.app.close();
    // The audit log and the cards hold the admin by foreign keys, so they go first. Deleting a
    // person cascades to its periods and documents.
    const ours = sql`SELECT id FROM users WHERE email = ${ADMIN_EMAIL}`;
    await ctx.db.execute(sql`DELETE FROM audit_log WHERE actor_user_id IN (${ours})`);
    await ctx.db.execute(sql`DELETE FROM persons WHERE created_by IN (${ours})`);
    await ctx.db.execute(sql`DELETE FROM users WHERE email = ${ADMIN_EMAIL}`);
    await ctx.closeDb();
  });

  async function create(tractorNumber: string, lastName: string, snils: string) {
    const categories = await ctx!.app.inject({
      method: 'GET',
      url: '/api/v1/drivers/license-categories?type=driver_license',
      ...ctx!.auth,
    });
    const [category] = categories.json<{ id: string }[]>();
    return ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/drivers',
      ...ctx!.auth,
      payload: {
        lastName,
        firstName: 'Пётр',
        snils,
        jobTitle: 'Машинист экскаватора',
        license: {
          credentialType: 'driver_license',
          number: `V${RUN}${lastName.length}`,
          categories: [{ categoryId: category!.id }],
        },
        secondLicense: { credentialType: 'tractor_license', number: tractorNumber, categories: [] },
      },
    });
  }

  it('saves the card with both documents', async () => {
    const res = await create(`T${RUN}`, 'Первый', makeSnils());
    expect(res.statusCode).toBe(201);
    const dto = res.json<{ jobTitle: string; licenses: { credentialTypeCode: string }[] }>();
    expect(dto.jobTitle).toBe('Машинист экскаватора');
    expect(dto.licenses.map((l) => l.credentialTypeCode).sort()).toEqual([
      'driver_license',
      'tractor_license',
    ]);
  });

  it('leaves no card behind when the second number is taken', async () => {
    const snils = makeSnils();
    const res = await create(`T${RUN}`, 'Второй-занятый', snils);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('secondLicense.number');
    const left = await ctx!.db.execute(sql`SELECT 1 FROM persons WHERE snils = ${snils}`);
    expect(left.rows).toHaveLength(0);
  });
});

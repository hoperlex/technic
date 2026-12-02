import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ServiceRequestDto } from '@technic/contracts';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values are imported after the environment is set, because the config validates
// it at import time.
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';
import { officeEquipmentModelId } from './office-equipment-model';

/**
 * THE LIST'S FREE-TEXT SEARCH AND THE STATUS SET (ADR 0252, customer remarks 1 and 6).
 *
 * What is proved, and why it needs a database. The search is a disjunction over sources that live in
 * other tables (author, named executors, service company, object), each one a self-contained
 * `EXISTS`; the status filter splits the stored `new` by whether the request has executors. Both are
 * SQL, and the claims are about WHICH ROWS come back — a mock cannot say that a purely numeric
 * inventory number is found, or that a request handed to a contractor company reads «Назначена».
 *
 * THE COUNT AND THE BUTTON ARE CHECKED TOO. `listWhere` has three readers: the page, the count of
 * that page (it joins only the equipment card) and `POST /messages/read-all` (the same). A condition
 * that leaned on a join the other two lack would fail them with «missing FROM-clause entry» or make
 * `total` disagree with the rows; every case here asserts `total === items.length` for that reason.
 *
 * OWN DATABASE, because the claims are about exact row sets: another run's request would make
 * «finds only this one» false. Created, migrated from scratch and dropped in `afterAll`
 * (model: `service-request-urgency.db.test.ts`).
 *
 * Run (the test creates and drops the database itself; the URL is needed for the server address):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:55990/postgres \
 *     pnpm --filter @technic/api exec vitest run test/service-request-list-search.db.test.ts
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const OWN_DB_NAME = 'technic_sr_list_search_test';
const OWN_DB = DB_URL?.replace(/\/[^/]+$/, `/${OWN_DB_NAME}`);
const ADMIN_DB = DB_URL?.replace(/\/[^/]+$/, '/postgres');

const RUN = randomUUID().slice(0, 8);
/**
 * Marker of the searched names. Letters only, on purpose: the case «search by request number» types
 * bare digits, which are ALSO a text search, and a digit inside a model name or an object code would
 * make that case depend on the random run suffix. The database is the test's own, so uniqueness
 * needs no random part.
 */
const TAG = 'lsr';
const PASSWORD = 'db-list-search-password-123';
const REQUESTS = '/api/v1/service-requests';
const EQUIPMENT = '/api/v1/office-equipment';

/** A purely numeric inventory number: the usual kind, and the one the old number-only branch lost. */
const NUMERIC_INVENTORY = '90817';

interface Auth {
  authorization: string;
}

interface Fixture {
  /** Created by the admin, no executors: «Новая». The unit carries the numeric inventory number. */
  plain: ServiceRequestDto;
  /** Created by the author «Авторов», a named executor «Исполнителев»: «Назначена». */
  named: ServiceRequestDto;
  /** Handed to the contractor company «СервисТестКо» (no named rows): «Назначена». */
  company: ServiceRequestDto;
  /** «В работе» with the executor «Назначенцев». */
  working: ServiceRequestDto;
  /** «Новая» on the OTHER object, requester «Кузнецов». */
  elsewhere: ServiceRequestDto;
}

interface Ctx {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  closeDb: () => Promise<void>;
  admin: Auth;
  fx: Fixture;
}

let ctx: Ctx;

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
  process.env.MAIL_ENABLED ??= 'false';
}

/** A ten-digit INN with a real check digit: the directory validates it on every counterparty. */
function innOf(base9: string): string {
  const weights = [2, 4, 10, 3, 5, 9, 4, 6, 8];
  const sum = weights.reduce((acc, w, i) => acc + w * Number(base9[i]), 0);
  return `${base9}${(sum % 11) % 10}`;
}

/** A fresh address per call: the shared rate limiter counts requests per address (`app.ts`). */
let requestNo = 0;
function nextAddress(): string {
  requestNo += 1;
  return `10.${(requestNo >> 16) & 0xff}.${(requestNo >> 8) & 0xff}.${requestNo & 0xff}`;
}

function inject(method: 'GET' | 'POST', url: string, auth: Auth, payload?: unknown) {
  return ctx.app.inject({
    method,
    url,
    headers: { ...auth },
    remoteAddress: nextAddress(),
    ...(payload === undefined ? {} : { payload }),
  });
}

interface Page {
  items: ServiceRequestDto[];
  total: number;
}

/** The list as the admin sees it; asserts the count agrees with the rows (one page is enough). */
async function listOf(query: Record<string, string>): Promise<Page> {
  const qs = new URLSearchParams({ pageSize: '200', ...query }).toString();
  const res = await inject('GET', `${REQUESTS}?${qs}`, ctx.admin);
  expect(res.statusCode, res.body).toBe(200);
  const page = res.json() as Page;
  expect(page.total, `total of ${qs}`).toBe(page.items.length);
  return page;
}

/** Numbers of the fixture requests in a result, in a stable order, ignoring any other row. */
function numbersOf(page: Page): number[] {
  const mine = new Set(Object.values(ctx.fx).map((r) => r.num));
  return page.items
    .map((r) => r.num)
    .filter((n) => mine.has(n))
    .sort((a, b) => a - b);
}

function nums(...requests: ServiceRequestDto[]): number[] {
  return requests.map((r) => r.num).sort((a, b) => a - b);
}

describe.skipIf(!DB_URL)('список заявок: свободный поиск и набор статусов', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: ADMIN_DB });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME}`);
      await admin.query(`CREATE DATABASE ${OWN_DB_NAME}`);
    } finally {
      await admin.end();
    }
    const client = new pg.Client({ connectionString: OWN_DB });
    await client.connect();
    try {
      await client.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
      await client.query('CREATE EXTENSION IF NOT EXISTS citext');
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
      await applyMigrations(client);
    } finally {
      await client.end();
    }

    prepareEnv(OWN_DB!);
    const { db, closeDb } = await import('../src/db/client');
    const { hashPassword } = await import('../src/auth/password');
    const { buildApp } = await import('../src/app');
    const passwordHash = await hashPassword(PASSWORD);

    async function makeObject(code: string, name: string): Promise<string> {
      const res = await db.execute<{ id: string }>(sql`
        INSERT INTO construction_objects (code, name, address)
        VALUES (${code}, ${name}, 'г Москва, ул Тестовая, д 1')
        RETURNING id`);
      return res.rows[0]!.id;
    }
    const mainObject = await makeObject(`LS-${TAG}`, 'Площадка Поиска');
    const otherObject = await makeObject(`LD-${TAG}`, 'Склад Дальний');

    async function makeUser(
      lastName: string,
      role: string,
    ): Promise<{ id: string; email: string }> {
      const email = `db-ls-${randomUUID().slice(0, 8)}-${RUN}@example.invalid`;
      const res = await db.execute<{ id: string }>(sql`
        INSERT INTO users (email, last_name, first_name, middle_name, password_hash, role,
                           is_active, email_verified_at)
        VALUES (${email}, ${lastName}, 'Тест', 'Тестович', ${passwordHash},
                ${sql.raw(`'${role}'::role`)}, true, now())
        RETURNING id`);
      return { id: res.rows[0]!.id, email };
    }
    const adminUser = await makeUser('Админов', 'admin');
    const author = await makeUser('Авторов', 'shtab');
    const executor = await makeUser('Исполнителев', 'shtab');
    const worker = await makeUser('Назначенцев', 'shtab');
    await db.execute(sql`
      INSERT INTO user_construction_objects (user_id, construction_object_id)
      VALUES (${author.id}, ${mainObject})`);

    // The author may create requests: the set of «Заявитель» is what a plain requester holds.
    const grantRow = await db.execute<{ id: string }>(sql`
      INSERT INTO grants (code, name, is_system) VALUES (${`ls_author_${RUN}`}, 'Заявитель', false)
      RETURNING id`);
    const grantId = grantRow.rows[0]!.id;
    await db.execute(sql`INSERT INTO grant_roles (grant_id, role) VALUES (${grantId}, 'shtab')`);
    await db.execute(sql`
      INSERT INTO grant_permissions (grant_id, permission) VALUES
        (${grantId}, 'serviceRequests.read'),
        (${grantId}, 'serviceRequests.create')`);
    await db.execute(sql`
      INSERT INTO user_grants (user_id, grant_id, granted_by, origin)
      VALUES (${author.id}, ${grantId}, ${adminUser.id}, 'manual')`);

    const companyRow = await db.execute<{ id: string }>(sql`
      INSERT INTO counterparties (type, name, inn)
      VALUES ('service'::counterparty_type, 'СервисТестКо', ${innOf('770000001')})
      RETURNING id`);
    const companyId = companyRow.rows[0]!.id;

    const typeRow = await db.execute<{ id: string }>(
      sql`SELECT id FROM office_equipment_types WHERE code = 'mfp'`,
    );
    const typeId = typeRow.rows[0]?.id;
    if (!typeId) throw new Error('В базе нет типов оргтехники: миграция 0104 не применена');

    const app = await buildApp();
    await app.ready();

    async function login(email: string): Promise<Auth> {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password: PASSWORD },
        remoteAddress: nextAddress(),
      });
      expect(res.statusCode, res.body).toBe(200);
      return { authorization: `Bearer ${res.json().accessToken}` };
    }
    const adminAuth = await login(adminUser.email);
    const authorAuth = await login(author.email);

    ctx = {
      app,
      db,
      closeDb,
      admin: adminAuth,
      fx: undefined as unknown as Fixture,
    };

    let unitNo = 0;
    async function makeUnit(objectId: string, model: string, inventory: string, serial: string) {
      unitNo += 1;
      const res = await inject('POST', EQUIPMENT, adminAuth, {
        equipmentTypeId: typeId,
        modelId: await officeEquipmentModelId(db, typeId!, model),
        objectId,
        location: `кабинет ${unitNo}`,
        inventoryNumber: inventory,
        serialNumber: serial,
      });
      expect(res.statusCode, res.body).toBe(201);
      return (res.json() as { id: string }).id;
    }
    async function makeRequest(
      auth: Auth,
      unitId: string,
      responsibleName: string,
    ): Promise<ServiceRequestDto> {
      const res = await inject('POST', REQUESTS, auth, {
        officeEquipmentId: unitId,
        description: 'Не печатает, зажёвывает бумагу',
        responsibleName,
        responsiblePhone: '+79990000000',
      });
      expect(res.statusCode, res.body).toBe(201);
      return (res.json() as { request: ServiceRequestDto }).request;
    }

    const plainUnit = await makeUnit(
      mainObject,
      `Kyocera Поисковый ${TAG}`,
      NUMERIC_INVENTORY,
      `SN-LS-${TAG}`,
    );
    const namedUnit = await makeUnit(
      mainObject,
      `Pantum Второй ${TAG}`,
      `LS-N-${TAG}`,
      `SN-N-${TAG}`,
    );
    const companyUnit = await makeUnit(
      mainObject,
      `Canon Третий ${TAG}`,
      `LS-C-${TAG}`,
      `SN-C-${TAG}`,
    );
    const workingUnit = await makeUnit(
      mainObject,
      `Ricoh Четвёртый ${TAG}`,
      `LS-W-${TAG}`,
      `SN-W-${TAG}`,
    );
    const elsewhereUnit = await makeUnit(
      otherObject,
      `HP Пятый ${TAG}`,
      `LD-E-${TAG}`,
      `SN-E-${TAG}`,
    );

    const plain = await makeRequest(adminAuth, plainUnit, 'Иванов Иван Иванович');
    const named = await makeRequest(authorAuth, namedUnit, 'Рябинин Пётр');
    const company = await makeRequest(adminAuth, companyUnit, 'Сидорова Анна');
    const working = await makeRequest(adminAuth, workingUnit, 'Петрова Мария');
    const elsewhere = await makeRequest(adminAuth, elsewhereUnit, 'Кузнецов Олег');

    /*
     * Assignment by SQL, not by the route: the route's own rules (candidates, mail, history) are not
     * what is under test, and the guard `service_request_executor_present` is satisfied by order —
     * the executor row first, the status after.
     */
    await db.execute(sql`
      INSERT INTO service_request_executors (request_id, user_id, assigned_by)
      VALUES (${named.id}, ${executor.id}, ${adminUser.id}),
             (${working.id}, ${worker.id}, ${adminUser.id})`);
    await db.execute(sql`
      UPDATE service_requests SET service_counterparty_id = ${companyId} WHERE id = ${company.id}`);
    await db.execute(sql`UPDATE service_requests SET status = 'in_work' WHERE id = ${working.id}`);

    ctx.fx = { plain, named, company, working, elsewhere };
  }, 240_000);

  afterAll(async () => {
    await ctx?.app?.close();
    await ctx?.closeDb?.();
    if (!ADMIN_DB) return;
    const admin = new pg.Client({ connectionString: ADMIN_DB });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME}`);
    } finally {
      await admin.end();
    }
  }, 60_000);

  describe('поиск находит заявку по всему, чем её опознают', () => {
    it('по номеру заявки: с префиксом и без', async () => {
      const { plain } = ctx.fx;
      expect(numbersOf(await listOf({ search: `СО-${plain.num}` }))).toEqual(nums(plain));
      expect(numbersOf(await listOf({ search: String(plain.num) }))).toEqual(nums(plain));
    });

    it('по чисто цифровому инвентарному номеру — раньше голые цифры искали только номер заявки', async () => {
      const { plain } = ctx.fx;
      expect(numbersOf(await listOf({ search: NUMERIC_INVENTORY }))).toEqual(nums(plain));
    });

    it('по серийному номеру и по модели', async () => {
      const { plain, named } = ctx.fx;
      expect(numbersOf(await listOf({ search: `SN-LS-${TAG}` }))).toEqual(nums(plain));
      expect(numbersOf(await listOf({ search: `Pantum Второй ${TAG}` }))).toEqual(nums(named));
    });

    it('по заявителю — имя из поля «Заявитель» заявки', async () => {
      const { company } = ctx.fx;
      expect(numbersOf(await listOf({ search: 'Сидорова' }))).toEqual(nums(company));
    });

    it('по автору заявки', async () => {
      const { named } = ctx.fx;
      expect(numbersOf(await listOf({ search: 'Авторов' }))).toEqual(nums(named));
    });

    it('по поимённому исполнителю', async () => {
      const { named, working } = ctx.fx;
      expect(numbersOf(await listOf({ search: 'Исполнителев' }))).toEqual(nums(named));
      expect(numbersOf(await listOf({ search: 'Назначенцев' }))).toEqual(nums(working));
    });

    it('по сервисной компании', async () => {
      const { company } = ctx.fx;
      expect(numbersOf(await listOf({ search: 'СервисТестКо' }))).toEqual(nums(company));
    });

    it('по коду и по названию объекта', async () => {
      const { plain, named, company, working, elsewhere } = ctx.fx;
      const mainFour = nums(plain, named, company, working);
      expect(numbersOf(await listOf({ search: `LS-${TAG}` }))).toEqual(mainFour);
      expect(numbersOf(await listOf({ search: 'Площадка Поиска' }))).toEqual(mainFour);
      expect(numbersOf(await listOf({ search: 'Склад Дальний' }))).toEqual(nums(elsewhere));
      expect(numbersOf(await listOf({ search: `LD-${TAG}` }))).toEqual(nums(elsewhere));
    });

    it('регистр не важен и для кириллицы: строчный запрос находит то же, что записанное с заглавной', async () => {
      const { plain, named, company } = ctx.fx;
      // One lower-case query per kind of source: the request's own column, the author's account, the
      // service company and the object name are four separate `ILIKE`s, and Cyrillic is where a
      // database with a byte-wise collation would silently stop folding case.
      expect(numbersOf(await listOf({ search: 'сидорова' }))).toEqual(nums(company));
      expect(numbersOf(await listOf({ search: 'авторов' }))).toEqual(nums(named));
      expect(numbersOf(await listOf({ search: 'сервистестко' }))).toEqual(nums(company));
      expect(numbersOf(await listOf({ search: 'склад дальний' }))).toEqual(nums(ctx.fx.elsewhere));
      expect(numbersOf(await listOf({ search: `kyocera поисковый ${TAG}` }))).toEqual(nums(plain));
    });

    it('строка, которой нет ни у кого, даёт пустой список, а не ошибку', async () => {
      const page = await listOf({ search: `нетТакого-${TAG}` });
      expect(page.total).toBe(0);
    });
  });

  describe('набор статусов', () => {
    it('«Назначена» — «Новая» с исполнителями: поимённым или сервисной компанией', async () => {
      const { named, company } = ctx.fx;
      expect(numbersOf(await listOf({ status: 'assigned' }))).toEqual(nums(named, company));
    });

    it('«Новая» — без исполнителей', async () => {
      const { plain, elsewhere } = ctx.fx;
      expect(numbersOf(await listOf({ status: 'new' }))).toEqual(nums(plain, elsewhere));
    });

    it('обе вместе дают всё хранимое `new`', async () => {
      const { plain, named, company, elsewhere } = ctx.fx;
      expect(numbersOf(await listOf({ status: 'new,assigned' }))).toEqual(
        nums(plain, named, company, elsewhere),
      );
    });

    it('набор складывает статусы по «или», в том числе производный и хранимый', async () => {
      const { named, company, working } = ctx.fx;
      expect(numbersOf(await listOf({ status: 'assigned,in_work' }))).toEqual(
        nums(named, company, working),
      );
      expect(numbersOf(await listOf({ status: 'in_work' }))).toEqual(nums(working));
    });

    it('одно старое значение по-прежнему принимается; мёртвые отвечают пустотой', async () => {
      expect(numbersOf(await listOf({ status: 'in_work' }))).toEqual(nums(ctx.fx.working));
      for (const dead of ['it_approved', 'diagnostics', 'estimate_review']) {
        expect(numbersOf(await listOf({ status: dead })), dead).toEqual([]);
      }
    });

    it('статусы и поиск складываются по «и»', async () => {
      const { named } = ctx.fx;
      expect(numbersOf(await listOf({ status: 'assigned', search: `LS-${TAG}` }))).toEqual(
        nums(named, ctx.fx.company),
      );
      expect(numbersOf(await listOf({ status: 'new', search: `LS-${TAG}` }))).toEqual(
        nums(ctx.fx.plain),
      );
    });

    it('неизвестное значение набора — 400, а не молчаливо более широкий список', async () => {
      const res = await inject('GET', `${REQUESTS}?status=new,закрыта`, ctx.admin);
      expect(res.statusCode, res.body).toBe(400);
    });
  });

  describe('счётчик и «Отметить все прочитанными» читают тот же отбор', () => {
    it('кнопка принимает набор статусов и поиск в теле и не падает на самодостаточных условиях', async () => {
      // The page and the count already ran through `listOf`; here the third reader.
      const res = await inject('POST', `${REQUESTS}/messages/read-all`, ctx.admin, {
        status: 'assigned,in_work',
        search: 'Исполнителев',
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(typeof (res.json() as { count: number }).count).toBe('number');
    });

    /**
     * The previous case proves only that the SQL runs: with no message anywhere the count is always
     * zero, whatever the status mapping does. Here a message exists on the request that is
     * «Назначена» (stored `new`, one named executor), so the count says WHICH requests the button's
     * scope reached. `new` is asked before `assigned` on purpose: the first press that reaches the
     * request moves its cursor, and a later press would answer 0 for the wrong reason.
     */
    it('кнопка гасит ровно ту заявку, что отбирает статус: «Назначена» — одну, «В работе» и «Новая» — ни одной', async () => {
      const { named } = ctx.fx;
      const author = await ctx.db.execute<{ created_by: string }>(
        sql`SELECT created_by FROM service_requests WHERE id = ${named.id}`,
      );
      // Message and addressee in one transaction: the addressee check is deferred to the commit.
      await ctx.db.transaction(async (tx) => {
        const inserted = await tx.execute<{ id: string }>(sql`
          INSERT INTO service_request_messages (request_id, seq, author_id, origin, body, created_at)
          VALUES (${named.id}, 1, ${author.rows[0]!.created_by}, 'chat', 'Когда приедете?', now())
          RETURNING id`);
        await tx.execute(sql`
          INSERT INTO service_request_message_addressees (message_id, side)
          VALUES (${inserted.rows[0]!.id}, 'all')`);
      });

      const readAll = async (status: string): Promise<number> => {
        const res = await inject('POST', `${REQUESTS}/messages/read-all`, ctx.admin, { status });
        expect(res.statusCode, res.body).toBe(200);
        return (res.json() as { count: number }).count;
      };
      expect(await readAll('in_work')).toBe(0);
      expect(await readAll('new')).toBe(0);
      expect(await readAll('assigned')).toBe(1);
    });
  });
});

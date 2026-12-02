import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  moscowDateKeyOf,
  type ServiceRequestBulkResultDto,
  type ServiceRequestDto,
  type ServiceRequestHistoryEntryDto,
  type ServiceRequestWithMailDto,
} from '@technic/contracts';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values of these modules come through `await import` once the environment is set,
// because the config validates it on import.
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';
import { officeEquipmentModelId } from './office-equipment-model';

/**
 * The gates retired by ADR 0257, section 2: estimates, closing documents, the contractor's uploads,
 * and what stands in their place — one 422 at the doors of the estimate, the plain completion that
 * accepts old bodies, the auto-acceptance that anchors on `done_at` and respects the release day,
 * the waiting side that asks the operator for a contractor's request.
 *
 * WHY A DATABASE. Every promise here is spread over rows and SQL: the audit row that names what an
 * old body carried, the queue condition that has to agree with the card (`WAITING_AXES` against
 * `serviceRequestWaitingOn`), the acceptance and the auto-close that have to answer alike for a
 * request resolved by hand with an unsigned revision, and the release-day stamp that the migration
 * of the release writes into `auto_close_not_before`. A mock sees none of this.
 *
 * THE OLD STATES ARE WRITTEN BY SQL. A pending wait for a signature, a stale signature, an open
 * dispute: the doors that wrote them answer 422 now, but requests in these states live in the
 * production database, and what this file proves is what happens to them.
 *
 * OWN DATABASE: the file runs the auto-close, which takes requests of the whole base, and executes
 * the release statement of the migration against rows it writes itself — neither belongs on a base
 * shared with neighbours.
 *
 * Run (the base is fresh, the migrations are applied by the test itself):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:55990/technic_test \
 *     pnpm check:db service-request-gates
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const OWN_DB_NAME = 'orgtech_1e2_gates';
const OWN_DB = DB_URL?.replace(/\/[^/]+$/, `/${OWN_DB_NAME}`);
const ADMIN_DB = DB_URL?.replace(/\/[^/]+$/, '/postgres');

/** Own suffix per run: every row of the file carries it. */
const RUN = randomUUID().slice(0, 8);
const PASSWORD = 'db-test-password-123';
const TODAY = moscowDateKeyOf(new Date());
const REQUESTS = '/api/v1/service-requests';
const INTERNAL_TOKEN = `gates-${RUN}`;
const REASON = 'Работу сделали своими силами, заявку закрываем';
const SERVICE_MAILBOX = `repair-gts-${RUN}@example.invalid`;

type Auth = { authorization: string };

interface TestUser {
  id: string;
  email: string;
  auth: Auth;
}

interface Ctx {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  closeDb: () => Promise<void>;
  admin: TestUser;
  /** «Ведение»: the system set `office_equipment_operator`, handed by code. */
  operator: TestUser;
  /** The named in-house executor: `office_equipment_executor` (`serviceRequests.execute`). */
  executor: TestUser;
  /** The IT service: the pair of system sets, no `serviceRequests.status`. */
  it: TestUser;
  /** The requester of the site: authors requests, holds no move at all. */
  customer: TestUser;
  /** The contractor's operator: `serviceRequests.status` by the counterparty type. */
  service: TestUser;
  /**
   * A hand-built set with `read` + `status` and NO profile code: it passes the guard of the route
   * and must be refused by the side check — the one subject that proves the profile, not the right,
   * opens the door.
   */
  statusOnly: TestUser;
  objectId: string;
  counterpartyId: string;
  typeId: string;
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
  process.env.RATE_LIMIT_MAX ??= '100000';
  // The internal circuit: the auto-close has no person, and the shared secret opens its door.
  process.env.INTERNAL_API_TOKEN = INTERNAL_TOKEN;
  process.env.SERVICE_REQUEST_AUTO_CLOSE_BATCH = '50';
  // The service channel is configured, so the transition letter of the closing has somewhere to go.
  process.env.MAIL_ENABLED = 'true';
  process.env.MAIL_TRANSPORT = 'log';
  process.env.MAIL_ACCOUNT_REPAIR_HOST = 'm.example.invalid';
  process.env.MAIL_ACCOUNT_REPAIR_FROM = `Ремонт <${SERVICE_MAILBOX}>`;
}

async function migrate(databaseUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    // A fresh database has no extensions yet; the migrations assume them.
    await client.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    await client.query('CREATE EXTENSION IF NOT EXISTS citext');
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    await applyMigrations(client);
  } finally {
    await client.end();
  }
}

/** Own address per call: login and the shared limiter count requests by address. */
let requestNo = 0;
function nextAddress(): string {
  requestNo += 1;
  return `10.${(requestNo >> 16) & 0xff}.${(requestNo >> 8) & 0xff}.${requestNo & 0xff}`;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

function inject(
  method: Method,
  url: string,
  auth: Auth,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  const options: InjectOptions = {
    method,
    url,
    headers: { ...auth },
    remoteAddress: nextAddress(),
  };
  if (payload !== undefined) options.payload = payload as InjectOptions['payload'];
  return ctx.app.inject(options);
}

/** A ten-digit INN with a real check digit: the counterparty directory rejects invented ones. */
function innOf(base9: string): string {
  const weights = [2, 4, 10, 3, 5, 9, 4, 6, 8];
  const sum = weights.reduce((acc, w, i) => acc + w * Number(base9[i]), 0);
  return `${base9}${(sum % 11) % 10}`;
}

// ── Fixtures ──

let unitNo = 0;
async function makeEquipment(): Promise<string> {
  unitNo += 1;
  const res = await inject('POST', '/api/v1/office-equipment', ctx.admin.auth, {
    equipmentTypeId: ctx.typeId,
    modelId: await officeEquipmentModelId(ctx.db, ctx.typeId, `Kyocera M3145 GTS-${RUN}`),
    inventoryNumber: `GTS-${RUN}-${unitNo}`,
    objectId: ctx.objectId,
    location: 'кабинет 214',
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

async function card(id: string, user: TestUser = ctx.admin): Promise<ServiceRequestDto> {
  const res = await inject('GET', `${REQUESTS}/${id}`, user.auth);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ServiceRequestDto;
}

async function ok(res: LightMyRequestResponse, what: string): Promise<void> {
  expect(res.statusCode, `${what}: ${res.body}`).toBe(200);
}

interface Made {
  id: string;
}

/** A request created by the administrator: a repair by default, or a consumables request. */
async function create(options: { author?: TestUser } = {}): Promise<Made> {
  const created = await inject('POST', REQUESTS, (options.author ?? ctx.admin).auth, {
    officeEquipmentId: await makeEquipment(),
    kind: 'repair',
    description: 'Не печатает',
    responsibleName: 'Иванов Иван Иванович',
    responsiblePhone: '+79990000000',
  });
  expect(created.statusCode, created.body).toBe(201);
  return { id: (created.json() as ServiceRequestWithMailDto).request.id };
}

async function assign(id: string, userIds: string[], serviceCounterpartyId: string | null = null) {
  await ok(
    await inject('PUT', `${REQUESTS}/${id}/executors`, ctx.admin.auth, {
      userIds,
      serviceCounterpartyId,
      version: (await card(id)).version,
    }),
    'assign',
  );
}

async function start(id: string, user: TestUser = ctx.admin) {
  return inject('PATCH', `${REQUESTS}/${id}/start`, user.auth, {
    version: (await card(id)).version,
  });
}

async function hold(id: string): Promise<void> {
  await ok(
    await inject('PATCH', `${REQUESTS}/${id}/hold`, ctx.admin.auth, {
      reason: 'Ждём запчасть',
      version: (await card(id)).version,
    }),
    'hold',
  );
}

type Scene =
  | 'new'
  | 'new-assigned'
  | 'in_work'
  | 'hold-from-new'
  | 'hold-from-in_work'
  | 'done'
  | 'accepted'
  | 'cancelled'
  | 'hold-from-done';

/**
 * A request brought to the scene by real doors, as an administrator would. `in_work` and the
 * statuses after it are assigned to the named executor, because the executor-present invariant
 * demands it; `new` and the hold taken from `new` stay unassigned — the case this feature exists
 * for — except `new-assigned`, the one the list calls «Назначена».
 */
async function requestIn(scene: Scene): Promise<Made> {
  const made = await create();
  const { id } = made;
  if (scene === 'new') return made;
  if (scene === 'hold-from-new') {
    await hold(id);
    return made;
  }
  await assign(id, [ctx.executor.id]);
  if (scene === 'new-assigned') return made;
  await ok(await start(id), 'start');
  if (scene === 'in_work') return made;
  if (scene === 'hold-from-in_work') {
    await hold(id);
    return made;
  }
  if (scene === 'cancelled') {
    await ok(
      await inject('PATCH', `${REQUESTS}/${id}/status`, ctx.admin.auth, {
        status: 'cancelled',
        reason: 'Заявка потеряла смысл',
        version: (await card(id)).version,
      }),
      'cancel',
    );
    return made;
  }
  // An internal repair: no closing document is demanded of it.
  await ok(
    await inject('PATCH', `${REQUESTS}/${id}/complete`, ctx.admin.auth, {
      completedOn: TODAY,
      items: [],
      version: (await card(id)).version,
    }),
    'complete',
  );
  if (scene === 'done') return made;
  if (scene === 'hold-from-done') {
    await hold(id);
    return made;
  }
  await ok(
    await inject('PATCH', `${REQUESTS}/${id}/accept`, ctx.admin.auth, {
      version: (await card(id)).version,
    }),
    'accept',
  );
  return made;
}

function resolve(id: string, user: TestUser, body: Record<string, unknown> = {}) {
  return card(id).then((request) =>
    inject('PATCH', `${REQUESTS}/${id}/resolve`, user.auth, {
      reason: REASON,
      version: request.version,
      ...body,
    }),
  );
}

describe.skipIf(!DB_URL)('ворота смет и документов сняты (ADR 0257, раздел 2)', () => {
  beforeAll(async () => {
    const adminClient = new pg.Client({ connectionString: ADMIN_DB });
    await adminClient.connect();
    try {
      await adminClient.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME} WITH (FORCE)`);
      await adminClient.query(`CREATE DATABASE ${OWN_DB_NAME}`);
    } finally {
      await adminClient.end();
    }
    await migrate(OWN_DB!);
    prepareEnv(OWN_DB!);

    const { db, closeDb } = await import('../src/db/client');
    const { hashPassword } = await import('../src/auth/password');
    const { buildApp } = await import('../src/app');
    const passwordHash = await hashPassword(PASSWORD);

    async function makeUser(input: {
      tag: string;
      role: string;
      counterpartyId?: string;
    }): Promise<{ id: string; email: string }> {
      const email = `db-gts-${input.tag}-${RUN}@example.invalid`;
      const res = await db.execute<{ id: string }>(sql`
        INSERT INTO users (email, last_name, first_name, middle_name, password_hash, role,
                           is_active, email_verified_at, counterparty_id)
        VALUES (${email}, 'Тестовый', 'Пользователь', ${input.tag}, ${passwordHash},
                ${sql.raw(`'${input.role}'::role`)}, true, now(), ${input.counterpartyId ?? null})
        RETURNING id`);
      return { id: res.rows[0]!.id, email };
    }

    const digits = String(Date.now()).slice(-6);
    const counterpartyRow = await db.execute<{ id: string }>(sql`
      INSERT INTO counterparties (type, name, inn)
      VALUES ('service'::counterparty_type, ${`Сервис-GTS ${RUN}`}, ${innOf(`77${digits}1`)})
      RETURNING id`);
    const counterpartyId = counterpartyRow.rows[0]!.id;

    const objectRow = await db.execute<{ id: string }>(sql`
      INSERT INTO construction_objects (code, name, address)
      VALUES (${`GTS-${RUN}`}, ${`Тестовая площадка GTS ${RUN}`}, 'г Москва, ул Тестовая, д 1')
      RETURNING id`);
    const objectId = objectRow.rows[0]!.id;

    const admin = await makeUser({ tag: 'admin', role: 'admin' });
    const operator = await makeUser({ tag: 'oper', role: 'shtab' });
    const executor = await makeUser({ tag: 'exec', role: 'shtab' });
    const it = await makeUser({ tag: 'it', role: 'shtab' });
    const customer = await makeUser({ tag: 'cust', role: 'shtab' });
    const statusOnly = await makeUser({ tag: 'stat', role: 'shtab' });
    const service = await makeUser({ tag: 'srv', role: 'operator', counterpartyId });
    // One object for every account of the file: the scope must be the same for all of them,
    // otherwise a refusal by the side is indistinguishable from a refusal by the scope.
    await db.execute(sql`
      INSERT INTO user_construction_objects (user_id, construction_object_id)
      VALUES (${operator.id}, ${objectId}), (${executor.id}, ${objectId}),
             (${it.id}, ${objectId}), (${customer.id}, ${objectId}),
             (${statusOnly.id}, ${objectId})`);

    // The system sets are handed BY CODE from the real catalog: that is what production does.
    async function grantByCode(userId: string, code: string): Promise<void> {
      const res = await db.execute<{ id: string }>(
        sql`SELECT id FROM grants WHERE code = ${code} AND deleted_at IS NULL`,
      );
      const grantId = res.rows[0]?.id;
      if (!grantId) throw new Error(`в базе нет системного набора «${code}»`);
      await db.execute(sql`
        INSERT INTO user_grants (user_id, grant_id, granted_by, origin)
        VALUES (${userId}, ${grantId}, ${admin.id}, 'manual')`);
    }
    await grantByCode(operator.id, 'office_equipment_operator');
    await grantByCode(executor.id, 'office_equipment_executor');
    await grantByCode(it.id, 'office_equipment_it_approver');
    await grantByCode(it.id, 'office_equipment_executor');

    // The set that has the right of the move and not the profile.
    const grantRow = await db.execute<{ id: string }>(sql`
      INSERT INTO grants (code, name, description, is_system, created_by)
      VALUES (${`gts-status-${RUN}`}, ${`Только ход ${RUN}`}, 'Набор прогона «Решена» руками',
              false, ${admin.id})
      RETURNING id`);
    const grantId = grantRow.rows[0]!.id;
    await db.execute(sql`
      INSERT INTO grant_permissions (grant_id, permission)
      VALUES (${grantId}, 'serviceRequests.read'), (${grantId}, 'serviceRequests.status')`);
    await db.execute(
      sql`INSERT INTO grant_roles (grant_id, role) VALUES (${grantId}, 'shtab'::role)`,
    );
    await db.execute(sql`
      INSERT INTO user_grants (user_id, grant_id, granted_by)
      VALUES (${statusOnly.id}, ${grantId}, ${admin.id})`);

    const app = await buildApp();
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
    const withAuth = async (u: { id: string; email: string }): Promise<TestUser> => ({
      ...u,
      auth: await login(u.email),
    });

    const typeRow = await db.execute<{ id: string }>(
      sql`SELECT id FROM office_equipment_types WHERE code = 'mfp'`,
    );
    const typeId = typeRow.rows[0]?.id;
    if (!typeId) throw new Error('В базе нет типов оргтехники: миграция 0104 не применена');

    ctx = {
      app,
      db,
      closeDb,
      admin: await withAuth(admin),
      operator: await withAuth(operator),
      executor: await withAuth(executor),
      it: await withAuth(it),
      customer: await withAuth(customer),
      service: await withAuth(service),
      statusOnly: await withAuth(statusOnly),
      objectId,
      counterpartyId,
      typeId,
    };
  }, 240_000);

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.closeDb();
    if (!ADMIN_DB) return;
    const adminClient = new pg.Client({ connectionString: ADMIN_DB });
    await adminClient.connect();
    try {
      await adminClient.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME} WITH (FORCE)`);
    } finally {
      await adminClient.end();
    }
  }, 60_000);

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // Helpers of this file
  // ────────────────────────────────────────────────────────────────────────────────────────────

  /** A contractor repair taken into work by «Ведение» (the contractor does not work in the portal). */
  async function contractorRepair(scene: 'new' | 'in_work' = 'in_work'): Promise<Made> {
    const made = await create();
    await assign(made.id, [], ctx.counterpartyId);
    if (scene === 'in_work') await ok(await start(made.id), 'start');
    return made;
  }

  /**
   * The state of a request that was waiting for a signature when the gates were retired: a raised
   * revision with the wait on it. The doors that wrote it answer 422 now.
   */
  async function seedPendingEstimate(id: string, revision = 2): Promise<void> {
    await ctx.db.execute(sql`
      INSERT INTO service_request_estimate_revisions (request_id, revision, format, state)
      VALUES (${id}, ${revision}, 'items', 'active')`);
    await ctx.db.execute(sql`
      UPDATE service_requests
         SET estimate_revision = ${revision}, estimate_pending_revision = ${revision},
             estimate_pending_source = 'submit', version = version + 1
       WHERE id = ${id}`);
  }

  async function completeBy(
    id: string,
    user: TestUser,
    body: Record<string, unknown> = {},
  ): Promise<LightMyRequestResponse> {
    return inject('PATCH', `${REQUESTS}/${id}/complete`, user.auth, {
      completedOn: TODAY,
      items: [],
      version: (await card(id)).version,
      ...body,
    });
  }

  async function accept(
    id: string,
    user: TestUser = ctx.operator,
  ): Promise<LightMyRequestResponse> {
    return inject('PATCH', `${REQUESTS}/${id}/accept`, user.auth, {
      version: (await card(id)).version,
    });
  }

  async function autoClose(): Promise<{ taken: number; closed: number; failed: number }> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/internal/service-requests/auto-close',
      headers: { 'x-internal-token': INTERNAL_TOKEN },
      remoteAddress: nextAddress(),
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { taken: number; closed: number; failed: number };
  }

  /** Age the entry into «Решена»: the anchor and the touch of the status together, as the code writes. */
  async function setDoneAgo(id: string, ago: string): Promise<void> {
    await ctx.db.execute(sql`
      UPDATE service_requests
         SET done_at = now() - ${ago}::interval, status_changed_at = now() - ${ago}::interval
       WHERE id = ${id}`);
  }

  /**
   * The threshold of the objection window, `auto_close_not_before`: «ago» back from now, or empty.
   * This is what the migration of the release writes on the release day, and the only thing the
   * selection reads for it.
   */
  async function setThreshold(id: string, ago: string | null): Promise<void> {
    await ctx.db.execute(sql`
      UPDATE service_requests
         SET auto_close_not_before = ${ago === null ? null : sql`now() - ${ago}::interval`}
       WHERE id = ${id}`);
  }

  async function thresholdOf(id: string): Promise<Date | null> {
    const res = await ctx.db.execute<{ at: string | null }>(
      sql`SELECT auto_close_not_before::text AS at FROM service_requests WHERE id = ${id}`,
    );
    const at = res.rows[0]!.at;
    return at === null ? null : new Date(at);
  }

  /**
   * The data statement of the release migration — the last statement of the file, read by the slug
   * of the file and never by its number (numbers are taken and retaken by parallel streams). The
   * test runs the REAL text against rows seeded by SQL: a copy of the statement here would keep
   * passing after the migration was edited into something else.
   */
  const RELEASE_STATEMENT = (() => {
    const dir = path.resolve(import.meta.dirname, '../drizzle');
    const file = readdirSync(dir).find((name) =>
      /^\d+_service_request_done_without_executor\.sql$/.test(name),
    );
    if (!file) throw new Error('в каталоге миграций нет файла выпуска ADR 0257');
    const text = readFileSync(path.join(dir, file), 'utf8');
    const match = /\nUPDATE service_requests\b[^;]*;\s*$/.exec(text);
    if (!match) throw new Error('последним оператором миграции выпуска должен быть UPDATE порога');
    return match[0].trim();
  })();

  /** The release day happens now: the statement runs once, as the migration does. */
  async function runReleaseStatement(): Promise<void> {
    await ctx.db.execute(sql.raw(RELEASE_STATEMENT));
  }

  async function auditOf(id: string, action: string): Promise<Record<string, unknown> | undefined> {
    const res = await ctx.db.execute<{ metadata: Record<string, unknown> }>(sql`
      SELECT metadata FROM audit_log
       WHERE entity_type = 'serviceRequest' AND entity_id = ${id} AND action = ${action}
       ORDER BY created_at DESC LIMIT 1`);
    return res.rows[0]?.metadata;
  }

  async function listIds(user: TestUser, query = ''): Promise<string[]> {
    const res = await inject('GET', `${REQUESTS}?pageSize=200${query}`, user.auth);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { items: { id: string }[] }).items.map((item) => item.id);
  }

  async function uploaded(userId: string, filename: string): Promise<string> {
    const res = await ctx.db.execute<{ id: string }>(sql`
      INSERT INTO files (bucket, object_key, filename, content_type, size, status, uploaded_by)
      VALUES ('test', ${`gates/${RUN}/${randomUUID()}`}, ${filename}, 'application/pdf', 2048,
              'active', ${userId})
      RETURNING id`);
    return res.rows[0]!.id;
  }

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // Completion: a date and a word
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('закрытие работ — дата и слово', () => {
    it('подрядчик закрывает ремонт без объёма работ и без документа', async () => {
      const { id } = await contractorRepair();
      expect((await card(id)).files).toEqual([]);

      const res = await completeBy(id, ctx.service, {
        comment: 'Заменили ролик, акт пришлём почтой',
      });
      expect(res.statusCode, res.body).toBe(200);
      const dto = res.json() as ServiceRequestDto;
      expect(dto.status).toBe('done');
      expect(dto.completion?.totalAmount ?? null).toBeNull();
      expect(dto.files).toEqual([]);
      // Ждут оператора, который примет работу: подрядчик свою часть сказал.
      expect(dto.waitingOn).toBe('operator');
      // Новое тело ничего не отбрасывает — следа в аудите нет.
      expect(await auditOf(id, 'serviceRequest.complete')).not.toHaveProperty('ignoredLegacy');
    });

    it('тело окна закрытия прежнего образца принимается, устаревшее отбрасывается и названо в аудите', async () => {
      const { id } = await contractorRepair();
      const res = await completeBy(id, ctx.service, {
        items: [{ id: randomUUID(), performed: true, actualQuantity: 1 }],
        adjustmentAmount: -300,
        adjustmentReason: 'Скидка за простой',
        comment: 'Закрываем по старой форме',
      });
      expect(res.statusCode, res.body).toBe(200);
      expect((res.json() as ServiceRequestDto).status).toBe('done');
      expect(await auditOf(id, 'serviceRequest.complete')).toMatchObject({
        ignoredLegacy: { items: 1, adjustmentAmount: -300 },
      });

      // Q7: причина скидки без суммы отбрасывается сервером, а не отвечает 422.
      const reasonOnly = await contractorRepair();
      const bare = await completeBy(reasonOnly.id, ctx.service, {
        adjustmentReason: 'Скидка за простой',
      });
      expect(bare.statusCode, bare.body).toBe(200);
      expect(await auditOf(reasonOnly.id, 'serviceRequest.complete')).not.toHaveProperty(
        'ignoredLegacy',
      );
    });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // The estimate doors: one refusal
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('двери объёма работ отвечают одним 422', () => {
    it('правка, раскладка, предъявление, согласование, возврат и оба хода спора — и заявка не меняется', async () => {
      const { id } = await contractorRepair();
      const before = await card(id);
      const version = before.version;
      const doors: [string, string, Record<string, unknown>][] = [
        ['PUT', 'estimate', { items: [] }],
        ['PUT', 'estimate/breakdown', { items: [] }],
        ['PATCH', 'estimate/submit', { mode: 'items' }],
        ['PATCH', 'estimate/approval', { approved: true }],
        ['PATCH', 'estimate/reopen', { reason: 'вернуть в правку' }],
        ['PATCH', 'estimate/dispute', { reason: 'оспариваю освобождение' }],
        ['PATCH', 'estimate/dispute/resolution', { outcome: 'keep' }],
      ];
      for (const [method, path, body] of doors) {
        const res = await inject(method as Method, `${REQUESTS}/${id}/${path}`, ctx.admin.auth, {
          ...body,
          version,
        });
        expect(res.statusCode, `${method} ${path}: ${res.body}`).toBe(422);
        expect(res.json().message, path).toContain('Объём работ в портале больше не составляют');
      }
      const after = await card(id);
      expect(after.version).toBe(version);
      expect(after.estimateRevision).toBe(0);
    });

    it('не пускает и вид документа «Объём работ» — тем же отказом, даже «Ведению»', async () => {
      const { id } = await contractorRepair();
      const fileId = await uploaded(ctx.operator.id, 'kp.pdf');
      const res = await inject('POST', `${REQUESTS}/${id}/files`, ctx.operator.auth, {
        fileIds: [fileId],
        kind: 'estimate',
      });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().message).toContain('больше не составляют');
    });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // A request that waited for a signature at the release
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('заявка, ждавшая подписи в день выката', () => {
    it('переназначается как любая другая, и ожидание гасится вместе со сметой', async () => {
      const { id } = await contractorRepair();
      await seedPendingEstimate(id);
      const pending = await card(id);
      expect(pending.estimatePendingRevision).toBe(2);

      // Замка «под висящим предъявлением не переназначают» больше нет.
      const res = await inject('PUT', `${REQUESTS}/${id}/executors`, ctx.operator.auth, {
        userIds: [ctx.executor.id],
        serviceCounterpartyId: null,
        reason: 'Подрядчик не ответил, берёт свой сотрудник',
        version: pending.version,
      });
      expect(res.statusCode, res.body).toBe(200);
      const after = await card(id);
      expect(after.service).toBeNull();
      expect(after.executors.map((e) => e.userId)).toEqual([ctx.executor.id]);
      expect(after.estimatePendingRevision).toBeNull();
      expect(after.estimateRevision).toBe(0);
    });

    /**
     * THE DEAD END OF THE JUDGE OF 1Е-1, CLOSED. A contractor repair with an unsigned current
     * revision, resolved from «В работе» by hand: the resolution quenches the pending wait, the
     * signature can no longer be given, and the acceptance used to answer 409 for the unsigned
     * revision while the auto-close skipped the request through its own signature condition. Both
     * conditions are retired together, so the line is: resolve → accept 200, or resolve → the
     * window passes → the portal closes it.
     */
    it('«Решена» руками с неподписанной ревизией: приёмка — 200', async () => {
      const { id } = await contractorRepair();
      await seedPendingEstimate(id);

      const resolved = await resolve(id, ctx.operator);
      expect(resolved.statusCode, resolved.body).toBe(200);
      const done = await card(id);
      expect(done.status).toBe('done');
      // Ожидание погашено, а подпись под ревизией 2 так и не поставлена: approvedEstimateRevision пуст.
      expect(done.estimatePendingRevision).toBeNull();
      expect(done.estimateRevision).toBe(2);
      expect(done.approval).toBeNull();

      const accepted = await accept(id);
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect((accepted.json() as ServiceRequestDto).status).toBe('accepted');
    });

    it('«Решена» руками с неподписанной ревизией: автозакрытие закрывает после окна', async () => {
      const { id } = await contractorRepair();
      await seedPendingEstimate(id);
      expect((await resolve(id, ctx.operator)).statusCode).toBe(200);

      // Окно ещё идёт: заявка стоит.
      await autoClose();
      expect((await card(id)).status).toBe('done');

      // Сутки от входа в «Решена» прошли — портал закрывает сам, без подписи под ревизией.
      await setDoneAgo(id, '25 hours');
      const stats = await autoClose();
      expect(stats.failed).toBe(0);
      const after = await card(id);
      expect(after.status).toBe('accepted');
      expect(after.acceptanceSource).toBe('auto');
    });

    it('исполнитель закрывает такую заявку обычным путём, ожидание гасится тем же патчем', async () => {
      const { id } = await contractorRepair();
      await seedPendingEstimate(id);
      const res = await completeBy(id, ctx.service);
      expect(res.statusCode, res.body).toBe(200);
      const done = res.json() as ServiceRequestDto;
      expect(done.status).toBe('done');
      expect(done.estimatePendingRevision).toBeNull();
      expect(done.estimatePendingSource).toBeNull();
      expect(done.estimateRevision).toBe(2);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // Auto-acceptance: no document, anchor `done_at`, the release-day stamp
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('автоприёмка: без документа, от done_at, с окном от выката', () => {
    it('заявка подрядчика без акта закрывается через сутки от «Решена»', async () => {
      const { id } = await contractorRepair();
      expect((await completeBy(id, ctx.service)).statusCode).toBe(200);
      expect((await card(id)).files).toEqual([]);

      await setDoneAgo(id, '23 hours 59 minutes');
      await autoClose();
      expect((await card(id)).status).toBe('done');

      await setDoneAgo(id, '24 hours');
      await autoClose();
      expect((await card(id)).status).toBe('accepted');
    });

    it('заявки, стоявшие в «Решена» до выката, получают окно от дня выката, а не закрываются разом', async () => {
      // Подрядчик, «Решена» без документа двести дней назад: прежний отбор её не брал, новый взял бы
      // на первом же прогоне. Миграция выката ставит ей порог — день выката.
      // The control: without the stamp the anchor of two hundred days ago matures at once.
      const unstamped = await contractorRepair();
      expect((await completeBy(unstamped.id, ctx.service)).statusCode).toBe(200);
      await setDoneAgo(unstamped.id, '200 days');
      expect((await autoClose()).failed).toBe(0);
      expect((await card(unstamped.id)).status, 'без порога закрывается первым же прогоном').toBe(
        'accepted',
      );

      const stamped = await contractorRepair();
      expect((await completeBy(stamped.id, ctx.service)).statusCode).toBe(200);
      await setDoneAgo(stamped.id, '200 days');
      await runReleaseStatement();
      await autoClose();
      expect((await card(stamped.id)).status, 'выкат только что — окно идёт').toBe('done');

      // A day from the release: the stamp is the `now()` of the migration, and it is aged here.
      await setThreshold(stamped.id, '23 hours 59 minutes');
      await autoClose();
      expect((await card(stamped.id)).status, 'ещё без минуты').toBe('done');
      await setThreshold(stamped.id, '25 hours');
      await autoClose();
      expect((await card(stamped.id)).status, 'выкат был сутки назад — окно вышло').toBe(
        'accepted',
      );
    });

    it('миграция выката ставит порог только «Решена» без архива, с пустым или прошедшим порогом', async () => {
      const stood = await contractorRepair();
      expect((await completeBy(stood.id, ctx.service)).statusCode).toBe(200);
      await setDoneAgo(stood.id, '200 days');

      // A threshold that is already in the past is moved to the release day.
      const stale = await contractorRepair();
      expect((await completeBy(stale.id, ctx.service)).statusCode).toBe(200);
      await setDoneAgo(stale.id, '200 days');
      await setThreshold(stale.id, '90 days');

      // A threshold in the future (a dispute resolved a minute before the migration) is later than
      // the release day and stays as it is.
      const future = await contractorRepair();
      expect((await completeBy(future.id, ctx.service)).statusCode).toBe(200);
      await ctx.db.execute(sql`
        UPDATE service_requests SET auto_close_not_before = now() + interval '2 hours'
         WHERE id = ${future.id}`);
      const futureBefore = await thresholdOf(future.id);

      // Not «Решена» (still in work), archived «Решена», and a request held from «Решена».
      const working = await contractorRepair();
      const archived = await contractorRepair();
      expect((await completeBy(archived.id, ctx.service)).statusCode).toBe(200);
      await ctx.db.execute(
        sql`UPDATE service_requests SET deleted_at = now() WHERE id = ${archived.id}`,
      );
      const held = await requestIn('hold-from-done');

      const versionBefore = (await card(stood.id)).version;
      const startedAt = Date.now();
      await runReleaseStatement();
      for (const id of [stood.id, stale.id]) {
        const at = await thresholdOf(id);
        expect(at, id).not.toBeNull();
        // The database clock and this process share the machine: «now» of the statement is within a
        // minute of the moment the statement was sent.
        expect(Math.abs(at!.getTime() - startedAt), id).toBeLessThan(60_000);
      }
      expect(await thresholdOf(future.id)).toEqual(futureBefore);
      for (const id of [working.id, archived.id, held.id]) {
        expect(await thresholdOf(id), id).toBeNull();
      }
      // The statement touches no version: an open card must not get a conflict of versions.
      expect((await card(stood.id)).version).toBe(versionBefore);
    });

    it('порог выката не продлевает окна тем, кто вошёл в «Решена» после выката, — у них якорь позже порога', async () => {
      const fresh = await contractorRepair();
      expect((await completeBy(fresh.id, ctx.service)).statusCode).toBe(200);
      // Выкат был полтора суток назад, а заявка вошла в «Решена» час назад.
      await setThreshold(fresh.id, '30 hours');
      await setDoneAgo(fresh.id, '1 hour');
      await autoClose();
      expect((await card(fresh.id)).status).toBe('done');

      await setDoneAgo(fresh.id, '25 hours');
      await autoClose();
      expect((await card(fresh.id)).status).toBe('accepted');
    });

    it('без порога заявка созревает от своего якоря: пустая колонка — это «порога нет», а не дата', async () => {
      const { id } = await contractorRepair();
      expect((await completeBy(id, ctx.service)).statusCode).toBe(200);
      expect(await thresholdOf(id)).toBeNull();
      await setDoneAgo(id, '25 hours');
      await autoClose();
      expect((await card(id)).status).toBe('accepted');
    });

    it('открытый спор по-прежнему держит заявку, ожидание подписи — нет', async () => {
      const disputed = await contractorRepair();
      expect((await completeBy(disputed.id, ctx.service)).statusCode).toBe(200);
      await ctx.db.execute(sql`
        INSERT INTO service_request_estimate_revisions (request_id, revision, format, state)
        VALUES (${disputed.id}, 1, 'items', 'active')`);
      await ctx.db.execute(sql`
        INSERT INTO service_request_estimate_disputes (request_id, revision, opened_by, reason)
        VALUES (${disputed.id}, 1, ${ctx.operator.id}, 'Счёт вдвое выше прайса')`);
      await setDoneAgo(disputed.id, '30 days');

      const waiting = await contractorRepair();
      expect((await completeBy(waiting.id, ctx.service)).statusCode).toBe(200);
      await seedPendingEstimateAfterDone(waiting.id);
      await setDoneAgo(waiting.id, '30 days');

      await autoClose();
      expect((await card(disputed.id)).status).toBe('done');
      expect((await card(waiting.id)).status).toBe('accepted');
    });
  });

  /** A pending wait on a request already in «Решена» (the post-dispute wait of the retired circle). */
  async function seedPendingEstimateAfterDone(id: string): Promise<void> {
    await ctx.db.execute(sql`
      UPDATE service_requests
         SET estimate_revision = 1, estimate_pending_revision = 1,
             estimate_pending_source = 'dispute', version = version + 1
       WHERE id = ${id}`);
  }

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // The waiting side
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('сторона ожидания: заявку подрядчика ждёт оператор', () => {
    it('назначенная и взятая в работу заявка подрядчика ждёт оператора, своего исполнителя — исполнителя', async () => {
      const assigned = await contractorRepair('new');
      expect((await card(assigned.id)).waitingOn).toBe('operator');

      const working = await contractorRepair('in_work');
      expect((await card(working.id)).waitingOn).toBe('operator');

      const own = await requestIn('in_work');
      expect((await card(own.id)).waitingOn).toBe('service');
      const ownNew = await requestIn('new-assigned');
      expect((await card(ownNew.id)).waitingOn).toBe('service');
    });

    it('очередь «Ждут меня» сходится с карточкой: оператор видит заявку подрядчика, исполнитель — свою', async () => {
      const contractor = await contractorRepair('in_work');
      const own = await requestIn('in_work');

      const operatorQueue = await listIds(ctx.operator, '&waitingOnMe=true');
      expect(operatorQueue).toContain(contractor.id);
      expect(operatorQueue).not.toContain(own.id);

      const executorQueue = await listIds(ctx.executor, '&waitingOnMe=true');
      expect(executorQueue).toContain(own.id);
      expect(executorQueue).not.toContain(contractor.id);

      // Подрядчик в очереди «Ждут меня» заявок не имеет: ходов в портале у него нет.
      expect(await listIds(ctx.service, '&waitingOnMe=true')).toEqual([]);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // «Ожидаются документы» and the contractor's files
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('документы', () => {
    it('очередь «Ожидаются документы» от старой вкладки отвечает пустым списком', async () => {
      const { id } = await contractorRepair();
      expect((await completeBy(id, ctx.service)).statusCode).toBe(200);
      expect(await listIds(ctx.admin)).toContain(id);
      // Законная для прежнего правила заявка — подрядчик, «Решена», ни одной бумаги — в очереди
      // не стоит: бумагу больше никто не ждёт.
      expect(await listIds(ctx.admin, '&awaitingDocuments=true')).toEqual([]);
    });

    it('подрядчик не загружает и не снимает файлы — 403, «Ведение» кладёт и снимает свои', async () => {
      const { id } = await contractorRepair();
      const byService = await uploaded(ctx.service.id, 'akt-podryadchika.pdf');
      const denied = await inject('POST', `${REQUESTS}/${id}/files`, ctx.service.auth, {
        fileIds: [byService],
        kind: 'act',
      });
      expect(denied.statusCode, denied.body).toBe(403);

      const byOperator = await uploaded(ctx.operator.id, 'akt-poluchen-pochtoy.pdf');
      const laid = await inject('POST', `${REQUESTS}/${id}/files`, ctx.operator.auth, {
        fileIds: [byOperator],
        kind: 'act',
      });
      expect(laid.statusCode, laid.body).toBe(200);
      expect((laid.json() as ServiceRequestDto).files.map((f) => f.kind)).toEqual(['act']);

      // Подрядчик не снимает даже то, что лежит в заявке: права на снятие у него нет.
      const removeDenied = await inject(
        'DELETE',
        `${REQUESTS}/${id}/files/${byOperator}`,
        ctx.service.auth,
      );
      expect(removeDenied.statusCode, removeDenied.body).toBe(403);
      expect((await card(id)).files).toHaveLength(1);

      const removed = await inject(
        'DELETE',
        `${REQUESTS}/${id}/files/${byOperator}`,
        ctx.operator.auth,
      );
      expect(removed.statusCode, removed.body).toBe(200);
      expect((removed.json() as ServiceRequestDto).files).toEqual([]);
    });

    it('закрытие и приёмка документа не требуют: с актом и без него один и тот же ход', async () => {
      const bare = await contractorRepair();
      const withAct = await contractorRepair();
      const fileId = await uploaded(ctx.operator.id, 'akt.pdf');
      expect(
        (
          await inject('POST', `${REQUESTS}/${withAct.id}/files`, ctx.operator.auth, {
            fileIds: [fileId],
            kind: 'act',
          })
        ).statusCode,
      ).toBe(200);
      for (const { id } of [bare, withAct]) {
        expect((await completeBy(id, ctx.service)).statusCode).toBe(200);
        expect((await accept(id)).statusCode).toBe(200);
      }
    });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // A dispute the retired circle left behind: how a request leaves it
  // ────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * An open dispute about an exemption, as the retired circle wrote it: a revision, the dispute row
   * on it. The door that opened it answers 422 now, but requests in this state live in the
   * production database — and what this block proves is how they get out.
   */
  async function seedDispute(
    id: string,
    options: {
      state?: 'open' | 'resolved';
      outcome?: 'keep' | 'require_signature' | 'cancel';
      openedBy?: string;
      resolvedBy?: string;
      resolvedAt?: string;
    } = {},
  ): Promise<void> {
    const state = options.state ?? 'open';
    await ctx.db.execute(sql`
      INSERT INTO service_request_estimate_revisions (request_id, revision, format, state)
      VALUES (${id}, 1, 'items', 'active')
      ON CONFLICT DO NOTHING`);
    await ctx.db.execute(sql`
      INSERT INTO service_request_estimate_disputes (request_id, revision, opened_by, reason,
                                                     opened_at, state, outcome, resolved_by,
                                                     resolved_at)
      VALUES (${id}, 1, ${options.openedBy ?? ctx.operator.id}, 'Счёт вдвое выше прайса',
              '2026-10-01T09:00:00Z', ${state}, ${options.outcome ?? null},
              ${options.resolvedBy ?? null}, ${options.resolvedAt ?? null})`);
  }

  /** A request held BY the dispute: an ordinary hold, the dispute row, and the hold kind. */
  async function disputeHold(scene: 'hold-from-in_work' | 'hold-from-done'): Promise<Made> {
    const made = await requestIn(scene);
    await seedDispute(made.id);
    await ctx.db.execute(sql`
      UPDATE service_requests SET hold_kind = 'estimate_exemption_dispute' WHERE id = ${made.id}`);
    return made;
  }

  async function disputesOf(id: string) {
    const res = await ctx.db.execute<{
      state: string;
      outcome: string | null;
      resolved_by: string | null;
      resolved_at: string | null;
    }>(sql`
      SELECT state, outcome, resolved_by, resolved_at::text AS resolved_at
        FROM service_request_estimate_disputes WHERE request_id = ${id}`);
    return res.rows;
  }

  async function holdKindOf(id: string): Promise<string | null> {
    const res = await ctx.db.execute<{ hold_kind: string | null }>(
      sql`SELECT hold_kind FROM service_requests WHERE id = ${id}`,
    );
    return res.rows[0]!.hold_kind;
  }

  async function historyOf(id: string): Promise<ServiceRequestHistoryEntryDto[]> {
    const res = await inject('GET', `${REQUESTS}/${id}/history`, ctx.admin.auth);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as ServiceRequestHistoryEntryDto[];
  }

  async function resume(id: string, comment = 'Вопрос по счёту снят') {
    return inject('PATCH', `${REQUESTS}/${id}/resume`, ctx.operator.auth, {
      comment,
      version: (await card(id)).version,
    });
  }

  /** One batch operation over the current versions of the rows, as the portal sends it. */
  async function bulkRun(
    operation: 'resume' | 'cancel',
    ids: string[],
    extra: Record<string, unknown>,
  ): Promise<ServiceRequestBulkResultDto> {
    const rows: { id: string; version: number }[] = [];
    for (const id of ids) rows.push({ id, version: (await card(id)).version });
    const res = await ctx.app.inject({
      method: 'POST',
      url: `${REQUESTS}/bulk`,
      headers: { ...ctx.operator.auth, 'idempotency-key': randomUUID() },
      remoteAddress: nextAddress(),
      payload: { operation, rows, ...extra },
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as ServiceRequestBulkResultDto;
  }

  const bulkResume = (ids: string[]) => bulkRun('resume', ids, { comment: 'Вопросы сняты' });

  describe('возобновление заявки, остановленной спором', () => {
    it('закрывает спор с исходом «оставить» тем же ходом и возвращает заявку в прежний статус', async () => {
      const { id } = await disputeHold('hold-from-in_work');
      expect(await holdKindOf(id)).toBe('estimate_exemption_dispute');

      const res = await resume(id);
      expect(res.statusCode, res.body).toBe(200);
      expect(await card(id)).toMatchObject({
        status: 'in_work',
        heldFromStatus: null,
        holdReason: '',
      });
      expect(await holdKindOf(id)).toBeNull();
      expect(await disputesOf(id)).toEqual([
        expect.objectContaining({
          state: 'resolved',
          outcome: 'keep',
          resolved_by: ctx.operator.id,
        }),
      ]);

      // The history says what happened to the dispute, next to the human word of the resume.
      const entry = (await historyOf(id)).find(
        (e) => e.toStatus === 'in_work' && e.fromStatus === 'on_hold',
      );
      expect(entry?.comment).toContain('Вопрос по счёту снят');
      expect(entry?.comment).toContain('Спор об освобождении от подписи (ревизия 1) закрыт');
      expect(await auditOf(id, 'serviceRequest.resume')).toMatchObject({
        to: 'in_work',
        disputeResolved: { revision: 1, outcome: 'keep' },
      });
      // The dispute is on the card as a resolved one: the trace stays.
      expect((await card(id)).dispute).toMatchObject({ state: 'resolved', outcome: 'keep' });
    });

    it('заявка, остановленная из «Решена», возвращается в «Решена», и спор её больше не держит', async () => {
      const { id } = await disputeHold('hold-from-done');
      expect((await resume(id)).statusCode).toBe(200);
      expect((await card(id)).status).toBe('done');
      expect((await disputesOf(id)).map((d) => [d.state, d.outcome])).toEqual([
        ['resolved', 'keep'],
      ]);
      // The selection of the auto-close asks for an open dispute: none is left to hold the request.
      const open = await ctx.db.execute(sql`
        SELECT 1 FROM service_request_estimate_disputes WHERE request_id = ${id} AND state = 'open'`);
      expect(open.rows).toEqual([]);
    });

    it('обычная заморозка возвращается как раньше: спора нет — в журнале о нём ни слова', async () => {
      const { id } = await requestIn('hold-from-in_work');
      expect((await resume(id)).statusCode).toBe(200);
      expect((await card(id)).status).toBe('in_work');
      expect(await auditOf(id, 'serviceRequest.resume')).not.toHaveProperty('disputeResolved');
      const entry = (await historyOf(id)).find(
        (e) => e.toStatus === 'in_work' && e.fromStatus === 'on_hold',
      );
      expect(entry?.comment).toBe('Вопрос по счёту снят');
    });

    it('массовое возобновление идёт тем же шагом: каждая строка закрывает свой спор', async () => {
      const fromWork = await disputeHold('hold-from-in_work');
      const fromDone = await disputeHold('hold-from-done');
      const plain = await requestIn('hold-from-in_work');

      const result = await bulkResume([fromWork.id, fromDone.id, plain.id]);
      expect([result.done, result.failed]).toEqual([3, 0]);
      expect((await card(fromWork.id)).status).toBe('in_work');
      expect((await card(fromDone.id)).status).toBe('done');
      expect((await card(plain.id)).status).toBe('in_work');
      for (const { id } of [fromWork, fromDone]) {
        expect(
          (await disputesOf(id)).map((d) => [d.state, d.outcome]),
          id,
        ).toEqual([['resolved', 'keep']]);
        expect(await holdKindOf(id)).toBeNull();
        expect(await auditOf(id, 'serviceRequest.resume')).toMatchObject({
          disputeResolved: { revision: 1, outcome: 'keep' },
          bulkOperationId: expect.any(String),
        });
      }
      expect(await auditOf(plain.id, 'serviceRequest.resume')).not.toHaveProperty(
        'disputeResolved',
      );
    });

    it('устаревшая версия отвечает 409 и спор остаётся открытым', async () => {
      const { id } = await disputeHold('hold-from-in_work');
      const stale = (await card(id)).version - 1;
      const res = await inject('PATCH', `${REQUESTS}/${id}/resume`, ctx.operator.auth, {
        comment: '',
        version: stale,
      });
      expect(res.statusCode, res.body).toBe(409);
      expect((await disputesOf(id)).map((d) => d.state)).toEqual(['open']);
      expect((await card(id)).status).toBe('on_hold');
    });
  });

  describe('отказы называют выходы, которые остались', () => {
    it('приёмка при открытом споре — 422: «Возобновить», «Решена» или «Отменить», а не решение по спору', async () => {
      const { id } = await requestIn('done');
      await seedDispute(id);

      const res = await accept(id);
      expect(res.statusCode, res.body).toBe(422);
      const message = res.json().message as string;
      expect(message).toContain('спор об освобождении от подписи (ревизия 1)');
      for (const exit of ['«Возобновить»', '«Решена»', '«Отменить»']) {
        expect(message).toContain(exit);
      }
      expect(message).not.toContain('разрешите спор');
      expect((await card(id)).status).toBe('done');

      // The refusal stands exactly on the open dispute: once it is closed, the acceptance goes.
      await ctx.db.execute(sql`
        UPDATE service_request_estimate_disputes
           SET state = 'resolved', outcome = 'keep', resolved_by = ${ctx.operator.id},
               resolved_at = now()
         WHERE request_id = ${id}`);
      expect((await accept(id)).statusCode).toBe(200);
    });

    it('файл объёма работ прежних выпусков снимает только распорядитель: отказ не отсылает к возврату в правку', async () => {
      const { id } = await requestIn('done');
      const fileId = await uploaded(ctx.executor.id, 'smeta-proshlogo-vypuska.pdf');
      await ctx.db.execute(sql`
        INSERT INTO service_request_files (request_id, file_id, kind, attached_by)
        VALUES (${id}, ${fileId}, 'estimate', ${ctx.executor.id})`);

      const refused = await inject(
        'DELETE',
        `${REQUESTS}/${id}/files/${fileId}`,
        ctx.executor.auth,
      );
      expect(refused.statusCode, refused.body).toBe(422);
      const message = refused.json().message as string;
      expect(message).toContain('снимает только тот, кто распоряжается чужими файлами');
      expect(message).not.toContain('верните его в правку');
      expect((await card(id)).files.map((f) => f.kind)).toEqual(['estimate']);

      const removed = await inject('DELETE', `${REQUESTS}/${id}/files/${fileId}`, ctx.admin.auth);
      expect(removed.statusCode, removed.body).toBe(200);
      expect((removed.json() as ServiceRequestDto).files).toEqual([]);
    });
  });

  describe('отмена закрывает открытый спор с исходом «отменить заявку»', () => {
    const CANCEL_REASON = 'Заявка потеряла смысл, аппарат списан';

    it('одиночная отмена: спор разрешён с исходом cancel, автором отмены, и это видно в журнале', async () => {
      const { id } = await disputeHold('hold-from-in_work');

      const res = await inject('PATCH', `${REQUESTS}/${id}/status`, ctx.operator.auth, {
        status: 'cancelled',
        reason: CANCEL_REASON,
        version: (await card(id)).version,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect((await card(id)).status).toBe('cancelled');
      expect(await disputesOf(id)).toEqual([
        expect.objectContaining({
          state: 'resolved',
          outcome: 'cancel',
          resolved_by: ctx.operator.id,
        }),
      ]);
      expect(await holdKindOf(id)).toBeNull();
      expect(await auditOf(id, 'serviceRequest.status')).toMatchObject({
        to: 'cancelled',
        disputeResolved: { revision: 1, outcome: 'cancel' },
      });
    });

    it('массовая отмена идёт тем же шагом: спор каждой строки закрыт, заявка без спора отменяется как раньше', async () => {
      const disputed = await disputeHold('hold-from-done');
      const plain = await requestIn('hold-from-in_work');

      const result = await bulkRun('cancel', [disputed.id, plain.id], { reason: CANCEL_REASON });
      expect([result.done, result.failed]).toEqual([2, 0]);
      expect((await card(disputed.id)).status).toBe('cancelled');
      expect((await card(plain.id)).status).toBe('cancelled');
      expect((await disputesOf(disputed.id)).map((d) => [d.state, d.outcome])).toEqual([
        ['resolved', 'cancel'],
      ]);
      expect(await auditOf(disputed.id, 'serviceRequest.status')).toMatchObject({
        disputeResolved: { revision: 1, outcome: 'cancel' },
        bulkOperationId: expect.any(String),
      });
      // An ordinary cancel does not look like the resolution of a dispute in the journal.
      expect(await auditOf(plain.id, 'serviceRequest.status')).not.toHaveProperty(
        'disputeResolved',
      );
    });

    it('уже разрешённый спор отмена не переписывает: исход, автор и время остаются прежними', async () => {
      const { id } = await requestIn('in_work');
      await seedDispute(id, {
        state: 'resolved',
        outcome: 'keep',
        resolvedBy: ctx.operator.id,
        resolvedAt: '2026-10-02T10:00:00Z',
      });
      const before = await disputesOf(id);

      const res = await inject('PATCH', `${REQUESTS}/${id}/status`, ctx.admin.auth, {
        status: 'cancelled',
        reason: CANCEL_REASON,
        version: (await card(id)).version,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect((await card(id)).status).toBe('cancelled');
      expect(await disputesOf(id)).toEqual(before);
      expect(before).toEqual([
        expect.objectContaining({
          state: 'resolved',
          outcome: 'keep',
          resolved_by: ctx.operator.id,
        }),
      ]);
      expect(await auditOf(id, 'serviceRequest.status')).not.toHaveProperty('disputeResolved');
    });
  });

  describe('карточка заявки прежних выпусков отдаёт спор, подпись и заявление по-настоящему', () => {
    /**
     * The states of the retired circle written by SQL: the revision, the declaration of the
     * exemption, the signature of the given source and a resolved dispute. The portal reads them
     * from the card, and the card is where a regression of the assembly (a field left `null`
     * after a refactor) would be silent — no other test reads these fields now.
     */
    async function seedOldSigned(
      id: string,
      source: 'auto' | 'human',
      exemption: 'applied' | 'observed',
    ): Promise<void> {
      await ctx.db.execute(sql`
        INSERT INTO service_request_estimate_revisions (request_id, revision, format, state)
        VALUES (${id}, 1, 'items', 'active')`);
      await ctx.db.execute(sql`
        INSERT INTO service_request_estimate_exemptions (request_id, revision, declared_by,
                                                         declared_at, note, outcome)
        VALUES (${id}, 1, ${ctx.service.id}, '2026-09-30T08:00:00Z', 'мелкий ремонт на месте',
                ${exemption})`);
      await ctx.db.execute(sql`
        UPDATE service_requests
           SET estimate_revision = 1, approved_estimate_revision = 1,
               estimate_approved_at = '2026-10-01T10:00:00Z',
               estimate_approved_by = ${source === 'human' ? ctx.operator.id : null},
               estimate_approval_source = ${source}, version = version + 1
         WHERE id = ${id}`);
      await seedDispute(id, {
        state: 'resolved',
        outcome: 'keep',
        resolvedBy: ctx.operator.id,
        resolvedAt: '2026-10-02T10:00:00Z',
      });
    }

    it('автоподпись: источник, исход заявления и разрешённый спор с автором и временем', async () => {
      const { id } = await contractorRepair();
      await seedOldSigned(id, 'auto', 'applied');

      const dto = await card(id);
      expect(dto.approval).toMatchObject({
        by: null,
        revision: 1,
        source: 'auto',
        at: '2026-10-01T10:00:00.000Z',
      });
      expect(dto.exemption).toMatchObject({
        revision: 1,
        by: ctx.service.id,
        note: 'мелкий ремонт на месте',
        outcome: 'applied',
        at: '2026-09-30T08:00:00.000Z',
      });
      expect(dto.dispute).toMatchObject({
        revision: 1,
        state: 'resolved',
        reason: 'Счёт вдвое выше прайса',
        openedBy: ctx.operator.id,
        openedAt: '2026-10-01T09:00:00.000Z',
        outcome: 'keep',
        resolvedBy: ctx.operator.id,
        resolvedAt: '2026-10-02T10:00:00.000Z',
      });
      expect(dto.dispute?.openedByName).not.toBe('');
      expect(dto.dispute?.resolvedByName).not.toBe('');
    });

    it('подпись человека: источник human и автор подписи; заявление — «заявлено, подпись собирают»', async () => {
      const { id } = await contractorRepair();
      await seedOldSigned(id, 'human', 'observed');

      const dto = await card(id);
      expect(dto.approval).toMatchObject({ by: ctx.operator.id, source: 'human', revision: 1 });
      expect(dto.exemption).toMatchObject({ outcome: 'observed' });
    });

    it('заявитель видит те же поля вычеркнутыми — суммы и подпись от него закрыты, остальной ответ цел', async () => {
      const { id } = await create({ author: ctx.customer });
      await seedOldSigned(id, 'auto', 'applied');

      const asAdmin = await card(id);
      expect(asAdmin.dispute).not.toBeNull();
      expect(asAdmin.approval).not.toBeNull();

      const asRequester = await card(id, ctx.customer);
      expect(asRequester.audience).toBe('requester');
      expect(asRequester.dispute).toBeNull();
      expect(asRequester.approval).toBeNull();
      expect(asRequester.exemption).toBeNull();
      expect(asRequester.id).toBe(id);
      expect(asRequester.status).toBe('new');
    });
  });
});

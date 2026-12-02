import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  moscowDateKeyOf,
  moscowInstantOf,
  type ServiceRequestDto,
  type ServiceRequestHistoryEntryDto,
  type ServiceRequestStatus,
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
 * «Решена» by hand (ADR 0257): `PATCH /:id/resolve`, the operator's and the administrator's door
 * from the three open statuses, plus the two things the door stands on — the relaxed
 * executor-present trigger and «В работу» by hand.
 *
 * WHY A DATABASE. What the door promises is spread over rows: the status and the `done_at` anchor
 * of one request row, the hold fields it clears, the estimate wait it quenches, the dispute row it
 * closes, the stock journal it must NOT touch, the history row and the letter it writes — and the
 * deferred trigger that used to answer 500 at COMMIT for a request closed without an executor. A
 * mock sees none of this. The subjects here are real accounts assembled from the real catalog (the
 * system set «Ведение» is handed by code, as production does it).
 *
 * EVERY REFUSAL HAS A CONTROL. «An executor cannot resolve» means little next to a door nobody can
 * open, so the operator and the administrator resolve the same kinds of request through the same
 * door in the same file, and each refusal is checked against an untouched request (status and
 * version stay).
 *
 * The dispute and the pending estimate are written by SQL, not by the estimate routes: those routes
 * are retired by the same wave (the estimates leave the cycle), but requests in this state live in
 * the production database, and that state is what the door must close.
 *
 * OWN DATABASE: the file switches mail on for the whole base and runs the trigger cases with raw
 * transactions; neither belongs on a base shared with neighbours.
 *
 * Run (the base is fresh, the migrations are applied by the test itself):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:55990/technic_test \
 *     pnpm check:db service-request-resolve
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const OWN_DB_NAME = 'technic_sr_resolve_test';
const OWN_DB = DB_URL?.replace(/\/[^/]+$/, `/${OWN_DB_NAME}`);
const ADMIN_DB = DB_URL?.replace(/\/[^/]+$/, '/postgres');

/** Own suffix per run: every row of the file carries it. */
const RUN = randomUUID().slice(0, 8);
const PASSWORD = 'db-test-password-123';
const TODAY = moscowDateKeyOf(new Date());
const REQUESTS = '/api/v1/service-requests';
const REASON = 'Работу сделали своими силами, заявку закрываем';
const SERVICE_MAILBOX = `repair-rsv-${RUN}@example.invalid`;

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
    modelId: await officeEquipmentModelId(ctx.db, ctx.typeId, `Kyocera M3145 RSV-${RUN}`),
    inventoryNumber: `RSV-${RUN}-${unitNo}`,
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

interface Consumable {
  id: string;
  quantity: number;
}

async function makeConsumable(quantity: number): Promise<Consumable> {
  unitNo += 1;
  const res = await inject('POST', '/api/v1/office-equipment-consumables', ctx.admin.auth, {
    code: `RSV-${RUN}-${unitNo}`,
    name: `Тонер RSV ${RUN}-${unitNo} (шт)`,
    quantity,
  });
  expect(res.statusCode, res.body).toBe(201);
  return { id: res.json().id as string, quantity };
}

interface Made {
  id: string;
}

/** A request created by the administrator: a repair by default, or a consumables request. */
async function create(
  options: {
    author?: TestUser;
    consumables?: { consumableId: string; requestedQuantity: number }[];
  } = {},
): Promise<Made> {
  const created = await inject('POST', REQUESTS, (options.author ?? ctx.admin).auth, {
    officeEquipmentId: await makeEquipment(),
    kind: options.consumables ? 'consumable' : 'repair',
    ...(options.consumables ? { consumables: options.consumables } : {}),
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

async function untouched(id: string, version: number, status: ServiceRequestStatus, what: string) {
  const after = await card(id);
  expect(after.status, what).toBe(status);
  expect(after.version, what).toBe(version);
}

interface RawRow {
  status: string;
  held_from_status: string | null;
  hold_reason: string;
  hold_kind: string | null;
  completed_at: string | null;
  done_at: string | null;
  estimate_pending_revision: number | null;
  estimate_pending_source: string | null;
  deleted_at: string | null;
  executors: string;
}

/** Raw columns: the anchor, the hold fields and the estimate wait never reach the card whole. */
async function rawOf(id: string): Promise<RawRow> {
  const res = await ctx.db.execute<RawRow>(sql`
    SELECT status::text AS status, held_from_status::text AS held_from_status, hold_reason,
           hold_kind, completed_at, done_at, estimate_pending_revision, estimate_pending_source,
           deleted_at,
           (SELECT count(*) FROM service_request_executors WHERE request_id = s.id)::text AS executors
      FROM service_requests s WHERE s.id = ${id}`);
  return res.rows[0]!;
}

async function historyOf(id: string): Promise<ServiceRequestHistoryEntryDto[]> {
  const res = await inject('GET', `${REQUESTS}/${id}/history`, ctx.admin.auth);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ServiceRequestHistoryEntryDto[];
}

async function auditOf(id: string, action: string): Promise<Record<string, unknown> | undefined> {
  const res = await ctx.db.execute<{ metadata: Record<string, unknown> }>(sql`
    SELECT metadata FROM audit_log
     WHERE entity_type = 'serviceRequest' AND entity_id = ${id} AND action = ${action}
     ORDER BY created_at DESC LIMIT 1`);
  return res.rows[0]?.metadata;
}

function pgCodeOf(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

describe.skipIf(!DB_URL)('«Решена» руками: PATCH /:id/resolve (ADR 0257)', () => {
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
      const email = `db-rsv-${input.tag}-${RUN}@example.invalid`;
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
      VALUES ('service'::counterparty_type, ${`Сервис-RSV ${RUN}`}, ${innOf(`77${digits}1`)})
      RETURNING id`);
    const counterpartyId = counterpartyRow.rows[0]!.id;

    const objectRow = await db.execute<{ id: string }>(sql`
      INSERT INTO construction_objects (code, name, address)
      VALUES (${`RSV-${RUN}`}, ${`Тестовая площадка RSV ${RUN}`}, 'г Москва, ул Тестовая, д 1')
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
      VALUES (${`rsv-status-${RUN}`}, ${`Только ход ${RUN}`}, 'Набор прогона «Решена» руками',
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
  // What the door does
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('из трёх открытых статусов', () => {
    it.each([
      ['«Новая» без единого исполнителя', 'new', 'new'],
      ['«Новая» с исполнителем — в списке «Назначена»', 'new-assigned', 'new'],
      ['«В работе»', 'in_work', 'in_work'],
      ['«Отложена» из «Новой» без исполнителя', 'hold-from-new', 'on_hold'],
      ['«Отложена» из «В работе»', 'hold-from-in_work', 'on_hold'],
    ] as const)('«Ведение» решает: %s', async (_title, scene, from) => {
      const { id } = await requestIn(scene);
      const before = await card(id);
      expect(before.status).toBe(from);
      const executorsBefore = (await rawOf(id)).executors;

      const res = await resolve(id, ctx.operator);
      expect(res.statusCode, res.body).toBe(200);
      const answer = res.json() as ServiceRequestWithMailDto;
      expect(answer.request.status).toBe('done');
      expect(answer.request.version).toBe(before.version + 1);

      const raw = await rawOf(id);
      expect(raw.status).toBe('done');
      // The completion date is the Moscow day of the closing, taken at midnight like the date the
      // executor chooses in the completion window; the anchor of the auto-close is the moment.
      expect(new Date(raw.completed_at!).getTime()).toBe(moscowInstantOf(TODAY, '00:00').getTime());
      expect(Date.now() - new Date(raw.done_at!).getTime()).toBeLessThan(60_000);
      // Leaving a hold clears all its fields; the executors are a fact of the history and stay.
      expect({ from: raw.held_from_status, reason: raw.hold_reason, kind: raw.hold_kind }).toEqual({
        from: null,
        reason: '',
        kind: null,
      });
      expect(raw.executors).toBe(executorsBefore);

      // The history row: from → done, the operator as the author, the reason in the words
      // «Решена: <причина>».
      const entry = (await historyOf(id)).find((e) => e.toStatus === 'done');
      expect(entry?.fromStatus).toBe(from);
      expect(entry?.comment).toBe(`Решена: ${REASON}`);
      expect(entry?.actorId).toBe(ctx.operator.id);

      const audit = await auditOf(id, 'serviceRequest.resolve');
      expect(audit).toMatchObject({ from, reason: REASON });
      if (from === 'on_hold') {
        expect(audit).toMatchObject({ heldFrom: scene === 'hold-from-new' ? 'new' : 'in_work' });
      }
    });

    it('администратор решает «Новую» без исполнителя тем же ходом', async () => {
      const { id } = await requestIn('new');
      const res = await resolve(id, ctx.admin);
      expect(res.statusCode, res.body).toBe(200);
      expect((await card(id)).status).toBe('done');
    });

    it('точка в конце причины не удваивается в истории', async () => {
      const { id } = await requestIn('new');
      expect((await resolve(id, ctx.operator, { reason: '  Сделано сами.  ' })).statusCode).toBe(
        200,
      );
      const entry = (await historyOf(id)).find((e) => e.toStatus === 'done');
      expect(entry?.comment).toBe('Решена: Сделано сами');
    });

    it('письмо о переходе ставится в очередь, причина — в его тексте', async () => {
      const { id } = await requestIn('new-assigned');
      await ctx.db.execute(sql`
        UPDATE module_mail_event_settings SET is_enabled = true
         WHERE event = 'service_request_status_changed'`);
      const res = await resolve(id, ctx.operator);
      expect(res.statusCode, res.body).toBe(200);
      expect((res.json() as ServiceRequestWithMailDto).mail).toBe('queued');
      const letters = await ctx.db.execute<{ kind: string; body_text: string }>(sql`
        SELECT kind, body_text FROM mail_messages
         WHERE entity_type = 'serviceRequest' AND entity_id = ${id}
           AND kind = 'service_request_status_changed'`);
      expect(letters.rows.length).toBeGreaterThan(0);
      expect(letters.rows.some((letter) => letter.body_text.includes(REASON))).toBe(true);
    });
  });

  describe('что закрывается вместе с заявкой', () => {
    it('висящее предъявление объёма работ гасится вместе с происхождением', async () => {
      const { id } = await requestIn('in_work');
      // The state the retired estimate flow leaves in the production database: a wait for a
      // signature on revision 1.
      await ctx.db.execute(sql`
        UPDATE service_requests
           SET estimate_revision = 1, estimate_pending_revision = 1,
               estimate_pending_source = 'submit'
         WHERE id = ${id}`);
      expect(await rawOf(id)).toMatchObject({
        estimate_pending_revision: 1,
        estimate_pending_source: 'submit',
      });

      const res = await resolve(id, ctx.operator);
      expect(res.statusCode, res.body).toBe(200);
      expect(await rawOf(id)).toMatchObject({
        status: 'done',
        estimate_pending_revision: null,
        estimate_pending_source: null,
      });
    });

    it('открытый спор закрывается той же транзакцией, исход — «оставить освобождение»', async () => {
      const { id } = await requestIn('in_work');
      await hold(id);
      // The state of an open dispute as the estimate flow wrote it: a revision, the dispute on it
      // and the hold of the dispute kind.
      await ctx.db.execute(sql`
        INSERT INTO service_request_estimate_revisions (request_id, revision, format, state)
        VALUES (${id}, 1, 'items', 'active')`);
      await ctx.db.execute(sql`
        INSERT INTO service_request_estimate_disputes (request_id, revision, opened_by, reason)
        VALUES (${id}, 1, ${ctx.operator.id}, 'Счёт вдвое выше прайса')`);
      await ctx.db.execute(sql`
        UPDATE service_requests SET hold_kind = 'estimate_exemption_dispute' WHERE id = ${id}`);

      const res = await resolve(id, ctx.operator);
      expect(res.statusCode, res.body).toBe(200);

      const raw = await rawOf(id);
      expect(raw).toMatchObject({ status: 'done', hold_kind: null, held_from_status: null });
      const disputes = await ctx.db.execute<{
        state: string;
        outcome: string | null;
        resolved_by: string | null;
      }>(sql`
        SELECT state, outcome, resolved_by FROM service_request_estimate_disputes
         WHERE request_id = ${id}`);
      expect(disputes.rows).toEqual([
        { state: 'resolved', outcome: 'keep', resolved_by: ctx.operator.id },
      ]);

      const entry = (await historyOf(id)).find((e) => e.toStatus === 'done');
      expect(entry?.comment).toContain(`Решена: ${REASON}`);
      expect(entry?.comment).toContain('Спор об освобождении от подписи (ревизия 1) закрыт');
      expect(await auditOf(id, 'serviceRequest.resolve')).toMatchObject({
        disputeResolved: { revision: 1, outcome: 'keep' },
      });
    });

    it('заявка на расходники со своего склада закрывается без списания, и история это говорит', async () => {
      const consumable = await makeConsumable(10);
      const { id } = await create({
        consumables: [{ consumableId: consumable.id, requestedQuantity: 2 }],
      });
      await assign(id, [ctx.executor.id]);
      await ok(await start(id), 'start');

      const res = await resolve(id, ctx.operator);
      expect(res.statusCode, res.body).toBe(200);
      expect((await card(id)).status).toBe('done');

      // The shelf did not move: the quantity is the same, the journal has no entry for the request.
      const stock = await ctx.db.execute<{ quantity: number }>(sql`
        SELECT quantity FROM office_equipment_consumables WHERE id = ${consumable.id}`);
      expect(stock.rows[0]!.quantity).toBe(consumable.quantity);
      const entries = await ctx.db.execute<{ n: string }>(sql`
        SELECT count(*)::text AS n FROM office_equipment_consumable_stock_entries
         WHERE service_request_id = ${id}`);
      expect(Number(entries.rows[0]!.n)).toBe(0);

      const entry = (await historyOf(id)).find((e) => e.toStatus === 'done');
      expect(entry?.comment).toContain('Расходники со склада этим закрытием не списывались');
      expect(await auditOf(id, 'serviceRequest.resolve')).toMatchObject({ stockUntouched: true });
    });

    it('заявка на расходники без назначения тоже закрывается руками', async () => {
      const consumable = await makeConsumable(5);
      const { id } = await create({
        consumables: [{ consumableId: consumable.id, requestedQuantity: 1 }],
      });
      const res = await resolve(id, ctx.operator);
      expect(res.statusCode, res.body).toBe(200);
      expect((await card(id)).status).toBe('done');
    });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // Who cannot, and from where
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('кто не решает', () => {
    it('назначенный исполнитель, заявитель и ИТ-служба: 403 стража, заявка на месте', async () => {
      const mine = await create({ author: ctx.customer });
      await assign(mine.id, [ctx.executor.id]);
      await ok(await start(mine.id), 'start');
      const version = (await card(mine.id)).version;
      for (const [who, user] of [
        ['исполнитель', ctx.executor],
        ['заявитель', ctx.customer],
        ['ИТ-служба', ctx.it],
      ] as const) {
        const res = await resolve(mine.id, user);
        expect(res.statusCode, `${who}: ${res.body}`).toBe(403);
        await untouched(mine.id, version, 'in_work', who);
      }
    });

    it('держатель одного права хода без профиля «Ведение»: страж пускает, сторона отказывает', async () => {
      const { id } = await requestIn('in_work');
      const version = (await card(id)).version;
      const res = await resolve(id, ctx.statusOnly);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().message).toContain('это шаг ведущего заявку');
      await untouched(id, version, 'in_work', 'право без профиля');
    });

    it('подрядчик, которому заявка назначена: 403 стороны, заявка на месте', async () => {
      const made = await create();
      await assign(made.id, [], ctx.counterpartyId);
      await ok(await start(made.id, ctx.service), 'start by the contractor');
      const version = (await card(made.id)).version;
      const res = await resolve(made.id, ctx.service);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().message).toContain('это шаг ведущего заявку');
      await untouched(made.id, version, 'in_work', 'подрядчик');
    });

    it('«Решена» из закрытых, отменённых и «Отложена из Решена» — 422, откат администратора первым', async () => {
      for (const scene of ['done', 'accepted', 'cancelled', 'hold-from-done'] as const) {
        const { id } = await requestIn(scene);
        const before = await card(id);
        const res = await resolve(id, ctx.operator);
        expect(res.statusCode, `${scene}: ${res.body}`).toBe(422);
        expect(res.json().fields).toMatchObject({ status: 'Другой статус' });
        await untouched(id, before.version, before.status, scene);
      }
    });

    it('чужая версия — 409, заявка на месте', async () => {
      const { id } = await requestIn('in_work');
      const before = await card(id);
      const res = await resolve(id, ctx.operator, { version: before.version + 5 });
      expect(res.statusCode, res.body).toBe(409);
      await untouched(id, before.version, 'in_work', 'версия');
    });

    it('архивная заявка отвечает 404, как у любой изменяющей ручки', async () => {
      const { id } = await requestIn('new');
      const version = (await card(id)).version;
      await ctx.db.execute(sql`UPDATE service_requests SET deleted_at = now() WHERE id = ${id}`);
      const res = await resolve(id, ctx.operator, { version });
      expect(res.statusCode, res.body).toBe(404);
      expect((await rawOf(id)).status).toBe('new');
    });

    it('тело: без причины, с короткой причиной и с лишним полем — 400, заявка на месте', async () => {
      const { id } = await requestIn('new');
      const before = await card(id);
      for (const body of [
        { version: before.version },
        { reason: '   ', version: before.version },
        { reason: 'ок', version: before.version },
        { reason: REASON, version: before.version, completedOn: TODAY },
        { reason: REASON, version: before.version, forceWithoutDocument: true },
      ]) {
        const res = await inject('PATCH', `${REQUESTS}/${id}/resolve`, ctx.operator.auth, body);
        expect(res.statusCode, JSON.stringify(body)).toBe(400);
      }
      await untouched(id, before.version, 'new', 'тело');
    });

    it('второе нажатие тем же телом — отказ: заявка уже «Решена»', async () => {
      const { id } = await requestIn('new');
      const first = await resolve(id, ctx.operator);
      expect(first.statusCode, first.body).toBe(200);
      const version = (await card(id)).version;
      const second = await inject('PATCH', `${REQUESTS}/${id}/resolve`, ctx.operator.auth, {
        reason: REASON,
        version: version - 1,
      });
      expect([409, 422]).toContain(second.statusCode);
      await untouched(id, version, 'done', 'повтор');
    });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // After the closing: nothing may answer 500 on a request that never had an executor
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('после закрытия без исполнителя', () => {
    it('приёмка проходит: «Принята» исполнителя тоже не требует', async () => {
      const { id } = await requestIn('new');
      await ok(await resolve(id, ctx.operator), 'resolve');
      const res = await inject('PATCH', `${REQUESTS}/${id}/accept`, ctx.operator.auth, {
        version: (await card(id)).version,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect((await card(id)).status).toBe('accepted');
    });

    it('вернуть на доработку или откатить в «В работе» нельзя: 422, а не 500 на COMMIT', async () => {
      const { id } = await requestIn('new');
      await ok(await resolve(id, ctx.operator), 'resolve');
      const version = (await card(id)).version;

      // The rework is the executor's side: the answer names the administrator's way back, not a
      // dead end.
      const rework = await inject('PATCH', `${REQUESTS}/${id}/rework`, ctx.operator.auth, {
        reason: 'Не работает',
        version,
      });
      expect(rework.statusCode, rework.body).toBe(422);
      expect(rework.json().fields).toMatchObject({ status: 'Нет исполнителя' });
      expect(rework.json().message).toContain('Администратор откатывает её в «Новую»');
      // The administrator's own rework door is closed the same way: he is told the arc that fits.
      const adminRework = await inject('PATCH', `${REQUESTS}/${id}/rework`, ctx.admin.auth, {
        reason: 'Не работает',
        version,
      });
      expect(adminRework.statusCode, adminRework.body).toBe(422);

      const rollback = await inject('PATCH', `${REQUESTS}/${id}/status`, ctx.admin.auth, {
        status: 'in_work',
        reason: 'Откат',
        version,
      });
      expect(rollback.statusCode, rollback.body).toBe(422);
      expect(rollback.json().fields).toMatchObject({ status: 'Нет исполнителя' });
      expect(rollback.json().message).toContain('Откатите её в «Новую»');
      await untouched(id, version, 'done', 'возврат');
    });

    it('контроль: закрытая с исполнителем возвращается на доработку, как и прежде', async () => {
      const { id } = await requestIn('in_work');
      await ok(await resolve(id, ctx.operator), 'resolve');
      const res = await inject('PATCH', `${REQUESTS}/${id}/rework`, ctx.operator.auth, {
        reason: 'Не работает',
        version: (await card(id)).version,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect((await card(id)).status).toBe('in_work');
    });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // The rework is the return of a RESOLVED request only: `new → in_work` is an arc of the operator's
  // corridor now, and the door must not be a second «В работу» that skips the executors check
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('возврат на доработку — только из «Решена»', () => {
    it.each([
      ['«Новая» с исполнителем, в списке «Назначена»', 'new-assigned'],
      ['«Новая» без исполнителя: 422, а не 500 от триггера на COMMIT', 'new'],
      ['«В работе»', 'in_work'],
      ['«Отложена» из «В работе»', 'hold-from-in_work'],
    ] as const)('%s', async (_title, scene) => {
      for (const user of [ctx.operator, ctx.admin]) {
        const { id } = await requestIn(scene);
        const before = await card(id);
        const res = await inject('PATCH', `${REQUESTS}/${id}/rework`, user.auth, {
          reason: 'Проба возврата',
          version: before.version,
        });
        expect(res.statusCode, `${scene}: ${res.body}`).toBe(422);
        expect(res.json().fields).toMatchObject({ status: 'Другой статус' });
        expect(res.json().message).toContain('только решённую заявку');
        // Nothing moved: the request did not enter work around the start door, and no history row,
        // letter or version bump was left behind.
        await untouched(id, before.version, before.status, scene);
      }
    });

    it('контроль: «В работу» тех же заявок своей ручкой по-прежнему проходит, а решённая возвращается на доработку', async () => {
      const assigned = await requestIn('new-assigned');
      expect((await start(assigned.id, ctx.operator)).statusCode).toBe(200);
      expect((await card(assigned.id)).status).toBe('in_work');

      const { id } = await requestIn('in_work');
      await ok(await resolve(id, ctx.operator), 'resolve');
      const res = await inject('PATCH', `${REQUESTS}/${id}/rework`, ctx.operator.auth, {
        reason: 'Не работает',
        version: (await card(id)).version,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect((await card(id)).status).toBe('in_work');
    });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // The way back: a request resolved without an executor returns to «Новая», one with executors to
  // «В работе» — the administrator's rollback, and each arc is refused to the wrong kind of request
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('откат закрытой заявки: «Новая» без исполнителя, «В работе» с исполнителями', () => {
    const rollbackTo = (
      id: string,
      version: number,
      status: ServiceRequestStatus,
      body: Record<string, unknown> = { reason: 'Закрыли по ошибке' },
      user: TestUser = ctx.admin,
    ) => inject('PATCH', `${REQUESTS}/${id}/status`, user.auth, { status, version, ...body });

    it('администратор откатывает решённую без исполнителя в «Новую»: закрытие снято, «Решена» снова проходит', async () => {
      const { id } = await requestIn('new');
      await ok(await resolve(id, ctx.operator), 'resolve');
      const closed = await card(id);
      expect(closed.status).toBe('done');
      expect((await rawOf(id)).completed_at).not.toBeNull();
      expect((await rawOf(id)).done_at).not.toBeNull();

      const res = await rollbackTo(id, closed.version, 'new');
      expect(res.statusCode, res.body).toBe(200);

      // The closing is taken back whole: the completion date and the auto-close anchor are gone,
      // so the request reads as an open one and the objection window does not run.
      const reopened = await card(id);
      expect(reopened.status).toBe('new');
      expect(reopened.version).toBe(closed.version + 1);
      const raw = await rawOf(id);
      expect(raw.completed_at).toBeNull();
      expect(raw.done_at).toBeNull();
      expect(raw.executors).toBe('0');
      const entry = (await historyOf(id)).find(
        (e) => e.fromStatus === 'done' && e.toStatus === 'new',
      );
      expect(entry?.comment).toBe('Закрыли по ошибке');
      expect(await auditOf(id, 'serviceRequest.status')).toMatchObject({ from: 'done', to: 'new' });

      // The way back is a way forward again: the same request is resolved a second time.
      const again = await resolve(id, ctx.operator, { reason: 'Закрываем повторно, уже по делу' });
      expect(again.statusCode, again.body).toBe(200);
      const raw2 = await rawOf(id);
      expect(raw2.status).toBe('done');
      expect(raw2.completed_at).not.toBeNull();
      expect(raw2.done_at).not.toBeNull();
    });

    it('письмо отката — то же, что при возврате отменённой в «Новую»: служба разбирает заявку заново', async () => {
      const { id } = await requestIn('new');
      await ok(await resolve(id, ctx.operator), 'resolve');
      const lettersOf = async () =>
        (
          await ctx.db.execute<{ n: string }>(sql`
            SELECT count(*)::text AS n FROM mail_messages
             WHERE entity_type = 'serviceRequest' AND entity_id = ${id}
               AND kind = 'service_request_waiting_it'`)
        ).rows[0]!.n;
      const before = Number(await lettersOf());
      const res = await rollbackTo(id, (await card(id)).version, 'new');
      expect(res.statusCode, res.body).toBe(200);
      expect((res.json() as { mail: string }).mail).toBe('queued');
      expect(Number(await lettersOf())).toBe(before + 1);
    });

    it('причина обязательна, как у возврата на доработку', async () => {
      const { id } = await requestIn('new');
      await ok(await resolve(id, ctx.operator), 'resolve');
      const version = (await card(id)).version;
      const res = await rollbackTo(id, version, 'new', {});
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().fields).toMatchObject({ reason: 'Укажите причину' });
      await untouched(id, version, 'done', 'без причины');
    });

    it('с исполнителями откат в «Новую» — 422 с названием «В работе»; в «В работе» проходит', async () => {
      const { id } = await requestIn('in_work');
      await ok(await resolve(id, ctx.operator), 'resolve');
      const version = (await card(id)).version;

      const wrong = await rollbackTo(id, version, 'new');
      expect(wrong.statusCode, wrong.body).toBe(422);
      expect(wrong.json().fields).toMatchObject({ status: 'Есть исполнитель' });
      expect(wrong.json().message).toContain('«В работе»');
      await untouched(id, version, 'done', 'с исполнителями в «Новую»');

      const right = await rollbackTo(id, version, 'in_work');
      expect(right.statusCode, right.body).toBe(200);
      expect((await card(id)).status).toBe('in_work');
    });

    it('«Ведение» откатов не делает: страж и сторона отвечают отказом, заявка на месте', async () => {
      const { id } = await requestIn('new');
      await ok(await resolve(id, ctx.operator), 'resolve');
      const version = (await card(id)).version;
      const res = await rollbackTo(id, version, 'new', undefined, ctx.operator);
      expect(res.statusCode, res.body).toBe(403);
      await untouched(id, version, 'done', 'оператор');
    });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // «В работу» by hand
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('«В работу» руками', () => {
    it('«Ведение» берёт в работу распределённую «Новую» за исполнителя', async () => {
      const { id } = await requestIn('new-assigned');
      const res = await start(id, ctx.operator);
      expect(res.statusCode, res.body).toBe(200);
      expect((await card(id)).status).toBe('in_work');
      const entry = (await historyOf(id)).find((e) => e.toStatus === 'in_work');
      expect(entry?.actorId).toBe(ctx.operator.id);
    });

    it('нераспределённую «Новую» не берёт никто: 422 «Исполнителей нет»', async () => {
      const { id } = await requestIn('new');
      const version = (await card(id)).version;
      for (const user of [ctx.operator, ctx.admin]) {
        const res = await start(id, user);
        expect(res.statusCode, res.body).toBe(422);
      }
      await untouched(id, version, 'new', 'без исполнителей');
    });

    it('держатель права хода без профиля и ИТ-служба не берут: 403', async () => {
      const { id } = await requestIn('new-assigned');
      const version = (await card(id)).version;
      for (const user of [ctx.statusOnly, ctx.it]) {
        const res = await start(id, user);
        expect(res.statusCode, res.body).toBe(403);
      }
      await untouched(id, version, 'new', 'без профиля');
    });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // The trigger the door stands on
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('триггер наличия исполнителя: ослаблен ровно для закрытых статусов', () => {
    async function setStatus(id: string, status: string): Promise<unknown> {
      try {
        await ctx.db.transaction(async (tx) => {
          await tx.execute(sql`
            UPDATE service_requests SET status = ${status}::service_request_status WHERE id = ${id}`);
        });
        return undefined;
      } catch (e) {
        return e;
      }
    }

    it.each(['done', 'accepted'] as const)(
      '«%s» без исполнителя проходит COMMIT',
      async (status) => {
        const { id } = await requestIn('new');
        expect(await setStatus(id, status)).toBeUndefined();
        expect((await rawOf(id)).status).toBe(status);
      },
    );

    it('контроль: «В работе» без исполнителя по-прежнему отбивается check_violation', async () => {
      const { id } = await requestIn('new');
      const error = await setStatus(id, 'in_work');
      expect(error).toBeDefined();
      expect(pgCodeOf(error)).toBe('23514');
      expect((await rawOf(id)).status).toBe('new');
    });

    it('контроль: заявка, отложенная из «В работе», без исполнителя тоже отбивается', async () => {
      const { id } = await requestIn('hold-from-in_work');
      let error: unknown;
      try {
        await ctx.db.transaction(async (tx) => {
          await tx.execute(sql`DELETE FROM service_request_executors WHERE request_id = ${id}`);
        });
      } catch (e) {
        error = e;
      }
      expect(pgCodeOf(error)).toBe('23514');
      expect((await rawOf(id)).executors).toBe('1');
    });
  });
});

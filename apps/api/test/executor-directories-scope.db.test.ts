import { generateKeyPairSync, randomInt, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values of these modules are taken by `await import` after the environment is
// set, because the config validates it on import.
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';

/**
 * WHAT AN EXTERNAL EXECUTOR READS FROM THE DIRECTORIES (owner decision O16 of 03.11.2026, its scope
 * answered by the owner on 04.12.2026).
 *
 * An executor account (waste operator, vehicle lessor, mechanization lessor, service company) no
 * longer holds the company-wide `directories.read`. What it reads instead:
 *
 * - counterparties: id and name of counterparties of ITS OWN TYPE only — no INN, e-mail, internal
 *   comment, synonyms or site links, and no other type at all (Q1);
 * - sites: all of them, but without the waste operators serving each site (Q2);
 * - departments: all, by code and name only — no heads, no sites (Q3, owner answer of 07.12.2026);
 * - the vehicle lessor's fleet filter: only its own vehicles (Q4);
 * - waste prices: no price list; the price lookup only for the caller's own operator (Q5);
 * - the mechanization lessor: the same general rule as the others, not a separate closure (Q6);
 * - a permission set the matrix forbids the executor role (left over from before the ban) does not
 *   bring the full read back: it is dropped when the account's permissions are computed, while an
 *   employee holding the same set keeps it (owner decision of 07.12.2026).
 *
 * Two kinds of case live here, and the difference matters when one of them goes red:
 *
 * 1. SCREEN READS — the directory reads each executor kind's portal screens make (the web call
 *    site is named next to each). They were green before the narrowing and must stay green after
 *    it: an open tab of the previous bundle keeps making exactly these calls, and a 403 here is an
 *    error on the executor's work page, not a closed leak.
 *
 * 2. THE RULE — what the executor must no longer receive. Written as "the foreign value is not in
 *    the answer", so a 403, a filtered row and an emptied field all satisfy it: the cases state the
 *    owner's rule, the route conditions state the mechanism (`access-manifest.ts`).
 *
 * OWN DATABASE, NOT THE SHARED ONE: the rule cases list whole directories and search the body for
 * foreign values, so rows of a parallel run in a shared base would only add noise.
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/postgres \
 *     pnpm --filter @technic/api exec vitest run executor-directories-scope
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const OWN_DB_NAME = 'technic_executor_directories_test';
const OWN_DB = DB_URL?.replace(/\/[^/]+$/, `/${OWN_DB_NAME}`);
const ADMIN_DB = DB_URL?.replace(/\/[^/]+$/, '/postgres');

const RUN = randomUUID().slice(0, 8);
const PASSWORD = 'db-executor-directories-123';
const API = '/api/v1';

const EXECUTOR_KINDS = ['operator', 'vehicle_lessor', 'mech_lessor', 'service'] as const;
type ExecutorKind = (typeof EXECUTOR_KINDS)[number];

interface Auth {
  authorization: string;
}

/**
 * A counterparty whose private fields are searched for in answers. Every value is unique to the run,
 * so finding it in a body can mean only that the body carries this row.
 */
interface SeededCounterparty {
  id: string;
  type: ExecutorKind;
  name: string;
  inn: string;
  email: string;
  comment: string;
}

interface Ctx {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  closeDb: () => Promise<void>;
  /** One account per executor kind, each bound to its own counterparty. */
  executors: Record<ExecutorKind, { auth: Auth; own: SeededCounterparty }>;
  /** A second counterparty of every executor type: nobody's own, the "foreign" side. */
  foreign: Record<ExecutorKind, SeededCounterparty>;
  /** A site served by both waste operators: its operator links are what Q2 strips. */
  objectId: string;
  /** A department with one head and the site above: what an executor must not see of it. */
  departmentId: string;
  departmentHeadId: string;
  departmentHeadName: string;
  wasteTypeId: string;
  /** The price row of the executor's own waste operator: the one its completion window resolves. */
  ownTariffId: string;
  /** The price row of the foreign waste operator. */
  foreignTariffId: string;
  /** A rental vehicle of the executor vehicle lessor, and one of the foreign lessor (Q4). */
  ownVehicleId: string;
  foreignVehicleId: string;
  /**
   * Holders of one legacy set — `directories.read` and `waybills.read`, open to the executor role
   * and to `department` — written by SQL, as an assignment from before the ban would be: a second
   * waste-operator account and a department employee (who lacks `waybills.read` by role).
   */
  setExecutor: { id: string; auth: Auth };
  setEmployee: { id: string; auth: Auth };
  admin: Auth;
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

/** A distinct address per request: the global rate limiter counts requests per address. */
let requestNo = 0;
function nextAddress(): string {
  requestNo += 1;
  return `10.${(requestNo >> 16) & 0xff}.${(requestNo >> 8) & 0xff}.${requestNo & 0xff}`;
}

function get(url: string, auth: Auth) {
  return ctx.app.inject({ method: 'GET', url, headers: auth, remoteAddress: nextAddress() });
}

/** A twelve-digit INN unique to the run: the column requires 10 or 12 digits and is unique. */
const usedInns = new Set<string>();
function uniqueInn(): string {
  for (;;) {
    const inn = `7${String(randomInt(0, 10 ** 11)).padStart(11, '0')}`;
    if (!usedInns.has(inn)) {
      usedInns.add(inn);
      return inn;
    }
  }
}

/** The private fields of a counterparty that the answer must not carry. */
function privateValues(c: SeededCounterparty): string[] {
  return [c.inn, c.email, c.comment];
}

const ids = (res: { json: () => { items: { id: string }[] } }) => res.json().items.map((r) => r.id);

describe.skipIf(!DB_URL)('external executor: directory reads (O16)', () => {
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
    const passwordHash = await hashPassword(PASSWORD);

    async function makeCounterparty(type: ExecutorKind, tag: string): Promise<SeededCounterparty> {
      const seeded = {
        type,
        name: `Контрагент ${tag} ${type} ${RUN}`,
        inn: uniqueInn(),
        email: `cp-${tag}-${type}-${RUN}@example.invalid`,
        comment: `internal-note-${tag}-${type}-${RUN}`,
      };
      const row = await db.execute<{ id: string }>(sql`
        INSERT INTO counterparties (type, name, inn, email, comment)
        VALUES (${sql.raw(`'${type}'::counterparty_type`)}, ${seeded.name}, ${seeded.inn},
                ${seeded.email}, ${seeded.comment})
        RETURNING id`);
      return { id: row.rows[0]!.id, ...seeded };
    }

    async function makeUser(
      tag: string,
      role: string,
      counterpartyId: string | null,
    ): Promise<{ id: string; email: string }> {
      const email = `db-exdir-${tag}-${RUN}@example.invalid`;
      const row = await db.execute<{ id: string }>(sql`
        INSERT INTO users (email, last_name, first_name, middle_name, password_hash, role,
                           is_active, email_verified_at, counterparty_id)
        VALUES (${email}, 'Исполнитель', 'Тестовый', ${tag}, ${passwordHash},
                ${sql.raw(`'${role}'::role`)}, true, now(), ${counterpartyId})
        RETURNING id`);
      return { id: row.rows[0]!.id, email };
    }
    const makeExecutor = async (own: SeededCounterparty): Promise<string> =>
      (await makeUser(own.type, 'operator', own.id)).email;

    const app = await import('../src/app').then(async ({ buildApp: build }) => {
      const built = await build();
      await built.ready();
      return built;
    });

    async function login(email: string): Promise<Auth> {
      const res = await app.inject({
        method: 'POST',
        url: `${API}/auth/login`,
        payload: { email, password: PASSWORD },
        remoteAddress: nextAddress(),
      });
      expect(res.statusCode, res.body).toBe(200);
      return { authorization: `Bearer ${res.json().accessToken}` };
    }

    const executors = {} as Ctx['executors'];
    const foreign = {} as Ctx['foreign'];
    for (const kind of EXECUTOR_KINDS) {
      const own = await makeCounterparty(kind, 'own');
      foreign[kind] = await makeCounterparty(kind, 'foreign');
      executors[kind] = { own, auth: { authorization: '' } };
      executors[kind].auth = await login(await makeExecutor(own));
    }

    const objectRow = await db.execute<{ id: string }>(sql`
      INSERT INTO construction_objects (code, name, address)
      VALUES (${`EXD-${RUN}`}, ${`Площадка исполнителей ${RUN}`}, 'г Москва, ул Тестовая, д 7')
      RETURNING id`);
    const objectId = objectRow.rows[0]!.id;
    for (const operatorId of [executors.operator.own.id, foreign.operator.id]) {
      await db.execute(sql`
        INSERT INTO construction_object_operators (construction_object_id, counterparty_id)
        VALUES (${objectId}, ${operatorId})`);
    }
    const departmentRow = await db.execute<{ id: string }>(sql`
      INSERT INTO departments (code, name) VALUES (${`EXD-${RUN}`}, ${`Отдел исполнителей ${RUN}`})
      RETURNING id`);
    const departmentId = departmentRow.rows[0]!.id;
    const departmentHead = await makeUser('dept-head', 'department_head', null);
    await db.execute(sql`
      INSERT INTO user_departments (user_id, department_id, is_head)
      VALUES (${departmentHead.id}, ${departmentId}, true)`);
    await db.execute(sql`
      INSERT INTO department_construction_objects (department_id, construction_object_id)
      VALUES (${departmentId}, ${objectId})`);
    const headNameRow = await db.execute<{ full_name: string }>(sql`
      SELECT full_name FROM users WHERE id = ${departmentHead.id}`);
    const wasteTypeRow = await db.execute<{ id: string }>(sql`
      INSERT INTO waste_types (code, name) VALUES (${`exd_${RUN}`}, ${`Отходы исполнителей ${RUN}`})
      RETURNING id`);
    const wasteTypeId = wasteTypeRow.rows[0]!.id;
    const tariff = async (operatorId: string, price: string): Promise<string> => {
      const row = await db.execute<{ id: string }>(sql`
        INSERT INTO waste_tariffs (operator_counterparty_id, waste_type_id, container_kind,
                                   price_per_m3)
        VALUES (${operatorId}, ${wasteTypeId}, 'truck'::container_kind, ${price})
        RETURNING id`);
      return row.rows[0]!.id;
    };

    const typeRow = await db.execute<{ id: string }>(sql`SELECT id FROM vehicle_types LIMIT 1`);
    const vehicleTypeId = typeRow.rows[0]?.id;
    if (!vehicleTypeId) throw new Error('no vehicle type in a migrated base: the seed changed');
    // A rental offer carries no plate (`vehicles_rental_fields_check`), so a vehicle is told apart
    // by its id in the answer.
    const rental = async (lessorId: string): Promise<string> => {
      const row = await db.execute<{ id: string }>(sql`
        INSERT INTO vehicles (vehicle_type_id, ownership, lessor_id, lessor_type, lessor_is_active,
                              description, price_per_hour, status)
        VALUES (${vehicleTypeId}, 'rental', ${lessorId}, 'vehicle_lessor', true,
                ${`Аренда исполнителей ${RUN}`}, 1500, 'active')
        RETURNING id`);
      return row.rows[0]!.id;
    };

    const setExecutor = await makeUser('set-operator', 'operator', executors.operator.own.id);
    const setEmployee = await makeUser('set-department', 'department', null);
    const adminUser = await makeUser('admin', 'admin', null);
    const grantRow = await db.execute<{ id: string }>(sql`
      INSERT INTO grants (code, name) VALUES (${`exd-legacy-${RUN}`}, ${`Старый набор ${RUN}`})
      RETURNING id`);
    const grantId = grantRow.rows[0]!.id;
    for (const permission of ['directories.read', 'waybills.read']) {
      await db.execute(sql`
        INSERT INTO grant_permissions (grant_id, permission) VALUES (${grantId}, ${permission})`);
    }
    for (const role of ['operator', 'department']) {
      await db.execute(sql`
        INSERT INTO grant_roles (grant_id, role) VALUES (${grantId}, ${sql.raw(`'${role}'::role`)})`);
    }
    for (const holder of [setExecutor, setEmployee]) {
      await db.execute(sql`
        INSERT INTO user_grants (user_id, grant_id) VALUES (${holder.id}, ${grantId})`);
    }

    ctx = {
      app,
      db,
      closeDb,
      executors,
      foreign,
      setExecutor: { id: setExecutor.id, auth: await login(setExecutor.email) },
      setEmployee: { id: setEmployee.id, auth: await login(setEmployee.email) },
      admin: await login(adminUser.email),
      objectId,
      departmentId,
      departmentHeadId: departmentHead.id,
      departmentHeadName: headNameRow.rows[0]!.full_name,
      wasteTypeId,
      ownTariffId: await tariff(executors.operator.own.id, '1100.00'),
      foreignTariffId: await tariff(foreign.operator.id, '900.00'),
      ownVehicleId: await rental(executors.vehicle_lessor.own.id),
      foreignVehicleId: await rental(foreign.vehicle_lessor.id),
    };
  }, 300_000);

  afterAll(async () => {
    if (!ctx?.app) return;
    await ctx.app.close();
    await ctx.closeDb();
    const admin = new pg.Client({ connectionString: ADMIN_DB });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME}`);
    } finally {
      await admin.end();
    }
  });

  // ── 1. Screen reads: what each executor's screens call, before and after the narrowing ──

  describe('screen reads', () => {
    /*
     * Every executor kind filters its list by site and department or reports equipment at a site:
     * waste (`widgets/waste-request-feed/model/useWasteRequestFeedState.ts:61`,
     * `pages/waste/WasteHistoryTab.tsx:130`), vehicle lessor
     * (`features/request-customer/model/useRequestCustomerOptions.ts:196-208`), service
     * (`pages/service/useServiceFilterOptions.ts:40,45`, `pages/service/WarrantiesTab.tsx:87-91`).
     * The mechanization lessor's page reads neither today, and the owner kept the general rule for
     * it all the same (Q6): it is not closed separately.
     */
    it.each(EXECUTOR_KINDS)('%s reads all sites and all departments', async (kind) => {
      const { auth } = ctx.executors[kind];
      const objects = await get(`${API}/objects?page=1&pageSize=500`, auth);
      expect(objects.statusCode, objects.body).toBe(200);
      expect(ids(objects)).toContain(ctx.objectId);

      const departments = await get(`${API}/departments?page=1&pageSize=500`, auth);
      expect(departments.statusCode, departments.body).toBe(200);
      expect(ids(departments)).toContain(ctx.departmentId);
    });

    /*
     * The names of the executor's own type: the service company's «Сервис» filter
     * (`pages/service/serviceRequestFilters.tsx:279`) and the lessor journal's lessor list
     * (`features/vehicle-request-filters/model/useLessorOptions.ts`) ask exactly this, with the
     * parameters below. Q1 keeps id and name of the own type for every kind.
     */
    it.each(EXECUTOR_KINDS)(
      '%s reads the names of counterparties of its own type',
      async (kind) => {
        const { auth } = ctx.executors[kind];
        const res = await get(
          `${API}/counterparties?page=1&pageSize=500&type=${kind}&isActive=true` +
            `&sortBy=name&sortOrder=asc`,
          auth,
        );
        expect(res.statusCode, res.body).toBe(200);
        const names = res.json().items.map((c: { name: string }) => c.name);
        expect(names).toContain(ctx.foreign[kind].name);
        expect(names).toContain(ctx.executors[kind].own.name);
      },
    );

    /*
     * Waste operator: the feed's container-type filter
     * (`widgets/waste-request-feed/model/useWasteRequestFeedState.ts:70`) and the completion
     * window's price lookup for the request's own operator
     * (`features/waste-request-completion/ui/WasteRequestCompletionModal.tsx:136-143`).
     */
    it('waste operator: container types and its own price lookup', async () => {
      const { auth, own } = ctx.executors.operator;
      const types = await get(`${API}/container-types?page=1&pageSize=500`, auth);
      expect(types.statusCode, types.body).toBe(200);

      const resolve = await get(
        `${API}/waste-tariffs/resolve?wasteTypeId=${ctx.wasteTypeId}&containerKind=truck` +
          `&operatorCounterpartyId=${own.id}`,
        auth,
      );
      expect(resolve.statusCode, resolve.body).toBe(200);
      expect(resolve.json().tariff?.tariffId).toBe(ctx.ownTariffId);
    });

    /*
     * Vehicle lessor: the ordered-classification filter
     * (`entities/vehicle-type/model/useVehicleClassifications.ts:114`) and the vehicle filter with
     * the parameters of `allVehicleOptionsQuery` (`features/vehicle-request-filters/model/
     * useVehicleFilter.tsx:32`), its own rental among the answers.
     */
    it('vehicle lessor: classifications and its own vehicles', async () => {
      const { auth } = ctx.executors.vehicle_lessor;
      const classifications = await get(`${API}/vehicle-classifications`, auth);
      expect(classifications.statusCode, classifications.body).toBe(200);

      const fleet = await get(`${API}/vehicles?page=1&pageSize=500&sortBy=createdAt`, auth);
      expect(fleet.statusCode, fleet.body).toBe(200);
      expect(ids(fleet)).toContain(ctx.ownVehicleId);
    });
  });

  // ── 2. The rule: what an executor no longer receives ──

  describe('the rule', () => {
    // Q1: no INN, e-mail or internal comment of another counterparty, by any counterparty door.
    it.each(EXECUTOR_KINDS)(
      '%s does not receive another counterparty’s INN, e-mail or internal comment',
      async (kind) => {
        const { auth } = ctx.executors[kind];
        const others = EXECUTOR_KINDS.map((type) => ctx.foreign[type]);
        const urls = [
          `${API}/counterparties?page=1&pageSize=500`,
          ...EXECUTOR_KINDS.map((type) => `${API}/counterparties?page=1&pageSize=500&type=${type}`),
          ...others.map((other) => `${API}/counterparties/${other.id}`),
          ...others.map(
            (other) => `${API}/counterparties/resolve?name=${encodeURIComponent(other.name)}`,
          ),
          // A search by INN would answer "whose INN is this" without printing it.
          ...others.map((other) => `${API}/counterparties?page=1&pageSize=500&search=${other.inn}`),
        ];
        const leaks: string[] = [];
        for (const url of urls) {
          const res = await get(url, auth);
          for (const other of others) {
            for (const value of privateValues(other)) {
              if (res.body.includes(value)) leaks.push(`${url} → ${value}`);
            }
            if (url.includes(`search=${other.inn}`) && res.body.includes(other.id)) {
              leaks.push(`${url} → found by INN`);
            }
          }
        }
        expect(leaks).toEqual([]);
      },
    );

    // Q1: counterparties of another type are not listed at all, names included.
    it.each(EXECUTOR_KINDS)('%s does not receive counterparties of another type', async (kind) => {
      const { auth } = ctx.executors[kind];
      const strangers = EXECUTOR_KINDS.filter((type) => type !== kind).map((t) => ctx.foreign[t]);
      const urls = [
        `${API}/counterparties?page=1&pageSize=500`,
        ...EXECUTOR_KINDS.map((type) => `${API}/counterparties?page=1&pageSize=500&type=${type}`),
      ];
      const leaks: string[] = [];
      for (const url of urls) {
        const res = await get(url, auth);
        for (const stranger of strangers) {
          if (res.body.includes(stranger.name) || res.body.includes(stranger.id)) {
            leaks.push(`${url} → ${stranger.type}`);
          }
        }
      }
      expect(leaks).toEqual([]);
    });

    // Q2: sites come without the waste operators serving them — the foreign one and the own one.
    it.each(EXECUTOR_KINDS)('%s receives sites without their waste operators', async (kind) => {
      const { auth } = ctx.executors[kind];
      const res = await get(`${API}/objects?page=1&pageSize=500`, auth);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).not.toContain(ctx.foreign.operator.id);
      expect(res.body).not.toContain(ctx.executors.operator.own.id);
    });

    /*
     * Q3 (owner answer of 07.12.2026): a department reaches an executor as code and name. The head
     * is a named employee and the site links are the company's own addresses; no executor screen
     * draws either, so the lists answer `heads: []` and `objects: []`.
     */
    it.each(EXECUTOR_KINDS)('%s receives departments without heads and sites', async (kind) => {
      const { auth } = ctx.executors[kind];
      const res = await get(`${API}/departments?page=1&pageSize=500`, auth);
      expect(res.statusCode, res.body).toBe(200);
      const row = res.json().items.find((item: { id: string }) => item.id === ctx.departmentId) as
        Record<string, unknown> | undefined;
      expect(row).toMatchObject({ code: `EXD-${RUN}`, heads: [], objects: [] });
      expect(res.body).not.toContain(ctx.departmentHeadId);
      expect(res.body).not.toContain(ctx.departmentHeadName);
      expect(res.body).not.toContain(ctx.objectId);
    });

    // The control of the case above: the same department carries both for the company, so the
    // seed above is what the executor's answer is stripped of.
    it('the same department carries its head and its site for the company', async () => {
      const res = await get(`${API}/departments?page=1&pageSize=500`, ctx.admin);
      expect(res.statusCode, res.body).toBe(200);
      const row = res.json().items.find((item: { id: string }) => item.id === ctx.departmentId);
      expect(row.heads).toEqual([{ id: ctx.departmentHeadId, fullName: ctx.departmentHeadName }]);
      expect(row.objects.map((o: { id: string }) => o.id)).toEqual([ctx.objectId]);
    });

    // Q4: the vehicle lessor's fleet is its own vehicles only.
    it('vehicle lessor does not receive another lessor’s vehicle', async () => {
      const { auth } = ctx.executors.vehicle_lessor;
      const urls = [
        `${API}/vehicles?page=1&pageSize=500&sortBy=createdAt`,
        `${API}/vehicles?page=1&pageSize=500&lessorId=${ctx.foreign.vehicle_lessor.id}`,
      ];
      const leaks: string[] = [];
      for (const url of urls) {
        const res = await get(url, auth);
        if (res.body.includes(ctx.foreignVehicleId)) leaks.push(url);
      }
      expect(leaks).toEqual([]);
    });

    // Q5: no price list for any executor; the lookup only for the caller's own operator.
    it.each(EXECUTOR_KINDS)('%s receives no price list and no foreign price', async (kind) => {
      const { auth } = ctx.executors[kind];
      const urls = [
        `${API}/waste-tariffs?page=1&pageSize=500`,
        `${API}/waste-tariffs?page=1&pageSize=500&operatorCounterpartyId=${ctx.foreign.operator.id}`,
        `${API}/waste-tariffs/resolve?wasteTypeId=${ctx.wasteTypeId}&containerKind=truck` +
          `&operatorCounterpartyId=${ctx.foreign.operator.id}`,
        // Without an operator the lookup answers "the cheapest among all operators" — someone's.
        `${API}/waste-tariffs/resolve?wasteTypeId=${ctx.wasteTypeId}&containerKind=truck`,
      ];
      const leaks: string[] = [];
      for (const url of urls) {
        const res = await get(url, auth);
        if (res.body.includes(ctx.foreignTariffId)) leaks.push(`${url} → foreign`);
        if (url.includes('/waste-tariffs?') && res.body.includes(ctx.ownTariffId)) {
          leaks.push(`${url} → own row in the list`);
        }
      }
      expect(leaks).toEqual([]);
    });
  });
  // ── 3. A legacy set the matrix forbids the executor (owner decision of 07.12.2026) ──

  describe('a set holding directories.read', () => {
    /*
     * The executor holding the set still gets the narrow answers: the set's `directories.read` and
     * `waybills.read` are dropped where the account's permissions are computed, so the session's
     * list, the doors and the shaping all agree.
     */
    it('does not give the executor the full read back', async () => {
      const { auth } = ctx.setExecutor;
      const me = await get(`${API}/auth/me`, auth);
      expect(me.statusCode, me.body).toBe(200);
      const permissions: string[] = me.json().permissions;
      expect(permissions).toContain('directories.readLimited');
      expect(permissions).not.toContain('directories.read');
      expect(permissions).not.toContain('waybills.read');

      const list = await get(`${API}/counterparties?page=1&pageSize=500`, auth);
      expect(list.statusCode, list.body).toBe(200);
      for (const other of EXECUTOR_KINDS.map((type) => ctx.foreign[type])) {
        for (const value of privateValues(other)) expect(list.body).not.toContain(value);
      }
      expect(list.body).not.toContain(ctx.foreign.service.name);
      const objects = await get(`${API}/objects?page=1&pageSize=500`, auth);
      expect(objects.body).not.toContain(ctx.foreign.operator.id);
      const departments = await get(`${API}/departments?page=1&pageSize=500`, auth);
      expect(departments.statusCode, departments.body).toBe(200);
      expect(departments.body).not.toContain(ctx.departmentHeadId);
      // A door behind the full read stays closed to him.
      expect((await get(`${API}/waste-tariffs?page=1&pageSize=500`, auth)).statusCode).toBe(403);
    });

    // The same set keeps working for an employee: the rule drops nothing for internal roles.
    it('keeps the set working for an employee', async () => {
      const me = await get(`${API}/auth/me`, ctx.setEmployee.auth);
      expect(me.statusCode, me.body).toBe(200);
      const permissions: string[] = me.json().permissions;
      expect(permissions).toContain('directories.read');
      expect(permissions).toContain('waybills.read');
      const list = await get(`${API}/counterparties?page=1&pageSize=500`, ctx.setEmployee.auth);
      expect(list.statusCode, list.body).toBe(200);
      expect(list.body).toContain(ctx.foreign.service.inn);
    });

    /*
     * The mailing audience asks the same rule: a schedule addressed by `directories.read` reaches
     * the employee holding the set and not the executor holding it, and the form's candidate list
     * is that audience (`permissionAudienceWhere`, the scheduler's function).
     */
    it('leaves the executor out of a directories.read audience', async () => {
      const res = await get(
        `${API}/admin/mail/recipient-candidates?permissions=directories.read`,
        ctx.admin,
      );
      expect(res.statusCode, res.body).toBe(200);
      const userIds = res.json().map((c: { userId: string }) => c.userId);
      expect(userIds).toContain(ctx.setEmployee.id);
      expect(userIds).not.toContain(ctx.setExecutor.id);
    });
  });
});

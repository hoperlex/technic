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
 * WHAT AN EXTERNAL EXECUTOR READS FROM THE DIRECTORIES (owner decision O16 of 03.11.2026,
 * `docs/mechanization-lessor-receipt-plan.md`; journal card «сузить справочники для всех
 * исполнителей»).
 *
 * The executor role's base set is `directories.read` alone (`packages/contracts/src/permissions.ts`,
 * `ROLE_PERMISSIONS.operator`), and that one right opens every directory read to every executor
 * account: waste operator, vehicle lessor, mechanization lessor, service company. O16 decided to
 * narrow it, but did NOT say to what — which counterparties, which fields, which other
 * directories. That scope is the owner's to decide, so this file holds only two kinds of case:
 *
 * 1. CHARACTERIZATION (green on the base): the directory reads each executor kind's own portal
 *    screens make today. Any narrowing must keep them or change the screen in the same release —
 *    an old tab still makes these calls, and a 403 there is an error on the executor's work page.
 *    The web call site is named next to every case.
 *
 * 2. EXPOSURES NO EXECUTOR WORK PATH USES (red on the base, by design): data the code proves no
 *    executor screen reads. They are written mechanism-neutral — the assertion is "the foreign
 *    value is not in the answer", which a 403, a row filter or a stripped field all satisfy — so
 *    they do not pick the design for the owner. They turn green when the narrowing lands.
 *
 * Every "cannot read X" case that WOULD encode an undecided rule (another site, another department,
 * another lessor's vehicle) is deliberately absent: it lives as a proposed test per option in the
 * stream's design note, not here.
 *
 * OWN DATABASE, NOT THE SHARED ONE: the exposure cases list whole directories and search the body
 * for foreign values, so rows of a parallel run in a shared base would only add noise; a fresh base
 * makes "the seeded foreign row" the only foreign row that matters.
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
  objectId: string;
  objectName: string;
  departmentId: string;
  departmentName: string;
  wasteTypeId: string;
  /** The price row of the executor's own waste operator: the one its completion window resolves. */
  ownTariffId: string;
  /** The price row of the foreign waste operator: read by the price-list registry only. */
  foreignTariffId: string;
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

    async function makeExecutor(own: SeededCounterparty): Promise<string> {
      const email = `db-exdir-${own.type}-${RUN}@example.invalid`;
      await db.execute(sql`
        INSERT INTO users (email, last_name, first_name, middle_name, password_hash, role,
                           is_active, email_verified_at, counterparty_id)
        VALUES (${email}, 'Исполнитель', 'Тестовый', ${own.type}, ${passwordHash},
                'operator'::role, true, now(), ${own.id})`);
      return email;
    }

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

    const objectName = `Площадка исполнителей ${RUN}`;
    const objectRow = await db.execute<{ id: string }>(sql`
      INSERT INTO construction_objects (code, name, address)
      VALUES (${`EXD-${RUN}`}, ${objectName}, 'г Москва, ул Тестовая, д 7')
      RETURNING id`);
    const departmentName = `Отдел исполнителей ${RUN}`;
    const departmentRow = await db.execute<{ id: string }>(sql`
      INSERT INTO departments (code, name) VALUES (${`EXD-${RUN}`}, ${departmentName})
      RETURNING id`);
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

    ctx = {
      app,
      db,
      closeDb,
      executors,
      foreign,
      objectId: objectRow.rows[0]!.id,
      objectName,
      departmentId: departmentRow.rows[0]!.id,
      departmentName,
      wasteTypeId,
      ownTariffId: await tariff(executors.operator.own.id, '1100.00'),
      foreignTariffId: await tariff(foreign.operator.id, '900.00'),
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

  // ── 1. Characterization: what each executor's own screens read today (green on the base) ──

  describe('characterization: the reads of the executor work screens', () => {
    /*
     * Waste operator. The active feed and the history filter by site
     * (`widgets/waste-request-feed/model/useWasteRequestFeedState.ts:61`,
     * `pages/waste/WasteHistoryTab.tsx:130`), the feed filters by container type (same file :70),
     * and the completion window resolves the price of the request's own operator when the request
     * has no price snapshot (`features/waste-request-completion/ui/WasteRequestCompletionModal.tsx:139`).
     */
    it('waste operator: sites, container types and its own price resolve', async () => {
      const { auth, own } = ctx.executors.operator;
      const objects = await get(`${API}/objects?page=1&pageSize=500`, auth);
      expect(objects.statusCode, objects.body).toBe(200);
      expect(objects.json().items.map((o: { id: string }) => o.id)).toContain(ctx.objectId);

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
     * Vehicle lessor. The feed and the history filter by the ordered classification
     * (`entities/vehicle-type/model/useVehicleClassifications.ts:114`), by the assigned vehicle over
     * the whole fleet (`features/vehicle-request-filters/model/useVehicleFilter.tsx:32`) and by
     * customer — sites and departments both, since a lessor has no axis of its own
     * (`features/request-customer/model/useRequestCustomerOptions.ts:196-208`,
     * `widgets/vehicle-request-history/ui/VehicleRequestHistory.tsx:114-117`).
     */
    it('vehicle lessor: classifications, the fleet, sites and departments', async () => {
      const { auth } = ctx.executors.vehicle_lessor;
      const classifications = await get(`${API}/vehicle-classifications`, auth);
      expect(classifications.statusCode, classifications.body).toBe(200);

      const fleet = await get(`${API}/vehicles?page=1&pageSize=500&sortBy=createdAt`, auth);
      expect(fleet.statusCode, fleet.body).toBe(200);

      const objects = await get(`${API}/objects?page=1&pageSize=500`, auth);
      expect(objects.statusCode, objects.body).toBe(200);
      expect(objects.json().items.map((o: { id: string }) => o.id)).toContain(ctx.objectId);

      const departments = await get(`${API}/departments?page=1&pageSize=500`, auth);
      expect(departments.statusCode, departments.body).toBe(200);
      expect(departments.json().items.map((d: { id: string }) => d.id)).toContain(ctx.departmentId);
    });

    /*
     * Service company. The request list filters by site, department and «Сервис»
     * (`pages/service/useServiceFilterOptions.ts:40,45,52`); the «Сервис» filter is offered to the
     * service company too (`pages/service/serviceRequestFilters.tsx:279`) and lists the NAMES of all
     * active service companies (`entities/counterparty/api/queries.ts`, `serviceCompanyOptionsQuery`
     * selects `id` and `name` only).
     */
    it('service company: sites, departments and the names of service companies', async () => {
      const { auth } = ctx.executors.service;
      const objects = await get(`${API}/objects?page=1&pageSize=500`, auth);
      expect(objects.statusCode, objects.body).toBe(200);

      const departments = await get(`${API}/departments?page=1&pageSize=500`, auth);
      expect(departments.statusCode, departments.body).toBe(200);

      const services = await get(
        `${API}/counterparties?page=1&pageSize=500&type=service&isActive=true` +
          `&sortBy=name&sortOrder=asc`,
        auth,
      );
      expect(services.statusCode, services.body).toBe(200);
      expect(services.json().items.map((c: { name: string }) => c.name)).toContain(
        ctx.foreign.service.name,
      );
    });

    // The mechanization lessor has no case here on purpose: its section renders only its rentals
    // page (`pages/mech/MechRequestsPage.tsx:40-45`), which reads the lessor doors of the module
    // and no directory at all (`pages/mech/lessor/MechLessorRentalsPage.tsx:78`,
    // `pages/mech/lessor/MechLessorRentalCard.tsx:186`).
  });

  // ── 2. Exposures no executor work path uses (red on the base until the narrowing lands) ──

  describe('exposure: data no executor screen reads', () => {
    /*
     * Another counterparty's INN, e-mail and internal comment. No executor screen reads them:
     * every counterparty list an executor screen can load maps rows to `id` and `name` only
     * (`serviceCompanyOptionsQuery`; `useLessorOptions` in
     * `features/vehicle-request-filters/model/useLessorOptions.ts:14-17`, which the lessor's own
     * history loads but never shows — `VehicleRequestHistory.tsx:110,128`), the waste operator's
     * operator lists are disabled for it (`WasteHistoryTab.tsx:140`, `useWasteRequestFeedState.ts:76`
     * under `wasteRequests.assignOperator`, absent from the operator set), and
     * `GET /counterparties/:id` and `/counterparties/resolve` have no portal caller at all.
     */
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
        ];
        const leaks: string[] = [];
        for (const url of urls) {
          const res = await get(url, auth);
          for (const other of others) {
            for (const value of privateValues(other)) {
              if (res.body.includes(value)) leaks.push(`${url} → ${value}`);
            }
          }
        }
        expect(leaks).toEqual([]);
      },
    );

    /*
     * The waste price list of another operator. The list `GET /waste-tariffs` is read only by the
     * price-list registry of the directories section (`widgets/waste-tariff-registry`,
     * `pages/directories/WasteTariffsTab.tsx:30`), a section no executor reaches (its door is
     * `directories.write` and the office-equipment rights, `portal-sections.ts`). The resolve door
     * is read by the waste operator's completion window for the request's own operator only
     * (`WasteRequestCompletionModal.tsx:136-143`): a waste operator never sees another operator's
     * request.
     */
    it.each(EXECUTOR_KINDS)('%s does not receive another operator’s price row', async (kind) => {
      const { auth } = ctx.executors[kind];
      const urls = [
        `${API}/waste-tariffs?page=1&pageSize=500`,
        `${API}/waste-tariffs?page=1&pageSize=500&operatorCounterpartyId=${ctx.foreign.operator.id}`,
        `${API}/waste-tariffs/resolve?wasteTypeId=${ctx.wasteTypeId}&containerKind=truck` +
          `&operatorCounterpartyId=${ctx.foreign.operator.id}`,
      ];
      const leaks: string[] = [];
      for (const url of urls) {
        const res = await get(url, auth);
        if (res.body.includes(ctx.foreignTariffId)) leaks.push(url);
      }
      expect(leaks).toEqual([]);
    });

    /*
     * The mechanization lessor reads no directory (see the note closing the characterization
     * block), so sites and departments are an exposure for it whatever the rule for the other
     * three kinds turns out to be.
     */
    it('mechanization lessor does not receive sites or departments', async () => {
      const { auth } = ctx.executors.mech_lessor;
      const leaks: string[] = [];
      const objects = await get(`${API}/objects?page=1&pageSize=500`, auth);
      if (objects.body.includes(ctx.objectName)) leaks.push('objects');
      const departments = await get(`${API}/departments?page=1&pageSize=500`, auth);
      if (departments.body.includes(ctx.departmentName)) leaks.push('departments');
      expect(leaks).toEqual([]);
    });
  });
});

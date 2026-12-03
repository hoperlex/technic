import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { eq, sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SERVICE_REQUEST_REPEAT_WINDOW_DEFAULT_DAYS } from '@technic/contracts';
import type { ServiceRequestDto, ServiceRequestRepeatDto } from '@technic/contracts';
import { applyMigrations } from '../src/db/migration-journal';
// The schema comes as a value: it reads no configuration and imports freely before the environment
// is prepared. Everything else (the DB client, the app, the predicate itself) arrives by
// `await import` after it.
import { serviceRequests } from '../src/db/schema';
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';
import type { Principal } from '../src/auth/principal';
import type * as RepeatService from '../src/services/service-request-repeat';
import { officeEquipmentModelId } from './office-equipment-model';

/**
 * "OTHER REQUESTS ON THE SAME UNIT WITHIN THE WINDOW" — the rule of ADR 0259, which changes ADR 0170.
 *
 * WHY THE FILE EXISTS. The rule is written once and read four ways: by the mark of a list row, by
 * the line of the card, by the list filter `repeat=true` and by the neighbours link `repeatFor`. Let
 * them part in one condition, and the mark promises one thing while the link shows another — the
 * failure ADR 0170 calls K3. So this file checks not "a function returns a number" but that the
 * number is THE SAME everywhere it is asked, and that it changes exactly when the data change.
 *
 * WHAT IS PINNED:
 *
 *   1. both borders of the two-sided window are included, one millisecond past them is out — in
 *      both directions; and the sub-millisecond part of `created_at` does not part the mark, the
 *      filter and the link, since all three read the filing date as a database column;
 *   2. a pair marks BOTH requests, a cluster marks every request with its own number: filed at
 *      0 / 25 / 50 days it gives 1 / 2 / 1, not one number for the unit;
 *   3. a neighbour of any kind and any status counts, except a cancelled one; an archived one does
 *      not, and returns on restore; `R` itself carries no mark while cancelled or archived;
 *   4. another unit does not count, a request without a unit has no mark at all;
 *   5. the mark is computed, not stored: cancelling a neighbour changes an untouched request;
 *   6. the reader's scope is part of the rule, and the number equals the neighbours list;
 *   7. the default window is thirty days with nothing set, and zero switches the mark off wholly;
 *   8. a page is one query, and every row has its own window;
 *   9. the filter selects exactly the set the mark marks;
 *  10. the live index is the partial one of the migration and the filter lies on it.
 *
 * STATUSES AND DATES ARE SET BY DIRECT SQL, deliberately — the technique and the reason of
 * `equipment-history-blocks.db.test.ts`. The subject is the READING rule: it looks at `status`,
 * `created_at`, `deleted_at` and `office_equipment_id` and at nothing else. Driving every
 * neighbour through the real cycle would test the cycle routes, the subject of other files, and a
 * filing date in the past cannot be given by hand at all: the borders are counted in fractions of a
 * second from the `created_at` of a request, and the server accepts no such dates from anywhere.
 * Dates are therefore set RELATIVE to another request, `anchor ± interval`, which does not depend on
 * the machine clock or the length of the run.
 *
 * The counterparty is set TOGETHER with the status: a request in work or accepted without an
 * executor does not pass the deferred trigger `service_requests_executor_present`.
 *
 * ITS OWN DATABASE, NOT THE SHARED ONE: half of the cases read the WHOLE set of requests of a
 * unit and compare the count with a selection, and the shared base is visited by parallel runs.
 * The database is created, migrated from scratch and dropped in `afterAll`.
 *
 * Run (the test creates and drops the base itself; `TEST_DATABASE_URL` is needed for the cluster):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/technic_dev \
 *     pnpm check:db service-request-repeat
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like the other `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const OWN_DB_NAME = 'technic_sr_repeat_test';
const OWN_DB = DB_URL?.replace(/\/[^/]+$/, `/${OWN_DB_NAME}`);
const ADMIN_DB = DB_URL?.replace(/\/[^/]+$/, '/postgres');

const RUN = randomUUID().slice(0, 8);
const PASSWORD = 'db-service-repeat-password-123';
const REQUESTS = '/api/v1/service-requests';
const EQUIPMENT = '/api/v1/office-equipment';

/**
 * The window of the run is NOT set by the environment: the server starts with the variable removed,
 * so every case reads the code default. That makes the default itself part of what the file
 * proves, and no case below holds on the number — all count the borders relative to it.
 */
const WINDOW_DAYS = SERVICE_REQUEST_REPEAT_WINDOW_DEFAULT_DAYS;

interface Auth {
  authorization: string;
}

interface TestUser {
  id: string;
  email: string;
  auth: Auth;
}

interface Ctx {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  closeDb: () => Promise<void>;
  repeat: typeof RepeatService;
  /**
   * A reader with no narrowing of scope: the administrator sees the requests of every site. The
   * fixtures are made by him too — a role's scope must not interfere with a rule that has nothing
   * to do with creation.
   */
  admin: TestUser;
  adminPrincipal: Principal;
  /**
   * A reader of ONE site: "Оргтехника: ведение" on object B and nothing else. The second object
   * exists for him: the scope of the rule is proved only by two readers getting DIFFERENT numbers.
   */
  siteReader: TestUser;
  siteReaderPrincipal: Principal;
  /** The site the unit moved away from: requests filed there are invisible to the reader of B. */
  objectA: string;
  /** The site of `siteReader`. */
  objectB: string;
  typeId: string;
  serviceCounterpartyId: string;
}

let ctx: Ctx;

/** The config is read on import, so the environment is set before the first `import('../src/...')`. */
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
  // Removed, not set: a host that exports the variable must not turn the default into a local value.
  delete process.env.SERVICE_REQUEST_NEIGHBOUR_WINDOW_DAYS;
  // The retired name is set to the old pin on purpose: a `prod.env` copied from the old
  // `.env.example` carries `=0`, and the default test below proves the server does not read it.
  process.env.SERVICE_REQUEST_REPEAT_WINDOW_DAYS = '0';
}

/** A separate address per call: the shared limiter counts requests per address (`app.ts`). */
let requestNo = 0;
function nextAddress(): string {
  requestNo += 1;
  return `10.${(requestNo >> 16) & 0xff}.${(requestNo >> 8) & 0xff}.${requestNo & 0xff}`;
}

/** A ten-digit INN with a real check digit: the portal verifies it on creation. */
function innOf(base9: string): string {
  const weights = [2, 4, 10, 3, 5, 9, 4, 6, 8];
  const sum = weights.reduce((acc, w, i) => acc + w * Number(base9[i]), 0);
  return `${base9}${(sum % 11) % 10}`;
}

function inject(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  auth: Auth,
  payload?: unknown,
) {
  return ctx.app.inject({
    method,
    url,
    headers: auth,
    remoteAddress: nextAddress(),
    ...(payload === undefined ? {} : { payload }),
  });
}

async function card(id: string, auth: Auth = ctx.admin.auth): Promise<ServiceRequestDto> {
  const res = await inject('GET', `${REQUESTS}/${id}`, auth);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ServiceRequestDto;
}

/** The mark from the card. `undefined` is "no mark at all" and differs from `count: 0`. */
async function repeatOf(
  id: string,
  auth: Auth = ctx.admin.auth,
): Promise<ServiceRequestRepeatDto | undefined> {
  return (await card(id, auth)).repeat;
}

interface ListPage {
  items: ServiceRequestDto[];
  total: number;
}

async function list(query: string, auth: Auth = ctx.admin.auth): Promise<ListPage> {
  const res = await inject('GET', `${REQUESTS}?${query}`, auth);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ListPage;
}

// ── Fixtures ──

let unitNo = 0;
/** A unit of its own per case: the count reads every request of the unit, so cases must not share one. */
async function makeEquipment(tag: string, objectId?: string): Promise<string> {
  unitNo += 1;
  const res = await inject('POST', EQUIPMENT, ctx.admin.auth, {
    equipmentTypeId: ctx.typeId,
    modelId: await officeEquipmentModelId(ctx.db, ctx.typeId, `Kyocera ECOSYS ${tag} ${RUN}`),
    inventoryNumber: `RP-${RUN}-${unitNo}`,
    objectId: objectId ?? ctx.objectB,
    location: 'кабинет 214',
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { id: string }).id;
}

async function createRequest(
  officeEquipmentId: string,
  description: string,
  kind: 'repair' | 'consumable' = 'repair',
): Promise<string> {
  const res = await inject('POST', REQUESTS, ctx.admin.auth, {
    officeEquipmentId,
    kind,
    description,
    responsibleName: 'Иванов Иван Иванович',
    responsiblePhone: '+79990000000',
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { request: ServiceRequestDto }).request.id;
}

type FixtureStatus = 'new' | 'in_work' | 'done' | 'accepted' | 'cancelled';

/** A request's status by direct SQL (see the header). The counterparty goes with the status: trigger. */
async function settle(id: string, status: FixtureStatus): Promise<void> {
  await ctx.db.execute(sql`
    UPDATE service_requests
       SET status = ${sql.raw(`'${status}'::service_request_status`)},
           service_counterparty_id = ${ctx.serviceCounterpartyId}
     WHERE id = ${id}`);
}

/**
 * The filing date of `id` set RELATIVE to the filing date of `anchorId`: `anchor + offset`.
 *
 * Relative, because the borders of the rule are counted from the `created_at` of a request and a
 * test over absolute dates would test the machine clock and the length of the run as well: between
 * the creation of two requests and the `UPDATE` time passes, and "thirty days before now" is no
 * longer "thirty days before the anchor". A microsecond is exactly the difference that breaks it.
 */
async function filedAt(id: string, anchorId: string, offset: string): Promise<void> {
  await ctx.db.execute(sql`
    UPDATE service_requests
       SET created_at =
             (SELECT a.created_at FROM service_requests a WHERE a.id = ${anchorId})
             ${sql.raw(offset)}
     WHERE id = ${id}`);
}

/** A request filed in the past: `created_at` is not settable from anywhere by hand. */
async function filedAgo(id: string, offset: string): Promise<void> {
  await ctx.db.execute(sql`
    UPDATE service_requests SET created_at = now() ${sql.raw(offset)} WHERE id = ${id}`);
}

async function archive(id: string, archived: boolean): Promise<void> {
  await ctx.db.execute(sql`
    UPDATE service_requests
       SET deleted_at = ${archived ? sql`now()` : sql`NULL`}
     WHERE id = ${id}`);
}

interface Pair {
  equipmentId: string;
  /** The first request of the pair. */
  a: string;
  /** The second one, filed after the first within milliseconds. */
  b: string;
}

/** Two requests on one unit, filed together — neighbours by construction, the entry of most cases. */
async function pair(tag: string, objectId?: string): Promise<Pair> {
  const equipmentId = await makeEquipment(tag, objectId);
  const a = await createRequest(equipmentId, `Не печатает — первая заявка, случай ${tag}`);
  const b = await createRequest(equipmentId, `Опять не печатает — вторая заявка, случай ${tag}`);
  return { equipmentId, a, b };
}

/**
 * Three requests of one unit filed 0, 25 and 50 days after the first one. With a thirty-day window
 * the first and the last are NOT neighbours, so the middle one has two and the ends one each — the
 * very shape a count grouped by unit cannot give.
 */
async function chain(tag: string) {
  const equipmentId = await makeEquipment(tag);
  const first = await createRequest(equipmentId, `Заявка в начале цепочки, случай ${tag}`);
  const middle = await createRequest(equipmentId, `Заявка в середине цепочки, случай ${tag}`);
  const last = await createRequest(equipmentId, `Заявка в конце цепочки, случай ${tag}`);
  await filedAgo(first, `- interval '100 days'`);
  await filedAt(middle, first, `+ interval '25 days'`);
  await filedAt(last, first, `+ interval '50 days'`);
  return { equipmentId, first, middle, last };
}

/** A request in the scope of the rule — what the builder takes from the list and from the card. */
async function subjectOf(id: string): Promise<RepeatService.ServiceRequestRepeatSubject> {
  const [row] = await ctx.db
    .select({
      id: serviceRequests.id,
      officeEquipmentId: serviceRequests.officeEquipmentId,
      status: serviceRequests.status,
      deletedAt: serviceRequests.deletedAt,
    })
    .from(serviceRequests)
    .where(eq(serviceRequests.id, id));
  if (!row) throw new Error(`No request ${id} in the base`);
  return row;
}

/**
 * The neighbours as the reader sees them — what the link of the mark shows. The length has to
 * equal the `count` of the mark, and that comparison is the point of every case that uses it.
 */
async function neighbourIds(
  p: Principal,
  subject: RepeatService.ServiceRequestRepeatSubject,
): Promise<string[]> {
  const rows = await ctx.db
    .select({ id: serviceRequests.id })
    .from(serviceRequests)
    .where(ctx.repeat.serviceRequestRepeatNeighboursWhere(p, subject));
  return rows.map((row) => row.id).sort();
}

async function isoCreatedAt(id: string): Promise<string> {
  const res = await ctx.db.execute<{ at: Date | string }>(
    sql`SELECT created_at AS at FROM service_requests WHERE id = ${id}`,
  );
  return new Date(res.rows[0]!.at).toISOString();
}

describe.skipIf(!DB_URL)('other requests on the same unit within the window (ADR 0259)', () => {
  beforeAll(async () => {
    /*
     * ITS OWN BASE FROM SCRATCH. The first migrations need extensions that a fresh base does not
     * have (`pgcrypto` for `gen_random_uuid`, `citext` for the account address, `pg_trgm` for
     * search).
     */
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
    const { loadPrincipal } = await import('../src/auth/principal');
    const repeat = await import('../src/services/service-request-repeat');
    const passwordHash = await hashPassword(PASSWORD);

    const object = async (code: string, name: string): Promise<string> => {
      const res = await db.execute<{ id: string }>(sql`
        INSERT INTO construction_objects (code, name, address)
        VALUES (${code}, ${name}, 'г Москва, ул Тестовая, д 1')
        RETURNING id`);
      return res.rows[0]!.id;
    };
    const objectA = await object(`RP-A-${RUN}`, `Площадка соседей А ${RUN}`);
    const objectB = await object(`RP-B-${RUN}`, `Площадка соседей Б ${RUN}`);

    const counterpartyRow = await db.execute<{ id: string }>(sql`
      INSERT INTO counterparties (type, name, inn)
      VALUES ('service'::counterparty_type, ${`Сервис-Соседи ${RUN}`},
              ${innOf(`77${String(Date.now()).slice(-6)}0`)})
      RETURNING id`);
    const serviceCounterpartyId = counterpartyRow.rows[0]!.id;

    /*
     * Accounts by direct SQL: the shape of an account is the subject of its own test, and here it
     * is a decoration without which two readers of different scope cannot be laid out.
     */
    async function makeUser(tag: string, role: string): Promise<{ id: string; email: string }> {
      const email = `db-rp-${tag}-${RUN}@example.invalid`;
      const res = await db.execute<{ id: string }>(sql`
        INSERT INTO users (email, last_name, first_name, middle_name, password_hash, role,
                           is_active, email_verified_at)
        VALUES (${email}, 'Тестовый', 'Пользователь', ${tag}, ${passwordHash},
                ${sql.raw(`'${role}'::role`)}, true, now())
        RETURNING id`);
      return { id: res.rows[0]!.id, email };
    }

    const adminUser = await makeUser('admin', 'admin');
    const siteUser = await makeUser('site', 'shtab');
    await db.execute(sql`
      INSERT INTO user_construction_objects (user_id, construction_object_id)
      VALUES (${siteUser.id}, ${objectB})`);

    /*
     * "Оргтехника: ведение" through the service, not by a direct insert: since the move to
     * assignable authorities (ADR 0106) a grant writes two tables in one transaction. The set is
     * needed for `serviceRequests.read`: the base site role reads no service requests at all, and
     * the set gives no module-wide scope (`GRANT_MODULE_WIDE_SCOPE`), so the reader stays exactly
     * at his object, which the scope case requires.
     */
    const { replaceUserAddons } = await import('../src/services/user-scopes');
    await db.transaction(async (tx) => {
      await replaceUserAddons(tx, siteUser.id, ['office_equipment_operator'], adminUser.id);
    });

    const typeRow = await db.execute<{ id: string }>(
      sql`SELECT id FROM office_equipment_types WHERE code = 'mfp'`,
    );
    const typeId = typeRow.rows[0]?.id;
    if (!typeId) throw new Error('No office equipment types in the base: the seed is not applied');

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
    const withAuth = async (u: { id: string; email: string }): Promise<TestUser> => ({
      ...u,
      auth: await login(u.email),
    });
    const principalOf = async (id: string): Promise<Principal> => {
      const p = await loadPrincipal(id);
      if (!p) throw new Error(`The principal of account ${id} was not built`);
      return p;
    };

    ctx = {
      app,
      db,
      closeDb,
      repeat,
      admin: await withAuth(adminUser),
      adminPrincipal: await principalOf(adminUser.id),
      siteReader: await withAuth(siteUser),
      siteReaderPrincipal: await principalOf(siteUser.id),
      objectA,
      objectB,
      typeId,
      serviceCounterpartyId,
    };
  }, 300_000);

  afterAll(async () => {
    // The base is our own — drop it whole: there are no foreign rows in it by construction, and a
    // leftover would stop the next run from creating it anew.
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

  // ── 1. The window ──

  describe('the window', () => {
    it('both borders are included in both directions, one millisecond further is out', async () => {
      /*
       * The reason the rule is an interval by timestamp rather than a comparison of calendar dates:
       * a date comparison would shift both borders by the server time zone and stretch the window
       * by an incomplete day on one side, silently and exactly on requests filed late in the
       * evening. Four positions of one and the same neighbour, not four pairs: the difference
       * between "in" and "out" is one step, and any second difference between cases would explain
       * the result instead of it.
       *
       * The step is a millisecond, not the microsecond of the sentinel below: it is the choice of a
       * step, not the limit of precision.
       */
      const { a, b } = await pair('window');
      const countOf = async (id: string): Promise<number> => {
        const dto = await repeatOf(id);
        expect(dto?.windowDays).toBe(WINDOW_DAYS);
        return dto!.count;
      };
      const at = async (offset: string): Promise<[number, number]> => {
        await filedAt(b, a, offset);
        return [await countOf(a), await countOf(b)];
      };

      // The lower border — exactly `W` days BEFORE: in, and for both requests of the pair.
      expect(await at(`- interval '${WINDOW_DAYS} days'`)).toEqual([1, 1]);
      // One step past it and there is no neighbour: "a different breakdown half a year later".
      expect(await at(`- interval '${WINDOW_DAYS} days' - interval '1 millisecond'`)).toEqual([
        0, 0,
      ]);
      // The upper border — exactly `W` days AFTER: in. This is what the first version never had.
      expect(await at(`+ interval '${WINDOW_DAYS} days'`)).toEqual([1, 1]);
      expect(await at(`+ interval '${WINDOW_DAYS} days' + interval '1 millisecond'`)).toEqual([
        0, 0,
      ]);
    });

    it('the sub-millisecond part of `created_at` does not part the mark, the filter and the link', async () => {
      /*
       * A SENTINEL OVER THE ROAD OF DATA, NOT OVER THE RULE. `timestamptz` keeps microseconds, a JS
       * `Date` ends at a millisecond. While the batch count received `created_at` as a string from
       * JS, both borders of the window slid down by that tail, whereas the list filter read the
       * same date as a column, at full precision.
       *
       * The neighbour sits exactly on the UPPER border: `R.created_at + W`. Had the date travelled
       * through JS and lost its 400 microseconds, the upper border would be lower by them and the
       * neighbour would fall out of the mark while staying in the filtered list (and in the link
       * when that one lost the date alike). The price of an error is microscopic, but its class is
       * exactly what the rule is gathered into one builder against: the number of the mark and the
       * content of the list must not differ at all.
       *
       * So what is checked is not "the right number" but THE AGREEMENT of all three consumers,
       * and the content of the link, not only its length: equal sizes happen with different sets.
       */
      const { equipmentId, a, b } = await pair('microsecond');
      await ctx.db.execute(sql`
        UPDATE service_requests
           SET created_at = date_trunc('milliseconds', created_at) + interval '400 microseconds'
         WHERE id = ${a}`);
      await filedAt(b, a, `+ interval '${WINDOW_DAYS} days'`);

      const marked = await repeatOf(a);
      expect(marked?.count).toBe(1);
      const filtered = await list(`equipmentId=${equipmentId}&repeat=true`);
      expect(filtered.items.map((row) => row.id).sort()).toEqual([a, b].sort());
      const neighbours = await neighbourIds(ctx.adminPrincipal, await subjectOf(a));
      expect(neighbours).toEqual([b]);
      expect(neighbours.length).toBe(marked?.count);
    });

    it('a month later the mark is the same: the window is tied to the request, not to today', async () => {
      /*
       * A direct check against the most tempting simplification — comparing `created_at` with
       * `now()`. With it the mark would "expire" at night: a request legally marked on the day of
       * filing would lose the mark by itself, and the history would stop explaining why the tag was
       * there yesterday. The pair here lies wholly in the past, and the mark has to stand just the
       * same.
       */
      const { a, b } = await pair('frozen');
      await filedAgo(a, `- interval '200 days'`);
      await filedAt(b, a, `+ interval '5 days'`);

      const dto = await repeatOf(a);
      expect(dto?.count).toBe(1);
      // The line of the card reads the filing date of the newest neighbour, and it is in the past.
      expect(dto?.lastAt).toBe(await isoCreatedAt(b));
      expect(Date.now() - new Date(dto!.lastAt!).getTime()).toBeGreaterThan(150 * 24 * 3600 * 1000);
    });
  });

  // ── 2. Pairs and clusters ──

  describe('pairs and clusters', () => {
    it('both requests of a pair are marked, each with the other as its only neighbour', async () => {
      const { a, b } = await pair('pair');

      expect((await repeatOf(a))?.count).toBe(1);
      expect((await repeatOf(b))?.count).toBe(1);
      // The link goes both ways: from the earlier request to the later one and back.
      expect(await neighbourIds(ctx.adminPrincipal, await subjectOf(a))).toEqual([b]);
      expect(await neighbourIds(ctx.adminPrincipal, await subjectOf(b))).toEqual([a]);
    });

    it('a cluster filed at 0, 25 and 50 days marks 1, 2 and 1 — a number per request, not per unit', async () => {
      /*
       * THE CASE AGAINST A GROUP BY UNIT. The window is counted from the filing date of the
       * CURRENT request. Grouped by unit, the server would count one number per unit and hand it
       * to all three; here the ends see only the middle one (25 days), while the middle sees both.
       * The three rows come in ONE page, since the grouping error does not reproduce otherwise.
       */
      const { equipmentId, first, middle, last } = await chain('cluster');

      const page = await list(`equipmentId=${equipmentId}&pageSize=50`);
      const counts = new Map(page.items.map((row) => [row.id, row.repeat?.count]));
      expect(counts.get(first)).toBe(1);
      expect(counts.get(middle)).toBe(2);
      expect(counts.get(last)).toBe(1);

      // The link of every row shows exactly the requests that its mark counted, set for set.
      for (const [id, expected] of [
        [first, [middle]],
        [middle, [first, last]],
        [last, [middle]],
      ] as const) {
        const ids = await neighbourIds(ctx.adminPrincipal, await subjectOf(id));
        expect(ids, id).toEqual([...expected].sort());
        expect(ids.length).toBe(counts.get(id));
        // The request itself is not in its own list — nothing to subtract from the counter.
        expect(ids).not.toContain(id);
      }
    });

    it('the whole page is one query, and the tag line shows the newest neighbour', async () => {
      /*
       * The price of a page (K5): one query regardless of the number of rows. It is counted on the
       * builder, not on the route — the counter would catch attachments, executors, chat and the
       * other blocks of the card as well, and "one" would need arithmetic to explain.
       */
      const { first, middle, last } = await chain('page');
      const subjects = await Promise.all([first, middle, last].map(subjectOf));
      const spy = vi.spyOn(ctx.db, 'execute');
      try {
        const map = await ctx.repeat.serviceRequestRepeatByRequest(ctx.adminPrincipal, subjects);
        expect(map.size).toBe(3);
        expect(spy).toHaveBeenCalledTimes(1);
        // `lastAt` is the filing date of the newest neighbour: of the last one for the middle
        // request, of the middle one for both ends.
        expect(map.get(middle)?.lastAt).toBe(await isoCreatedAt(last));
        expect(map.get(first)?.lastAt).toBe(await isoCreatedAt(middle));
        expect(map.get(last)?.lastAt).toBe(await isoCreatedAt(middle));
      } finally {
        spy.mockRestore();
      }
    });
  });

  // ── 3. Which neighbour counts ──

  describe('which neighbour counts', () => {
    it('any status counts except cancelled', async () => {
      const { a, b } = await pair('status');
      expect((await repeatOf(a))?.count).toBe(1);

      // A neighbour that is still being worked counts: the first version waited for the closing
      // and never marked "two requests are open on this unit right now".
      for (const live of ['new', 'in_work', 'done', 'accepted'] as const) {
        await settle(b, live);
        expect((await repeatOf(a))?.count, `neighbour in status ${live}`).toBe(1);
      }

      // "Filed, cancelled as a duplicate" — the act of cleaning up takes the mark away from the
      // request it was filed next to.
      await settle(b, 'cancelled');
      expect((await repeatOf(a))?.count).toBe(0);
    });

    it('a request of any kind counts, and a consumable request is marked itself', async () => {
      /*
       * The kind is no condition any more (ADR 0259): a toner request next to an open repair of
       * the same unit is a pair, and the owner decided to light it up. Both halves are checked
       * apart, because they break apart: forget the kind of `R` and the consumable request stays
       * unmarked; forget it on `P` and the toner is not counted as a neighbour of the repair.
       */
      const equipmentId = await makeEquipment('kind');
      const repair = await createRequest(equipmentId, 'Замяло бумагу, не печатает');
      const consumable = await createRequest(equipmentId, 'Закончился тонер', 'consumable');

      expect((await repeatOf(repair))?.count).toBe(1);
      expect((await repeatOf(consumable))?.count).toBe(1);
    });

    it('an archived neighbour does not count and returns on restore', async () => {
      /*
       * The second argument against a stored flag (ADR 0170, decision 2): archiving and restoring a
       * NEIGHBOUR changes the result of a request nobody touched. The archive is set by SQL, not by
       * the route, for a simple reason: the rule reads the very column `deleted_at` and has to
       * read it whatever the origin.
       */
      const { a, b } = await pair('archive');
      expect((await repeatOf(a))?.count).toBe(1);

      await archive(b, true);
      expect((await repeatOf(a))?.count).toBe(0);

      await archive(b, false);
      expect((await repeatOf(a))?.count).toBe(1);
    });

    it('a cancelled or archived request carries no mark itself', async () => {
      const { equipmentId, a, b } = await pair('own-state');

      // Cancelled: no field at all (the mark does not apply), not `count: 0`. And it is not a
      // neighbour of the other one — the other loses its mark, no stale count is left behind.
      await settle(a, 'cancelled');
      expect(Object.hasOwn(await card(a), 'repeat')).toBe(false);
      expect(await repeatOf(b)).toEqual({ count: 0, windowDays: WINDOW_DAYS, lastAt: null });
      // The link of a request the mark does not apply to is empty rather than an error.
      expect(await neighbourIds(ctx.adminPrincipal, await subjectOf(a))).toEqual([]);
      await settle(a, 'new');
      expect((await repeatOf(a))?.count).toBe(1);

      // Archived: the builder never marks it, and the filter does not select it, although its
      // neighbour is alive. The row is read through the archive filter of the list, the only door
      // to an archived request.
      await archive(a, true);
      const archived = await list(`equipmentId=${equipmentId}&archive=only`);
      expect(archived.items.map((row) => row.id)).toEqual([a]);
      expect(Object.hasOwn(archived.items[0]!, 'repeat')).toBe(false);
      const map = await ctx.repeat.serviceRequestRepeatByRequest(ctx.adminPrincipal, [
        await subjectOf(a),
      ]);
      expect(map.size).toBe(0);
      const filtered = await list(`equipmentId=${equipmentId}&repeat=true&archive=include`);
      expect(filtered.items.map((row) => row.id)).not.toContain(a);
    });
  });

  // ── 4. Which request has a mark at all ──

  describe('the subject of a request', () => {
    it('another unit does not count, and a request without a unit has no mark at all', async () => {
      const neighbour = await makeEquipment('other-unit');
      await createRequest(neighbour, 'Чинили соседний аппарат');

      const own = await makeEquipment('own-unit');
      const id = await createRequest(own, 'Не печатает');
      // Condition 1 of the rule is "the same unit": no "the same model" or "the same type"
      // substitutes for it.
      expect(await repeatOf(id)).toEqual({ count: 0, windowDays: WINDOW_DAYS, lastAt: null });

      /*
       * A request from a site without a unit (a socket, a network, "bring a new one") has no mark
       * AT ALL rather than zero matches: there is nothing to compare with. The portal sees the
       * difference — with the field missing there is no tag and no room is drawn for it.
       */
      const res = await inject('POST', REQUESTS, ctx.admin.auth, {
        objectId: ctx.objectB,
        description: 'Поставьте розетку у стола',
        responsibleName: 'Иванов Иван Иванович',
        responsiblePhone: '+79990000000',
      });
      expect(res.statusCode, res.body).toBe(201);
      const empty = (res.json() as { request: ServiceRequestDto }).request;
      expect(empty.equipment).toBeNull();
      expect(Object.hasOwn(await card(empty.id), 'repeat')).toBe(false);
    });
  });

  // ── 5. The mark is computed, not stored ──

  describe('the mark is not stored', () => {
    it('cancelling a neighbour switches the mark of an untouched request off and back', async () => {
      /*
       * The first argument of ADR 0170 against materialising: the state of a NEIGHBOUR is
       * reversible, and a change in somebody else's request changes ours. Were the flag a column, it
       * would have to be cascaded on every transition of a neighbour, and a missed cascade would read
       * as "was a neighbour, then not".
       *
       * What counts as proof here: `version` and `updated_at` of request `a` are the SAME before
       * and after. Nobody wrote into it, and the number changed.
       */
      const { a, b } = await pair('rollback');
      const before = await card(a);
      expect(before.repeat?.count).toBe(1);

      await settle(b, 'cancelled');
      const after = await card(a);
      expect(after.repeat?.count).toBe(0);
      expect(after.version).toBe(before.version);
      expect(after.updatedAt).toBe(before.updatedAt);

      await settle(b, 'new');
      expect((await repeatOf(a))?.count).toBe(1);
    });
  });

  // ── 6. The reader's scope ──

  describe("the reader's scope", () => {
    it('every reader has his own number, equal to his neighbours list', async () => {
      /*
       * THE MAIN CASE OF THE SCOPE. The count is a property of the PAIR "reader ↔ request", not of
       * the request: counted over all rows, it would be an oracle by itself (finding N4) — a
       * requester would learn that "his" unit has requests of a neighbouring department without
       * seeing any of them.
       *
       * The divergence is built by moving the unit — the only way in which requests of ONE unit get
       * different sites: a request takes the site snapshot when filed and never changes it (a move
       * edits the fleet card, not the history). So `prevA` stays a request of site A for good, while
       * `prevB` and `id` are requests of site B.
       *
       * And the second statement of the case, for which the mark is made a link at all: the number
       * has to match what a person SEES behind it. For both readers.
       */
      const equipmentId = await makeEquipment('scope', ctx.objectA);
      const prevA = await createRequest(equipmentId, 'Чинили, пока стоял на площадке А');

      const moved = await inject('POST', `${EQUIPMENT}/${equipmentId}/move`, ctx.admin.auth, {
        objectId: ctx.objectB,
        movedOn: new Date().toISOString().slice(0, 10),
        reason: 'Переезд отдела на другую площадку',
      });
      expect(moved.statusCode, moved.body).toBe(201);

      const prevB = await createRequest(equipmentId, 'Чинили уже на площадке Б');
      const id = await createRequest(equipmentId, 'Опять не печатает');
      // The one the narrow reader does NOT see is filed LATER: otherwise the date of the newest
      // neighbour would coincide for both readers by chance, and the tag line would be checked by a
      // coincidence rather than by the rule.
      await filedAt(prevB, id, `- interval '5 days'`);
      await filedAt(prevA, id, `- interval '2 days'`);

      const wide = await repeatOf(id);
      const narrow = await repeatOf(id, ctx.siteReader.auth);
      expect(wide?.count).toBe(2);
      expect(narrow?.count).toBe(1);

      const subject = await subjectOf(id);
      const wideNeighbours = await neighbourIds(ctx.adminPrincipal, subject);
      const narrowNeighbours = await neighbourIds(ctx.siteReaderPrincipal, subject);
      expect(wideNeighbours).toEqual([prevA, prevB].sort());
      // Exactly the request that this reader sees in his list anyway, and not one above it.
      expect(narrowNeighbours).toEqual([prevB]);
      // The very promise of the mark (K3): as many as said, as many as the person will see.
      expect(wideNeighbours.length).toBe(wide?.count);
      expect(narrowNeighbours.length).toBe(narrow?.count);

      // The tag line is counted in the reader's scope too: a maximum over all neighbours would let
      // the narrow reader read the date of a request he cannot see.
      expect(wide?.lastAt).toBe(await isoCreatedAt(prevA));
      expect(narrow?.lastAt).toBe(await isoCreatedAt(prevB));
    });
  });

  // ── 7. The default and the switch ──

  describe('the window setting', () => {
    it('the default is thirty days with nothing set, and the mark is on', async () => {
      // The server of this file was started with the new variable removed and the RETIRED one
      // pinned to 0 (`prepareEnv`): the mark is still on, so the old name is not read.
      expect(process.env.SERVICE_REQUEST_REPEAT_WINDOW_DAYS).toBe('0');
      const { config } = await import('../src/config');
      expect(config.serviceRequests.repeatWindowDays).toBe(30);
      expect(SERVICE_REQUEST_REPEAT_WINDOW_DEFAULT_DAYS).toBe(30);

      const { a } = await pair('default');
      expect(await repeatOf(a)).toMatchObject({ count: 1, windowDays: 30 });
    });

    it('zero: no field, an empty and error-free filter, no query to the database', async () => {
      /*
       * Zero is not "a window of zero length" but the switch of the whole mark, the emergency off.
       * All three of its promises are checked at once, since apart each of them looks kept: the
       * field may be hidden while the count goes on; the filter may be "switched off" by a 422 —
       * and the list breaks for a person who pressed nothing today but remembers the filter from
       * the last session (ADR 0139).
       *
       * The window is replaced in the setting itself, not in the environment: the config is read on
       * import and a second app cannot be made in the same process. The value is restored in
       * `finally` — the cases that follow count with the mark on.
       */
      const { equipmentId, a } = await pair('disabled');
      expect((await repeatOf(a))?.count).toBe(1);

      const { config } = await import('../src/config');
      const saved = config.serviceRequests.repeatWindowDays;
      (config.serviceRequests as { repeatWindowDays: number }).repeatWindowDays = 0;
      try {
        expect(Object.hasOwn(await card(a), 'repeat')).toBe(false);

        const filtered = await list(`equipmentId=${equipmentId}&repeat=true`);
        expect(filtered.items).toEqual([]);
        expect(filtered.total).toBe(0);

        // "Not touching the database at all" is a statement about the COST of the switched-off
        // mark, and only a counter of calls can check it: an empty map comes back when the query
        // did go out and found nothing.
        const spy = vi.spyOn(ctx.db, 'execute');
        try {
          const map = await ctx.repeat.serviceRequestRepeatByRequest(ctx.adminPrincipal, [
            await subjectOf(a),
          ]);
          expect(map.size).toBe(0);
          expect(spy).not.toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
      } finally {
        (config.serviceRequests as { repeatWindowDays: number }).repeatWindowDays = saved;
      }
    });
  });

  // ── 8. The list filter ──

  describe('the list filter "has other requests within the window"', () => {
    it('selects exactly the set the mark marks', async () => {
      /*
       * One rule — four consumers (ADR 0170, decision 4), and they must not part by a row: a mark
       * that promised a neighbour and a filter that did not show the request are not "a small
       * divergence" but two different answers of the server to one question. The sets are
       * compared whole, not by counter: equal sizes happen with different sets.
       */
      const { equipmentId, first, middle } = await chain('filter');
      // A fourth request, a hundred days away from everything: no neighbour, no mark.
      const alone = await createRequest(equipmentId, 'Давняя заявка, соседей нет');
      await filedAt(alone, first, `- interval '100 days'`);

      const all = await list(`equipmentId=${equipmentId}&pageSize=50`);
      const marked = all.items
        .filter((row) => (row.repeat?.count ?? 0) > 0)
        .map((row) => row.id)
        .sort();
      const filtered = await list(`equipmentId=${equipmentId}&repeat=true&pageSize=50`);
      expect(filtered.items.map((row) => row.id).sort()).toEqual(marked);
      expect(marked.length).toBe(3);
      expect(marked).not.toContain(alone);
      expect(marked).toContain(middle);
      // The page counter calls the same `listWhere`: let it diverge from the selection, and the
      // list would show "shown 3 of 4".
      expect(filtered.total).toBe(3);
    });

    it('a cancelled request is not selected even when it has a live neighbour', async () => {
      /*
       * The outer half of the filter: `EXISTS` alone would return a cancelled `R` whose neighbour is
       * alive, while the mark (`serviceRequestRepeatApplies`) says such a request has no mark at
       * all. Both halves are part of the rule — drop `status <> 'cancelled'` from the outer
       * condition of `serviceRequestRepeatWhere` and this case fails.
       */
      const { equipmentId, a, b } = await pair('filter-cancelled');
      await settle(a, 'cancelled');

      const filtered = await list(`equipmentId=${equipmentId}&repeat=true&pageSize=50`);
      // `b` is alive, but its only neighbour is the cancelled `a`, which does not count: nobody.
      expect(filtered.items.map((row) => row.id)).toEqual([]);
      expect(filtered.total).toBe(0);

      // With a second live neighbour the live ones are selected and the cancelled one still is not.
      const c = await createRequest(equipmentId, 'Третья заявка по тому же аппарату');
      const again = await list(`equipmentId=${equipmentId}&repeat=true&pageSize=50`);
      expect(again.items.map((row) => row.id).sort()).toEqual([b, c].sort());
      expect(again.items.map((row) => row.id)).not.toContain(a);
    });
  });

  // ── 8b. The neighbours link as a route ──

  describe('the neighbours link, `GET /service-requests?repeatFor=`', () => {
    it('lists the neighbours in both directions', async () => {
      /*
       * Through the route, not the builder: the builder case above proves the condition, this one the
       * wiring — the schema accepts the mode alone, the route reads the subject and the list shows
       * the very rows of the mark. An earlier request lists the later one and the other way round.
       */
      const { a, b } = await pair('link-both');

      const fromA = await list(`repeatFor=${a}`);
      expect(fromA.items.map((row) => row.id)).toEqual([b]);
      expect(fromA.total).toBe(1);
      const fromB = await list(`repeatFor=${b}`);
      expect(fromB.items.map((row) => row.id)).toEqual([a]);
      expect(fromB.total).toBe(1);

      // A chain end sees only the middle, the middle sees both: the link equals the count.
      const { first, middle, last } = await chain('link-chain');
      expect((await list(`repeatFor=${first}`)).items.map((row) => row.id)).toEqual([middle]);
      expect((await list(`repeatFor=${middle}`)).items.map((row) => row.id).sort()).toEqual(
        [first, last].sort(),
      );
    });

    it('an archived subject is 404, a cancelled one is an empty list', async () => {
      /*
       * The subject lookup of the route filters `deleted_at IS NULL` under the common visibility
       * predicate, so an archived `<id>` answers the same `404` as an unknown one — the link must
       * not become an oracle. A cancelled `<id>` is a live, visible request to which the mark does
       * not apply: an empty list, not an error.
       */
      const { a, b } = await pair('link-states');

      await settle(a, 'cancelled');
      const cancelled = await list(`repeatFor=${a}`);
      expect(cancelled.items).toEqual([]);
      expect(cancelled.total).toBe(0);
      await settle(a, 'new');

      await archive(a, true);
      const archived = await inject('GET', `${REQUESTS}?repeatFor=${a}`, ctx.admin.auth);
      expect(archived.statusCode).toBe(404);
      // The neighbour keeps answering for itself: archived `a` is not its neighbour any more.
      expect((await list(`repeatFor=${b}`)).items).toEqual([]);
      await archive(a, false);
    });
  });

  // ── 9. The index ──

  describe('the index', () => {
    it('is the partial one of the migration: the unit, the filing date, no archived or cancelled', async () => {
      const res = await ctx.db.execute<{ indexdef: string }>(sql`
        SELECT indexdef FROM pg_indexes
         WHERE tablename = 'service_requests' AND indexname = 'service_requests_repeat_idx'`);
      expect(res.rows).toHaveLength(1);
      const def = res.rows[0]!.indexdef;
      expect(def).toContain('(office_equipment_id, created_at)');
      expect(def).toContain('deleted_at IS NULL');
      expect(def).toMatch(/status <> 'cancelled'/);
      // The migration builds under a temporary name and renames: no leftover of the first step.
      const leftover = await ctx.db.execute<{ indexname: string }>(sql`
        SELECT indexname FROM pg_indexes
         WHERE tablename = 'service_requests' AND indexname = 'service_requests_repeat_idx_new'`);
      expect(leftover.rows).toHaveLength(0);
    });

    it('the list filter and the neighbours link lie on it', async () => {
      /*
       * The filter is the one consumer whose condition lands in the `WHERE` of the selection itself,
       * and the index was rebuilt for it: without it `EXISTS` would take every request of the unit
       * and drop the surplus after reading.
       *
       * WHAT IS CHECKED: that the unit and BOTH borders of the window lie in the `Index Cond` of
       * some scan of the index, rather than remaining a filter after reading. The mere mention of
       * the index in a plan is not enough: it gets there too when the whole table is read through
       * it. The outer scan of the filter may use the same partial index (its condition is covered
       * as well), so every scan of it is looked at, not the first.
       *
       * THE PLANNER SWITCHES ARE NOT A FIT OF THE ANSWER but the only way to put the question on
       * test data. The table holds a few dozen rows, and the planner is right to choose a
       * sequential read and a hash join: on such a table ANY index is dearer. The bans ask another
       * question — "is there an index path to this condition at all, and does it cover it whole",
       * which is a property of the index, not of the volume. `SET LOCAL` inside a transaction: the
       * connection returns to the pool clean.
       */
      const { a } = await pair('explain');
      await ctx.db.execute(sql`ANALYZE service_requests`);

      const planOf = async (where: SQL): Promise<string> =>
        ctx.db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL enable_seqscan = off`);
          await tx.execute(sql`SET LOCAL enable_hashjoin = off`);
          await tx.execute(sql`SET LOCAL enable_mergejoin = off`);
          await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
          await tx.execute(sql`SET LOCAL enable_material = off`);
          const res = await tx.execute<{ 'QUERY PLAN': string }>(
            sql`EXPLAIN SELECT ${serviceRequests.id} FROM ${serviceRequests} WHERE ${where}`,
          );
          return res.rows.map((row) => row['QUERY PLAN']).join('\n');
        });
      const indexConds = (plan: string): string[] => {
        const lines = plan.split('\n');
        return lines.flatMap((line, i) =>
          line.includes('Index Scan using service_requests_repeat_idx')
            ? lines.slice(i + 1, i + 4).filter((next) => next.includes('Index Cond:'))
            : [],
        );
      };
      const coversWholeRule = (cond: string): boolean =>
        cond.includes('office_equipment_id =') &&
        cond.includes('created_at >=') &&
        cond.includes('created_at <=');

      const filterPlan = await planOf(ctx.repeat.serviceRequestRepeatWhere(ctx.adminPrincipal));
      expect(filterPlan).toContain('Index Scan using service_requests_repeat_idx');
      expect(indexConds(filterPlan).some(coversWholeRule), filterPlan).toBe(true);

      const linkPlan = await planOf(
        ctx.repeat.serviceRequestRepeatNeighboursWhere(ctx.adminPrincipal, await subjectOf(a)),
      );
      expect(linkPlan).toContain('Index Scan using service_requests_repeat_idx');
      expect(indexConds(linkPlan).some(coversWholeRule), linkPlan).toBe(true);
    });
  });
});

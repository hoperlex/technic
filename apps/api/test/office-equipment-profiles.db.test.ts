import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GrantImpactDto, ServiceRequestDto } from '@technic/contracts';
import { applyMigrations } from '../src/db/migration-journal';
// Только типы: значения этих модулей берутся через `await import` уже после того, как выставлено
// окружение, — конфиг проверяет его при импорте и без него падает.
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';
import { pinExecutorScopeOff } from './executor-scope-flag';

/**
 * Разделение набора ИТ-службы на координацию и работу исполнителем — на живой схеме
 * (план `docs/office-equipment-access-profiles-plan.md`, Р2 и Р4, этап Э6, тесты Т7–Т9;
 * план `docs/office-equipment-executor-access-audit-plan.md`, находка Н1 и этап Э8;
 * миграция `0262_office_equipment_executor_grant.sql`).
 *
 * ЧТО ЗДЕСЬ ДОКАЗЫВАЕТСЯ — три утверждения, ни одно из которых не проверить без базы.
 *
 *   Т7. Ход исполнителя открывает НАЗНАЧЕНИЕ, а не право: держатель настоящего каталожного набора
 *       `office_equipment_executor`, не назначенный на заявку, получает 403 на `start`, `estimate`
 *       и `complete`. Соседний файл (`service-request-flow.db.test.ts`) проверяет то же на
 *       прогонном наборе, собранном руками; здесь предмет другой — что каталог после разделения
 *       собран так, что этот отказ вообще воспроизводится.
 *   Т8. Снятие набора закрывает ход НЕМЕДЛЕННО и **избирательно**: сняли исполнителя — умерли ходы,
 *       сняли ИТ-набор — умерла сквозная область, и одно не тянет за собой другое. История
 *       назначений при этом цела: строка `service_request_executors` — факт заявки, а не
 *       производное от прав.
 *   Т9 (db-часть). Backfill миграции покрывает МНОЖЕСТВО держателей ИТ-набора, а не их количество,
 *       не трогает ручных строк и не выдаёт набор никому сверх этого множества; караул «ИТ ⊆
 *       исполнитель» действительно срывает накат, когда покрытие не сошлось.
 *
 * ПОЧЕМУ БАЗА. Права держателя считает сервер по строкам `grant_permissions` и `grant_roles`
 * (`grantPermissionsExpr`), область — предикаты по строкам заявки, а backfill — SQL миграции.
 * Собранное на моках доказывало бы моки.
 *
 * ПОЧЕМУ ОТДЕЛЬНЫЙ ФАЙЛ, А НЕ СЛУЧАЙ В `service-request-flow.db`. Тот файл ведёт цикл заявки от
 * лица четырёх сторон и намеренно собирает набор исполнителя ПРОГОННЫМ кодом: состав каталожного
 * набора — не его предмет, и завязка на него сделала бы падение каталога падением цикла. Здесь
 * наоборот: предмет — каталог и выдача, а заявка нужна ровно настолько, чтобы ход было куда делать.
 *
 * Запуск (миграции тест накатывает сам):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/technic_dev \
 *     pnpm check:db office-equipment-profiles
 *
 * Без `TEST_DATABASE_URL` файл пропускается — как и остальные `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;

/** Свой суффикс на прогон: база у db-тестов общая и переживает повторный запуск. */
const RUN = randomUUID().slice(0, 8);
const PASSWORD = 'db-test-password-123';

const EXECUTOR_CODE = 'office_equipment_executor';
const IT_CODE = 'office_equipment_it_approver';
/** Наборы этапа Э7: «Заявитель» заводит миграция D, роли «Ведению» открывает миграция B. */
const REQUESTER_CODE = 'office_equipment_requester';
const OPERATOR_CODE = 'office_equipment_operator';

/**
 * Снимок держателей, backfill и караул — ТЕМ САМЫМ SQL, который поедет в прод.
 *
 * Метки — часть договора с миграцией (см. её комментарий у `>>> BACKFILL`): переименуют их, и
 * `slice` вернул бы мусор либо пустоту, а файл продолжил бы зеленеть, ничего не проверяя. Поэтому
 * их отсутствие — падение с объяснением, а не тихий пропуск.
 *
 * Пересказать те же три шага рядом с тестом нельзя: пересказ зеленел бы ровно до первой правки
 * оригинала, а предмет проверки — именно оригинал. Тот же приём у
 * `auto-parts-stock-grant-cleanup.db.test.ts`, и по той же причине: миграция одноразовая, к моменту
 * прогона она уже накатана, и журнал её второй раз не пустит.
 */
const BACKFILL_SQL = ((): string => {
  const file = readFileSync(
    new URL('../drizzle/0262_office_equipment_executor_grant.sql', import.meta.url),
    'utf8',
  );
  const open = file.indexOf('-- >>> BACKFILL');
  const close = file.indexOf('-- <<< BACKFILL');
  if (open < 0 || close <= open) {
    throw new Error(
      'в миграции 0262 не найден блок между метками «>>> BACKFILL» и «<<< BACKFILL» — ' +
        'тест прогонял бы пустоту вместо снимка, backfill и караула',
    );
  }
  return file.slice(open, close);
})();

/**
 * Десятизначный ИНН по девяти цифрам основы: контрольная считается по весам приказа ФНС, и портал
 * проверяет её на каждом заведении контрагента (`isValidInn`). Выдуманный «77…01» роняет обмен
 * справочниками, который выгружает общую базу целиком, — падением в чужом модуле.
 */
function innOf(base9: string): string {
  const weights = [2, 4, 10, 3, 5, 9, 4, 6, 8];
  const sum = weights.reduce((acc, w, i) => acc + w * Number(base9[i]), 0);
  return `${base9}${(sum % 11) % 10}`;
}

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
  /** Отдельное соединение под сцену backfill: она живёт в транзакции, которую тест откатывает. */
  raw: pg.Client;
  /** Администратор: выдаёт и отзывает наборы настоящими ручками. */
  admin: TestUser;
  /** Заказчик — штаб площадки: заводит заявки, вокруг которых всё и вертится. */
  customer: TestUser;
  /** «Ведение» модуля: единственный, кто здесь назначает исполнителей. */
  operator: TestUser;
  /**
   * Внутренний исполнитель НОВОГО ОБРАЗЦА: штаб той же площадки с одним лишь набором
   * `office_equipment_executor`. До этапа Э6 такой учётки не бывало вовсе — право исполнителя
   * выдавалось только вместе со сквозной областью ИТ-набора, и ровно ради него всё делалось.
   */
  executor: TestUser;
  /**
   * Системный администратор целиком: роль отдела, отдел ЗАВЕДОМО ЧУЖОЙ для заявок этого файла, и
   * оба кода профиля. Чужой отдел — не декорация: только на нём видно, что заявки он видит
   * сквозной областью ИТ-набора, а не своей осью.
   */
  itAdmin: TestUser;
  /**
   * ВТОРОЙ системный администратор — тот же профиль, но поверх ШТАБА своей площадки (Н8). Нужен он
   * ради одной вещи, которой на роли отдела не собрать вовсе: заявка, где сисадмин АВТОР, но своей
   * области у него нет. У роли отдела так не бывает — её собственная заявка всегда уходит на её же
   * отдел-заказчик, — и авторская половина дизъюнкции проверялась бы вместе с областной, то есть
   * никак. Заодно это вторая из трёх ролей, поверх которых профиль выдают.
   */
  itSite: TestUser;
  /**
   * Роль БЕЗ СВОЕЙ ОСИ с набором «Заявитель» (Т17, этап Э7): менеджер, у которого нет ни площадки,
   * ни отдела. Ради него набор и заведён (Р6) — он сидит в офисе рядом с принтером, а завести
   * заявку до Э7 не мог вовсе.
   */
  office: TestUser;
  /** Второй заказчик на ВТОРОЙ площадке: без него «видит заявки двух площадок» проверить нечем. */
  customerB: TestUser;
  /**
   * ЧЕТВЁРТЫЙ ПРОФИЛЬ — сервисный центр (Т16): роль `operator` плюс тип контрагента `service`.
   * Наборами он не выдаётся вовсе (Р11), поэтому в фикстуре он выражен ровно тем, чем выражен в
   * модели, — парой «роль + контрагент». Без него «архив закрыт всем ЧЕТЫРЁМ» проверялось бы по
   * трём, а четвёртый — единственный, у кого видимость держится назначением, а не областью.
   */
  serviceUser: TestUser;
  serviceCounterpartyId: string;
  objectId: string;
  objectBId: string;
  itDepartmentId: string;
  executorGrantId: string;
  itGrantId: string;
  requesterGrantId: string;
  operatorGrantId: string;
  /** A unit of its own per scenario keeps one scenario's requests out of another's assertions. */
  newEquipment: (tag: string, objectId?: string) => Promise<string>;
  /** Свежая заявка от заказчика на своей единице. */
  newRequest: (tag: string) => Promise<ServiceRequestDto>;
}

let ctx: Ctx;

/** Конфиг читается при импорте, поэтому окружение выставляется до первого `import('../src/...')`. */
function prepareEnv(databaseUrl: string): void {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  process.env.DATABASE_URL = databaseUrl;
  process.env.PUBLIC_ORIGIN ??= 'http://localhost:5173';
  process.env.COOKIE_SECRET ??= 'test-cookie-secret-0123456789abcdef';
  process.env.CSRF_SECRET ??= 'test-csrf-secret-0123456789abcdef';
  process.env.JWT_PRIVATE_KEY_PEM = String(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  process.env.JWT_PUBLIC_KEY_PEM = String(publicKey.export({ type: 'spki', format: 'pem' }));
  // S3 и почта тут не участвуют: предмет — каталог и область, а не транспорт.
  process.env.S3_ENDPOINT ??= 'http://localhost:9000';
  process.env.S3_BUCKET ??= 'test';
  process.env.S3_ACCESS_KEY_ID ??= 'test';
  process.env.S3_SECRET_ACCESS_KEY ??= 'test-secret';
  process.env.LOG_LEVEL ??= 'error';
}

/** Свой адрес на каждый вход: попытки входа ограничены по IP, а входов здесь много. */
let requestNo = 0;
function nextAddress(): string {
  requestNo += 1;
  return `10.62.${(requestNo >> 8) & 0xff}.${requestNo & 0xff}`;
}

function inject(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  url: string,
  auth: Auth,
  payload?: unknown,
) {
  return ctx.app.inject({ method, url, headers: auth, ...(payload ? { payload } : {}) });
}

async function login(email: string): Promise<Auth> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password: PASSWORD },
    remoteAddress: nextAddress(),
  });
  expect(res.statusCode, res.body).toBe(200);
  return { authorization: `Bearer ${res.json().accessToken}` };
}

/** Предпросмотр последствий: им подтверждается именно этот расчёт — так работает и форма. */
async function preview(
  userId: string,
  operation: 'assign' | 'revoke',
  grantId: string,
): Promise<GrantImpactDto> {
  const res = await inject('POST', `/api/v1/users/${userId}/grants/preview`, ctx.admin.auth, {
    operation,
    grantId,
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<GrantImpactDto>();
}

/** Выдача набора настоящей ручкой — с барьерами, журналом и гашением сессий. */
async function assignGrant(userId: string, grantId: string): Promise<void> {
  const { expectedImpactHash } = await preview(userId, 'assign', grantId);
  const res = await inject('POST', `/api/v1/users/${userId}/grants`, ctx.admin.auth, {
    grantId,
    expectedImpactHash,
  });
  expect(res.statusCode, res.body).toBe(201);
}

/** Отзыв набора той же дверью — «реестр выдач», а не форма учётки. */
async function revokeGrant(userId: string, grantId: string): Promise<void> {
  const { expectedImpactHash } = await preview(userId, 'revoke', grantId);
  const res = await ctx.app.inject({
    method: 'DELETE',
    url: `/api/v1/users/${userId}/grants/${grantId}?expectedImpactHash=${expectedImpactHash}`,
    headers: ctx.admin.auth,
  });
  expect(res.statusCode, res.body).toBe(200);
}

async function card(id: string, auth: Auth): Promise<ServiceRequestDto> {
  const res = await inject('GET', `/api/v1/service-requests/${id}`, auth);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ServiceRequestDto;
}

async function version(id: string): Promise<number> {
  return (await card(id, ctx.admin.auth)).version;
}

/** Назначение поимённого исполнителя — рукой «Ведения», как и в жизни. */
async function assignExecutor(requestId: string, userId: string): Promise<void> {
  const res = await inject(
    'PUT',
    `/api/v1/service-requests/${requestId}/executors`,
    ctx.operator.auth,
    { userIds: [userId], serviceCounterpartyId: null, version: await version(requestId) },
  );
  expect(res.statusCode, res.body).toBe(200);
}

/** Строки назначения прямо из таблицы: DTO их показывает, но проверять надо записанное. */
async function executorRows(requestId: string): Promise<string[]> {
  const res = await ctx.db.execute<{ user_id: string }>(
    sql`SELECT user_id FROM service_request_executors WHERE request_id = ${requestId}`,
  );
  return res.rows.map((r) => r.user_id).sort();
}

/**
 * Загруженный файл строкой в `files`: настоящая загрузка идёт через presign в S3, которого в тесте
 * нет, а предмет проверки — правила подшивки, а не транспорт. Приём тот же, что в
 * `service-executor-access.db.test.ts`.
 */
async function uploadedFile(userId: string, filename: string): Promise<string> {
  const res = await ctx.db.execute<{ id: string }>(sql`
    INSERT INTO files (bucket, object_key, filename, content_type, size, status, uploaded_by)
    VALUES ('test', ${`oep/${RUN}/${randomUUID()}`}, ${filename}, 'application/pdf', 2048,
            'pending', ${userId})
    RETURNING id`);
  return res.rows[0]!.id;
}

const ESTIMATE_ITEMS = [
  { kind: 'service', name: 'Чистка узла подачи', quantity: 1, unitPrice: 900 },
];

describe.skipIf(!DB_URL)('профили модуля «Орг.техника»: разделение набора ИТ-службы', () => {
  beforeAll(async () => {
    prepareEnv(DB_URL!);
    const migrator = new pg.Client({ connectionString: DB_URL });
    await migrator.connect();
    try {
      await applyMigrations(migrator);
    } finally {
      await migrator.end();
    }

    const { db, closeDb } = await import('../src/db/client');

    // Release A's scope model with the executor switch off (ADR 0179) — see the helper.

    await pinExecutorScopeOff(db);
    const { hashPassword } = await import('../src/auth/password');
    const { buildApp } = await import('../src/app');
    const passwordHash = await hashPassword(PASSWORD);

    const objectRow = await db.execute<{ id: string }>(sql`
      INSERT INTO construction_objects (code, name, address)
      VALUES (${`OEP-${RUN}`}, ${`Площадка профилей ${RUN}`}, 'г Москва, ул Тестовая, д 1')
      RETURNING id`);
    const objectId = objectRow.rows[0]!.id;
    // Вторая площадка — ради Т17: «роль без оси видит заявки ДВУХ площадок» проверяется только
    // так, а на одной площадке глобальность чтения неотличима от совпадения области.
    const objectBRow = await db.execute<{ id: string }>(sql`
      INSERT INTO construction_objects (code, name, address)
      VALUES (${`OEP-B-${RUN}`}, ${`Площадка профилей Б ${RUN}`}, 'г Москва, ул Тестовая, д 2')
      RETURNING id`);
    const objectBId = objectBRow.rows[0]!.id;
    const departmentRow = await db.execute<{ id: string }>(sql`
      INSERT INTO departments (code, name)
      VALUES (${`OEP-IT-${RUN}`}, ${`Отдел ИТ ${RUN}`})
      RETURNING id`);
    const itDepartmentId = departmentRow.rows[0]!.id;

    async function makeUser(
      tag: string,
      role: string,
      counterpartyId: string | null = null,
    ): Promise<{ id: string; email: string }> {
      const email = `db-oep-${tag}-${RUN}@example.invalid`;
      const row = await db.execute<{ id: string }>(sql`
        INSERT INTO users (email, last_name, first_name, middle_name, password_hash, role,
                           is_active, email_verified_at, counterparty_id)
        VALUES (${email}, 'Тестовый', 'Профиль', ${tag}, ${passwordHash},
                ${sql.raw(`'${role}'::role`)}, true, now(), ${counterpartyId})
        RETURNING id`);
      return { id: row.rows[0]!.id, email };
    }

    // Подрядчик: контрагент типа `service` и учётка при нём. Прав модуля без контрагента у роли
    // `operator` нет вовсе (§4), поэтому заводятся они только парой.
    const counterpartyRow = await db.execute<{ id: string }>(sql`
      INSERT INTO counterparties (type, name, inn)
      VALUES ('service'::counterparty_type, ${`Сервис профилей ${RUN}`},
              ${innOf(`77${String(Date.now()).slice(-6)}0`)})
      RETURNING id`);
    const serviceCounterpartyId = counterpartyRow.rows[0]!.id;

    const admin = await makeUser('admin', 'admin');
    const customer = await makeUser('cust', 'shtab');
    const operator = await makeUser('oper', 'shtab');
    const executor = await makeUser('exec', 'shtab');
    const itAdmin = await makeUser('it', 'department');
    // Сисадмин поверх штаба: своя площадка у него есть, и она НЕ та, где стоит техника заявок
    // второй площадки, — на этой паре и читается «своё по авторству» отдельно от «своего по области».
    const itSite = await makeUser('itsite', 'shtab');
    const customerB = await makeUser('custb', 'shtab');
    /*
     * Менеджер БЕЗ площадок и без отделов — не упрощение сцены, а условие Т17: своей оси у роли
     * нет, и предикат видимости ей ничего не сужает. Привяжи мы его к площадке, глобальность
     * чтения стала бы неотличима от совпадения области, а страж авторства — от обычного отказа.
     */
    const office = await makeUser('office', 'manager');
    const serviceUser = await makeUser('serv', 'operator', serviceCounterpartyId);

    await db.execute(sql`
      INSERT INTO user_construction_objects (user_id, construction_object_id)
      VALUES (${customer.id}, ${objectId}), (${operator.id}, ${objectId}),
             (${executor.id}, ${objectId}), (${itSite.id}, ${objectId}),
             (${customerB.id}, ${objectBId})`);
    await db.execute(sql`
      INSERT INTO user_departments (user_id, department_id)
      VALUES (${itAdmin.id}, ${itDepartmentId})`);

    // The operator add-on goes through the service, not a direct insert: the service is the only
    // writer of add-on assignments (ADR 0106), and a hand-written row could grant rights in a shape
    // the server does not read.
    const { replaceUserAddons } = await import('../src/services/user-scopes');
    await db.transaction(async (tx) => {
      await replaceUserAddons(tx, operator.id, ['office_equipment_operator'], admin.id);
    });

    const grantIdOf = async (code: string): Promise<string> => {
      const row = await db.execute<{ id: string }>(
        sql`SELECT id FROM grants WHERE code = ${code} AND deleted_at IS NULL`,
      );
      const id = row.rows[0]?.id;
      if (!id) throw new Error(`в базе нет набора «${code}»: миграция 0262 не накатана?`);
      return id;
    };
    const executorGrantId = await grantIdOf(EXECUTOR_CODE);
    const itGrantId = await grantIdOf(IT_CODE);
    const requesterGrantId = await grantIdOf(REQUESTER_CODE);
    const operatorGrantId = await grantIdOf(OPERATOR_CODE);

    const typeRow = await db.execute<{ id: string }>(
      sql`SELECT id FROM office_equipment_types WHERE code = 'mfp'`,
    );
    const typeId = typeRow.rows[0]?.id;
    if (!typeId) throw new Error('В базе нет типов оргтехники: миграция 0104 не применена');

    const newEquipment = async (tag: string, atObject = objectId): Promise<string> => {
      const row = await db.execute<{ id: string }>(sql`
        INSERT INTO office_equipment (equipment_type_id, name, inventory_number, object_id, location)
        VALUES (${typeId}, ${`МФУ ${tag} ${RUN}`}, ${`ПР-${RUN}-${tag}`}, ${atObject}, 'кабинет 12')
        RETURNING id`);
      return row.rows[0]!.id;
    };

    const app = await buildApp();
    const raw = new pg.Client({ connectionString: DB_URL });
    await raw.connect();

    ctx = {
      app,
      db,
      closeDb,
      raw,
      admin: { ...admin, auth: { authorization: '' } },
      customer: { ...customer, auth: { authorization: '' } },
      operator: { ...operator, auth: { authorization: '' } },
      executor: { ...executor, auth: { authorization: '' } },
      itAdmin: { ...itAdmin, auth: { authorization: '' } },
      itSite: { ...itSite, auth: { authorization: '' } },
      office: { ...office, auth: { authorization: '' } },
      customerB: { ...customerB, auth: { authorization: '' } },
      serviceUser: { ...serviceUser, auth: { authorization: '' } },
      serviceCounterpartyId,
      objectId,
      objectBId,
      itDepartmentId,
      executorGrantId,
      itGrantId,
      requesterGrantId,
      operatorGrantId,
      newEquipment,
      newRequest: async (tag: string) => {
        const res = await inject('POST', '/api/v1/service-requests', ctx.customer.auth, {
          officeEquipmentId: await newEquipment(tag),
          description: 'Не печатает',
          responsibleName: 'Иванов Иван Иванович',
          responsiblePhone: '+79990000000',
        });
        expect(res.statusCode, res.body).toBe(201);
        return (res.json() as { request: ServiceRequestDto }).request;
      },
    };

    ctx.admin.auth = await login(admin.email);
    ctx.customer.auth = await login(customer.email);
    ctx.customerB.auth = await login(customerB.email);
    ctx.operator.auth = await login(operator.email);
    ctx.serviceUser.auth = await login(serviceUser.email);

    // Наборы выдаются настоящими ручками — с барьерами и записью в журнал. Профиль ИТ выдаётся
    // ДВУМЯ кодами (Р2): координация плюс работа руками.
    await assignGrant(executor.id, executorGrantId);
    await assignGrant(itAdmin.id, itGrantId);
    await assignGrant(itAdmin.id, executorGrantId);
    // Второй держатель того же профиля — оба кода, как их выдаёт форма учётки (Р2, Э8).
    await assignGrant(itSite.id, itGrantId);
    await assignGrant(itSite.id, executorGrantId);
    /*
     * МЕНЕДЖЕРУ «ЗАЯВИТЕЛЬ» БОЛЬШЕ НЕ ВЫДАЁТСЯ (ADR 0181, миграция 0304): круг заказчика приходит
     * ему матрицей роли, и барьер выдачи отвечает на такую попытку `roleNotAllowed` (409) — набор,
     * не дающий ни одного права, каталог роли не обещает.
     *
     * Т17 от этого не ослаб, а стал строже: сцена та же — роль без площадок и отделов с полным
     * кругом заказчика, — но проверяет она теперь права, пришедшие РОЛЬЮ, и стража, который
     * опознаёт заявителя не по коду набора. Именно на этой паре и ломался бы выпуск: пропусти
     * страж роль, менеджер правил бы любую чужую заявку компании.
     *
     * Выдача осталась в фикстуре ниже ровно одна — «Ведение» тому же человеку (третья часть Т17),
     * и она проверяет, что два слоя не смешиваются.
     */
    void requesterGrantId;

    // Входы — после выдачи: выдача гасит сессии держателя, и токен, взятый раньше, всё равно умер бы.
    ctx.executor.auth = await login(executor.email);
    ctx.itAdmin.auth = await login(itAdmin.email);
    ctx.itSite.auth = await login(itSite.email);
    ctx.office.auth = await login(office.email);
  }, 240_000);

  afterAll(async () => {
    await ctx?.app.close();
    if (ctx?.db) {
      const equipment = sql`SELECT id FROM office_equipment WHERE inventory_number LIKE ${`ПР-${RUN}-%`}`;
      const users = sql`SELECT id FROM users WHERE email LIKE ${`db-oep-%-${RUN}@example.invalid`}`;
      await ctx.db.execute(
        sql`DELETE FROM service_requests WHERE office_equipment_id IN (${equipment})`,
      );
      // Файлы Т17 — за заявками: `files.uploaded_by` ссылается на учётку, и не убери мы их, удаление
      // пользователей ниже упёрлось бы в внешний ключ.
      await ctx.db.execute(sql`DELETE FROM files WHERE object_key LIKE ${`oep/${RUN}/%`}`);
      await ctx.db.execute(
        sql`DELETE FROM office_equipment WHERE inventory_number LIKE ${`ПР-${RUN}-%`}`,
      );
      // Модели заводятся вставкой карточки без `model_id` (миграция 0171) и за карточкой не уходят.
      await ctx.db.execute(sql`
        DELETE FROM office_equipment_models m
         WHERE m.name LIKE ${`% ${RUN}`}
           AND NOT EXISTS (SELECT 1 FROM office_equipment e WHERE e.model_id = m.id)`);
      await ctx.db.execute(sql`DELETE FROM audit_log WHERE actor_user_id IN (${users})`);
      await ctx.db.execute(sql`
        DELETE FROM audit_log
         WHERE entity_type = 'user'
           AND entity_id IN (SELECT id::text FROM users
                              WHERE email LIKE ${`db-oep-%-${RUN}@example.invalid`})`);
      await ctx.db.execute(
        sql`DELETE FROM users WHERE email LIKE ${`db-oep-%-${RUN}@example.invalid`}`,
      );
      // Контрагент — после учёток: `users.counterparty_id` держит его внешним ключом.
      await ctx.db.execute(
        sql`DELETE FROM counterparties WHERE name = ${`Сервис профилей ${RUN}`}`,
      );
      await ctx.db.execute(sql`DELETE FROM departments WHERE code = ${`OEP-IT-${RUN}`}`);
      await ctx.db.execute(
        sql`DELETE FROM construction_objects WHERE code IN (${`OEP-${RUN}`}, ${`OEP-B-${RUN}`})`,
      );
    }
    await ctx?.raw.end();
    await ctx?.closeDb();
  });

  /**
   * Т7 ПЛАНА. Ход исполнителя открывает НАЗНАЧЕНИЕ, а право лишь пускает к ручке.
   *
   * Учётка здесь — та самая, которой до Э6 не бывало: настоящий каталожный набор
   * `office_equipment_executor` и ничего больше сверх роли. Заявку она видит (штаб своей площадки),
   * то есть отказ приходит от коридора, а не от области, — и это ровно та пара, которую разделение
   * обязано было сохранить: «вижу» и «могу ходить» — разные вопросы.
   */
  it('держатель набора исполнителя без назначения не делает ни одного хода (Т7)', async () => {
    const request = await ctx.newRequest('t7');
    // Видит: отказы ниже — не «404, потому что заявка чужая».
    expect((await card(request.id, ctx.executor.auth)).id).toBe(request.id);

    /*
     * Заявка РАСПРЕДЕЛЕНА — на другого человека. Без этого шага отказы читались бы неоднозначно:
     * у нераспределённой заявки сервер отвечает про ЗАЯВКУ («сначала распределяют», 422), а не про
     * субъекта, и 403 про сторону здесь не показать вовсе.
     */
    await assignExecutor(request.id, ctx.itAdmin.id);

    const start = await inject(
      'PATCH',
      `/api/v1/service-requests/${request.id}/start`,
      ctx.executor.auth,
      { version: await version(request.id) },
    );
    expect(start.statusCode, start.body).toBe(403);

    // А назначенный тем же ходом проходит: отказ выше — про назначение, а не про закрытую ручку.
    const started = await inject(
      'PATCH',
      `/api/v1/service-requests/${request.id}/start`,
      ctx.itAdmin.auth,
      { version: await version(request.id) },
    );
    expect(started.statusCode, started.body).toBe(200);

    const estimate = await inject(
      'PUT',
      `/api/v1/service-requests/${request.id}/estimate`,
      ctx.executor.auth,
      { items: ESTIMATE_ITEMS, version: await version(request.id) },
    );
    /*
     * 422 about the REQUEST, not 403 about the subject: since the workflow-fixes plan Р6 the lines
     * door asks the subject first, as submit and reopen always did — an internal request has no
     * estimate author at all, and the refusal names the request to everyone. The side refusal of
     * this door (the own employee on a contractor's request) is pinned in
     * `service-request-flow.db.test.ts`.
     */
    expect(estimate.statusCode, estimate.body).toBe(422);
    expect((estimate.json() as { message: string }).message).toContain('больше не составляют');

    /*
     * Since ADR 0257 (section 2) the same 422 answers on a request that has a service company too:
     * the subject check never passes, so the «side refusal» of this door (403, «его составляет
     * назначенная сервисная компания») is unreachable and no longer asked. The control that the
     * 422 is not the only answer the stray holder could ever see now lies in the other doors of
     * this case: the start (403 above) and the completion (403 below).
     */
    const contractor = await ctx.newRequest('t7-contractor');
    const assignedToService = await inject(
      'PUT',
      `/api/v1/service-requests/${contractor.id}/executors`,
      ctx.operator.auth,
      {
        userIds: [],
        serviceCounterpartyId: ctx.serviceCounterpartyId,
        version: await version(contractor.id),
      },
    );
    expect(assignedToService.statusCode, assignedToService.body).toBe(200);
    const foreignEstimate = await inject(
      'PUT',
      `/api/v1/service-requests/${contractor.id}/estimate`,
      ctx.executor.auth,
      { items: ESTIMATE_ITEMS, version: await version(contractor.id) },
    );
    expect(foreignEstimate.statusCode, foreignEstimate.body).toBe(422);

    const complete = await inject(
      'PATCH',
      `/api/v1/service-requests/${request.id}/complete`,
      ctx.executor.auth,
      {
        completedOn: new Date().toISOString().slice(0, 10),
        items: [],
        version: await version(request.id),
      },
    );
    expect(complete.statusCode, complete.body).toBe(403);

    // И заявка осталась там, куда её довёл назначенный: ни один чужой ход не прошёл наполовину.
    expect((await card(request.id, ctx.admin.auth)).status).toBe('in_work');
    expect(await executorRows(request.id)).toEqual([ctx.itAdmin.id]);
  });

  /**
   * Т8, ПЕРВАЯ ПОЛОВИНА: снятие набора исполнителя закрывает ход НЕМЕДЛЕННО, а история назначений
   * остаётся.
   *
   * Порядок важен: сначала назначенный держатель ходит успешно (иначе последующий 403 доказывал бы
   * лишь то, что он и не мог), потом набор снимается — и следующая же ручка отвечает отказом.
   * Сессии гасятся отзывом, поэтому вход повторяется: «немедленно» здесь означает «не дожидаясь
   * ничего, кроме нового токена», а не «старый токен продолжает работать».
   *
   * СТРОКА НАЗНАЧЕНИЯ ПРИ ЭТОМ ЦЕЛА, и это не мелочь: назначение — факт заявки («его позвали
   * чинить»), а не производное от прав. Снеси его отзыв набора — заявка потеряла бы исполнителя
   * молча, а в карточке и в письме-задании осталась бы дыра, которую нечем объяснить.
   */
  it('снятие набора исполнителя закрывает ход, назначение остаётся (Т8)', async () => {
    const request = await ctx.newRequest('t8a');
    await assignExecutor(request.id, ctx.executor.id);
    expect(await executorRows(request.id)).toEqual([ctx.executor.id]);

    const started = await inject(
      'PATCH',
      `/api/v1/service-requests/${request.id}/start`,
      ctx.executor.auth,
      { version: await version(request.id) },
    );
    expect(started.statusCode, started.body).toBe(200);
    expect((started.json() as ServiceRequestDto).status).toBe('in_work');

    await revokeGrant(ctx.executor.id, ctx.executorGrantId);
    ctx.executor.auth = await login(ctx.executor.email);

    const complete = await inject(
      'PATCH',
      `/api/v1/service-requests/${request.id}/complete`,
      ctx.executor.auth,
      {
        completedOn: new Date().toISOString().slice(0, 10),
        items: [],
        version: await version(request.id),
      },
    );
    expect(complete.statusCode, complete.body).toBe(403);

    // Назначение цело — и в таблице, и в карточке.
    expect(await executorRows(request.id)).toEqual([ctx.executor.id]);
    expect((await card(request.id, ctx.admin.auth)).executors.map((e) => e.userId)).toEqual([
      ctx.executor.id,
    ]);
    // Заявку он по-прежнему видит: чтение у него от роли, а не от набора.
    expect((await card(request.id, ctx.executor.auth)).id).toBe(request.id);

    // Возвращаем набор — сцена файла общая, а следующий случай снимает уже ДРУГУЮ половину профиля.
    await assignGrant(ctx.executor.id, ctx.executorGrantId);
    ctx.executor.auth = await login(ctx.executor.email);
  });

  /**
   * Т8, ВТОРАЯ ПОЛОВИНА: снятие ИТ-набора убирает СКВОЗНУЮ ОБЛАСТЬ — и только её.
   *
   * Ради этого случая системный администратор и приписан к чужому отделу: заявка заведена на
   * площадке, к которой он отношения не имеет, и видит он её единственным способом — сквозной
   * областью ИТ-набора (`GRANT_MODULE_WIDE_SCOPE`). Снимаем ИТ-набор — заявка пропадает; второй код
   * профиля при этом остаётся при нём, и ходов он не теряет: их закрывает назначение, а не область.
   *
   * ИМЕННО ЭТА ПАРА И ЕСТЬ РАЗДЕЛЕНИЕ. До Э6 снять одно, оставив другое, было нельзя вовсе: и
   * область, и ходы приходили одним набором.
   */
  it('снятие ИТ-набора убирает сквозную область, набор исполнителя остаётся (Т8)', async () => {
    const request = await ctx.newRequest('t8b');
    // Сквозной областью видит чужую площадку.
    expect((await card(request.id, ctx.itAdmin.auth)).id).toBe(request.id);

    await revokeGrant(ctx.itAdmin.id, ctx.itGrantId);
    ctx.itAdmin.auth = await login(ctx.itAdmin.email);

    /*
     * Отказ приходит ОБЛАСТЬЮ, а не отсутствием записи: `assertServiceRequestVisible` отвечает
     * 403 со словами про отдел. Проверяется и текст — 403 бывает и от прав, а здесь важно, что
     * сработала именно ось: право читать заявки у него никто не отбирал, оно есть и во втором
     * наборе.
     */
    const gone = await inject('GET', `/api/v1/service-requests/${request.id}`, ctx.itAdmin.auth);
    expect(gone.statusCode, gone.body).toBe(403);
    expect(gone.json().message).toContain('заявками своих отделов');

    // А назначение открывает ему ту же заявку обратно — третьей осью видимости (план аудита, Р1),
    // и делает это НАБОР ИСПОЛНИТЕЛЯ, который у него остался.
    await assignExecutor(request.id, ctx.itAdmin.id);
    expect((await card(request.id, ctx.itAdmin.auth)).id).toBe(request.id);
    const started = await inject(
      'PATCH',
      `/api/v1/service-requests/${request.id}/start`,
      ctx.itAdmin.auth,
      { version: await version(request.id) },
    );
    expect(started.statusCode, started.body).toBe(200);

    // Возвращаем профиль целиком: сцена файла общая.
    await assignGrant(ctx.itAdmin.id, ctx.itGrantId);
    ctx.itAdmin.auth = await login(ctx.itAdmin.email);
  });

  /**
   * Т9, DB-ЧАСТЬ: backfill миграции покрывает МНОЖЕСТВО держателей ИТ-набора.
   *
   * Сцена и прогон — внутри транзакции, которую тест ОТКАТЫВАЕТ. Причина не в аккуратности:
   * backfill безусловен по построению — он идёт по всем держателям ИТ-набора в базе, а не по
   * учёткам сцены, — и оставленный закоммиченным, он выдал бы набор чужим фикстурам соседних
   * файлов. Откат делает прогон невидимым снаружи; временная таблица снимка уходит вместе с ним
   * (`ON COMMIT DROP`).
   *
   * Проверяются три обещания миграции разом: каждый держатель ИТ получил исполнителя (множествами,
   * а не счётчиками); ручная строка, выданная раньше, не переписана (`ON CONFLICT DO NOTHING`
   * бережёт её автора); сверх множества держателей ИТ набор не достался никому.
   */
  it('backfill выдаёт исполнителя каждому держателю ИТ-набора и не трогает ручных строк (Т9)', async () => {
    const client = ctx.raw;
    await client.query('BEGIN');
    try {
      const passwordHash = 'x'.repeat(60);
      const made: string[] = [];
      for (const tag of ['a', 'b', 'c']) {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO users (email, last_name, first_name, password_hash, role, is_active)
           VALUES ($1, 'Фикстура', 'Backfill', $2, 'shtab'::role, true) RETURNING id`,
          [`db-oep-bf-${tag}-${RUN}@example.invalid`, passwordHash],
        );
        made.push(rows[0]!.id);
      }
      const itGrantId = ctx.itGrantId;
      const executorGrantId = ctx.executorGrantId;
      for (const id of made) {
        await client.query(
          `INSERT INTO user_grants (user_id, grant_id, granted_by, origin) VALUES ($1, $2, $3, 'manual')`,
          [id, itGrantId, ctx.admin.id],
        );
      }
      // Третьему набор исполнителя уже выдан РУКАМИ, и автор у выдачи свой: backfill обязан
      // пройти мимо неё, а не переписать её собой.
      const [, , handmade] = made as [string, string, string];
      await client.query(
        `INSERT INTO user_grants (user_id, grant_id, granted_by, origin) VALUES ($1, $2, $3, 'manual')`,
        [handmade, executorGrantId, ctx.customer.id],
      );

      /** Держатели исполнителя, у которых ИТ-набора нет вовсе, — снимок ДО прогона. */
      const holdersWithoutIt = `SELECT count(*)::text AS count
           FROM user_grants ug
           JOIN grants g ON g.id = ug.grant_id AND g.code = $1
          WHERE NOT EXISTS (
                  SELECT 1 FROM user_grants it JOIN grants gi ON gi.id = it.grant_id
                   WHERE gi.code = $2 AND it.user_id = ug.user_id)`;
      const { rows: before } = await client.query<{ count: string }>(holdersWithoutIt, [
        EXECUTOR_CODE,
        IT_CODE,
      ]);

      await client.query(BACKFILL_SQL);

      const { rows: after } = await client.query<{ count: string }>(holdersWithoutIt, [
        EXECUTOR_CODE,
        IT_CODE,
      ]);
      const { rows: covered } = await client.query<{ user_id: string; granted_by: string | null }>(
        `SELECT ug.user_id, ug.granted_by
           FROM user_grants ug JOIN grants g ON g.id = ug.grant_id
          WHERE g.code = $1 AND ug.user_id = ANY($2)`,
        [EXECUTOR_CODE, made],
      );
      expect(covered.map((r) => r.user_id).sort()).toEqual([...made].sort());
      // Ручная строка цела: автор у неё прежний, а не тот, кто выдавал ИТ-набор.
      expect(covered.find((r) => r.user_id === handmade)!.granted_by).toBe(ctx.customer.id);

      /*
       * Обратная сторона обещания: сверх держателей ИТ backfill не выдал набор НИКОМУ.
       *
       * Считается разницей «до и после», а не нулём. Ноль здесь и не должен получиться: держатели
       * исполнителя без ИТ-набора — законный случай, ради которого разделение и делалось, и сам
       * этот файл такую учётку завёл (`executor`). Проверяется поэтому прибавка: backfill обязан
       * добавить строки только тем, у кого ИТ-набор есть.
       */
      expect(Number(after[0]!.count) - Number(before[0]!.count)).toBe(0);
    } finally {
      await client.query('ROLLBACK');
    }
  });

  /**
   * ВТОРАЯ ПОЛОВИНА Т9: **караул действительно срывает накат**, когда backfill не покрыл держателей.
   *
   * Без этого случая первый доказывал бы только счастливый путь: караул, написанный с ошибкой в
   * условии, молчал бы ровно так же, как сошедшийся. Промах здесь моделируется мягким удалением
   * набора исполнителя — тогда `INSERT` не находит его строки и не вставляет ничего, а держатели
   * ИТ-набора остаются непокрытыми. Реальная причина на проде была бы другой (набор переименовали
   * руками, миграцию порезали пополам), но караулу она безразлична: он смотрит на результат.
   *
   * Транзакция откатывается целиком — мягкое удаление каталожного набора наружу не выходит.
   */
  it('караул срывает накат, если backfill не покрыл держателей ИТ (Т9)', async () => {
    const client = ctx.raw;
    await client.query('BEGIN');
    try {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO users (email, last_name, first_name, password_hash, role, is_active)
         VALUES ($1, 'Фикстура', 'Караул', $2, 'shtab'::role, true) RETURNING id`,
        [`db-oep-guard-${RUN}@example.invalid`, 'x'.repeat(60)],
      );
      await client.query(
        `INSERT INTO user_grants (user_id, grant_id, granted_by, origin) VALUES ($1, $2, $3, 'manual')`,
        [rows[0]!.id, ctx.itGrantId, ctx.admin.id],
      );
      await client.query(`UPDATE grants SET deleted_at = now() WHERE code = $1`, [EXECUTOR_CODE]);

      await expect(client.query(BACKFILL_SQL)).rejects.toThrow(
        /Backfill не покрыл держателей ИТ-набора/u,
      );
    } finally {
      await client.query('ROLLBACK');
    }
  });

  /**
   * T6 OF THE PLAN (§5.1, the rows «Принять работу» and «Отменить»; §10): **the system administrator
   * does not accept the work**, and the refusal comes from the RIGHT, not from the corridor. Since
   * workflow-fixes Р2 the profile **does cancel** — with a right of its own, `serviceRequests.cancel`,
   * and not with `status`; the test used to say «and does not cancel» and was rewritten with the
   * decision, not around it.
   *
   * ADR 0256 took `serviceRequests.assign` off the IT set: the profile no longer assigns — not even
   * itself — and the test says so first; the assignment control below is «Ведение»'s.
   *
   * The profile is real here — both catalog codes (`office_equipment_it_approver` +
   * `office_equipment_executor`), the whole of today's set. Neither half has `serviceRequests.status`,
   * and that is a decision: the right opens the WHOLE operator corridor — the acceptance from
   * «Решена», the return for rework, the rollbacks — which is exactly what the matrix leaves to
   * «Ведение». The cancel is the one arc taken out of that corridor into a right of its own.
   *
   * THE POSITIVE CONTROLS ARE MANDATORY AND STAND FIRST: the executor's move on an assignment and
   * the hold pass for the same subject on the same request.
   * Without them the refusals below would prove anything — up to «the account does not work at all».
   *
   * The NATURE of the refusals is checked, not only the code: the sentence is not about «another
   * side's step». Had the refusal come from the corridor, the acceptance would open the day somebody
   * handed the profile `status` «along with the hold» — this way the test falls the same day.
   */
  it('сисадмин не назначает, но ходит, откладывает и отменяет, а не принимает и не откатывает (Т6)', async () => {
    const request = await ctx.newRequest('t6');

    // — Refusal 0: does NOT assign, himself included (ADR 0256: distribution is «Ведение» and the
    // administrator only). The route guard answers, the request stays as it was.
    const selfAssign = await inject(
      'PUT',
      `/api/v1/service-requests/${request.id}/executors`,
      ctx.itAdmin.auth,
      {
        userIds: [ctx.itAdmin.id],
        serviceCounterpartyId: null,
        version: await version(request.id),
      },
    );
    expect(selfAssign.statusCode, selfAssign.body).toBe(403);
    expect(await executorRows(request.id)).toEqual([]);

    // — Control 1: «Ведение» assigns him, and from here on he works as the profile's executor.
    await assignExecutor(request.id, ctx.itAdmin.id);
    expect(await executorRows(request.id)).toEqual([ctx.itAdmin.id]);

    // — Control 2: works as an executor on an assignment — the profile's second code.
    const started = await inject(
      'PATCH',
      `/api/v1/service-requests/${request.id}/start`,
      ctx.itAdmin.auth,
      { version: await version(request.id) },
    );
    expect(started.statusCode, started.body).toBe(200);
    expect((started.json() as ServiceRequestDto).status).toBe('in_work');

    // — Refusal 1: the acceptance. Neither half of the profile has the status right.
    const accept = await inject(
      'PATCH',
      `/api/v1/service-requests/${request.id}/accept`,
      ctx.itAdmin.auth,
      { version: await version(request.id) },
    );
    expect(accept.statusCode, accept.body).toBe(403);
    expect(accept.json<{ message: string }>().message).not.toContain('шаг другой стороны');

    // — Refusal 2: «Вернуть в «Новую»». The status door admits the cancel right, so the per-target
    // question is what closes it (workflow-fixes Р2, `holdsServiceStatusRight`); the arc itself left
    // the profile with `assign` (ADR 0256).
    const rollback = await inject(
      'PATCH',
      `/api/v1/service-requests/${request.id}/status`,
      ctx.itAdmin.auth,
      { status: 'new', version: await version(request.id) },
    );
    expect(rollback.statusCode, rollback.body).toBe(403);

    // — Control 3: the hold passes. The refusals above are about particular moves, not about
    // statuses at large: `hold` is a right of its own, and the profile has it.
    const held = await inject(
      'PATCH',
      `/api/v1/service-requests/${request.id}/hold`,
      ctx.itAdmin.auth,
      { reason: 'Ждём картридж', version: await version(request.id) },
    );
    expect(held.statusCode, held.body).toBe(200);
    expect((held.json() as ServiceRequestDto).status).toBe('on_hold');
    // No refusal passed halfway: the request is neither accepted nor rolled back.
    expect((await card(request.id, ctx.admin.auth)).status).toBe('on_hold');

    // — The cancel, with a reason: the right of its own opens it from «Отложена» (and from the
    // two other statuses, see `service-request-it-cancel.db.test.ts`).
    const cancel = await inject(
      'PATCH',
      `/api/v1/service-requests/${request.id}/status`,
      ctx.itAdmin.auth,
      {
        status: 'cancelled',
        reason: 'Решили не чинить',
        version: await version(request.id),
      },
    );
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect((cancel.json() as { request: ServiceRequestDto }).request.status).toBe('cancelled');
  });

  /**
   * Т16 ПЛАНА (§5.1 и §5.2, строки «Архив: смотреть удалённые», «Архив: восстановить»,
   * «Уничтожить насовсем»; §10): **архив закрыт всем четырём профилям**.
   *
   * Четыре профиля здесь настоящие и выражены каждый своим способом (Р2): «Заявитель» — кодом
   * набора у роли без оси, «Ведение» — кодом набора, «Системный администратор» — парой кодов,
   * «Сервисный центр» — парой «роль `operator` + тип контрагента `service`». Пятого способа в
   * модели нет, и потому перебор полон.
   *
   * ПРОВЕРЯЕТСЯ ИМЕННО ПОТЕРЯ ВИДИМОСТИ, а не её отсутствие: до удаления заявку видят все четверо
   * (подрядчик — по назначению, остальные — областью либо её отсутствием), и только удаление
   * закрывает её всем. Без этого шага 404 читался бы как «заявка и так была чужой».
   *
   * ОТВЕТ РАЗНЫЙ, И РАЗНИЦА ОСМЫСЛЕННА. Удалённая заявка — 404 (`assertArchiveVisible`): о
   * существовании архивной записи под известным id знать не нужно. Удалённая единица справочника —
   * 404 тем, у кого право справочника есть, и 403 подрядчику: у него закрыт весь модуль (Т5), и
   * ответить ему 404 значило бы сообщить, что такая карточка бывает.
   *
   * `restore` и `purge` закрыты не областью, а правами `archive.restore` и `records.purge`:
   * первого нет ни у одного профиля, второе невыдаваемо вовсе (`NON_GRANTABLE_PERMISSIONS`).
   */
  it('архив закрыт всем четырём профилям: 404 на запись, 403 на возврат и уничтожение (Т16)', async () => {
    const request = await ctx.newRequest('t16');
    // Назначение подрядчику — единственный способ сделать заявку видимой четвёртому профилю:
    // область у него считается по контрагенту, а не по площадке (§6.3).
    const assigned = await inject(
      'PUT',
      `/api/v1/service-requests/${request.id}/executors`,
      ctx.operator.auth,
      {
        userIds: [],
        serviceCounterpartyId: ctx.serviceCounterpartyId,
        version: await version(request.id),
      },
    );
    expect(assigned.statusCode, assigned.body).toBe(200);

    const four: [string, Auth][] = [
      ['заявитель', ctx.office.auth],
      ['ведение', ctx.operator.auth],
      ['сисадмин', ctx.itAdmin.auth],
      ['сервис', ctx.serviceUser.auth],
    ];

    // — До удаления заявку видят все четверо: иначе 404 ниже ничего не доказывал бы.
    for (const [who, auth] of four) {
      const res = await inject('GET', `/api/v1/service-requests/${request.id}`, auth);
      expect(res.statusCode, `${who} до удаления: ${res.body}`).toBe(200);
    }

    // Удаляет «Ведение» — своим правом и по своей области; заявка ещё «Новая» (Р14).
    const removed = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/service-requests/${request.id}`,
      headers: ctx.operator.auth,
    });
    expect(removed.statusCode, removed.body).toBe(200);

    for (const [who, auth] of four) {
      const res = await inject('GET', `/api/v1/service-requests/${request.id}`, auth);
      expect(res.statusCode, `${who} после удаления: ${res.body}`).toBe(404);
      // История — вторая дверь к той же записи, и закрыта она тем же ответом: иначе лента
      // рассказала бы про заявку, карточка которой отвечает «не найдена».
      const history = await inject('GET', `/api/v1/service-requests/${request.id}/history`, auth);
      expect(history.statusCode, `${who}, история: ${history.body}`).toBe(404);

      const restore = await inject('POST', `/api/v1/service-requests/${request.id}/restore`, auth);
      expect(restore.statusCode, `${who}, возврат: ${restore.body}`).toBe(403);

      const purge = await ctx.app.inject({
        method: 'DELETE',
        url: `/api/v1/service-requests/${request.id}/purge`,
        headers: auth,
      });
      expect(purge.statusCode, `${who}, уничтожение: ${purge.body}`).toBe(403);
    }
    // И запись на месте: четыре пары отказов ничего не тронули — вернуть её сможет администратор.
    const stillThere = await inject(
      'GET',
      `/api/v1/service-requests/${request.id}`,
      ctx.admin.auth,
    );
    expect(stillThere.statusCode, stillThere.body).toBe(200);

    // — Вторая половина: справочник. Единица берётся своя и без заявок — иначе её удаление
    // упёрлось бы в незакрытую заявку (Р33), то есть в чужое правило.
    const unitId = await ctx.newEquipment('t16u');
    const unitGone = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/office-equipment/${unitId}`,
      headers: ctx.operator.auth,
    });
    expect(unitGone.statusCode, unitGone.body).toBe(200);

    for (const [who, auth] of four) {
      const res = await inject('GET', `/api/v1/office-equipment/${unitId}`, auth);
      // Подрядчику — 403: у него закрыт весь модуль справочника (Т5), и архив тут ни при чём.
      const expected = who === 'сервис' ? 403 : 404;
      expect(res.statusCode, `${who}, карточка единицы: ${res.body}`).toBe(expected);

      const restore = await inject('POST', `/api/v1/office-equipment/${unitId}/restore`, auth);
      expect(restore.statusCode, `${who}, возврат единицы: ${restore.body}`).toBe(403);

      const purge = await ctx.app.inject({
        method: 'DELETE',
        url: `/api/v1/office-equipment/${unitId}/purge`,
        headers: auth,
      });
      expect(purge.statusCode, `${who}, уничтожение единицы: ${purge.body}`).toBe(403);
    }
  });

  /**
   * ПРОФИЛЬ, ВЫДАННЫЙ МОДУЛЬНЫМ НАБОРОМ, НЕ ПРОВЕРЯЕТСЯ НА МАРШРУТАХ НИЧЕМ, и закрывать эту дыру
   * приходится живыми учётками (§11.1 плана, строка «Обмен справочником (файл)»).
   *
   * Общий перебор доступа (`ACCESS_PROFILES` в `permissions.ts`, по нему идут
   * `access-conditions.test.ts` и соседи) собран из пар «роль × тип контрагента» и «роль ×
   * надстройка». Наборы `office_equipment_requester` и `office_equipment_executor` — МОДУЛЬНЫЕ:
   * надстройкой ни один из них не выражен, в перебор они не попадают вовсе, и два профиля модуля
   * из четырёх не имеют доказательств ни на одной строке матрицы. Единственное место, где эти
   * профили существуют по-настоящему, — учётки этого файла, поэтому случай стоит здесь.
   *
   * ПОЧЕМУ ИМЕННО ОБМЕН СПРАВОЧНИКАМИ — самый дорогой частный случай из закрытых профилю. Выгрузка
   * не сужается областью ни на одну строку: она уносит справочник ЦЕЛИКОМ (`exportDirectory`), а
   * справочник водителей — это ФИО, телефоны и номера документов живых людей. Загрузка тем же
   * файлом переписывает справочник поверх, и «предпросмотром» она отличается одним полем тела.
   * Права `directories.export`/`.import` не даёт ни одна роль портала, кроме администратора, и
   * выдаются они ОТДЕЛЬНЫМ административным набором «Обмен справочниками»
   * (`ADMIN_GRANTS.directory_exchange`), которому наборы оргтехники не родня.
   *
   * ДВЕРЕЙ ТРИ, И ПРОВЕРЯЮТСЯ ВСЕ ТРИ. Список справочников со счётчиками (`GET /api/v1/directories`)
   * стоит под тем же `directories.export` и рассказывает, сколько строк лежит в каждом справочнике;
   * выгрузка файлом отдаёт сами строки; загрузка их переписывает. Закрыть две из трёх — оставить
   * дверь, которой хватает, чтобы понять, что уносить.
   *
   * СПРАВОЧНИКА ДВА, И ВТОРОЙ НЕ ЛИШНИЙ: `drivers` — цена ошибки (персональные данные), а
   * `office-equipment` — соблазн («это же мой модуль»). Профилю закрыты оба, и по одной причине:
   * право обмена не про предмет справочника, а про способ выноса.
   *
   * ПОЛОЖИТЕЛЬНЫЙ КОНТРОЛЬ ОБЯЗАТЕЛЕН. 403 у несуществующего маршрута не бывает, зато бывает у
   * маршрута, закрытого для всех: администратор проходит те же самые двери и получает НЕ 403 —
   * иначе случай зеленел бы на сломанной ручке, ничего не доказывая.
   */
  it('обмен справочником закрыт всем четырём профилям и подрядчику: 403 на все три двери', async () => {
    /*
     * Пять субъектов, и это ЧЕТЫРЕ ПРОФИЛЯ ПЛЮС ОТДЕЛЬНАЯ УЧЁТКА ИСПОЛНИТЕЛЯ. Держатель одного
     * лишь `office_equipment_executor` (`ctx.executor`) назван отдельно от сисадмина, у которого
     * тот же код лежит в паре с ИТ-набором: набор исполнителя выдаётся и в одиночку (этап Э6), и
     * доказывать его надо на учётке, где он один, — иначе отказ объяснялся бы соседним кодом.
     */
    const subjects: [string, Auth][] = [
      ['«Ведение» (office_equipment_operator)', ctx.operator.auth],
      ['сисадмин (it_approver + executor)', ctx.itAdmin.auth],
      ['исполнитель (office_equipment_executor)', ctx.executor.auth],
      ['заявитель (office_equipment_requester)', ctx.office.auth],
      ['сервисный центр (operator + контрагент service)', ctx.serviceUser.auth],
    ];

    /*
     * Тело загрузки — схемно годное и содержательно любое. Схема тела разбирается ДО `preHandler`,
     * то есть до стража: пришли мы пустую строку, отказ был бы 400 «не прошло схему», и случай
     * доказывал бы валидацию вместо права. До разбора книги запрос не доходит вовсе.
     */
    const importBody = {
      dryRun: true,
      filename: `справочник ${RUN}.xlsx`,
      contentBase64: Buffer.from('это не книга Excel').toString('base64'),
    };

    for (const [who, auth] of subjects) {
      const list = await inject('GET', '/api/v1/directories', auth);
      expect(list.statusCode, `${who}, список справочников: ${list.body}`).toBe(403);

      // `drivers` первым намеренно: это тот справочник, ради которого случай и написан.
      for (const key of ['drivers', 'office-equipment'] as const) {
        const exported = await inject('GET', `/api/v1/directories/${key}/export`, auth);
        expect(exported.statusCode, `${who}, выгрузка «${key}»: ${exported.body}`).toBe(403);

        const imported = await inject(
          'POST',
          `/api/v1/directories/${key}/import`,
          auth,
          importBody,
        );
        expect(imported.statusCode, `${who}, загрузка «${key}»: ${imported.body}`).toBe(403);
      }
    }

    // — Положительный контроль: те же три двери от лица администратора.
    const adminList = await inject('GET', '/api/v1/directories', ctx.admin.auth);
    expect(adminList.statusCode, adminList.body).toBe(200);
    const keys = (adminList.json() as { items: { key: string }[] }).items.map((row) => row.key);
    expect(keys).toContain('drivers');
    expect(keys).toContain('office-equipment');

    const adminExport = await inject(
      'GET',
      '/api/v1/directories/office-equipment-types/export',
      ctx.admin.auth,
    );
    // Справочник взят маленький и без персональных данных: предмет контроля — что ручка живая, а
    // не что она умеет собирать книгу на тысячу строк.
    expect(adminExport.statusCode, adminExport.body).toBe(200);

    const adminImport = await inject(
      'POST',
      '/api/v1/directories/office-equipment-types/import',
      ctx.admin.auth,
      importBody,
    );
    /*
     * 422, а не 403: администратора пропустил страж, и отбило его СОДЕРЖИМОЕ присланного файла —
     * то есть запрос дошёл до обработчика. Ровно это и требуется доказать: отказы выше приходят от
     * права, а не от закрытой на всех ручки.
     */
    expect(adminImport.statusCode, adminImport.body).toBe(422);
  });

  /**
   * Т17 ПЛАНА, ГЛАВНОЕ УТВЕРЖДЕНИЕ ЭТАПА Э7: **роль без своей оси получает глобальное ЧТЕНИЕ, но не
   * чужие действия** (план `docs/office-equipment-access-profiles-plan.md`, Р6 и §10, Т17; страж
   * `actsAsRequestCustomer`; миграции B и D).
   *
   * Сцена: менеджер без площадок и без отделов с одним набором «Оргтехника: заявитель». Такой
   * учётки до Э7 не бывало вовсе — набора не существовало, а без него у менеджера нет ни одного
   * права модуля заявок.
   *
   * Проверяются ТРИ РАЗНЫЕ ВЕЩИ, и разводить их обязательно:
   *
   *   1. ЧТЕНИЕ ГЛОБАЛЬНО, и это действующая модель, а не дыра: у роли без оси предикат видимости
   *      не сужает ничего — так работает всякое её право во всяком модуле. Проверяется на ДВУХ
   *      площадках сразу: на одной глобальность неотличима от совпадения области;
   *   2. ИЗМЕНЯЮЩИЕ ДЕЙСТВИЯ СУЖЕНЫ ДО СВОИХ СТРОК. Правка, удаление, подшивка и письмо от лица
   *      заказчика на ЧУЖОЙ, глобально видимой заявке дают 403; на своей — проходят. Отказ приходит
   *      не от области (заявка видна) и не от права (право есть) — от стража авторства;
   *   3. ДВА НАБОРА НЕ СМЕШИВАЮТСЯ. Тот же человек с «Ведением» получает полные операторские
   *      действия на чужой заявке: правило автора «Ведения» не касается вовсе (Р6), иначе
   *      централизованное ведение перестало бы работать в тот же день, когда его разрешили.
   *
   * Порядок внутри теста поэтому жёсткий: сперва всё, что доказывается ОДНИМ набором, и только
   * потом выдача второго — обратно её в этом файле не отматывают.
   */
  it('роль без оси: чтение глобально, чужие действия закрыты, свои — нет (Т17)', async () => {
    const foreign = await ctx.newRequest('t17a');
    // Чужая заявка ВТОРОЙ площадки, заведённая другим человеком: обе оси мимо менеджера.
    const foreignBRes = await inject('POST', '/api/v1/service-requests', ctx.customerB.auth, {
      officeEquipmentId: await ctx.newEquipment('t17b', ctx.objectBId),
      description: 'Мнёт бумагу',
      responsibleName: 'Петров Пётр Петрович',
      responsiblePhone: '+79990000001',
    });
    expect(foreignBRes.statusCode, foreignBRes.body).toBe(201);
    const foreignB = (foreignBRes.json() as { request: ServiceRequestDto }).request;

    // — 1. Чтение: обе площадки видны, и карточка отдаётся по каждой.
    const list = await inject('GET', '/api/v1/service-requests?limit=100', ctx.office.auth);
    expect(list.statusCode, list.body).toBe(200);
    const seen = new Set((list.json() as { items: ServiceRequestDto[] }).items.map((r) => r.id));
    expect(seen.has(foreign.id), 'заявка своей площадки заказчика не видна роли без оси').toBe(
      true,
    );
    expect(seen.has(foreignB.id), 'заявка второй площадки не видна роли без оси').toBe(true);
    expect((await card(foreignB.id, ctx.office.auth)).id).toBe(foreignB.id);

    // — 2. Чужие изменяющие действия: 403 стражем авторства, а не областью и не правом.
    const foreignVersion = await version(foreignB.id);
    const patchForeign = await inject(
      'PATCH',
      `/api/v1/service-requests/${foreignB.id}`,
      ctx.office.auth,
      { description: 'Правка чужой заявки', version: foreignVersion },
    );
    expect(patchForeign.statusCode, patchForeign.body).toBe(403);
    expect(patchForeign.json<{ message: string }>().message).toMatch(/завёл сам/u);

    const deleteForeign = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/service-requests/${foreignB.id}`,
      headers: ctx.office.auth,
    });
    expect(deleteForeign.statusCode, deleteForeign.body).toBe(403);

    /*
     * Подшивка. Файл загружен ЗАРАНЕЕ и от имени менеджера: страж авторства стоит на общем входе
     * изменяющих ручек, то есть ДО разбора файла, — и не будь его, ручка дошла бы до вставки.
     * Проверяется именно 403, а не «какая-нибудь ошибка».
     */
    const fileForForeign = await uploadedFile(ctx.office.id, 'чужая-заявка.pdf');
    const attachForeign = await inject(
      'POST',
      `/api/v1/service-requests/${foreignB.id}/files`,
      ctx.office.auth,
      { fileIds: [fileForForeign], kind: 'attachment' },
    );
    expect(attachForeign.statusCode, attachForeign.body).toBe(403);

    // Письмо от лица заказчика по чужой заявке: участником разговора менеджер там не является.
    const chatForeign = await inject(
      'POST',
      `/api/v1/service-requests/${foreignB.id}/messages`,
      ctx.office.auth,
      { body: 'Пишу по чужой заявке', addressees: { sides: ['all'], users: [] } },
    );
    expect(chatForeign.statusCode, chatForeign.body).toBe(403);

    // — 3. Свои действия проходят целиком: набор выдан ради них.
    const mineRes = await inject('POST', '/api/v1/service-requests', ctx.office.auth, {
      officeEquipmentId: await ctx.newEquipment('t17c'),
      description: 'Принтер в приёмной не печатает',
      responsibleName: 'Сидоров Сидор Сидорович',
      responsiblePhone: '+79990000002',
    });
    expect(mineRes.statusCode, mineRes.body).toBe(201);
    const mine = (mineRes.json() as { request: ServiceRequestDto }).request;

    const patchMine = await inject(
      'PATCH',
      `/api/v1/service-requests/${mine.id}`,
      ctx.office.auth,
      { description: 'Принтер в приёмной не печатает совсем', version: mine.version },
    );
    expect(patchMine.statusCode, patchMine.body).toBe(200);

    const fileMine = await uploadedFile(ctx.office.id, 'своя-заявка.pdf');
    const attachMine = await inject(
      'POST',
      `/api/v1/service-requests/${mine.id}/files`,
      ctx.office.auth,
      { fileIds: [fileMine], kind: 'attachment' },
    );
    expect(attachMine.statusCode, attachMine.body).toBe(200);

    const detachMine = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/service-requests/${mine.id}/files/${fileMine}`,
      headers: ctx.office.auth,
    });
    expect(detachMine.statusCode, detachMine.body).toBe(200);

    const chatMine = await inject(
      'POST',
      `/api/v1/service-requests/${mine.id}/messages`,
      ctx.office.auth,
      { body: 'Аппарат в приёмной, второй этаж', addressees: { sides: ['all'], users: [] } },
    );
    expect(chatMine.statusCode, chatMine.body).toBe(200);

    /*
     * И то, чем портал узнаёт ответ: сводка обсуждения отдаёт сторону `customer` на СВОЕЙ заявке и
     * не отдаёт на чужой. `ServiceRequestDto` не раскрывает `createdBy` (решение плана карточки), и
     * авторства портал вывести не может — он берёт его отсюда и зовёт тот же контрактный предикат.
     */
    expect((await card(mine.id, ctx.office.auth)).chat.participantSides).toContain('customer');
    expect((await card(foreignB.id, ctx.office.auth)).chat.participantSides).not.toContain(
      'customer',
    );

    const deleteMine = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/service-requests/${mine.id}`,
      headers: ctx.office.auth,
    });
    expect(deleteMine.statusCode, deleteMine.body).toBe(200);
  });

  /**
   * Т17, ВТОРАЯ ПОЛОВИНА: **«Ведение» и «Заявитель» не смешиваются** (Р6). Тому же менеджеру
   * выдаётся набор «Оргтехника: ведение» (миграция B открыла ему эту выдачу), и правило автора
   * перестаёт его касаться вовсе: он ведёт ЧУЖИЕ заявки — ради этого профиль и существует.
   *
   * Стоит отдельным случаем и после первого намеренно: выдача второго набора в этом файле обратно
   * не отматывается, а первый случай обязан идти при одном наборе.
   */
  it('тот же человек с «Ведением» получает полные операторские действия (Т17)', async () => {
    const foreign = await ctx.newRequest('t17d');

    await assignGrant(ctx.office.id, ctx.operatorGrantId);
    // Выдача гасит сессии держателя — токен, взятый раньше, уже мёртв.
    ctx.office.auth = await login(ctx.office.email);

    // Правка чужой «Новой» — та самая, что минуту назад отвечала 403.
    const patch = await inject('PATCH', `/api/v1/service-requests/${foreign.id}`, ctx.office.auth, {
      description: 'Уточнение от того, кто ведёт модуль',
      version: await version(foreign.id),
    });
    expect(patch.statusCode, patch.body).toBe(200);

    // Срочность — право «Ведения», и заявителю оно не выдано ни одной строкой каталога.
    const urgency = await inject(
      'PATCH',
      `/api/v1/service-requests/${foreign.id}/urgency`,
      ctx.office.auth,
      { isUrgent: true, urgencyReason: 'Стоит приёмная', version: await version(foreign.id) },
    );
    expect(urgency.statusCode, urgency.body).toBe(200);

    // Назначение исполнителя — второе операторское решение, и оно тоже про чужую заявку.
    const assign = await inject(
      'PUT',
      `/api/v1/service-requests/${foreign.id}/executors`,
      ctx.office.auth,
      {
        userIds: [ctx.executor.id],
        serviceCounterpartyId: null,
        version: await version(foreign.id),
      },
    );
    expect(assign.statusCode, assign.body).toBe(200);
    expect(await executorRows(foreign.id)).toEqual([ctx.executor.id]);

    /*
     * И сторона обсуждения: с кодом «Ведения» тот же человек стал `operator` — на ЧУЖОЙ заявке,
     * где стороной заказчика он не был и не станет. Два слоя видны здесь рядом: сторону даёт код
     * набора (Р9), а не роль, область или авторство.
     */
    const sides = (await card(foreign.id, ctx.office.auth)).chat.participantSides;
    expect(sides).toContain('operator');
    expect(sides).not.toContain('customer');
  });

  /**
   * Н8, ПЕРВАЯ ПОЛОВИНА: **системный администратор не правит и не удаляет чужие заявки**
   * (решение заказчика 04.09.2026; §5.1, строки «Изменение заявки» и «Удаление (в архив)»).
   *
   * Что здесь доказывается и почему тремя разными заявками. Дверь открывает сторона заказчика,
   * посчитанная ПО СОБСТВЕННОЙ оси субъекта либо по авторству, а сквозная область стороной
   * заказчика не делает, — значит проверять надо все три случая порознь:
   *
   *   1. чужая заявка: видна сквозной областью, и обе двери отвечают 403 с причиной `side`;
   *   2. своя ПО АВТОРСТВУ — на профиле поверх ШТАБА и на чужой ему площадке: областной половины
   *      дизъюнкции здесь нет вовсе, держит дверь одно авторство;
   *   3. своя ПО ОБЛАСТИ — заявку завёл другой человек, а техника закреплена за отделом ИТ:
   *      авторства нет, сторона настоящая.
   *
   * Второй и третий случаи — положительные контроли, и без них первый доказывал бы что угодно,
   * вплоть до «учётка вообще не правит заявок».
   */
  it('сисадмин правит и удаляет своё, а чужую заявку — нет: 403 на обе двери (Н8)', async () => {
    // — 1. ЧУЖАЯ. Площадки у роли отдела нет вовсе, отдел в строке не его: видит он заявку одной
    // лишь сквозной областью ИТ-набора, и ровно это правило теперь и отсекает.
    const foreign = await ctx.newRequest('h8a');
    const seen = await card(foreign.id, ctx.itAdmin.auth);
    expect(seen.id, 'заявка обязана быть видна: отказ ниже — не про область').toBe(foreign.id);
    expect(seen.inCustomerScope, 'сквозная область стороной заказчика не делает').toBe(false);

    const patchForeign = await inject(
      'PATCH',
      `/api/v1/service-requests/${foreign.id}`,
      ctx.itAdmin.auth,
      { description: 'Правка чужой заявки', version: await version(foreign.id) },
    );
    expect(patchForeign.statusCode, patchForeign.body).toBe(403);
    expect(patchForeign.json<{ message: string }>().message).toMatch(/сторона заказчика/u);

    const dropForeign = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/service-requests/${foreign.id}`,
      headers: ctx.itAdmin.auth,
    });
    expect(dropForeign.statusCode, dropForeign.body).toBe(403);

    // Ни одна из дверей не приоткрылась наполовину: строка та же и в архив не ушла.
    const untouched = await card(foreign.id, ctx.admin.auth);
    expect(untouched.description).toBe(foreign.description);
    expect(untouched.version).toBe(foreign.version);

    /*
     * И обе попытки лежат в журнале отказов — тем же способом, каким туда попадает страж
     * авторства: причина `side` (заявка достигнута законно, а распоряжаться ею вправе её сторона)
     * и адрес заявки. Строка видна сразу после ответа: хук `onError` завершается раньше, чем ответ
     * уходит клиенту.
     */
    const denials = await ctx.db.execute<{ metadata: Record<string, unknown> }>(sql`
      SELECT metadata FROM audit_log
       WHERE action = 'serviceRequest.access_denied'
         AND entity_id = ${foreign.id}
         AND actor_user_id = ${ctx.itAdmin.id}
       ORDER BY created_at`);
    expect(denials.rows.map((r) => r.metadata.route)).toEqual([
      'PATCH /api/v1/service-requests/:id',
      'DELETE /api/v1/service-requests/:id',
    ]);
    expect(denials.rows.every((r) => r.metadata.reason === 'side')).toBe(true);

    // — 2. СВОЯ ПО АВТОРСТВУ. Сисадмин-штаб заводит заявку на ВТОРОЙ площадке — своей области там
    // нет ни одной колонкой, и держит обе двери одно авторство.
    const mineRes = await inject('POST', '/api/v1/service-requests', ctx.itSite.auth, {
      officeEquipmentId: await ctx.newEquipment('h8b', ctx.objectBId),
      description: 'Завёл сам, площадка чужая',
      responsibleName: 'Иванов Иван Иванович',
      responsiblePhone: '+79990000010',
    });
    expect(mineRes.statusCode, mineRes.body).toBe(201);
    const mine = (mineRes.json() as { request: ServiceRequestDto }).request;
    expect(mine.inCustomerScope, 'на чужой площадке своей области быть не может').toBe(false);

    const patchMine = await inject(
      'PATCH',
      `/api/v1/service-requests/${mine.id}`,
      ctx.itSite.auth,
      { description: 'Завёл сам и уточнил', version: mine.version },
    );
    expect(patchMine.statusCode, patchMine.body).toBe(200);

    const dropMine = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/service-requests/${mine.id}`,
      headers: ctx.itSite.auth,
    });
    expect(dropMine.statusCode, dropMine.body).toBe(200);

    // — 3. СВОЯ ПО ОБЛАСТИ. Заявку завёл штаб площадки, а техника закреплена за отделом ИТ: снимок
    // `equipment_department_id` и делает сисадмина стороной заказчика — настоящей, не сквозной.
    const ourUnit = await ctx.newEquipment('h8c');
    await ctx.db.execute(sql`
      UPDATE office_equipment SET owner_department_id = ${ctx.itDepartmentId} WHERE id = ${ourUnit}`);
    const oursRes = await inject('POST', '/api/v1/service-requests', ctx.customer.auth, {
      officeEquipmentId: ourUnit,
      description: 'Аппарат отдела ИТ не печатает',
      responsibleName: 'Петров Пётр Петрович',
      responsiblePhone: '+79990000011',
    });
    expect(oursRes.statusCode, oursRes.body).toBe(201);
    const ours = (oursRes.json() as { request: ServiceRequestDto }).request;
    expect((await card(ours.id, ctx.itAdmin.auth)).inCustomerScope).toBe(true);

    const patchOurs = await inject(
      'PATCH',
      `/api/v1/service-requests/${ours.id}`,
      ctx.itAdmin.auth,
      { description: 'Уточнение от своего отдела', version: await version(ours.id) },
    );
    expect(patchOurs.statusCode, patchOurs.body).toBe(200);

    const dropOurs = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/service-requests/${ours.id}`,
      headers: ctx.itAdmin.auth,
    });
    expect(dropOurs.statusCode, dropOurs.body).toBe(200);
  });

  /**
   * Н8, ГЛАВНЫЙ СЛУЧАЙ — ЛОВУШКА: **назначенный исполнитель не потерял подшивку** на той самой
   * чужой заявке, править которую ему закрыли.
   *
   * Почему это отдельный случай, а не строчка в соседнем. Страж стороны заказчика стоит на общем
   * входе ВСЕХ изменяющих ручек, и под ним, кроме правки и удаления, живут подшивка и снятие
   * вложения. Расширь правило Н8 «в лоб» — на общем входе, — и сисадмин, назначенный на заявку
   * чужой площадки, перестал бы прикладывать акт к заявке, которую сам же чинит. Регрессии этой
   * никто не заказывал, и ловится она только сценарием, где обе половины стоят рядом: правка
   * отвечает 403, а бумага подшивается 200 — на ОДНОЙ и той же строке.
   *
   * Акт, а не произвольное вложение: это бумага ИСПОЛНИТЕЛЯ (`attachedBySide: ['executor']`), то
   * есть ровно та дверь, которую сломало бы неаккуратное расширение.
   */
  it('назначенный сисадмин подшивает и снимает акт на заявке, править которую ему закрыли (Н8)', async () => {
    const foreign = await ctx.newRequest('h8x');

    // Дверь правки закрыта — с неё и начинаем: без неё «подшивка работает» ничего не доказывает.
    const beforeAssign = await inject(
      'PATCH',
      `/api/v1/service-requests/${foreign.id}`,
      ctx.itAdmin.auth,
      { description: 'Правка до назначения', version: await version(foreign.id) },
    );
    expect(beforeAssign.statusCode, beforeAssign.body).toBe(403);

    // Назначение — рукой «Ведения», как в жизни, и ходы исполнителя после него работают.
    await assignExecutor(foreign.id, ctx.itAdmin.id);
    const started = await inject(
      'PATCH',
      `/api/v1/service-requests/${foreign.id}/start`,
      ctx.itAdmin.auth,
      { version: await version(foreign.id) },
    );
    expect(started.statusCode, started.body).toBe(200);
    expect((started.json() as ServiceRequestDto).status).toBe('in_work');

    const act = await uploadedFile(ctx.itAdmin.id, 'акт-выполненных-работ.pdf');
    const attach = await inject(
      'POST',
      `/api/v1/service-requests/${foreign.id}/files`,
      ctx.itAdmin.auth,
      { fileIds: [act], kind: 'act' },
    );
    expect(attach.statusCode, attach.body).toBe(200);

    const detach = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/service-requests/${foreign.id}/files/${act}`,
      headers: ctx.itAdmin.auth,
    });
    expect(detach.statusCode, detach.body).toBe(200);

    // И правка всё так же закрыта СТОРОНОЙ, а не статусом: назначение открыло работу, а не запись.
    const afterAssign = await inject(
      'PATCH',
      `/api/v1/service-requests/${foreign.id}`,
      ctx.itAdmin.auth,
      { description: 'Правка исполнителем', version: await version(foreign.id) },
    );
    expect(afterAssign.statusCode, afterAssign.body).toBe(403);
    expect(afterAssign.json<{ message: string }>().message).toMatch(/сторона заказчика/u);
  });

  /**
   * Н8, ДВА НАЗВАННЫХ ИСКЛЮЧЕНИЯ: **«Ведение» и администратор чужую заявку правят и удаляют
   * по-прежнему**.
   *
   * Первое — потому что оператор ведёт модуль и распоряжается чужими заявками по должности
   * (Р6: операторский слой с авторским не смешивается); второе — потому что права администратора
   * приходят ролью, а не выдачей, и разбор застрявшего за любую сторону его работа.
   *
   * ВЫДАЧА «ВЕДЕНИЯ» ЗДЕСЬ НЕ ОТМАТЫВАЕТСЯ ОБРАТНО, поэтому случай стоит последним в файле —
   * ровно по той же причине, что и вторая половина Т17 выше. Проверяется он ПЕРЕКЛЮЧЕНИЕМ: тот же
   * человек на той же заявке сперва получает 403, а с набором — 200; отдельный «оператор с самого
   * начала» доказывал бы лишь то, что оператор работает.
   */
  it('«Ведение» и администратор правят и удаляют чужую заявку по-прежнему (Н8)', async () => {
    // — Администратор: заявка чужой площадки, заведённая другим человеком.
    const forAdmin = await ctx.newRequest('h8y');
    const patchAdmin = await inject(
      'PATCH',
      `/api/v1/service-requests/${forAdmin.id}`,
      ctx.admin.auth,
      { description: 'Разбор администратора', version: await version(forAdmin.id) },
    );
    expect(patchAdmin.statusCode, patchAdmin.body).toBe(200);
    const dropAdmin = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/service-requests/${forAdmin.id}`,
      headers: ctx.admin.auth,
    });
    expect(dropAdmin.statusCode, dropAdmin.body).toBe(200);

    // — «Ведение». Заявка ВТОРОЙ площадки: сисадмину-штабу она чужая по обеим половинам правила.
    const foreignBRes = await inject('POST', '/api/v1/service-requests', ctx.customerB.auth, {
      officeEquipmentId: await ctx.newEquipment('h8z', ctx.objectBId),
      description: 'Мнёт бумагу на второй площадке',
      responsibleName: 'Сидоров Сидор Сидорович',
      responsiblePhone: '+79990000012',
    });
    expect(foreignBRes.statusCode, foreignBRes.body).toBe(201);
    const foreignB = (foreignBRes.json() as { request: ServiceRequestDto }).request;

    const denied = await inject(
      'PATCH',
      `/api/v1/service-requests/${foreignB.id}`,
      ctx.itSite.auth,
      { description: 'Правка до выдачи «Ведения»', version: foreignB.version },
    );
    expect(denied.statusCode, denied.body).toBe(403);

    await assignGrant(ctx.itSite.id, ctx.operatorGrantId);
    // Выдача гасит сессии держателя — токен, взятый раньше, уже мёртв.
    ctx.itSite.auth = await login(ctx.itSite.email);

    const patchOperator = await inject(
      'PATCH',
      `/api/v1/service-requests/${foreignB.id}`,
      ctx.itSite.auth,
      { description: 'Правка того, кто ведёт модуль', version: await version(foreignB.id) },
    );
    expect(patchOperator.statusCode, patchOperator.body).toBe(200);

    const dropOperator = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/service-requests/${foreignB.id}`,
      headers: ctx.itSite.auth,
    });
    expect(dropOperator.statusCode, dropOperator.body).toBe(200);
  });
});

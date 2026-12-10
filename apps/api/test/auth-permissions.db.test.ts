import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AUTH_CHANGED_HEADER,
  can,
  PERMISSIONS,
  PORTAL_CSRF_COOKIE,
  PORTAL_SESSION_COOKIE,
  permissionsFor,
  ROLE_ADDON_PERMISSIONS,
  type AccessSubject,
  type AuthUser,
  type Permission,
  type Role,
} from '@technic/contracts';
import { applyMigrations } from '../src/db/migration-journal';
// Только типы: значения этих модулей берутся через `await import` уже после того, как выставлено
// окружение, — конфиг проверяет его при импорте и без него падает.
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';
import type * as SchemaNs from '../src/db/schema';
import { withCookieSession, type CookieSession } from './cookie-session';

/**
 * The server hands out the account's effective permissions (ADR 0106, decision 5; the access
 * restructuring plan §10.1) in every response that sets or renews the session, on a live schema.
 *
 * **Why three responses and not only `/auth/me`.** There is one response builder
 * (`apps/api/src/auth/session-user.ts`), and "the field is there" could be checked with a single
 * request. But each place is a hole of its own: login draws the menu before the first `/auth/me`;
 * password change issues a new session and must refresh access along with it; and after
 * `authVersion + 1` the tab must be able to refresh the whole user, otherwise the server already
 * computes the new way while the menu stays old until a page reload. The builder can stay single
 * while the subject reaches it **truncated**, which is exactly what login and password change did
 * before this step: they read grant codes (for the badges next to the role) and did not read grant
 * permissions at all. Only a request to each route catches that.
 *
 * **Since stage 1b (ADR 0261) `/auth/refresh` is not among them.** It no longer answers a user at
 * all, and the way the tab learns of a rights change is `X-Auth-Changed` on any response and then
 * `/auth/me` (decision 7); the tests below read the rights that way. Every request is made as the
 * cookie client makes it, with the session and CSRF cookies.
 *
 * **Зачем база.** Права наборов считает SQL (`grantPermissionsExpr`) с гейтом совместимости по роли,
 * и собранный администратором набор существует только в таблицах — ни роль, ни пометки о нём не
 * рассказывают. На подменах «субъект пришёл целиком» неотличимо от «пришёл без наборов»: оба ответа
 * выглядят как список прав роли.
 *
 * **Чего этот файл не проверяет.** Сами выражения чтения — `user-grants-read.db.test.ts`, состав
 * системных наборов — `grants-catalog.db.test.ts`, привязку прав к маршрутам — `access-matrix`.
 * Здесь только ответы сессии: что в них есть список, что он равен `permissionsFor` для полного
 * субъекта и что порядок в нём словарный.
 *
 * Запуск (миграции тест накатывает сам):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:5433/technic_archive_test \
 *     npx vitest run apps/api/test/auth-permissions.db.test.ts
 *
 * Без `TEST_DATABASE_URL` файл пропускается — как и остальные `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;

/**
 * Метка своих строк: уборка идёт по ней, а не «по последним строкам». Префикс общий на все прогоны
 * — упавший прогон обязан убираться следующим, а не копить учётки в общей базе.
 */
const PREFIX = 'db-auth-permissions';
/** Уникальный хвост прогона: адрес занимает действующая учётка, и два прогона не должны спорить. */
const RUN = `${Date.now().toString(36)}${randomUUID().slice(0, 4)}`;

/** Приметы адреса и ФИО в пароль попадать не должны (`passwordIdentityIssue` при регистрации). */
const PASSWORD = 'db-session-secret-123';
const NEW_PASSWORD = 'db-session-secret-456';

/** Системный набор оргтехники, заведённый миграцией 0145: его состав тест не переписывает. */
const OPERATOR = 'office_equipment_operator';

/**
 * Право, которого роль `shtab` не имеет ни от должности, ни от системного набора оргтехники, —
 * им и проверяется, что набор доехал до ответа. Журнал путевых листов выбран намеренно: площадочным
 * ролям его не выдают (ADR 0037 — в листе персональные данные водителя), и «пришло от роли» тут
 * невозможно спутать с «пришло от набора».
 */
const ASSEMBLED_PERMISSION: Permission = 'waybills.read';

/**
 * Право, снятое из словаря выкатом, — так выглядит сирота в `grant_permissions`. Лежит в собранном
 * наборе рядом с настоящим: ответ обязан остаться списком `Permission`, а не «тем, что нашлось в
 * базе». Строгое равенство с `permissionsFor` ниже это и сторожит.
 */
const RETIRED_PERMISSION = 'officeEquipment.retire';

interface Ctx {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  schema: typeof SchemaNs;
  closeDb: () => Promise<void>;
  /** Автор выдачи: `user_grants.granted_by` ссылается на живую учётку. */
  adminId: string;
}

let ctx: Ctx;
let seq = 0;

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
  // Письма здесь ни при чём: смена пароля уведомляет владельца ящика, и с выключенной почтой
  // операция состоится без письма — от него она не зависит.
  process.env.MAIL_ENABLED = 'false';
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

/**
 * Уборка своих строк — и перед прогоном тоже. Записи журнала уходят первыми: вход и смена пароля
 * пишут в `audit_log`, где `entity_id` текстовый и каскадом не убирается. Остальное каскадом от
 * `users` (сессии и назначения объявлены `ON DELETE CASCADE`), а свой набор — после учёток:
 * `user_grants.grant_id` стоит под RESTRICT и выданный набор не удаляется.
 */
async function cleanup(db: typeof AppDb): Promise<void> {
  await db.execute(sql`DELETE FROM audit_log WHERE entity_type = 'user' AND entity_id IN (
    SELECT id::text FROM users WHERE email LIKE ${`${PREFIX}%`})`);
  await db.execute(sql`DELETE FROM users WHERE email LIKE ${`${PREFIX}%`}`);
  await db.execute(sql`DELETE FROM grants WHERE code LIKE ${`${PREFIX}%`}`);
}

/**
 * Учётка с настоящим паролем: предмет проверки — ответы входа, и хеш здесь обязан быть живым.
 * Заводится вставкой, а не маршрутом учёток: маршрут проверяет совместимость наборов с ролью, а
 * сюда нужен и собранный набор, которого форма не примет.
 */
async function newUser(role: Role): Promise<{ id: string; email: string }> {
  seq += 1;
  const email = `${PREFIX}-${RUN}-${seq}@example.invalid`;
  const { hashPassword } = await import('../src/auth/password');
  const [created] = await ctx.db
    .insert(ctx.schema.users)
    .values({
      email,
      lastName: 'Тестовый',
      firstName: 'Держатель',
      middleName: `Сессионный ${seq}`,
      passwordHash: await hashPassword(PASSWORD),
      role,
      isActive: true,
      emailVerifiedAt: new Date(),
    })
    .returning({ id: ctx.schema.users.id });
  return { id: created!.id, email };
}

/** Набор, собранный администратором: не системный — ровно такие и собирает конструктор. */
async function newAssembledGrant(roles: Role[], permissions: string[]): Promise<string> {
  seq += 1;
  const [created] = await ctx.db
    .insert(ctx.schema.grants)
    .values({
      code: `${PREFIX}-${RUN}-${seq}`,
      name: `Собранный набор ${seq}`,
      isSystem: false,
    })
    .returning({ id: ctx.schema.grants.id });
  const grantId = created!.id;
  await ctx.db.insert(ctx.schema.grantRoles).values(roles.map((role) => ({ grantId, role })));
  await ctx.db
    .insert(ctx.schema.grantPermissions)
    .values(permissions.map((permission) => ({ grantId, permission })));
  return grantId;
}

/** Идентификатор системного набора по коду — его завела миграция, а не тест. */
async function systemGrantId(code: string): Promise<string> {
  const [row] = await ctx.db
    .select({ id: ctx.schema.grants.id })
    .from(ctx.schema.grants)
    .where(sql`${ctx.schema.grants.code} = ${code}`);
  if (!row) throw new Error(`В базе нет системного набора «${code}»`);
  return row.id;
}

/** Выдача набора. Напрямую: двойная запись умеет только надстройки, а проверяются ответы сессии. */
async function assign(userId: string, grantId: string): Promise<void> {
  await ctx.db
    .insert(ctx.schema.userGrants)
    .values({ userId, grantId, grantedBy: ctx.adminId, origin: 'manual' });
}

/**
 * Свой адрес на каждый запрос: ручки входа ограничены десятью попытками в минуту с адреса, а этот
 * файл только их и дёргает. Без разных адресов прогон упирался бы в 429 на середине.
 */
let requestNo = 0;
function nextAddress(): string {
  requestNo += 1;
  return `10.${(requestNo >> 16) & 0xff}.${(requestNo >> 8) & 0xff}.${requestNo & 0xff}`;
}

/** The answer of login and change-password: the user only, the session is in the cookies. */
interface SessionResponse {
  user: AuthUser;
}

interface LoggedIn extends SessionResponse {
  /** What the browser holds after login: the session cookie and the CSRF cookie with its header. */
  session: CookieSession;
}

/** The cookies the answer set, as the cookie client would send them back. */
function sessionOf(cookies: { name: string; value: string }[]): CookieSession {
  const byName = new Map(cookies.map((c) => [c.name, c.value]));
  return withCookieSession(
    {
      sessionToken: byName.get(PORTAL_SESSION_COOKIE) ?? '',
      csrfToken: byName.get(PORTAL_CSRF_COOKIE) ?? '',
    },
    false,
  );
}

async function login(email: string, password = PASSWORD): Promise<LoggedIn> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    remoteAddress: nextAddress(),
    payload: { email, password },
  });
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json<SessionResponse>();
  return { ...body, session: sessionOf(res.cookies as { name: string; value: string }[]) };
}

async function me(session: CookieSession): Promise<AuthUser> {
  const res = await ctx.app.inject({
    method: 'GET',
    url: '/api/v1/auth/me',
    remoteAddress: nextAddress(),
    ...session.auth(),
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<AuthUser>();
}

async function changePassword(session: CookieSession): Promise<SessionResponse> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/change-password',
    remoteAddress: nextAddress(),
    ...session.auth(),
    payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<SessionResponse>();
}

/**
 * The one bump of `auth_version` that revokes no session — what restoring an account from the archive
 * does (ADR 0261, decision 7) — so the session stays alive and the tab has to learn of it by the signal.
 */
async function bumpAuthVersion(userId: string): Promise<void> {
  await ctx.db.execute(sql`UPDATE users SET auth_version = auth_version + 1 WHERE id = ${userId}`);
}

/**
 * Ожидаемый список — независимый счёт по контрактам: субъект собирается из того, что тест **сам
 * завёл** (роль и права выданного набора), а не читается тем же выражением, что и сервер. Сверять
 * ответ с повторным вызовом серверного запроса значило бы проверять запрос сам собой.
 */
function expected(subject: AccessSubject): Permission[] {
  return [...permissionsFor(subject)];
}

describe.skipIf(!DB_URL)('ответы сессии отдают эффективные права учётки (живая схема)', () => {
  beforeAll(async () => {
    prepareEnv(DB_URL!);
    await migrate(DB_URL!);

    const { db, closeDb } = await import('../src/db/client');
    const schema = await import('../src/db/schema');
    await cleanup(db);

    const { buildApp } = await import('../src/app');
    const app = await buildApp();
    await app.ready();

    ctx = { app, db, schema, closeDb, adminId: '' };
    ctx.adminId = (await newUser('admin')).id;

    // Системный набор завела миграция 0145. Если его нет — сломан не тест, а накат: пусть это будет
    // видно здесь, а не в чужом ожидании.
    await systemGrantId(OPERATOR);
  }, 180_000);

  afterAll(async () => {
    if (!ctx) return;
    await cleanup(ctx.db);
    await ctx.app.close();
    await ctx.closeDb();
  });

  /**
   * Вход. До первого `/auth/me` портал уже рисует меню по этому ответу, поэтому список обязан быть
   * здесь. Сверяется с `permissionsFor` для роли — то есть ровно с тем, что портал считал бы сам,
   * пока умел это делать.
   */
  it('вход отдаёт права, совпадающие с permissionsFor для этой учётки', async () => {
    const { email } = await newUser('shtab');
    const { user } = await login(email);

    expect(user.permissions).toEqual(expected({ role: 'shtab' }));
    // Пустой список — не тот же ответ: у роли без прав он тоже пустой, и равенство выше сошлось бы
    // на двух пустых массивах, ничего не проверив.
    expect(user.permissions.length).toBeGreaterThan(0);
    // Поля, которые портал читает сегодня, остались на месте: новый список ничего не заменяет.
    expect(user.role).toBe('shtab');
    expect(user.addons).toEqual([]);
  });

  it('/auth/me отдаёт тот же список, что и вход', async () => {
    const { email } = await newUser('shtab');
    const { session, user } = await login(email);

    const current = await me(session);
    expect(current.permissions).toEqual(expected({ role: 'shtab' }));
    // Ровно тот же список, а не «тоже правильный»: два ответа собирает один сборщик, и разойтись
    // они могут только субъектом — то есть тем, что один из путей читает не всё.
    expect(current.permissions).toEqual(user.permissions);
  });

  /**
   * The successor of the old `refresh` case (ADR 0261, decisions 7 and 10). After 1b `/auth/refresh`
   * answers no user at all, so a rights change reaches the tab another way: the response of ANY
   * request carries `X-Auth-Changed: 1`, and the tab re-reads `/auth/me`, which must hand out the
   * rights the server now computes — including a set granted in between. Without that the menu would
   * stay old until a page reload, which is what the old `refresh` case guarded against.
   */
  it('after an auth_version bump the signal fires and /auth/me hands out the new rights', async () => {
    const holder = await newUser('shtab');
    const { session, user } = await login(holder.email);
    expect(user.permissions).toEqual(expected({ role: 'shtab' }));

    // A grant arrives together with a bump that revokes no session (the restore path).
    await assign(holder.id, await systemGrantId(OPERATOR));
    await bumpAuthVersion(holder.id);

    const other = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/objects',
      remoteAddress: nextAddress(),
      ...session.auth(),
    });
    expect(other.statusCode, other.body).toBe(200);
    expect(other.headers[AUTH_CHANGED_HEADER.toLowerCase()]).toBe('1');

    const grantPermissions = [...ROLE_ADDON_PERMISSIONS[OPERATOR]];
    const current = await me(session);
    expect(current.permissions).toEqual(expected({ role: 'shtab', grantPermissions }));
    expect(current.permissions).not.toEqual(user.permissions);
    // The report stopped the signal.
    const again = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/objects',
      remoteAddress: nextAddress(),
      ...session.auth(),
    });
    expect(again.headers[AUTH_CHANGED_HEADER.toLowerCase()]).toBeUndefined();
  });

  it('/auth/refresh no longer hands out a user: 401 whatever the request carries', async () => {
    const { email } = await newUser('shtab');
    const { session } = await login(email);
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      remoteAddress: nextAddress(),
      ...session.auth({ csrf: false }),
    });
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toContain('permissions');
  });

  it('смена пароля отдаёт права вместе с новой сессией', async () => {
    const { email } = await newUser('shtab');
    const { session, user } = await login(email);

    const changed = await changePassword(session);
    expect(changed.user.permissions).toEqual(expected({ role: 'shtab' }));
    expect(changed.user.permissions).toEqual(user.permissions);
    // Ответ смены пароля правит одно поле пользователя — и только его.
    expect(changed.user.mustChangePassword).toBe(false);
  });

  /**
   * Системный набор оргтехники. Состав берётся из `ROLE_ADDON_PERMISSIONS`, а не переписывается
   * списком: миграция 0145 копировала его один в один, и на равенстве этих двух наборов держится
   * обещание «переключение источника прав живым учёткам ничего не меняет».
   */
  it('выданный системный набор оргтехники добавляет свои права в список', async () => {
    const holder = await newUser('shtab');
    await assign(holder.id, await systemGrantId(OPERATOR));

    const { user } = await login(holder.email);
    const grantPermissions = [...ROLE_ADDON_PERMISSIONS[OPERATOR]];
    expect(user.permissions).toEqual(expected({ role: 'shtab', grantPermissions }));
    expect(user.permissions).toEqual(expect.arrayContaining(grantPermissions));
    // Пометка рядом с ролью пришла тем же ответом: список прав её не заменяет — она отвечает на
    // «что учётке выдано», а список на «что учётка может».
    expect(user.addons).toEqual([OPERATOR]);
  });

  it('учётке без набора права набора не приходят', async () => {
    const { email } = await newUser('shtab');

    const { user } = await login(email);
    /*
     * Перебирается СОБСТВЕННЫЙ ВКЛАД набора, а не весь его состав, и это следствие
     * самодостаточности (план `docs/office-equipment-access-profiles-plan.md`, Р4; миграция 0261).
     * С неё в составе лежат чтение справочника и круг заказчика по заявке — то, что роль `shtab`
     * даёт и сама, — и утверждение «ни одного права набора у учётки без набора» стало бы ложным на
     * ровном месте: права там, но пришли они должностью, а не выдачей.
     *
     * Разница считается по правам самой роли, а не списком-копией: копия разъехалась бы с составом
     * молча, а весь смысл случая — в том, что выдача НИЧЕГО не добавила.
     */
    const own = ROLE_ADDON_PERMISSIONS[OPERATOR].filter(
      (permission) => !can({ role: 'shtab' }, permission),
    );
    // Пустой перебор прошёл бы молча и ничего не доказал: у набора обязан быть свой вклад, ради него
    // он и выдаётся.
    expect(own.length).toBeGreaterThan(0);
    for (const permission of own) {
      expect(user.permissions, `право набора у учётки без набора: ${permission}`).not.toContain(
        permission,
      );
    }
  });

  /**
   * **The main claim of the file.** A grant assembled by an administrator tells nothing about itself
   * through the role or the marks: its code is not a system one, it does not reach `addons`
   * (`systemAddonsOf`), and it can be seen only by reading the rights of the grants. Every session
   * response is checked: there is one builder, but three different readers assemble the subject for
   * it (login, principal, change-password), and a truncated subject gives no error, only a shorter
   * list — a section hidden in the portal from a person whose server allows it.
   *
   * Before this step login and change-password read only the grant codes, and exactly this case
   * would have failed there while `/auth/me` answered correctly.
   */
  it('собранный набор доходит до всех ответов сессии', async () => {
    const holder = await newUser('shtab');
    const grantId = await newAssembledGrant(['shtab'], [ASSEMBLED_PERMISSION, RETIRED_PERMISSION]);
    await assign(holder.id, grantId);

    // Сирота из состава набора в список не попадает и равенства не ломает: `permissionsFor` знает
    // только словарь, а читатель на границе «база → код» отсекает всё, чего в нём нет.
    const list = expected({ role: 'shtab', grantPermissions: [ASSEMBLED_PERMISSION] });
    expect(list).toContain(ASSEMBLED_PERMISSION);

    const { session, user } = await login(holder.email);
    expect(user.permissions, 'вход').toEqual(list);
    expect((await me(session)).permissions, '/auth/me').toEqual(list);
    // Change-password goes last: it ends the issued sessions, and the earlier cookies are no good
    // after it.
    expect((await changePassword(session)).user.permissions, 'смена пароля').toEqual(list);

    // Пометок у собранного набора нет — иначе «пришло от набора» было бы неотличимо от «пришло от
    // надстройки», и утверждение выше проверяло бы не тот источник.
    expect(user.addons).toEqual([]);
  });

  /**
   * The order is the dictionary's (`PERMISSIONS`): neither alphabetical nor the one in which the
   * database returned the rights. A client will compare lists (did the menu change after the rights
   * changed), and an unstable order makes such a comparison falsely positive: the same members in
   * different arrays.
   *
   * Checked from both sides. Equality with `PERMISSIONS.filter(...)` could come out by accident, so
   * the inequality with the alphabetical order stands next to it, and the alphabet itself is
   * compared with the dictionary so that the claim is not empty on a role where the two orders
   * happen to coincide.
   */
  it('порядок прав в ответе словарный, а не алфавитный', async () => {
    const holder = await newUser('shtab');
    await assign(holder.id, await systemGrantId(OPERATOR));
    const subject: AccessSubject = {
      role: 'shtab',
      grantPermissions: [...ROLE_ADDON_PERMISSIONS[OPERATOR]],
    };

    const { user } = await login(holder.email);
    expect(user.permissions).toEqual(PERMISSIONS.filter((permission) => can(subject, permission)));

    const alphabetical = [...user.permissions].sort();
    // Страж самой проверки: на субъекте, где алфавит и словарь совпадают, неравенство ниже не
    // значило бы ничего.
    expect(alphabetical, 'алфавит и словарь на этом субъекте совпали').not.toEqual(
      user.permissions,
    );
    expect(user.permissions).not.toEqual(alphabetical);
  });
});

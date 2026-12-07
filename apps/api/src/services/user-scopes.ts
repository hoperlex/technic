import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import {
  COUNTERPARTY_SCOPED_ROLES,
  DEPARTMENT_SCOPED_ROLES,
  isDepartmentScopedRole,
  isPermission,
  roleLabels,
  setPermissionsDroppedFor,
  SYSTEM_GRANT_CODES,
  type DepartmentHeadRefDto,
  type GrantOrigin,
  type Permission,
  type Role,
  type RoleAddon,
  type UserApprovalDepartmentRefDto,
  type UserDepartmentRefDto,
  type UserGrantRefDto,
  type UserObjectRefDto,
} from '@technic/contracts';
import { db } from '../db/client';
import {
  constructionObjects,
  departmentConstructionObjects,
  departments,
  grantPermissions,
  grantRoles,
  grants,
  userApprovalDepartments,
  userConstructionObjects,
  userDepartments,
  userGrants,
  users,
} from '../db/schema';
import { err } from '../lib/errors';
import { revokeAllForUsersTx } from '../auth/sessions';

// Account scope: objects (ADR 0039) or departments (ADR 0040), two many-to-many links "account ↔
// unit". A separate service rather than part of routes/users.ts, for the same reason as the "object ↔
// operator" link: the set is edited from more than one place (departments also from the directory
// card), and the sync rules must be the same from either side.
//
// Role add-ons (ADR 0086) live here too: they do not change the scope, but they are read and synced
// the same way and in the same places — the principal on every request and the account card.
//
// The add-ons have moved into assignable grants (ADR 0106, five expand/contract steps, finished by
// step 1e). Access is computed from `user_grants` (`grantCodesExpr`, `grantPermissionsExpr`,
// `grantCodesByUserIds`, `grantPermissionsByUserIds` — read by the principal, sign-in and the account
// registry), and the only writer of assignments is `applyAddonGrants`. The former `user_role_addons`
// table and its `role_addon` type are dropped by the step 1e migration: a version that still reads
// them (1c and older) cannot run on this schema, only 1d can. The `addons` path stays outwardly the
// same: the portal sends the same set, and granting through it still grants and revokes rights.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Читателю транзакция не нужна: наборы учёток спрашивают и вне правки (список учёток, карточка). */
type Reader = Tx | typeof db;

/**
 * Объекты учётки одним выражением — для запросов, которые и так отдают строку пользователя
 * целиком (принципал на каждом запросе, вход, смена пароля). Подзапросом, а не join'ом с
 * группировкой: размножать строку пользователя по числу его объектов ради одного массива незачем.
 *
 * Требует, чтобы в запросе участвовала таблица `users` — выражение ссылается на её `id`.
 */
export const constructionObjectIdsExpr = sql<string[]>`(
  SELECT coalesce(array_agg(uco.construction_object_id), '{}')
  FROM user_construction_objects uco
  WHERE uco.user_id = ${users.id}
)`;

/**
 * Объекты учёток одним запросом: список пользователей не должен порождать запрос на строку.
 *
 * **Читатель приходит параметром, но последним и с умолчанием** — в отличие от `grantCodesByUserIds`,
 * где он стоит первым. Причина в порядке появления: область читают из десятка мест списками, и
 * переставить их все ради единообразия значило бы тронуть код, к правке отношения не имеющий.
 * Умолчание `db` оставляет эти вызовы как есть.
 *
 * Зачем читатель понадобился: правка учётки собирает карточку «после» **внутри своей ещё не
 * закоммиченной транзакции** — журнал доступа пишется той же транзакцией (план «полномочия в окне
 * учётки», §5.1), а перечень изменений считается по этой карточке. Снятая мимо транзакции, она
 * описывала бы состояние «до», и журнал молчал бы ровно о том, что правка изменила.
 */
export async function objectsByUserIds(
  userIds: string[],
  reader: Reader = db,
): Promise<Map<string, UserObjectRefDto[]>> {
  const map = new Map<string, UserObjectRefDto[]>();
  if (userIds.length === 0) return map;
  const rows = await reader
    .select({
      userId: userConstructionObjects.userId,
      id: constructionObjects.id,
      code: constructionObjects.code,
      name: constructionObjects.name,
    })
    .from(userConstructionObjects)
    .innerJoin(
      constructionObjects,
      eq(userConstructionObjects.constructionObjectId, constructionObjects.id),
    )
    .where(inArray(userConstructionObjects.userId, userIds))
    .orderBy(constructionObjects.name);
  for (const row of rows) {
    const list = map.get(row.userId) ?? [];
    list.push({ id: row.id, code: row.code, name: row.name });
    map.set(row.userId, list);
  }
  return map;
}

/** Текущий набор объектов учётки — нужен, чтобы понять, менялась ли область (отзыв токенов). */
export async function objectIdsOfUser(tx: Tx, userId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: userConstructionObjects.constructionObjectId })
    .from(userConstructionObjects)
    .where(eq(userConstructionObjects.userId, userId));
  return rows.map((r) => r.id);
}

/**
 * Неактивный объект пропускаем: привязка описывает зону ответственности, а не готовность
 * принимать заявки прямо сейчас — деактивация объекта не должна молча обрезать область учётки.
 */
async function assertAllObjectsExist(tx: Tx, objectIds: string[]): Promise<void> {
  if (objectIds.length === 0) return;
  const rows = await tx
    .select({ id: constructionObjects.id })
    .from(constructionObjects)
    .where(inArray(constructionObjects.id, objectIds));
  if (rows.length !== new Set(objectIds).size) {
    throw err.badRequest('Объект не найден', { constructionObjectIds: 'Объект не найден' });
  }
}

/**
 * Заменяет набор объектов учётки целиком (приём из replaceObjectOperators): клиент присылает то,
 * что должно остаться, сервер считает разницу. Возвращает `true`, если набор изменился, — по
 * этому ответу маршрут решает, гасить ли выданные токены: сменившаяся область меняет и то, какие
 * заявки учётке видны.
 */
export async function replaceUserObjects(
  tx: Tx,
  userId: string,
  objectIds: string[],
  actorUserId: string,
): Promise<boolean> {
  const ids = [...new Set(objectIds)];
  await assertAllObjectsExist(tx, ids);
  const before = new Set(await objectIdsOfUser(tx, userId));
  const changed = before.size !== ids.length || ids.some((id) => !before.has(id));
  if (!changed) return false;

  await tx.delete(userConstructionObjects).where(eq(userConstructionObjects.userId, userId));
  if (ids.length > 0) {
    await tx
      .insert(userConstructionObjects)
      .values(
        ids.map((constructionObjectId) => ({
          userId,
          constructionObjectId,
          createdBy: actorUserId,
        })),
      )
      .onConflictDoNothing();
  }
  return true;
}

/** Отделы учётки одним выражением — рядом с объектами и по той же причине (ADR 0040). */
export const departmentIdsExpr = sql<string[]>`(
  SELECT coalesce(array_agg(ud.department_id), '{}')
  FROM user_departments ud
  WHERE ud.user_id = ${users.id}
)`;

/**
 * Площадки отделов учётки (ADR 0062, кардинальность — ADR 0144) — производная область: в её
 * пределах роль отдела ведёт вывоз мусора. Считается из справочника, а не хранится у учётки:
 * объекты задаются отделу, и второе хранилище разошлось бы с ним при первой же правке.
 *
 * **The source is the link table `department_construction_objects`, not the column
 * `departments.construction_object_id`.** A department has as many sites as it needs (ADR 0144,
 * decision 1); the column is a leftover that no code writes since stage 9 release A and that its own
 * release drops, so reading it would give a stale or empty scope. The access mechanics did not change
 * by a line: `Principal.departmentObjectIds` was an array from the start, only its source changed
 * (ADR 0144, decision 3).
 *
 * `DISTINCT`: два отдела учётки могут стоять на одной площадке, и дубль в наборе означал бы
 * лишнее значение в `IN` и лишнюю строку в токене — не ошибку, но и не правду о числе объектов.
 *
 * `ORDER BY` внутри агрегата — не косметика. Порядок строк без него определяет план запроса, а не
 * запрос, и один и тот же принципал приходил бы с одинаковым набором в разном порядке: `/auth/me`
 * менял бы ответ от запроса к запросу, ломая сравнение снимков на клиенте и в тестах, а разница
 * «набор изменился» считалась бы по перестановке. Сортировка по самому идентификатору, а не по
 * коду или имени объекта: набор уходит в `IN` и в токен, где человеку он не показывается, а
 * join ради порядка стоил бы запросом на каждом обращении к принципалу.
 */
export const departmentObjectIdsExpr = sql<string[]>`(
  SELECT coalesce(
    array_agg(DISTINCT dco.construction_object_id ORDER BY dco.construction_object_id),
    '{}'
  )
  FROM user_departments ud
  JOIN department_construction_objects dco ON dco.department_id = ud.department_id
  WHERE ud.user_id = ${users.id}
)`;

/**
 * Отделы учёток одним запросом — то же, что objectsByUserIds, второй осью.
 *
 * Признак руководителя идёт той же строкой (`is_head`, миграция 0149), потому что он и лежит в ней:
 * это единственное чтение отделов учётки, и без признака портал спрашивал бы «руководит ли» с
 * другой стороны связи — вторым запросом в справочник, который выключенные отделы не отдаёт.
 *
 * Читатель — последним параметром с умолчанием, по причине из `objectsByUserIds`: обе оси области
 * читаются вместе, и разными способами их читать нельзя.
 */
export async function departmentsByUserIds(
  userIds: string[],
  reader: Reader = db,
): Promise<Map<string, UserDepartmentRefDto[]>> {
  const map = new Map<string, UserDepartmentRefDto[]>();
  if (userIds.length === 0) return map;
  const rows = await reader
    .select({
      userId: userDepartments.userId,
      id: departments.id,
      code: departments.code,
      name: departments.name,
      isHead: userDepartments.isHead,
    })
    .from(userDepartments)
    .innerJoin(departments, eq(userDepartments.departmentId, departments.id))
    .where(inArray(userDepartments.userId, userIds))
    .orderBy(departments.name);
  for (const row of rows) {
    const list = map.get(row.userId) ?? [];
    list.push({ id: row.id, code: row.code, name: row.name, isHead: row.isHead });
    map.set(row.userId, list);
  }
  return map;
}

/** Текущий набор отделов учётки — по нему видно, менялась ли область (отзыв токенов). */
export async function departmentIdsOfUser(tx: Tx, userId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: userDepartments.departmentId })
    .from(userDepartments)
    .where(eq(userDepartments.userId, userId));
  return rows.map((r) => r.id);
}

async function assertAllDepartmentsExist(
  tx: Tx,
  departmentIds: string[],
  field: 'departmentIds' | 'approvalDepartmentIds' = 'departmentIds',
): Promise<void> {
  if (departmentIds.length === 0) return;
  const rows = await tx
    .select({ id: departments.id })
    .from(departments)
    .where(inArray(departments.id, departmentIds));
  if (rows.length !== new Set(departmentIds).size) {
    throw err.badRequest('Отдел не найден', { [field]: 'Отдел не найден' });
  }
}

/**
 * Заменяет набор отделов учётки целиком; возвращает `true`, если он изменился.
 *
 * **Идёт разницей, а не «снести и вставить заново», — и это требование признака руководителя**
 * (`is_head`, миграция 0149). У объектов разницы не нужно: в строке связи нет ничего, кроме самой
 * связи. У отделов с этапа 5 реформы (§11.1 плана) в строке живёт ответ карточки справочника
 * «кто здесь главный», и пересоздание строки при добавлении соседнего отдела снимало бы
 * руководство молча — правкой, которая его не касалась. Оставшиеся связи поэтому не трогаются
 * вовсе: признак, автор и время привязки у них те же, что были.
 *
 * Отдел, ушедший из набора, уносит и руководство: человек в отделе больше не состоит, а
 * «руководитель отдела, к которому не привязан» — состояние, которого в предметной области нет.
 */
export async function replaceUserDepartments(
  tx: Tx,
  userId: string,
  departmentIds: string[],
  actorUserId: string,
): Promise<boolean> {
  const ids = [...new Set(departmentIds)];
  await assertAllDepartmentsExist(tx, ids);
  const before = new Set(await departmentIdsOfUser(tx, userId));
  const toRemove = [...before].filter((id) => !ids.includes(id));
  const toAdd = ids.filter((id) => !before.has(id));
  if (toRemove.length === 0 && toAdd.length === 0) return false;

  if (toRemove.length > 0) {
    await tx
      .delete(userDepartments)
      .where(
        and(eq(userDepartments.userId, userId), inArray(userDepartments.departmentId, toRemove)),
      );
  }
  if (toAdd.length > 0) {
    await tx
      .insert(userDepartments)
      // `isHead` не проставляется: из карточки учётки задают участие в отделе, а не руководство им
      // (его назначают из карточки отдела). Умолчание колонки — `false`.
      .values(toAdd.map((departmentId) => ({ userId, departmentId, createdBy: actorUserId })))
      .onConflictDoNothing();
  }
  return true;
}

/*
 * ── Visa departments (ADR 0245) ──────────────────────────────────────────────────────────────────
 *
 * Where a visa that an axis-less role received from a grant acts. Not a scope axis: the account is
 * not a member of these departments and keeps the visibility of its role. The derived sites follow
 * the department directory on every request, as `departmentObjectIdsExpr` does for members.
 */

/** Visa departments of the account as one expression — read with the principal on every request. */
export const approvalDepartmentIdsExpr = sql<string[]>`(
  SELECT coalesce(array_agg(uad.department_id ORDER BY uad.department_id), '{}')
  FROM user_approval_departments uad
  WHERE uad.user_id = ${users.id}
)`;

/**
 * Sites of the visa departments — derived from `department_construction_objects` exactly as
 * `departmentObjectIdsExpr` derives the sites of member departments, with the same `DISTINCT` and
 * the same ordering, for the same reasons (one site under two departments; a stable `/auth/me`).
 */
export const approvalDepartmentObjectIdsExpr = sql<string[]>`(
  SELECT coalesce(
    array_agg(DISTINCT dco.construction_object_id ORDER BY dco.construction_object_id),
    '{}'
  )
  FROM user_approval_departments uad
  JOIN department_construction_objects dco ON dco.department_id = uad.department_id
  WHERE uad.user_id = ${users.id}
)`;

/** Visa departments of a list of accounts in one query, for the account list and card. */
export async function approvalDepartmentsByUserIds(
  userIds: string[],
  reader: Reader = db,
): Promise<Map<string, UserApprovalDepartmentRefDto[]>> {
  const map = new Map<string, UserApprovalDepartmentRefDto[]>();
  if (userIds.length === 0) return map;
  const rows = await reader
    .select({
      userId: userApprovalDepartments.userId,
      id: departments.id,
      code: departments.code,
      name: departments.name,
    })
    .from(userApprovalDepartments)
    .innerJoin(departments, eq(userApprovalDepartments.departmentId, departments.id))
    .where(inArray(userApprovalDepartments.userId, userIds))
    .orderBy(departments.name);
  for (const row of rows) {
    const list = map.get(row.userId) ?? [];
    list.push({ id: row.id, code: row.code, name: row.name });
    map.set(row.userId, list);
  }
  return map;
}

/** Current visa departments of the account: the edit compares with them to bump `authVersion`. */
export async function approvalDepartmentIdsOfUser(tx: Tx, userId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: userApprovalDepartments.departmentId })
    .from(userApprovalDepartments)
    .where(eq(userApprovalDepartments.userId, userId));
  return rows.map((r) => r.id);
}

/**
 * Replaces the visa departments of the account; returns `true` when the set changed. Delete and
 * insert, as for objects: the link row carries nothing but the link itself.
 */
export async function replaceUserApprovalDepartments(
  tx: Tx,
  userId: string,
  departmentIds: string[],
  actorUserId: string,
): Promise<boolean> {
  const ids = [...new Set(departmentIds)];
  await assertAllDepartmentsExist(tx, ids, 'approvalDepartmentIds');
  const before = new Set(await approvalDepartmentIdsOfUser(tx, userId));
  const changed = before.size !== ids.length || ids.some((id) => !before.has(id));
  if (!changed) return false;

  await tx.delete(userApprovalDepartments).where(eq(userApprovalDepartments.userId, userId));
  if (ids.length > 0) {
    await tx
      .insert(userApprovalDepartments)
      .values(ids.map((departmentId) => ({ userId, departmentId, createdBy: actorUserId })))
      .onConflictDoNothing();
  }
  return true;
}

/*
 * ── Reading assignable grants (ADR 0106) ──────────────────────────────────────────────────────────
 *
 * The expressions below are the only source of granted rights: the principal reads them on every
 * request (`auth/principal.ts`), as do sign-in with password change (`routes/auth.ts`) and the
 * account registry (`routes/users.ts`). Their own db test (`user-grants-read.db.test.ts`) is the only
 * place where the role gate, the `deleted_at` filter and the orphan right are all visible.
 */

/**
 * Grant codes of an account as one expression, next to the objects and departments: the principal is
 * read on every request, and multiplying the user row for a set of a few values is pointless.
 *
 * `deleted_at IS NULL` — единственный фильтр здесь и стоит он на **наборе**, а не на назначении:
 * мягко удалённый набор перестаёт действовать у всех держателей сразу, а строки `user_grants`
 * остаются — реестр выдач обязан объяснять прошлые назначения (`grant_id` под RESTRICT именно
 * ради этого).
 *
 * Ordered by code: the answer must not reorder with the order in which grants were issued. The
 * add-on marks next to the role are ordered by the dictionary instead (`systemAddonsOf`): the old
 * add-ons were ordered by enum declaration, and the alphabet of codes would swap the two marks for no
 * reason. No `::text` cast is needed: the grant code is `text` in the database, not a user enum.
 *
 * Совместимости с ролью выражение не спрашивает намеренно: коды отвечают на «что учётке выдано», и
 * витрина обязана показывать выданный набор даже тогда, когда роль сменили и права он больше не
 * даёт. Гейт по роли стоит там, где считаются права (`grantPermissionsExpr`).
 *
 * **`${users}.id`, а не `${users.id}`, и это не стилевая мелочь.** Столбец, подставленный в шаблон
 * `sql`, drizzle печатает по-разному в зависимости от **внешнего** запроса: в выборке из одной
 * таблицы он снимает квалификатор и оставляет голое `"id"` (`buildSelection`, `isSingleTable`), а
 * при первом же join'е возвращает `"users"."id"`. Соседним выражениям это сходило с рук — в их
 * подзапросах одна таблица и столбца `id` в ней нет вовсе, — а здесь голое `"id"` попадает в область
 * видимости, где `id` есть и у `user_grants`, и у `grants`: Postgres отвечает «column reference "id"
 * is ambiguous». Имя таблицы drizzle не переписывает никогда, поэтому ссылка наружу собирается из
 * него, а на выбор квалификатора чтением уже не влияет ничто.
 */
export const grantCodesExpr = sql<string[]>`(
  SELECT coalesce(array_agg(g.code ORDER BY g.code), '{}')
  FROM user_grants ug
  JOIN grants g ON g.id = ug.grant_id
  WHERE ug.user_id = ${users}.id AND g.deleted_at IS NULL
)`;

/**
 * The condition "this set permission applies to its holder's role" — `setPermissionApplies` of the
 * contracts written as SQL (owner decision of 07.12.2026 on O16). Every query that computes the
 * permissions a set gives an account carries it: the principal (`grantPermissionsExpr`), the
 * account list, the recount after a set edit and the mailing audience. One list from the contracts,
 * so `can`, the session's permission list, the access fingerprint and the audience of a schedule
 * cannot disagree about an executor holding a set the matrix forbids him.
 *
 * Both references are passed in as qualified SQL — `${table}.column` or an alias — never as a
 * drizzle column: drizzle prints a column unqualified when the outer query reads one table, and a
 * bare `"role"` or `"permission"` inside these subqueries could resolve to another table's column.
 *
 * The role is compared as text: a role the code knows before the database enum does would otherwise
 * fail the whole query with "invalid input value for enum role" (the reason given in
 * `services/mailings/role-digest.ts`).
 */
export function setPermissionAppliesSql(role: SQL, permission: SQL): SQL {
  const dropped = COUNTERPARTY_SCOPED_ROLES.flatMap((scoped) => {
    const list = setPermissionsDroppedFor(scoped);
    if (list.length === 0) return [];
    return [
      sql`(${role}::text = ${scoped} AND ${permission} IN (${sql.join(
        list.map((permissionCode) => sql`${permissionCode}`),
        sql`, `,
      )}))`,
    ];
  });
  return dropped.length === 0 ? sql`true` : sql`NOT (${sql.join(dropped, sql` OR `)})`;
}

/**
 * Права, которые дают учётке её наборы, — то, чем на шаге переключения заменится перебор надстроек
 * внутри `can`.
 *
 * **Соединение с `grant_roles` — это гейт совместимости, а не оптимизация.** Сегодня он стоит
 * внутри `can`: `canAttachAddon(role, addon)` спрашивается на каждой надстройке, потому что матрица
 * обязана отвечать одинаково на любой субъект, откуда бы он ни пришёл. Учётка, которой сменили роль
 * мимо валидации формы (правкой в базе, восстановлением из архива, будущим переводом ролей),
 * остаётся держателем набора — и права по нему сегодня не получает. Убери мы это соединение,
 * переключение источника **расширило** бы доступ такой учётке, а выглядело бы это как перенос без
 * изменения поведения: ни один тест матрицы такую учётку не собирает, потому что через форму её не
 * собрать.
 *
 * Соединение по `ug.grant_id`, а не по `g.id`, — то же значение, но без зависимости от порядка
 * join'ов при чтении. `users.role` у неактивированной учётки NULL, и тогда условие не выполняется ни
 * для одной строки: прав нет вовсе — тот же ответ, что у `can` без роли.
 *
 * **`${users}.role` пишется именно так по причине из `grantCodesExpr`, и цена ошибки здесь выше.**
 * Столбец в шаблоне `sql` drizzle печатает без квалификатора, когда снаружи выборка из одной
 * таблицы, — а голое `"role"` в этой области видимости разрешается в `gr.role`, потому что второй
 * колонки с таким именем в подзапросе нет. Условие превратилось бы в `gr.role = gr.role`, то есть в
 * тавтологию, и гейт совместимости исчез бы **молча**: ни ошибки базы, ни пустого ответа — просто
 * права набора начали бы доставаться любой роли. Ссылка наружу поэтому собирается из имени таблицы,
 * которое drizzle не переписывает.
 *
 * Тип — `string[]`, а не `Permission[]`, и это продолжение решения хранить право текстом: после
 * выката, снявшего право из словаря, здесь придёт строка-сирота. Отсеивает её читатель
 * (`isPermission` в контрактах); `Permission[]` пообещал бы, что отсеивать нечего.
 *
 * `DISTINCT` обязателен: одно право лежит в двух наборах учётки штатно — «Оператор (оргтехника)» и
 * будущий административный набор пересекаются по `serviceRequests.status`, — и дубль в массиве
 * означал бы, что число прав зависит от того, сколько наборов их дало.
 */
export const grantPermissionsExpr = sql<string[]>`(
  SELECT coalesce(array_agg(DISTINCT gp.permission), '{}')
  FROM user_grants ug
  JOIN grants g ON g.id = ug.grant_id
  JOIN grant_roles gr ON gr.grant_id = ug.grant_id AND gr.role = ${users}.role
  JOIN grant_permissions gp ON gp.grant_id = ug.grant_id
  WHERE ug.user_id = ${users}.id AND g.deleted_at IS NULL
    AND ${setPermissionAppliesSql(sql.raw('gr.role'), sql.raw('gp.permission'))}
)`;

/**
 * Grant codes of a list of accounts in one query: the account list must not issue a query per row.
 *
 * The reader is a parameter rather than the module `db`: grants are asked both by the account list
 * (outside a transaction) and by an edit that must see the state inside its own transaction
 * (recomputing rights before `authVersion`). `Reader` accepts both, so no second function is needed.
 *
 * Возвращает строки, а не `SystemGrantCode`: рядом с системными в базе лежат наборы, собранные
 * администратором, и сузить тип здесь значило бы соврать про содержимое.
 */
export async function grantCodesByUserIds(
  reader: Reader,
  userIds: string[],
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (userIds.length === 0) return map;
  const rows = await reader
    .select({ userId: userGrants.userId, code: grants.code })
    .from(userGrants)
    .innerJoin(grants, eq(grants.id, userGrants.grantId))
    // Мягко удалённый набор не действует ни у кого — тем же правилом, что в `grantCodesExpr`.
    .where(and(inArray(userGrants.userId, userIds), sql`${grants.deletedAt} IS NULL`))
    .orderBy(grants.code);
  for (const row of rows) {
    const list = map.get(row.userId) ?? [];
    list.push(row.code);
    map.set(row.userId, list);
  }
  return map;
}

/**
 * Назначения учёток для карточки — то, чем окно рисует чекбоксы и чем портал собирает высказывание
 * (план «полномочия назначаются в окне учётки», §4; `UserAccountDto.grants`).
 *
 * **Отдаются все живые назначения, а не только совместимые с ролью, и это требование полноты, а не
 * щедрость ответа.** Форма обязана высказаться о каждом наборе, чьё действие переключает смена роли
 * (§4.2), а версию для такой строки взять больше неоткуда: каталог, отфильтрованный по роли,
 * несовместимый набор не содержит вовсе. Отдай мы здесь только совместимые — правило полноты стало
 * бы невыполнимым ровно в том переходе, ради которого оно и заведено.
 *
 * Отсюда и `roleMismatch` отдельным полем: назначение живо, а прав по нему набор не даёт (§13.1
 * плана реструктуризации), и различить эти два состояния снаружи нечем. Считается он **тем же
 * соединением с `grant_roles`**, что стоит гейтом в выражении чтения прав (`grantPermissionsExpr`):
 * два ответа на «действует ли набор» разошлись бы первой же правкой одного из них, и форма
 * показывала бы галочкой доступ, которого сервер не даёт. Роль учётки NULL (нерассмотренная заявка)
 * не совпадает ни с одной строкой `grant_roles` — набор не действует, `roleMismatch` истинен.
 *
 * `LEFT JOIN`, а не `INNER`: несовпадение роли — законное состояние, и внутреннее соединение
 * попросту потеряло бы такую строку. Размножения строк оно не даёт — `grant_roles` уникальна по
 * паре «набор + роль» (первичный ключ).
 *
 * Мягко удалённый набор отсеивается тем же правилом, что в `grantCodesExpr`: он не действует ни у
 * кого, и показывать его чекбоксом нечего. Порядок — по коду, как у `grantCodes`: две половины
 * одного ответа не должны перечислять наборы по-разному.
 */
export async function grantRefsByUserIds(
  reader: Reader,
  userIds: string[],
): Promise<Map<string, UserGrantRefDto[]>> {
  const map = new Map<string, UserGrantRefDto[]>();
  if (userIds.length === 0) return map;
  const rows = await reader
    .select({
      userId: userGrants.userId,
      id: grants.id,
      code: grants.code,
      name: grants.name,
      version: grants.version,
      origin: userGrants.origin,
      compatibleRole: grantRoles.role,
    })
    .from(userGrants)
    .innerJoin(grants, eq(grants.id, userGrants.grantId))
    .innerJoin(users, eq(users.id, userGrants.userId))
    .leftJoin(
      grantRoles,
      and(eq(grantRoles.grantId, userGrants.grantId), eq(grantRoles.role, users.role)),
    )
    .where(and(inArray(userGrants.userId, userIds), isNull(grants.deletedAt)))
    .orderBy(grants.code);
  for (const row of rows) {
    const list = map.get(row.userId) ?? [];
    list.push({
      id: row.id,
      code: row.code,
      name: row.name,
      version: row.version,
      roleMismatch: row.compatibleRole === null,
      origin: row.origin as GrantOrigin,
    });
    map.set(row.userId, list);
  }
  return map;
}

/**
 * Права наборов у пачки учёток одним запросом — пакетный близнец `grantPermissionsExpr`, заведённый
 * ради того же, ради чего рядом стоит `grantCodesByUserIds`: витрина учёток отдаёт эффективные права
 * (план реструктуризации §12, этап 2б), а страница списка не должна порождать запрос на строку.
 *
 * **Гейт совместимости с ролью — то же соединение с `grant_roles`, что в выражении, и по той же
 * причине** (см. `grantPermissionsExpr`): набор, выданный до смены роли, прав больше не даёт, и
 * пакетное чтение обязано отвечать ровно то же, что ответит принципал следующему запросу. Разойдись
 * они — витрина рассказывала бы про доступ, которого сервер не даёт (или наоборот), то есть перестала
 * бы годиться в критерий готовности этапов, ради которого её и переводят на серверные права.
 *
 * Отсюда и соединение с `users`: роль лежит в её строке, а не в назначении. `role IS NULL` (учётка
 * без роли, то есть нерассмотренная заявка) не совпадает ни с одной строкой `grant_roles` — прав нет
 * вовсе, тот же ответ, что у `can` без роли.
 *
 * `selectDistinct` вместо `array_agg(DISTINCT …)` из выражения — то же требование другими словами:
 * одно право лежит в двух наборах учётки штатно, и дубль означал бы, что число прав зависит от того,
 * сколько наборов их дало.
 *
 * **Возвращает `Permission[]`, а не строки: граница «база → код» проходит здесь.** Право хранится
 * текстом, и выкат, снявший его из словаря, оставляет в `grant_permissions` строку-сироту — её
 * отсеивает `isPermission`, тем же приёмом и в том же месте, что у принципала (`loadPrincipal`).
 * Доступа сирота не даёт ни на одном маршруте, и списку прав в карточке о ней рассказывать нечего;
 * отказ молчаливый по той же причине — ронять карточку из-за строки, которая ничего не разрешает,
 * незачем.
 *
 * Читатель приходит параметром — как у `grantCodesByUserIds`: наборы спрашивает и список учёток вне
 * транзакции, и правка, которой нужно увидеть состояние внутри своей.
 */
export async function grantPermissionsByUserIds(
  reader: Reader,
  userIds: string[],
): Promise<Map<string, Permission[]>> {
  const map = new Map<string, Permission[]>();
  if (userIds.length === 0) return map;
  const rows = await reader
    .selectDistinct({ userId: userGrants.userId, permission: grantPermissions.permission })
    .from(userGrants)
    .innerJoin(grants, eq(grants.id, userGrants.grantId))
    .innerJoin(users, eq(users.id, userGrants.userId))
    .innerJoin(
      grantRoles,
      and(eq(grantRoles.grantId, userGrants.grantId), eq(grantRoles.role, users.role)),
    )
    .innerJoin(grantPermissions, eq(grantPermissions.grantId, userGrants.grantId))
    // Мягко удалённый набор не действует ни у кого — тем же правилом, что в `grantCodesExpr`.
    .where(
      and(
        inArray(userGrants.userId, userIds),
        isNull(grants.deletedAt),
        setPermissionAppliesSql(sql`${grantRoles}.role`, sql`${grantPermissions}.permission`),
      ),
    );
  for (const row of rows) {
    if (!isPermission(row.permission)) continue;
    const list = map.get(row.userId) ?? [];
    list.push(row.permission);
    map.set(row.userId, list);
  }
  return map;
}

/**
 * Надстройки, которые видны в наборах учётки, — пересечение её кодов с системными (ADR 0106,
 * шаг 1c).
 *
 * Нужно затем, что поле `addons` в ответах API формы не меняет: список и карточка учёток отдают
 * `RoleAddon[]`, портал рисует по нему пометку рядом с ролью (`roleAddonLabels`,
 * `roleAddonColors`), а форма правки присылает набор обратно. Источник поля при этом уже новый —
 * `user_grants`, — и переводить витрину на коды наборов будет свой шаг (§10.1 плана).
 *
 * Отсюда и фильтр, а не приведение всего списка кодов к `RoleAddon[]`. Рядом с двумя системными в
 * базе лежат наборы, собранные администратором: попав в `addons`, такой код дал бы в подписи и цвете
 * `undefined` — пустую пометку рядом с ролью, — а вернувшись из формы правки, был бы отклонён схемой
 * как значение вне enum'а, то есть учётку стало бы нельзя сохранить, не сняв набор.
 *
 * **The loop runs over the dictionary, not over the account's codes, because that is the order of
 * the marks.** The former add-on table returned add-ons in enum declaration order ("Оператор
 * (оргтехника)", then "Согласование ИТ"), while `grantCodesExpr` sorts by code, where the alphabet
 * swaps them. Following the dictionary keeps the marks where they always were and independent of the
 * order in which grants were issued.
 *
 * The codes match by `SYSTEM_GRANT_CODES ... satisfies readonly RoleAddon[]` in the contracts, not by
 * convention; the result type comes from there too. The function lives as long as the `addons` DTO
 * field: that field is read by the portal bundles in the field, and dropping it is its own step
 * behind the client floor (§10.1 of the restructuring plan), not part of step 1e.
 */
export function systemAddonsOf(codes: readonly string[]): RoleAddon[] {
  // `includes` по двум системным кодам: множество на каждый запрос дороже самого перебора.
  return SYSTEM_GRANT_CODES.filter((code) => codes.includes(code));
}

/**
 * Текущий набор надстроек учётки. Нужен ровно затем же, зачем наборы объектов и отделов: по нему
 * видно, менялись ли права (отзыв токенов), и он же служит «итоговым состоянием», с которым
 * сверяется новая роль, когда набор не прислали (`routes/users.ts`).
 *
 * **Reads assignments, the same store `applyAddonGrants` writes.** The edit diff is computed from
 * here, so reading any other state would silently bring back a revoked add-on on the next card save
 * and make a granted one impossible to revoke. Reads and writes must share one source.
 *
 * Отсюда и пересечение с системными кодами (`systemAddonsOf`), а не весь список: рядом с двумя
 * системными наборами у учётки лежат собранные администратором, и надстройками они не являются —
 * ни в поле `addons`, ни в разнице `replaceUserAddons` им места нет. Мягко удалённый набор в ответ
 * не попадает — тем же правилом, что у остальных читателей `user_grants`.
 */
export async function addonsOfUser(tx: Tx, userId: string): Promise<RoleAddon[]> {
  const codes = await grantCodesByUserIds(tx, [userId]);
  return systemAddonsOf(codes.get(userId) ?? []);
}

/**
 * Записывает выдачу и отзыв надстроек назначениями полномочий (ADR 0106, решение 9).
 *
 * **This is the only write of an add-on, not a mirror of another one.** Until step 1d the function
 * was `mirrorAddonGrants` and duplicated into `user_grants` what `replaceUserAddons` wrote to the old
 * add-on table; that table is gone, and the only trace of an add-on granted from the card is the
 * assignment row created here. Hence the cost of a bug: a skipped insert is not a mismatch of two
 * tables but a right that was never granted.
 *
 * Зовётся только из `replaceUserAddons` и **той же транзакцией**: `tx` приходит снаружи, потому что
 * правку учётки составляют ещё пять действий рядом — область, работник, строка `users`,
 * `authVersion`, письмо. Собственный commit означал бы, что назначение переживает откат правки,
 * которая его и завела.
 *
 * Принимает **разницу**, а не итоговый набор, и свести это к «удалить всё и вставить заново», как
 * сделано у объектов и отделов, нельзя. У назначения собственная идентичность: `id` неизменяем, и
 * на него опирается откат будущего перевода ролей — он снимает ровно свои строки и не трогает
 * выданное позже вручную. Пересоздание при добавлении второй надстройки выдало бы первой новый
 * `id`, нового автора и новое время выдачи, то есть переписало бы историю выдачи, которой никто не
 * касался, — и откат перевода перестал бы находить свои строки.
 *
 * Набор ищется по коду: код надстройки и код системного набора совпадают, и держится это не
 * соглашением, а `SYSTEM_GRANT_CODES ... satisfies readonly RoleAddon[]` в контрактах. Фильтра по
 * `deleted_at` здесь нет: код уникален по всей таблице, поэтому строка находится одна, а системный
 * набор не удаляется вовсе.
 */
async function applyAddonGrants(
  tx: Tx,
  userId: string,
  toAdd: RoleAddon[],
  toRemove: RoleAddon[],
  actorUserId: string,
): Promise<void> {
  const codes = [...toAdd, ...toRemove];
  if (codes.length === 0) return;
  const rows = await tx
    .select({ id: grants.id, code: grants.code })
    .from(grants)
    .where(inArray(grants.code, codes));
  const grantIdByCode = new Map(rows.map((row) => [row.code, row.id]));

  // Отзыв идёт первым и по идентификаторам найденных наборов: удаляются ровно снятые назначения,
  // оставшиеся не пересоздаются.
  const removeIds = toRemove
    .map((addon) => grantIdByCode.get(addon))
    .filter((id): id is string => id !== undefined);
  if (removeIds.length > 0) {
    await tx
      .delete(userGrants)
      .where(and(eq(userGrants.userId, userId), inArray(userGrants.grantId, removeIds)));
  }

  if (toAdd.length === 0) return;
  const values = toAdd.map((addon) => {
    const grantId = grantIdByCode.get(addon);
    // Набора под кодом надстройки нет — значит миграция 0145 не накатана, а код, который её
    // требует, уже работает. Это сломанный выкат, а не рабочее состояние: деплой накатывает
    // миграции ДО перезапуска приложения, поэтому к первой же выдаче набор обязан существовать.
    //
    // Hence failing instead of skipping silently: a skip would leave the grant nowhere — the
    // administrator sees a saved card, the person gets no rights, and nothing explains why. Failing
    // the operation is cheaper than a silently lost right.
    //
    // Отзыв (выше) при этом не падает: если набора нет, то и назначения на него быть не может —
    // снимать нечего, и упираться в отсутствующую строку каталога снятие доступа не должно.
    if (!grantId) {
      throw new Error(
        `Системный набор «${addon}» не найден в grants: миграция 0145 не накатана, ` +
          'выдать надстройку некуда',
      );
    }
    // `origin: 'manual'` — выдал администратор; `migration` зарезервирован за переводом ролей.
    // `granted_at` не проставляется вручную: умолчание базы — время начала транзакции, то есть тот
    // же момент, которым датированы и остальные правки этой карточки.
    return { userId, grantId, grantedBy: actorUserId, origin: 'manual' as const };
  });
  await tx
    .insert(userGrants)
    .values(values)
    // Повторная выдача уже выданного набора не заводит второго назначения и не переписывает
    // первое: пара «учётка + набор» под `UNIQUE`, и `DO NOTHING` оставляет прежнюю строку с её
    // `id` и временем. Разницу считает `replaceUserAddons`, и обычно такого кода в `toAdd` нет
    // вовсе; остаётся случай, когда назначение есть, а в разнице его не видно: мягко удалённый
    // набор читатели пропускают (`grantCodesByUserIds`), и без `DO NOTHING` правка учётки падала бы
    // на ограничении — из-за набора, которого администратор в форме и не видел.
    .onConflictDoNothing({ target: [userGrants.userId, userGrants.grantId] });
}

/**
 * Заменяет набор надстроек учётки целиком — тем же приёмом, что объекты и отделы: клиент
 * присылает то, что должно остаться, сервер считает разницу. Возвращает `true`, если набор
 * изменился, — по этому ответу маршрут гасит выданные токены: надстройка меняет набор прав, а не
 * область, но access-токен сверяется с `authVersion` на каждом запросе одинаково в обоих случаях.
 *
 * Совместимость с ролью проверяет маршрут: она зависит от роли, которая правится той же ручкой, и
 * ответ обязан назвать поле формы, а не прийти общим 400 из глубины сервиса.
 *
 * **Writes assignments only (ADR 0106).** The outward path is unchanged: the portal sends the same
 * `addons`, and an add-on granted through it still grants rights, read from assignments. The write is
 * done by `applyAddonGrants` as a diff, not "delete and insert again" — the reason is given there.
 *
 * **The diff is computed from assignments** (`addonsOfUser`): the state must be read from where it
 * is written, or a revoked add-on would come back on the next card save and a granted one could not
 * be revoked, both silently.
 *
 * **Требует блокировки строки учётки снаружи.** Разница считается от прочитанного здесь `before`, и
 * между чтением и записью не должно втиснуться второе изменение набора: оба вызова этой функции
 * идут после `SELECT … FOR UPDATE` по строке учётки (`routes/users.ts`). Без блокировки две
 * одновременные правки посчитали бы разницу от одного и того же состояния, и вторая молча вернула
 * бы снятую первой надстройку.
 */
export async function replaceUserAddons(
  tx: Tx,
  userId: string,
  addons: RoleAddon[],
  actorUserId: string,
): Promise<boolean> {
  const next = [...new Set(addons)];
  const before = new Set(await addonsOfUser(tx, userId));
  const toAdd = next.filter((addon) => !before.has(addon));
  const toRemove = [...before].filter((addon) => !next.includes(addon));
  if (toAdd.length === 0 && toRemove.length === 0) return false;

  await applyAddonGrants(tx, userId, toAdd, toRemove, actorUserId);
  return true;
}

/**
 * Смена площадки отдела (ADR 0062) меняет область **всем** его учёткам — и сотрудникам, и
 * руководителям, — поэтому `authVersion` поднимается каждой: это не правка набора из карточки,
 * где меняют конкретных людей, а правка того, что этот набор означает.
 *
 * Поднимается здесь, в транзакции с самой привязкой: access-токен сверяется с `authVersion` на
 * каждом запросе и иначе дожил бы до истечения с прежней областью.
 *
 * Возвращает учётки, чьи refresh-сессии обязаны быть отозваны следом — `revokeAllForUsersTx` той
 * же транзакцией (ADR 0144, решение 6). Отзыв не делается прямо здесь намеренно: функция называет
 * ровно одно действие — «версия доступа отдела сдвинулась», — и она же берёт блокировку строк
 * учёток, то есть первую половину порядка `users` → `refresh_sessions` (Р12). Вторую половину
 * ставит вызывающий, и ставит непосредственно за ней: `replaceDepartmentObjects` — сразу,
 * загрузка справочника файлом — в своей транзакции.
 */
export async function markDepartmentScopeChanged(tx: Tx, departmentId: string): Promise<string[]> {
  const [members, signers] = await Promise.all([
    tx
      .select({ userId: userDepartments.userId })
      .from(userDepartments)
      .where(eq(userDepartments.departmentId, departmentId)),
    // Visa holders of the department (ADR 0245): their visa covers its sites, so a changed set of
    // sites changes what they may sign, and the portal's button must follow on the next refresh.
    tx
      .select({ userId: userApprovalDepartments.userId })
      .from(userApprovalDepartments)
      .where(eq(userApprovalDepartments.departmentId, departmentId)),
  ]);
  const userIds = [...new Set([...members, ...signers].map((r) => r.userId))];
  if (userIds.length === 0) return [];
  await tx
    .update(users)
    .set({ authVersion: sql`${users.authVersion} + 1`, updatedAt: new Date() })
    .where(inArray(users.id, userIds));
  return userIds;
}

/** Текущий набор площадок отдела — по образцу `objectIdsOfUser`, той же осью с другой стороны. */
export async function objectIdsOfDepartment(tx: Tx, departmentId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: departmentConstructionObjects.constructionObjectId })
    .from(departmentConstructionObjects)
    .where(eq(departmentConstructionObjects.departmentId, departmentId));
  return rows.map((r) => r.id);
}

/**
 * Порог набора площадок (ADR 0144, Р5) — от опечатки в клиенте, а не от рабочего случая: площадок
 * у отдела единицы. Проверяется здесь, у единственного писателя, а не только схемой тела: писателей
 * два — карточка и загрузка справочника файлом, — и обязательство, живущее у одного, второму не
 * достанется. Значение то же, что в `departmentObjectIdsSchema` контракта; расходиться им нельзя,
 * и если порог однажды меняют, меняют оба места.
 */
const DEPARTMENT_OBJECTS_LIMIT = 50;

/** Разница набора площадок — **кодами** объектов: её читает человек в журнале, а не машина. */
export interface DepartmentObjectsDiff {
  /** Коды выданных отделу площадок, по алфавиту. Пусто — не добавляли. */
  added: string[];
  /** Коды снятых площадок, по алфавиту. Пусто — не снимали. */
  removed: string[];
}

/**
 * Набор не менялся. Отдельным значением, потому что читателей у него трое: сама функция (набор
 * прислали, но он совпал с текущим) и оба писателя (поля в запросе не было вовсе — «не трогать»).
 * Все три случая означают для журнала одно и то же — площадки этой правкой не двигались, — и
 * собирать пустые массивы порознь значило бы дать им разойтись.
 *
 * Значение общее на всех: его только читают и сериализуют в журнал — дописывать в него ничего
 * нельзя, иначе пустая разница перестанет быть пустой у следующего вызывающего.
 */
export const NO_OBJECT_CHANGES: DepartmentObjectsDiff = { added: [], removed: [] };

/**
 * Replaces a department's site set whole (ADR 0144): **the only writer of the set**.
 *
 * The set has two callers: the directory card (`routes/departments.ts`) and the directory file
 * import (`directory-transfer/defs/org.ts`). So everything that must happen when a department's
 * scope changes lives here — the lock, the diff, `authVersion` and session revocation — instead of
 * being handed to callers as duties: a duty kept by one of the two would not reach the other, and
 * the first import would change the scope silently without revoking a single session (R3).
 *
 * It does not write `departments.construction_object_id` (stage 9 release A of ADR 0144). The
 * column stays in the database until its drop (`pending/department-object-column-drop.sql`), but the
 * code that runs while that drop migrates must not name it, so neither this writer nor the drizzle
 * schema mentions it any more. Its value goes stale on the next set change; nothing reads it, and the
 * compatibility trigger `department_object_sync_trg` only reacts to writes of the column, which no
 * code makes now.
 *
 * Returns the diff as object codes for the domain audit (R10): it is stored nowhere else — the
 * department card shows only "now", and "who removed this site from the department and when" is
 * answered by the journal alone.
 *
 * The order of the steps below is not style: each stands where it stands for its own reason.
 */
export async function replaceDepartmentObjects(
  tx: Tx,
  departmentId: string,
  objectIds: string[],
  actorUserId: string,
): Promise<DepartmentObjectsDiff> {
  /*
   * 1. Canonicalization, the same and for the same reason as in `replaceUserObjects`: the schema
   *    allows equal UUIDs in the sent list. The insert would not fail on them — `onConflictDoNothing`
   *    swallows the duplicate — and the harm is quieter: the "did it change" comparison lies on the
   *    length (`[A, A]` against the current `{A}` reads as a change, revokes sessions and writes an
   *    empty audit), and `added: [A, A, B]` goes to the access journal. The set's db test pins this.
   */
  const ids = [...new Set(objectIds)];

  /*
   * 2. Блокировка строки отдела. Без неё два параллельных изменения читают один и тот же старый
   *    набор: итог остаётся верным (побеждает записавший последним), но разница второго считается
   *    от устаревшего состояния — и в журнал уходит «добавил X», когда X уже был. Блокируется
   *    отдел, а не таблица связи: у набора нет строки, которую можно занять, пока он пуст.
   *
   *    Отсутствие строки — 404 здесь, а не у вызывающего: маршрут проверяет отдел до правки, но
   *    импорт заводит и правит записи пакетом, и «отдел исчез между чтением и записью» обязан
   *    отвечать одинаково с обеих сторон.
   */
  const [locked] = await tx
    .select({ id: departments.id })
    .from(departments)
    .where(eq(departments.id, departmentId))
    .for('update');
  if (!locked) throw err.notFound('Отдел не найден');

  // 3. Текущий набор и разница — уже под блокировкой, то есть от состояния, которое до конца
  //    транзакции никто не сдвинет.
  const before = new Set(await objectIdsOfDepartment(tx, departmentId));
  const addedIds = ids.filter((id) => !before.has(id));
  const removedIds = [...before].filter((id) => !ids.includes(id));

  /*
   * 4. Существование объектов и порог. Активность **не** проверяется намеренно — тем же правилом,
   *    что у объектов учётки (`assertAllObjectsExist`): привязка описывает зону ответственности, а
   *    не готовность площадки принимать заявки прямо сейчас, и деактивация объекта не должна молча
   *    обрезать область сотрудникам отдела (Р4).
   *
   *    Порог спрашивается ПЕРВЫМ: он не ходит в базу и отвечает на «список слишком длинный» тем
   *    самым словом, а проверка существования на списке из сотни неизвестных идентификаторов
   *    ответила бы «Объект не найден» — правдой, из которой человек не поймёт, что дело в длине.
   */
  if (ids.length > DEPARTMENT_OBJECTS_LIMIT) {
    const text = `Площадок у отдела не больше ${DEPARTMENT_OBJECTS_LIMIT}`;
    throw err.badRequest(text, { constructionObjectIds: text });
  }
  await assertAllObjectsExist(tx, ids);

  /*
   * Набор не изменился — не пишем ничего. Это не оптимизация: перезапись набора теми же строками
   * подменила бы `created_by`/`created_at` привязок, то есть историю «кто и когда выдал отделу эту
   * площадку», а `authVersion` и отзыв сессий выкинули бы из портала всех сотрудников отдела из-за
   * правки, их области не касавшейся (правка названия шлёт набор целиком — он в теле всегда).
   */
  if (addedIds.length === 0 && removedIds.length === 0) return NO_OBJECT_CHANGES;

  // 5. The set is replaced whole, the `replaceUserObjects` way: the client sent what must remain,
  //    the server computed the diff.
  await tx
    .delete(departmentConstructionObjects)
    .where(eq(departmentConstructionObjects.departmentId, departmentId));
  if (ids.length > 0) {
    await tx
      .insert(departmentConstructionObjects)
      .values(
        ids.map((constructionObjectId) => ({
          departmentId,
          constructionObjectId,
          createdBy: actorUserId,
        })),
      )
      .onConflictDoNothing();
  }

  /*
   * 6. The scope changed, so access is revoked, and both actions are required because they answer
   *    different things: `authVersion + 1` invalidates access tokens already issued (otherwise the
   *    old scope would live until they expire), and revoking refresh sessions stops a new token from
   *    being issued silently from a live session.
   *
   *    The order is exactly this: `markDepartmentScopeChanged` locks the account rows (`UPDATE
   *    users`), and only then `refresh_sessions` are touched — the single lock order `users` →
   *    `refresh_sessions` (R12); the opposite order deadlocks with sign-in and token rotation, i.e.
   *    random 500s in the portal.
   *
   *    Revocation runs IN THIS SAME transaction (R6, revising the former rule "session cleanup lives
   *    outside the transaction"): after commit it is not guaranteed — the edit is written, the
   *    session `UPDATE` failed, and a repeated import no longer sees a change — and rolling the edit
   *    back must roll the revocation back too: if the scope did not change, there is nothing to
   *    revoke.
   */
  const members = await markDepartmentScopeChanged(tx, departmentId);
  await revokeAllForUsersTx(tx, members);

  /*
   * 7. The diff as object codes: a person reads the journal, and "site 0f3a-… removed" answers
   *    nothing for them. Removed objects surely exist (the `RESTRICT` foreign key keeps an object
   *    from being deleted while it is a site), added ones were checked by step 4, so one query
   *    serves both halves of the diff.
   */
  const rows = await tx
    .select({ id: constructionObjects.id, code: constructionObjects.code })
    .from(constructionObjects)
    .where(inArray(constructionObjects.id, [...addedIds, ...removedIds]));
  const codeById = new Map(rows.map((r) => [r.id, r.code]));
  // Идентификатор запасным значением: строки в аудите не должно недоставать даже там, где объект
  // исчез между записью и чтением кодов, — «что-то безымянное сняли» хуже, чем сырой UUID.
  const codes = (list: string[]): string[] =>
    list.map((id) => codeById.get(id) ?? id).sort((a, b) => a.localeCompare(b, 'ru'));
  return { added: codes(addedIds), removed: codes(removedIds) };
}

/*
 * ── Руководитель отдела: признак связи, а не имя роли (§11.1 плана, миграция 0149) ──────────────
 *
 * До этапа 5 реформы прав «кто руководитель этого отдела» спрашивалось у роли:
 * `users.role = 'department_head'` стояло здесь в четырёх запросах. Роль отвечает на другой вопрос
 * — «что человек может», — и реформа готовится роли сливать: после слияния карточка отдела
 * опустела бы МОЛЧА, ни одного права не изменив и ни одного теста доступа не покрасив.
 *
 * Признак живёт в строке связи (`user_departments.is_head`), потому что руководство — свойство
 * связи, а не человека: один и тот же сотрудник бывает руководителем ПТО и рядовым участником
 * снабжения. Ролью, которая у учётки одна, это не выражается вовсе.
 *
 * Роль `department_head` при этом остаётся, и права её не меняются: это развязывание, а не
 * слияние. Прав признак не даёт и в расчёте доступа не участвует — ось области у отдельских ролей
 * прежняя (`DEPARTMENT_SCOPED_ROLES`), и виза заявки отдела считается ролью, как считалась.
 */

/**
 * Руководители отделов (ADR 0040) — привязки с признаком `is_head`, прочитанные со стороны
 * справочника. Своего хранилища у связи нет: это та же `user_departments`. Отсюда и правило показа
 * — признак спрашивается в запросе, а не подразумевается: в отделе сидят и сотрудники, и
 * руководитель, а карточка отдела отвечает только про вторых.
 *
 * Роль учётки запрос не спрашивает намеренно: держатель признака показывается руководителем при
 * любой роли, а роль «Руководитель отдела» без признака — не показывается. Иначе перевод ролей
 * снова стал бы правкой справочника.
 */
export async function headsByDepartmentIds(
  departmentIds: string[],
): Promise<Map<string, DepartmentHeadRefDto[]>> {
  const map = new Map<string, DepartmentHeadRefDto[]>();
  if (departmentIds.length === 0) return map;
  const rows = await db
    .select({
      departmentId: userDepartments.departmentId,
      id: users.id,
      fullName: users.fullName,
    })
    .from(userDepartments)
    .innerJoin(users, eq(userDepartments.userId, users.id))
    .where(
      and(
        inArray(userDepartments.departmentId, departmentIds),
        eq(userDepartments.isHead, true),
        // Удалённая учётка из карточки отдела исчезает: привязка остаётся в БД и вернётся вместе
        // с восстановлением записи — тем же правилом, что и операторы у объекта.
        sql`${users.deletedAt} IS NULL`,
      ),
    )
    .orderBy(users.fullName);
  for (const row of rows) {
    const list = map.get(row.departmentId) ?? [];
    list.push({ id: row.id, fullName: row.fullName });
    map.set(row.departmentId, list);
  }
  return map;
}

/** Роли отдельской оси словами — их перечисляют оба текста отказа и подсказка поля. */
const departmentRolesText = DEPARTMENT_SCOPED_ROLES.map((r) => `«${roleLabels[r]}»`).join(' или ');

/** Короткая подсказка под полем: в форме места на объяснение нет, оно уходит в текст ошибки. */
const departmentAxisHint = `Руководителем отдела может быть учётка роли ${departmentRolesText}`;

/**
 * Почему эту учётку нельзя назначить руководителем — причиной, а не запретом: администратор выбрал
 * живого человека из справочника, и «нельзя» без объяснения читается как поломка формы.
 *
 * Учётка без роли названа заявкой: у нерассмотренной заявки нет ни области, ни доступа, и совет ей
 * другой — сначала рассмотреть.
 */
function offAxisHeadIssue(fullName: string, role: Role | null): string {
  if (!role) {
    return `«${fullName}» — учётка без роли, то есть нерассмотренная заявка на регистрацию: отделов у неё нет вовсе. Рассмотрите заявку, назначьте роль ${departmentRolesText} и повторите`;
  }
  return `«${fullName}» работает в роли «${roleLabels[role]}», а отделы бывают только у ролей ${departmentRolesText}: набор отделов такой учётке обнуляется при каждом сохранении её карточки, и руководство ушло бы вместе с ним — от правки, которая его не касалась. Сначала переведите учётку на роль отдела`;
}

/**
 * Заменяет набор руководителей отдела со стороны справочника. Трогает только связи с признаком
 * `is_head`: в той же таблице лежат привязки сотрудников отдела, и «замена набора» из карточки
 * отдела снимала бы то, чего человек не выбирал и не мог выбрать.
 *
 * **Имя роли кандидата больше не проверяется** — это и есть развязывание (§11.1 плана). Прежний
 * отказ ««Иванов» — не руководитель отдела» выражал не правило доступа, а то, что руководство
 * хранилось ролью: признак прав не даёт, а область отдела учётке и так выдают из её карточки.
 * Сотрудник отдела (`department`) руководителем назначается наравне с `department_head`, и перевод
 * ролей в отказ сервера не упрётся. Проверка «учётка существует и не в архиве» осталась: привязать
 * несуществующего нельзя.
 *
 * **Ось области при этом проверяется, и это не возврат прежнего отказа.** Роль решает, есть ли у
 * учётки ось отдела вообще (`isDepartmentScopedRole`, `resolveDepartmentIds` в `routes/users.ts`):
 * у роли вне этой оси набор отделов обнуляется при **каждом** сохранении карточки — «объекты и
 * отделы вместе не встречаются» держится именно обнулением чужого набора. Прими мы такое
 * назначение — его отменила бы первая же правка телефона, то есть правка, руководства не
 * касавшаяся, и отменила бы молча. Отказ спрашивает ось, а не имя роли, — тем же условием сужает
 * выбор карточка отдела (`useDepartmentHeadOptions`), и правило тут одно на портал и на сервер.
 *
 * Обратный ход — перевод действующего руководителя на роль вне отдельской оси — связь тоже уносит,
 * но там это не тихо: администратор сам меняет ось, поле отделов уходит из формы вместе с ролью, а
 * в журнале учётки снятый отдел называется с пометкой «(руководитель)» (`user-audit-diff.ts`).
 *
 * **Снятие руководства удаляет связь целиком, а не гасит признак.** Так это работало до
 * развязывания — карточка отдела удаляла строку, — и цена другого выбора не косметическая:
 * оставленная связь сохранила бы человеку область видимости отдела после того, как его от
 * руководства освободили, то есть тихо расширила бы доступ шагом, который доступа не касается.
 * Кто должен остаться в отделе рядовым, задаётся из карточки учётки — там же, где задают участие.
 *
 * Возвращает учётки, у которых сменилась связь: правка карточки справочника меняет то, какие
 * заявки человек видит, и его выданные токены обязаны погаснуть так же, как при правке из карточки
 * учётки. Назначение руководителем того, кто уже состоял в отделе, области не меняет, но в набор
 * затронутых попадает: лишний отзыв токена дешевле забытого, а связь у него всё равно изменилась.
 *
 * **Сессии гасит эта функция, а не маршрут** (ADR 0144, решение 6). Раньше отзыв висел на
 * `routes/departments.ts` после коммита; с переводом площадок на транзакционный отзыв маршрутный
 * `revokeScopeChanged` снят целиком — иначе половина правок гасила бы сессии дважды, а вторая
 * половина не гасила бы вовсе. Не перенести отзыв сюда означало бы оставить правку ОДНИХ
 * руководителей (набор площадок не трогали, `replaceDepartmentObjects` не звался) без отзыва
 * сессий вовсе: снятый руководитель дообновлял бы токен по живой сессии до её истечения.
 */
export async function replaceDepartmentHeads(
  tx: Tx,
  departmentId: string,
  userIds: string[],
  actorUserId: string,
): Promise<string[]> {
  const ids = [...new Set(userIds)];
  if (ids.length > 0) {
    const rows = await tx
      .select({ id: users.id, role: users.role, fullName: users.fullName })
      .from(users)
      .where(and(inArray(users.id, ids), sql`${users.deletedAt} IS NULL`));
    const found = new Map(rows.map((r) => [r.id, r]));
    for (const id of ids) {
      const row = found.get(id);
      if (!row) {
        throw err.badRequest('Учётная запись не найдена', {
          headUserIds: 'Учётная запись не найдена',
        });
      }
      if (!isDepartmentScopedRole(row.role)) {
        const issue = offAxisHeadIssue(row.fullName, row.role);
        throw err.badRequest(issue, { headUserIds: departmentAxisHint });
      }
    }
  }

  const before = await tx
    .select({ userId: userDepartments.userId })
    .from(userDepartments)
    .where(and(eq(userDepartments.departmentId, departmentId), eq(userDepartments.isHead, true)));
  const beforeIds = new Set(before.map((r) => r.userId));
  const affected = [...new Set([...beforeIds, ...ids])].filter(
    (id) => beforeIds.has(id) !== ids.includes(id),
  );
  if (affected.length === 0) return [];

  const removed = [...beforeIds].filter((id) => !ids.includes(id));
  if (removed.length > 0) {
    await tx.delete(userDepartments).where(
      and(
        eq(userDepartments.departmentId, departmentId),
        inArray(userDepartments.userId, removed),
        // Сотрудников отдела не трогаем: карточка отдела про них не спрашивала.
        eq(userDepartments.isHead, true),
      ),
    );
  }
  if (ids.length > 0) {
    await tx
      .insert(userDepartments)
      .values(ids.map((userId) => ({ userId, departmentId, isHead: true, createdBy: actorUserId })))
      // Человек уже состоял в отделе сотрудником — ставим признак, не переписывая строку: автор и
      // время привязки описывают участие, которое старше назначения, и переписать их значило бы
      // подменить историю связи, к которой карточка отдела не обращалась.
      .onConflictDoUpdate({
        target: [userDepartments.userId, userDepartments.departmentId],
        set: { isHead: true },
      });
  }
  // Область сменилась — выданные токены обязаны погаснуть. `authVersion` поднимается здесь, в той
  // же транзакции, что и привязка: access-токен сверяется с ним на каждом запросе, и отзыва одних
  // refresh-сессий не хватило бы — прежний токен жил бы до своего истечения.
  await tx
    .update(users)
    .set({ authVersion: sql`${users.authVersion} + 1`, updatedAt: new Date() })
    .where(inArray(users.id, affected));
  // …а одного `authVersion` не хватило бы наоборот: живая refresh-сессия прозрачно выдаст новый
  // access-токен с новой версией, и человек останется в портале — просто с другой областью. Отзыв
  // идёт следом за `UPDATE users` и в той же транзакции: порядок блокировок
  // `users` → `refresh_sessions` (Р12), откат правки откатывает и отзыв (Р6).
  await revokeAllForUsersTx(tx, affected);
  return affected;
}

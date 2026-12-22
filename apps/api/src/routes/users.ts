import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import {
  can,
  type ChangeEmailResult,
  changeUserEmailSchema,
  type CounterpartyType,
  COUNTERPARTY_TYPES_WITH_ACCOUNTS,
  counterpartyTypeHasAccounts,
  counterpartyTypeLabels,
  createUserSchema,
  EMAIL_VERIFICATION_ENABLED,
  isCounterpartyScopedRole,
  acceptsApprovalDepartments,
  APPROVAL_DEPARTMENTS_REQUIRED_MESSAGE,
  isDepartmentScopedRole,
  needsApprovalDepartments,
  isObjectScopedRole,
  isPersonScopedRole,
  permissionsFor,
  rejectUserSchema,
  retiringRoleIssue,
  roleAddonIssue,
  roleLabels,
  setUserPasswordSchema,
  updateUserSchema,
  userListQuerySchema,
  type AuditChangeDto,
  type GrantStatement,
  type GrantViolation,
  type MailOutcome,
  type Permission,
  type PermissionDelta,
  type Role,
  type RoleAddon,
  type GrantValidationDetailsDto,
  type UserDto,
  type UserAccountDto,
  type UserIdentityDto,
  type UserPersonRefDto,
} from '@technic/contracts';
import { db } from '../db/client';
import {
  counterparties,
  type GrantRow,
  personEmployments,
  persons,
  userConstructionObjects,
  userGrants,
  users,
} from '../db/schema';
import { config } from '../config';
import { queueMail, type MailKind } from '../services/mail';
import { maskEmail, type MailContent } from '../services/mail-templates';
import {
  ACCOUNT_CREATED_SUBJECT,
  accountCreatedContent,
  EMAIL_CHANGED_SUBJECT,
  emailChangedContent,
  emailChangedNoticeContent,
  REGISTRATION_APPROVED_SUBJECT,
  REGISTRATION_REJECTED_SUBJECT,
  registrationApprovedContent,
  registrationRejectedContent,
} from '../services/mail-auth';
import { revokeEmailTokens } from '../services/email-tokens';
import { err } from '../lib/errors';
import { pgErrorOf } from '../lib/pg-error';
import { writeAudit, writeAuditTx } from '../lib/audit';
import { requirePrincipal } from '../auth/plugin';
import { hashPassword, verifyPassword } from '../auth/password';
import { revokeAllForUser } from '../auth/sessions';
import { orderByFrom, pageParams, phoneSearchCondition, searchCondition } from '../lib/pagination';
import {
  addonsOfUser,
  approvalDepartmentIdsOfUser,
  approvalDepartmentsByUserIds,
  departmentIdsOfUser,
  departmentsByUserIds,
  grantCodesByUserIds,
  grantPermissionsByUserIds,
  grantRefsByUserIds,
  objectIdsOfUser,
  objectsByUserIds,
  replaceUserAddons,
  replaceUserApprovalDepartments,
  replaceUserDepartments,
  replaceUserObjects,
  systemAddonsOf,
} from '../services/user-scopes';
import {
  assertGrantVersions,
  assignmentsOfUser,
  attributeGrantDelta,
  compositionByGrantIds,
  grantOperationOutcome,
  lockGrants,
  planGrantStatements,
  type AssignedGrant,
  type GrantStatementIssue,
  type GrantStatementPlan,
  type PlannedGrant,
} from '../services/grant-catalog';
import { assertEmailFree, asEmailConflict } from '../services/user-email';
import { userAuditChanges } from '../services/user-audit-diff';
import { changeSet } from '../services/request-diff';
import { registerPurgeRoute } from '../services/directory-purge';
import { identityBlocksByUserIds, releaseIdentityOfUserTx } from '../services/sso/identity-links';

const idParams = z.object({ id: z.string().uuid() });

/**
 * Работник учётки в теле запроса (ADR 0102). Общая часть заведения и правки: у роли «Водитель»
 * человек обязателен (Р2), у остальных ролей связь справочная и ни на что не влияет.
 *
 * `null` и отсутствие поля — разные просьбы: первое снимает связь, второе её не трогает.
 * Различать их обязательно — отвязка живой водительской учётки запрещена (Р6), и «не прислали
 * поле» не должно читаться как «отвяжите».
 */
const driverPersonFields = {
  personId: z.string().uuid().nullish(),
  /**
   * «Это один человек» — подтверждение расхождения ФИО (Р30). Смена фамилии дело обычное,
   * случайный однофамилец — редкое, и различить их может только человек: молчаливая привязка
   * отдала бы заявителю чужие задания вместе с телефонами заказчиков.
   */
  confirmNameMismatch: z.boolean().optional().default(false),
};

export const createUserBodySchema = createUserSchema.extend(driverPersonFields);
const updateUserBodySchema = updateUserSchema.extend(driverPersonFields);

/**
 * Тело восстановления из архива (Р8). Необязательно: у всех учёток, кроме водительских без
 * человека, восстановление ничего не спрашивает — и заставлять портал слать пустой объект ради
 * одного случая незачем.
 */
const restoreUserSchema = z
  .object({
    personId: z.string().uuid().optional(),
    confirmNameMismatch: z.boolean().optional().default(false),
  })
  .strict()
  .optional();

const personCandidatesQuerySchema = z
  .object({
    /** Что набрал администратор: часть ФИО, адрес или цифры телефона. */
    query: z.string().trim().max(100).optional(),
    /** Учётка, которой ищут работника: по её приметам собирается подсказка (Р30). */
    userId: z.string().uuid().optional(),
  })
  .strict();

/**
 * Сколько кандидатов показывать. Десять — это ровно тот список, который человек прочитает
 * глазами: подсказка помогает узнать своего работника, а не заменяет справочник, и длинная
 * выдача превратила бы выбор в пролистывание с той же вероятностью ошибки.
 */
const PERSON_CANDIDATE_LIMIT = 10;

/** Транзакция drizzle: письмо о доступе ставится вместе с решением, ради которого отправляется. */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Соединение, которым читается карточка учётки. Вне правки это глобальное `db` — карточку
 * спрашивают и списком, и ответом ручки; внутри правки это её транзакция: карточка «после», снятая
 * мимо транзакции, показала бы состояние «до», а по паре карточек собирается перечень изменений
 * для журнала (ADR 0109).
 */
type Reader = Tx | typeof db;

/**
 * Поставить письмо о решении по учётной записи и назвать исход отправки.
 *
 * Три письма — отказ, одобрение, заведение учётки — отличаются только содержимым, а правило
 * отправки у них одно, и живёт оно здесь, а не трижды в маршрутах. Правило такое: письма не было,
 * потому что его не просили; письмо поставлено; письмо просили, но почта выключена. Последний
 * случай нельзя проглотить молча — администратор уйдёт уверенным, что человека предупредили, —
 * и нельзя превратить в отказ: решение по учётке административное и от состояния почтового
 * контура зависеть не должно.
 *
 * Содержимое строится лениво: при выключенной почте собирать его незачем, а сборка письма о
 * доступе ещё и проверяет адрес портала (`assertOwnOrigin`) и падала бы на неверном
 * `PUBLIC_ORIGIN` там, где письма всё равно не будет.
 */
async function queueAccessMail(
  tx: Tx,
  input: {
    requested: boolean;
    kind: MailKind;
    dedupeKey: string;
    to: string;
    subject: string;
    content: () => MailContent;
    userId: string;
  },
): Promise<MailOutcome> {
  if (!input.requested) return 'not_requested';
  if (!config.mail.enabled) return 'mail_disabled';
  await queueMail(
    {
      kind: input.kind,
      dedupeKey: input.dedupeKey,
      to: input.to,
      subject: input.subject,
      content: input.content(),
      userId: input.userId,
      entityType: 'user',
      entityId: input.userId,
    },
    { tx },
  );
  return 'queued';
}

/**
 * Заявка на регистрацию: учётка, которую завёл сам пользователь и которую администратор ещё не
 * рассмотрел. Отличается от деактивированной именно отсутствием роли — роль назначают вместе с
 * активацией, а саморегистрация её не ставит (ADR 0034).
 */
const unreviewedRegistration = and(eq(users.isActive, false), isNull(users.role));

/**
 * То же среди действующих записей — для счётчика и для списка без архива. Отклонённая заявка
 * ушла в soft delete и в очереди не висит, но остаётся заявкой: с `includeDeleted` список
 * показывает и её, поэтому признак «удалена» стоит отдельным условием, а не внутри этого.
 */
const pendingRegistration = and(isNull(users.deletedAt), unreviewedRegistration);

/**
 * Работник, которому принадлежит учётка (ADR 0008). У роли «Водитель» связь обязательна и держится
 * CHECK `users_driver_person_check` (ADR 0102, Р2): кабинет отвечает на вопросы про человека —
 * какое у него задание, на какой машине он работал, — и без карточки не ответит ни на один.
 *
 * ФИО и телефон здесь не дублируют поля учётки, а показывают вторую сторону пары: после привязки
 * владелец этих полей — справочник (Р31), и форма учётки обязана показать расхождение, а не
 * молча выбрать, чьё значение правдивее.
 */
interface UserRowJoined {
  id: string;
  email: string;
  lastName: string;
  firstName: string;
  middleName: string;
  fullName: string;
  phone: string;
  requestedRole: UserDto['requestedRole'];
  requestedObject: string;
  requestedCompany: string;
  requestedComment: string;
  role: UserDto['role'];
  isActive: boolean;
  mustChangePassword: boolean;
  emailVerifiedAt: Date | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
  counterpartyType: CounterpartyType | null;
  personId: string | null;
  personLastName: string | null;
  personFirstName: string | null;
  personMiddleName: string | null;
  personFullName: string | null;
  personPhone: string | null;
  personEmail: string | null;
  personDeletedAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Работник строки. Проверяется `personFullName`, а не `personId`: связь объявлена
 * `ON DELETE SET NULL` без типизированного FK (цикл `users` ↔ `persons`), и одного
 * идентификатора мало, чтобы утверждать, что карточка нашлась.
 */
function personRefOf(r: UserRowJoined): UserPersonRefDto | null {
  if (!r.personId || r.personFullName === null) return null;
  return {
    id: r.personId,
    lastName: r.personLastName ?? '',
    firstName: r.personFirstName ?? '',
    middleName: r.personMiddleName ?? '',
    fullName: r.personFullName,
    phone: r.personPhone ?? '',
    email: r.personEmail ?? '',
    deletedAt: r.personDeletedAt?.toISOString() ?? null,
  };
}

/**
 * Карточка учётки из прочитанного: строка плюс наборы, посчитанные пачкой.
 *
 * Наборы приходят сюда **кодами и правами**, а не готовыми полями ответа, потому что все три поля
 * доступа выводятся из них одним и тем же способом и обязаны быть согласованы между собой: пометки
 * рядом с ролью — пересечение кодов с системными (`systemAddonsOf`), колонка «наборы» — сами коды,
 * список прав — `permissionsFor` от субъекта. Собери их врозь у карточки и у списка — и два ответа
 * на один вопрос разошлись бы в первую же правку.
 *
 * **The subject is assembled here whole and must not be cut** (ADR 0106, decision 5): role,
 * counterparty type, addons, set permissions. A missing source would look not like an error but
 * like a shorter list of rights — the showcase would say "he cannot" where the server allows. The
 * counterparty type is the easiest one to lose: an external executor gets every right from its
 * type (ADR 0038), its narrow directory read included (O16), and the role alone grants nothing.
 */
function toDto(
  r: UserRowJoined,
  objects: UserDto['constructionObjects'],
  departments: UserDto['departments'],
  approvalDepartments: UserDto['approvalDepartments'],
  grantCodes: string[],
  grantPermissions: Permission[],
  /**
   * Назначения учётки целиком — то, чем форма рисует чекбоксы и собирает высказывание (план
   * «полномочия назначаются в окне учётки», §4). Рядом с кодами, а не вместо них: коды отвечают
   * витрине «Права», а форме нужны `id`, имя и версия — и у назначения, несовместимого с выбранной
   * ролью, взять их больше неоткуда.
   */
  grants: UserAccountDto['grants'],
  /** The su10 link block of the card; `null` — the account has no link (ADR 0266). */
  identity: UserIdentityDto | null,
): UserAccountDto {
  const addons = systemAddonsOf(grantCodes);
  return {
    id: r.id,
    email: r.email,
    lastName: r.lastName,
    firstName: r.firstName,
    middleName: r.middleName,
    fullName: r.fullName,
    phone: r.phone,
    requestedRole: r.requestedRole,
    requestedObject: r.requestedObject,
    requestedCompany: r.requestedCompany,
    requestedComment: r.requestedComment,
    role: r.role,
    isActive: r.isActive,
    mustChangePassword: r.mustChangePassword,
    emailVerifiedAt: r.emailVerifiedAt?.toISOString() ?? null,
    constructionObjects: objects,
    departments,
    approvalDepartments,
    addons,
    grantCodes,
    grants,
    /*
     * Эффективные права учётки (план реструктуризации §12, этап 2б): считает их сервер, потому что
     * витрина больше не может — состав набора лежит в базе, а не в матрице.
     *
     * **Порядок словарный (`PERMISSIONS`), и это часть контракта, а не побочный эффект.** Его задаёт
     * сам `permissionsFor` — `PERMISSIONS.filter(…)`, — и здесь список не переупорядочивается ни
     * алфавитом, ни ответом базы: витрина сравнивает наборы прав между учётками, и нестабильный
     * порядок давал бы разный ответ на одинаковый состав.
     *
     * Копия, а не `readonly` из контрактов: это тело ответа, и держать в нём ссылку на массив,
     * который вернула матрица, незачем.
     */
    permissions: [
      ...permissionsFor({
        role: r.role,
        counterpartyType: r.counterpartyType,
        addons,
        grantPermissions,
      }),
    ],
    counterpartyId: r.counterpartyId,
    counterpartyName: r.counterpartyName,
    counterpartyType: r.counterpartyType,
    person: personRefOf(r),
    identity,
    deletedAt: r.deletedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

const selectCols = {
  id: users.id,
  email: users.email,
  lastName: users.lastName,
  firstName: users.firstName,
  middleName: users.middleName,
  fullName: users.fullName,
  phone: users.phone,
  requestedRole: users.requestedRole,
  requestedObject: users.requestedObject,
  requestedCompany: users.requestedCompany,
  requestedComment: users.requestedComment,
  role: users.role,
  isActive: users.isActive,
  mustChangePassword: users.mustChangePassword,
  emailVerifiedAt: users.emailVerifiedAt,
  counterpartyId: users.counterpartyId,
  counterpartyName: counterparties.name,
  counterpartyType: counterparties.type,
  personId: users.personId,
  personLastName: persons.lastName,
  personFirstName: persons.firstName,
  personMiddleName: persons.middleName,
  personFullName: persons.fullName,
  personPhone: persons.phone,
  personEmail: persons.email,
  personDeletedAt: persons.deletedAt,
  deletedAt: users.deletedAt,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
};

function usersQuery(reader: Reader = db) {
  return (
    reader
      .select(selectCols)
      .from(users)
      .leftJoin(counterparties, eq(users.counterpartyId, counterparties.id))
      // Карточка работника — тем же запросом, что и контрагент, и по той же причине: список учёток
      // должен различать водителя с привязкой и водителя без неё, не спрашивая справочник построчно.
      .leftJoin(persons, eq(users.personId, persons.id))
  );
}

/**
 * Карточка учётки всегда идёт с областью: клиент правит набор, а не отдельные привязки.
 *
 * Пометки рядом с ролью, коды наборов и список прав читаются из назначенных полномочий (ADR 0106,
 * шаг 1c) — тем же источником, которым считается доступ. Второй ответ на «что учётке выдано»
 * разошёлся бы с первым в тот же момент, когда таблицы перехода разъедутся, и карточка показывала бы
 * не то, чем человек работает.
 *
 * Состав полей и порядок чтения — те же, что у списка, и собирает ответ один `toDto`: карточка и
 * строка списка обязаны отвечать одинаково, а два разных ответа на один вопрос расходятся ровно
 * тогда, когда правят один из них.
 *
 * **Соединение приходит параметром.** По умолчанию глобальное `db` — карточку спрашивают и вне
 * всякой правки. Внутри транзакции правки передаётся её `tx`, и иначе нельзя: событие доступа
 * пишется той же транзакцией (§5.1 плана «полномочия в окне учётки»), а его перечень изменений
 * считается по карточке «после» — снятая мимо транзакции, она описывала бы состояние «до».
 */
async function fetchUserDto(id: string, reader: Reader = db): Promise<UserAccountDto | null> {
  const [row] = await usersQuery(reader).where(eq(users.id, id));
  if (!row) return null;
  const [
    objects,
    departments,
    approvalDepartments,
    grantCodes,
    grantPermissions,
    grants,
    identity,
  ] = await Promise.all([
    objectsByUserIds([id], reader),
    departmentsByUserIds([id], reader),
    approvalDepartmentsByUserIds([id], reader),
    grantCodesByUserIds(reader, [id]),
    grantPermissionsByUserIds(reader, [id]),
    grantRefsByUserIds(reader, [id]),
    identityBlocksByUserIds(reader, [id]),
  ]);
  return toDto(
    row,
    objects.get(id) ?? [],
    departments.get(id) ?? [],
    approvalDepartments.get(id) ?? [],
    grantCodes.get(id) ?? [],
    grantPermissions.get(id) ?? [],
    grants.get(id) ?? [],
    identity.get(id) ?? null,
  );
}

/**
 * Контрагент учётки (ADR 0010, 0038). Для внешнего исполнителя он обязателен и задаёт сразу
 * две вещи: чьи заявки видны и в каком модуле учётка работает — модуль следует из типа
 * контрагента (оператор вывоза ведёт вывоз, арендодатель ТС — заказ техники).
 *
 * Годятся только типы, за которых в портале кто-то работает (`COUNTERPARTY_TYPES_WITH_ACCOUNTS`,
 * выводятся из матрицы прав): учётка на генподрядчике не получила бы ни одного модульного права
 * и вошла бы в портал, где ей нечего делать. Для остальных ролей поле пустое — область видимости
 * у них задаётся иначе (объект у «Штаба») или не ограничена.
 */
async function resolveCounterpartyId(
  role: UserDto['role'],
  counterpartyId: string | null | undefined,
): Promise<string | null> {
  if (!isCounterpartyScopedRole(role)) return null;
  if (!counterpartyId) {
    throw err.badRequest(`Для роли «${roleLabels[role!]}» обязателен контрагент`, {
      counterpartyId: 'Выберите контрагента',
    });
  }
  const [cp] = await db
    .select({
      type: counterparties.type,
      isActive: counterparties.isActive,
      deletedAt: counterparties.deletedAt,
    })
    .from(counterparties)
    .where(eq(counterparties.id, counterpartyId));
  if (!cp || cp.deletedAt) throw err.badRequest('Контрагент не найден');
  if (!counterpartyTypeHasAccounts(cp.type)) {
    const allowed = COUNTERPARTY_TYPES_WITH_ACCOUNTS.map(
      (t) => `«${counterpartyTypeLabels[t]}»`,
    ).join(' или ');
    throw err.badRequest(`Учётку исполнителя можно привязать к контрагенту типа ${allowed}`, {
      counterpartyId: `Нужен контрагент типа ${allowed}`,
    });
  }
  if (!cp.isActive) throw err.badRequest('Контрагент неактивен');
  return counterpartyId;
}

/**
 * Тип контрагента — вторая ось субъекта доступа (ADR 0038), и барьеры итога считаются вместе с ней.
 *
 * Отдельным чтением, а не полем `resolveCounterpartyId`: тот отвечает на «годится ли контрагент» и
 * зовётся не всегда — у роли вне контрагентской оси он возвращает `null`, не читая ничего. А тип
 * нужен обеим сторонам расчёта: у роли внешнего исполнителя весь модуль приходит именно от типа, и
 * субъект, собранный без него, отвечал бы на барьеры более коротким списком прав, чем сервер выдаёт.
 */
async function counterpartyTypeOf(
  reader: Reader,
  counterpartyId: string | null,
): Promise<CounterpartyType | null> {
  if (counterpartyId === null) return null;
  const [row] = await reader
    .select({ type: counterparties.type })
    .from(counterparties)
    .where(eq(counterparties.id, counterpartyId));
  return row?.type ?? null;
}

/**
 * Объекты учётки (ADR 0039). Инвариант «объектной роли обязателен объект» держится здесь:
 * с переходом на множественную привязку CHECK `users_rukstroy_object_check` снят — он читал
 * колонку своей строки, а набор лежит в отдельной таблице (миграция 0063).
 *
 * У остальных ролей набор пуст, как и контрагент: область у них задана иначе или не ограничена,
 * а привязка, ни на что не влияющая, в карточке читается как действующее ограничение.
 */
function resolveObjectIds(role: UserDto['role'], objectIds: string[]): string[] {
  if (!isObjectScopedRole(role)) return [];
  if (objectIds.length === 0) {
    throw err.badRequest(`Для роли «${roleLabels[role!]}» обязателен объект`, {
      constructionObjectIds: 'Укажите хотя бы один объект',
    });
  }
  return objectIds;
}

/**
 * Отделы учётки (ADR 0040) — вторая ось области, по тому же правилу, что объекты. Пустой набор
 * у остальных ролей означает и второй инвариант: объекты и отделы вместе не встречаются, потому
 * что роль работает ровно на одной оси — обнулением набора чужой оси он и держится.
 *
 * В БД это не выражается: CHECK читает колонки своей строки, а наборы лежат в двух отдельных
 * таблицах. Отсюда же требование к клиенту не присылать оба набора — оно проверяется схемой
 * (`createUserSchema`), чтобы ошибка указала на поле, а не пришла общим 400.
 */
function resolveDepartmentIds(role: UserDto['role'], departmentIds: string[]): string[] {
  if (!isDepartmentScopedRole(role)) return [];
  if (departmentIds.length === 0) {
    throw err.badRequest(`Для роли «${roleLabels[role!]}» обязателен отдел`, {
      departmentIds: 'Укажите хотя бы один отдел',
    });
  }
  return departmentIds;
}

/**
 * Visa departments of the account (ADR 0245): kept only for a role whose visa they limit
 * (`acceptsApprovalDepartments`), emptied for every other role by the same rule `resolve*` above
 * apply to a foreign axis — a link that limits nothing would read in the card as a restriction.
 */
function resolveApprovalDepartmentIds(role: UserDto['role'], departmentIds: string[]): string[] {
  return acceptsApprovalDepartments(role) ? departmentIds : [];
}

/**
 * A visa that only visa departments make effective needs at least one (owner decision 05.11.2026).
 * Asked on the effective permissions after the operation, so it covers a grant checked in the form
 * as well as a role change that switches a held grant on. Without it the grant would be issued and
 * give nothing, and the administrator would believe the access exists.
 */
function assertApprovalDepartments(
  role: UserDto['role'],
  permissionsAfter: readonly Permission[],
  approvalDepartmentIds: readonly string[],
): void {
  if (approvalDepartmentIds.length > 0) return;
  if (!needsApprovalDepartments(role, permissionsAfter)) return;
  throw err.badRequest(APPROVAL_DEPARTMENTS_REQUIRED_MESSAGE, {
    approvalDepartmentIds: APPROVAL_DEPARTMENTS_REQUIRED_MESSAGE,
  });
}

/**
 * Надстройки учётки (ADR 0086) — третья ось субъекта доступа, а не третья ось области: набор
 * обнулять по роли, как это делают `resolve*` выше, здесь нечего. Проверяется одно — что каждая
 * надстройка прикрепляется к этой роли (`ROLE_ADDON_BASE_ROLES`).
 *
 * Сверяется **итоговое** состояние учётки: и присланный набор с присланной ролью, и оставшийся от
 * прежней правки набор с новой ролью. Поэтому смена роли на несовместимую при живой надстройке —
 * 400, а не тихое снятие: снять доступ молча значило бы отобрать его так, что этого никто не
 * заметит, и администратор снимает надстройку явно.
 */
/**
 * Упраздняемая роль больше не назначается — закрытый вход шага prepare (план §13.2, ADR 0113).
 *
 * Проверка стоит здесь, а не в схеме запроса, ровно потому, что решает не значение, а **переход**:
 * `shtab` в теле правки означает «оставить как было» у действующего штаба и «завести нового» у
 * всех остальных, и запретить надо только второе. Схема различить их не может — она не видит
 * прежней строки.
 *
 * Зачем это в релизе, который никого не переводит: между выдачей замещающих наборов (миграции 0155
 * и 0156) и самим переводом проходит релиз, и всё это время работающая версия старую роль знает.
 * Заведи она нового «штаба» — перевод, который идёт по снимку, о нём не узнает, а `UPDATE` молча
 * отберёт у человека заказ техники.
 */
function assertRoleAssignable(next: UserDto['role'], current: UserDto['role']): void {
  const issue = retiringRoleIssue(next, current);
  if (issue) throw err.badRequest(issue, { role: issue });
}

function resolveAddons(role: UserDto['role'], addons: RoleAddon[]): RoleAddon[] {
  // Дубль убирается здесь, а не только при записи: этот же набор уходит в журнал, и «выдано
  // дважды» рассказывало бы о клиенте, а не о правах учётки.
  const next = [...new Set(addons)];
  const issue = roleAddonIssue(role, next);
  if (issue) throw err.badRequest(issue, { addons: issue });
  return next;
}

/**
 * Пусто — это пустая строка, а не NULL: и `users`, и `persons` хранят отчество, телефон и адрес
 * именно так. От этого зависит правило дозаполнения (Р31), поэтому проверка одна на все поля.
 */
const isBlank = (v: string): boolean => v.trim() === '';

/**
 * Одно ли это имя. Сравнение без регистра и лишних пробелов: «иванов » и «Иванов» — один человек,
 * и требовать за такое различие подтверждения администратора значило бы приучить его ставить
 * галочку не глядя — ровно там, где она единственная защита от однофамильца.
 */
const sameName = (a: string, b: string): boolean =>
  a.trim().toLocaleLowerCase('ru') === b.trim().toLocaleLowerCase('ru');

/** Учётка глазами привязки: то, с чем сверяется карточка работника (Р30, Р31). */
interface AccountFacts {
  /** `null` — учётку только заводят: занятость работника считается без исключения по себе. */
  id: string | null;
  lastName: string;
  firstName: string;
  middleName: string;
  phone: string;
  email: string;
}

/** Что дала привязка: кого поставить, что дозаполнить в учётке и что записать в журнал. */
interface PersonBinding {
  personId: string | null;
  /** Поля учётки, взятые из карточки: применяются тем же UPDATE, что и сама привязка. */
  userFields: { middleName?: string; phone?: string };
  /** Что и куда перенесено — единственный след молчаливого дозаполнения (Р31). */
  filled: Record<string, 'user' | 'person'>;
  /** Расхождение ФИО подтверждено администратором (Р30): факт подтверждения идёт в журнал. */
  nameMismatchConfirmed: boolean;
}

/**
 * Работник учётки (ADR 0102): проверка выбора и перенос недостающих полей — одним местом на
 * заведение, правку и восстановление из архива.
 *
 * Обязательность здесь ровно та же, что в CHECK `users_driver_person_check` (Р2), а не мягче:
 * живая учётка водителя без карточки не ответит ни на один вопрос кабинета, а обнаружится это в
 * шесть утра, когда человек полез смотреть задание.
 *
 * Отвязки живой водительской учётки не бывает (Р6): ошибочно привязанного **заменяют** одним
 * действием, потому что между шагами «отвязать» и «привязать» строка нарушала бы CHECK, а
 * транзакция из двух запросов портала не гарантируется ничем. Отвязка допустима только вместе со
 * сменой роли — тогда условие снимается само.
 */
async function resolvePersonBinding(
  tx: Tx,
  input: {
    /** Роль после правки: обязательность работника считается по ней, а не по прежней. */
    role: UserDto['role'];
    /** Работник до правки; `null` у новой учётки. */
    currentPersonId: string | null;
    /** Присланный работник: `undefined` — поле не трогали, `null` — просят отвязать. */
    personId: string | null | undefined;
    account: AccountFacts;
    confirmNameMismatch: boolean;
    actorId: string;
  },
): Promise<PersonBinding> {
  const { account } = input;
  const nextPersonId = input.personId !== undefined ? input.personId : input.currentPersonId;
  const unchanged: PersonBinding = {
    personId: nextPersonId,
    userFields: {},
    filled: {},
    nameMismatchConfirmed: false,
  };
  if (!nextPersonId) {
    if (isPersonScopedRole(input.role)) {
      throw err.badRequest(`Для роли «${roleLabels.driver}» обязателен работник справочника`, {
        personId: 'Выберите работника',
      });
    }
    return unchanged;
  }
  // Тот же работник — сверять нечего. Повторная сверка при каждом сохранении карточки затирала бы
  // правки кадров: после привязки владелец ФИО и телефона — справочник (Р31), и учётка их не
  // переписывает, даже когда администратор набрал в форме что-то своё.
  if (nextPersonId === input.currentPersonId) return unchanged;

  // Карточка читается под блокировкой: между проверкой «учётки на него нет» и записью связи
  // второй администратор успел бы завести свою, и от двух живых учёток на одного человека остался
  // бы только отказ частичного индекса пятисоткой.
  const [person] = await tx
    .select()
    .from(persons)
    .where(eq(persons.id, nextPersonId))
    .for('update');
  if (!person) {
    throw err.badRequest('Работник не найден в справочнике', {
      personId: 'Выберите работника из справочника',
    });
  }
  if (person.deletedAt) {
    throw err.badRequest('Карточка работника в архиве — восстановите её или выберите другого', {
      personId: 'Карточка работника в архиве',
    });
  }
  const [taken] = await tx
    .select({ email: users.email })
    .from(users)
    .where(
      and(
        eq(users.personId, nextPersonId),
        // Архивная учётка человека не занимает (ADR 0063): вернувшийся сотрудник иначе не получил
        // бы новой, а старую всё равно восстанавливают с человеком (Р8).
        isNull(users.deletedAt),
        account.id ? ne(users.id, account.id) : undefined,
      ),
    );
  if (taken) {
    throw err.badRequest(
      `На этого работника уже заведена учётная запись ${taken.email} — сначала заархивируйте её`,
      { personId: 'У работника уже есть учётная запись' },
    );
  }

  // Расхождение фамилии или имени — отдельный разговор (Р30), а не одно из полей сверки. Отчества
  // здесь нет намеренно: его пишут по-разному и часто не пишут вовсе, и подтверждение по нему
  // спрашивалось бы у половины привязок — то есть перестало бы что-либо значить.
  const nameMismatch =
    !sameName(person.lastName, account.lastName) || !sameName(person.firstName, account.firstName);
  if (nameMismatch && !input.confirmNameMismatch) {
    throw err.badRequest(
      `ФИО учётки (${account.lastName} ${account.firstName}) и карточки (${person.fullName}) различаются — подтвердите, что это один человек`,
      { confirmNameMismatch: 'Подтвердите, что это один человек' },
    );
  }

  // Дозаполнение (Р31): пусто с одной стороны — переносим молча, отметив в журнале; заполнено с
  // обеих и различается — не трогаем ничего, различие показывает форма. Фамилии и имени в переносе
  // нет: они обязательны с обеих сторон (CHECK `*_not_blank`), переносить там нечего, а различие
  // разбирается подтверждением выше.
  const userFields: PersonBinding['userFields'] = {};
  const personFields: { middleName?: string; phone?: string; email?: string } = {};
  const filled: PersonBinding['filled'] = {};
  if (isBlank(account.middleName) && !isBlank(person.middleName)) {
    userFields.middleName = person.middleName;
    filled.middleName = 'user';
  } else if (!isBlank(account.middleName) && isBlank(person.middleName)) {
    personFields.middleName = account.middleName;
    filled.middleName = 'person';
  }
  if (isBlank(account.phone) && !isBlank(person.phone)) {
    userFields.phone = person.phone;
    filled.phone = 'user';
  } else if (!isBlank(account.phone) && isBlank(person.phone)) {
    personFields.phone = account.phone;
    filled.phone = 'person';
  }
  // Адрес переносится только в карточку: владелец адреса — учётка (Р31), а на `persons.email`
  // шлёт письма рассылка «Задание водителю» — пустой адрес там означает, что задание не уйдёт
  // вовсе. Обратного переноса нет: адрес учётки это логин, и менять его привязкой нельзя.
  if (isBlank(person.email)) {
    personFields.email = account.email;
    filled.email = 'person';
  }

  if (Object.keys(personFields).length > 0) {
    await tx
      .update(persons)
      .set({
        ...personFields,
        updatedBy: input.actorId,
        // Версия карточки растёт: правку сделали мы, и открытая рядом карточка водителя должна
        // упереться в конфликт, а не сохраниться поверх перенесённого.
        version: person.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(persons.id, person.id));
  }

  return { personId: nextPersonId, userFields, filled, nameMismatchConfirmed: nameMismatch };
}

/**
 * Гонка двух привязок доходит до частичного UNIQUE `users_person_unique` — проверка выше её не
 * ловит: между `SELECT` и записью связь мог занять параллельный запрос. Без разбора `23505`
 * администратор получил бы 500 там, где ему нужно то же сообщение, что и при обычной занятости.
 */
function asPersonConflict(e: unknown): unknown {
  const pg = pgErrorOf(e);
  if (pg?.code === '23505' && pg.constraint === 'users_person_unique') {
    return err.conflict('На этого работника только что завели учётную запись — обновите список');
  }
  return e;
}

/**
 * Что рассказать журналу о привязке. Дозаполнение идёт молча (Р31), и запись здесь — единственный
 * его след: без неё «откуда у учётки взялся телефон» осталось бы вопросом без ответа. Подтверждение
 * расхождения ФИО (Р30) — по той же причине: решение принял человек, и оно должно быть названо.
 */
function bindingMetadata(binding: PersonBinding): Record<string, unknown> {
  return {
    ...(binding.personId ? { personId: binding.personId } : {}),
    ...(Object.keys(binding.filled).length > 0 ? { filledFields: binding.filled } : {}),
    ...(binding.nameMismatchConfirmed ? { nameMismatchConfirmed: true } : {}),
  };
}

/*
 * ── Полномочия в форме учётки (план «полномочия назначаются в окне учётки», §5) ──────────────────
 *
 * Здесь только порядок шагов операции и выбор ответа на отказ: сама разница, барьеры, сверка версий
 * и раскладка дельты живут в `services/grant-catalog.ts`. Двух реализаций одного барьера в проекте
 * быть не должно — они разъедутся на первой же правке каталога, и путь выдачи из реестра
 * (`routes/user-grants.ts`) считает то же самое теми же функциями.
 */

/**
 * Сигнал повтора транзакции: под блокировкой строки учётки нашлось назначение, чей набор в
 * захваченное множество не попал (Р6).
 *
 * Исключением, а не возвращаемым значением, потому что откатить нужно всю транзакцию: множество
 * наборов известно не полностью — кандидаты читаются **до** блокировки строки учётки, — и между
 * чтением и захватом параллельная выдача успевает добавить назначение. Взять недостающую блокировку
 * после строки учётки нельзя: это встречный порядок захвата, то есть ровно тот дедлок, ради
 * предотвращения которого правило «наборы, потом учётки» и объявлено. Повтор дешевле — транзакция к
 * этому моменту ничего не записала.
 */
class GrantLockMissed extends Error {
  constructor(readonly grantIds: readonly string[]) {
    super('grant lock missed');
    this.name = 'GrantLockMissed';
  }
}

/**
 * Сколько раз правка повторяется, не добрав блокировку. Три, а не «пока не сойдётся»: каждый повтор
 * расширяет захваченное множество, и три подряд неудачи означают не гонку, а поток выдач по этой
 * учётке — тогда честнее отказать, чем крутиться под чужой нагрузкой.
 */
const GRANT_LOCK_ATTEMPTS = 3;

/** Правка учётки с повтором при недобранной блокировке набора (Р6). */
async function withGrantLocks<T>(run: (extra: readonly string[]) => Promise<T>): Promise<T> {
  const extra = new Set<string>();
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run([...extra]);
    } catch (e) {
      if (!(e instanceof GrantLockMissed)) throw e;
      if (attempt >= GRANT_LOCK_ATTEMPTS) {
        throw err.conflict(
          'Полномочия этой учётной записи меняли одновременно с вами — откройте карточку заново и повторите.',
        );
      }
      for (const grantId of e.grantIds) extra.add(grantId);
    }
  }
}

/**
 * Наборы под блокировками, разобранные для планировщика: состав, версия и совместимые роли.
 *
 * Мягко удалённые в каталог не попадают: они не действуют ни у кого, форма их не показывает, и
 * названный в теле удалённый набор обязан прийти отказом «его больше нет» (409), а не выдаться.
 */
async function plannedGrantsOf(
  tx: Tx,
  locked: ReadonlyMap<string, GrantRow>,
): Promise<Map<string, PlannedGrant>> {
  const alive = [...locked.values()].filter((row) => row.deletedAt === null);
  const composition = await compositionByGrantIds(
    tx,
    alive.map((row) => row.id),
  );
  return new Map(
    alive.map((row) => [
      row.id,
      {
        id: row.id,
        code: row.code,
        name: row.name,
        version: row.version,
        permissions: composition.get(row.id)?.permissions ?? [],
        roles: composition.get(row.id)?.roles ?? [],
      },
    ]),
  );
}

/**
 * Отказ по высказыванию — и ответ у него зависит от кода (Р8).
 *
 * 409 у гонки идёт первым: набор удалили или подменили, пока карточка была открыта, и исход тут
 * другой, чем у остальных, — перечитать, а не поправить галочку. Всё прочее — 400, и путь поля
 * `grants` ставится всем, кроме молчания: поля `grants` в таком запросе нет вовсе, подсвечивать
 * нечего, и виновата не галочка, а устаревший экран.
 *
 * Тексты сходятся в один: нарушений бывает несколько сразу (не названо одно назначение, а другое
 * просят снять вопреки переводу ролей), и показать первое, спрятав второе, значило бы отправить
 * администратора чинить форму по одному отказу за заход.
 */
function refuseGrantStatements(violations: readonly GrantStatementIssue[]): never {
  const race = violations.find((issue) => issue.code === 'unknown');
  if (race) throw err.conflict(race.message);
  const text = violations.map((issue) => issue.message).join(' ');
  const silence = violations.every((issue) => issue.code === 'silence_forbidden');
  throw err.badRequest(text, silence ? undefined : { grants: text });
}

/**
 * Отказ по барьерам итога — то же тело, что у реестра выдач (`GrantValidationDetailsDto`): экран
 * раскладывает нарушения по форме, не разбирая текст обратно.
 *
 * Все нарушения кладутся в `violations`, а `holders` остаётся пустым, и это не потеря половины:
 * держатель у этой операции ровно один — учётка, которую сейчас правят, — и называть её по имени в
 * её же карточке было бы шумом. Путь поля ставится, только когда поле `grants` в запросе есть:
 * барьер могла нарушить и одна смена роли, и подсветить галочку, которой не присылали, нечем.
 */
function refuseGrantBarriers(violations: readonly GrantViolation[], onField: boolean): never {
  const details: GrantValidationDetailsDto = { violations: [...violations], holders: [] };
  const message = violations[0]?.message ?? 'Полномочия нельзя оставить у этой учётной записи';
  throw err.badRequest(message, onField ? { grants: message } : undefined, details);
}

/**
 * Гонка двух выдач одного набора одной учётке доходит до уникального ограничения. Дойти она может
 * только в обход порядка блокировок — обе транзакции держат строку набора, — но 500 на месте
 * понятного «повторите» здесь тот же худший исход, что и у остальных разборов `23505` в файле.
 */
function asAssignmentConflict(e: unknown): unknown {
  const pg = pgErrorOf(e);
  if (pg?.code === '23505' && pg.constraint === 'user_grants_user_grant_unique') {
    return err.conflict('Полномочие выдавали этой учётке одновременно с вами — повторите попытку');
  }
  return e;
}

/**
 * Запись разницы назначений (§5, шаг 8): выдача — строка `origin: 'manual'`, отзыв — удаление.
 *
 * `origin` у выдачи из формы всегда ручной: `migration` зарезервирован за переводом ролей, и на
 * этом различии держится его откат — он снимает ровно свои строки и выданного вручную не трогает.
 *
 * Возвращает идентификаторы заведённых назначений: их называет журнал, а вторым чтением после
 * вставки они уже не находятся однозначно — строку могли пересоздать.
 */
async function applyGrantPlan(
  tx: Tx,
  userId: string,
  plan: GrantStatementPlan,
  actorId: string,
): Promise<Map<string, string>> {
  const assignmentIds = new Map<string, string>();
  if (plan.toRevoke.length > 0) {
    await tx.delete(userGrants).where(
      and(
        eq(userGrants.userId, userId),
        inArray(
          userGrants.grantId,
          plan.toRevoke.map((assignment) => assignment.id),
        ),
      ),
    );
  }
  if (plan.toAssign.length === 0) return assignmentIds;
  let created: { id: string; grantId: string }[];
  try {
    created = await tx
      .insert(userGrants)
      .values(
        plan.toAssign.map((grant) => ({
          userId,
          grantId: grant.id,
          grantedBy: actorId,
          origin: 'manual' as const,
        })),
      )
      .returning({ id: userGrants.id, grantId: userGrants.grantId });
  } catch (e) {
    throw asAssignmentConflict(e);
  }
  for (const row of created) assignmentIds.set(row.grantId, row.id);
  return assignmentIds;
}

/**
 * События выдачи и отзыва — **те же**, что пишет реестр выдач, и с тем же составом `metadata`
 * (Р11). Иначе срез журнала (ADR 0117) и вопрос «кто выдал Аудитора» отвечали бы половиной правды:
 * выдачи, сделанные при приёме заявки, в нём бы не появились.
 *
 * Дельта в событии — доля **итоговой** дельты операции (§5.2), а не пересчёт по шагам: снимают
 * набор A и выдают B, оба дают одно право — пошаговый пересчёт написал бы «право снято», а следом
 * «право добавлено», хотя транзакционно доступ не прерывался ни на мгновение. Порядок событий
 * задаёт `attributeGrantDelta` и он объявлен: сначала отзывы, затем выдачи, внутри — по `grant_id`.
 */
async function writeGrantEvents(
  tx: Tx,
  params: {
    actorId: string;
    userId: string;
    /** Роль **после** правки: под ней выданный набор и действует. */
    role: Role | null;
    plan: GrantStatementPlan;
    delta: PermissionDelta;
    /** Идентификаторы заведённых назначений — от `applyGrantPlan`. */
    assignmentIds: ReadonlyMap<string, string>;
  },
): Promise<void> {
  const revoked = new Map(params.plan.toRevoke.map((assignment) => [assignment.id, assignment]));
  const assigned = new Map(params.plan.toAssign.map((grant) => [grant.id, grant]));
  const events = attributeGrantDelta({
    delta: params.delta,
    revoked: params.plan.toRevoke,
    assigned: params.plan.toAssign,
  });
  for (const event of events) {
    const gone = revoked.get(event.grantId);
    const grant: AssignedGrant | PlannedGrant | undefined = gone ?? assigned.get(event.grantId);
    if (!grant) continue;
    await writeAuditTx(tx, {
      actorUserId: params.actorId,
      action: event.operation === 'assign' ? 'grant.assign' : 'grant.revoke',
      // Цель события — учётка: так его находит разбор «что меняли у этого человека». Набор назван в
      // metadata, тем же составом полей, что у реестра выдач.
      entityType: 'user',
      entityId: params.userId,
      metadata: {
        grantId: grant.id,
        grantCode: grant.code,
        grantName: grant.name,
        assignmentId: gone ? gone.assignmentId : params.assignmentIds.get(event.grantId),
        // Происхождение снятой строки: «снято выданное вручную» и «снято выданное переводом ролей»
        // — разные события, и после удаления строки различить их будет уже нечем.
        origin: gone ? gone.origin : 'manual',
        role: params.role,
        permissions: grant.permissions,
        permissionsAdded: event.added,
        permissionsRemoved: event.removed,
      },
    });
  }
}

/**
 * Строки перечня изменений про полномочия (Р11) — рядом с надстройками и по их правилу: разницей, а
 * не составом. Панель пути учётки читает состав правки целиком, и «полномочия выданы» обязано стоять
 * там рядом с ролью, иначе выдача из окна учётки видна только отдельным событием.
 */
function grantChanges(plan: GrantStatementPlan): AuditChangeDto[] {
  const set = changeSet();
  set.listed(
    'grantsGranted',
    plan.toAssign.map((grant) => grant.name),
  );
  set.listed(
    'grantsRevoked',
    plan.toRevoke.map((assignment) => assignment.name),
  );
  return set.changes;
}

/** Идентификаторы наборов, которые операция обязана заблокировать: названные в теле плюс выданные. */
function grantLockCandidates(
  statements: readonly GrantStatement[] | undefined,
  assignments: readonly AssignedGrant[],
  extra: readonly string[],
): string[] {
  return [
    ...extra,
    ...(statements ?? []).map((statement) => statement.id),
    ...assignments.map((assignment) => assignment.id),
  ];
}

/**
 * What differs when an account is created from an su10 access request instead of the plain
 * «Добавить пользователя» (ADR 0266, owner decisions D10 and D11). Everything else — the role
 * checks, the scopes, the grants, the person binding, the audit — is the one path of this file, and
 * a second copy would diverge on the next change of the account form.
 */
export interface CreateUserHooks<T> {
  /** Owner decision D10: the temporary password must be changed at the first password sign-in. */
  mustChangePassword?: boolean;
  /** Owner decision D10: the temporary password stops working then, unless it was changed. */
  tempPasswordExpiresAt?: Date;
  /**
   * The person signs in through su10 and was never told a password, so the letter «Для вас заведена
   * учётная запись» (which says the administrator will pass the password on) must not go.
   */
  suppressAccountCreatedMail?: boolean;
  /** Extra metadata of the `user.create` audit row. */
  auditExtra?: Record<string, unknown>;
  /**
   * Runs in the creating transaction after the account, its scopes and its grants are written and
   * before the card is read for the answer and the audit row, so a refusal rolls the whole account
   * back and the card already shows what the hook added.
   */
  afterInsert?: (
    tx: Tx,
    created: { id: string; email: string; role: Role; isActive: boolean },
  ) => Promise<T>;
}

export interface CreatedUser<T> {
  user: UserAccountDto;
  notified: MailOutcome;
  /** What `afterInsert` returned. */
  extra: T;
}

/** The body of `POST /users`: the shared contract plus the driver's person fields. */
export type CreateUserBody = z.infer<typeof createUserBodySchema>;

/** `POST /users` and `POST /identity-requests/:id/create-user` both end here. */
export async function createUserAccount<T = undefined>(
  actor: { id: string },
  body: CreateUserBody,
  hooks: CreateUserHooks<T> = {},
): Promise<CreatedUser<T>> {
  const passwordHash = await hashPassword(body.password);
  // Новой учётке сравнивать не с чем: любая упраздняемая роль здесь — заведение нового человека
  // на роль, которой через релиз не станет.
  assertRoleAssignable(body.role, null);
  const counterpartyId = await resolveCounterpartyId(body.role, body.counterpartyId);
  const objectIds = resolveObjectIds(body.role, body.constructionObjectIds);
  const departmentIds = resolveDepartmentIds(body.role, body.departmentIds);
  const approvalDepartmentIds = resolveApprovalDepartmentIds(body.role, body.approvalDepartmentIds);
  const addons = resolveAddons(body.role, body.addons);
  let created;
  let extra: T | undefined;
  let binding: PersonBinding = {
    personId: null,
    userFields: {},
    filled: {},
    nameMismatchConfirmed: false,
  };
  let notified: MailOutcome = 'not_requested';
  try {
    created = await db.transaction(async (tx) => {
      // Архив адрес не занимает (ADR 0063) — та же проверка, что у саморегистрации.
      await assertEmailFree(tx, body.email);
      /*
       * Строки наборов — **до** строки учётки (Р6), даже когда учётки ещё нет: порядок захвата
       * один у всех операций, меняющих доступ, и заведение с полномочиями от него не освобождено.
       *
       * Перечитывания и повтора здесь нет, и не по недосмотру: назначений у ненаписанной строки не
       * бывает, ссылаться на неё параллельная выдача не может — идентификатор ещё никому не
       * известен, — и множество наборов операции задано телом целиком.
       */
      const locked = await lockGrants(
        tx,
        (body.grants ?? []).map((statement) => statement.id),
      );
      // Работник — до вставки и той же транзакцией: живая учётка водителя без него нарушает
      // CHECK, и порядок «сначала завести, потом привязать» оставлял бы её невозможной.
      binding = await resolvePersonBinding(tx, {
        role: body.role,
        currentPersonId: null,
        personId: body.personId,
        account: {
          id: null,
          lastName: body.lastName,
          firstName: body.firstName,
          middleName: body.middleName,
          phone: body.phone,
          email: body.email,
        },
        confirmNameMismatch: body.confirmNameMismatch,
        actorId: actor.id,
      });
      const [row] = await tx
        .insert(users)
        .values({
          email: body.email,
          lastName: body.lastName,
          firstName: body.firstName,
          // Отчество и телефон — с оглядкой на карточку: пустое поле формы заполняется из неё
          // молча (Р31), заполненное остаётся как ввели.
          middleName: binding.userFields.middleName ?? body.middleName,
          phone: binding.userFields.phone ?? body.phone,
          role: body.role,
          passwordHash,
          isActive: body.isActive,
          counterpartyId,
          personId: binding.personId,
          // Учётку завёл администратор — адрес он ввёл и проверил сам (ADR 0072). Требовать
          // подтверждения здесь значило бы блокировать активацию до того, как человек прочтёт
          // письмо, — а такие учётки и заводят затем, чтобы выдать доступ немедленно.
          emailVerifiedAt: new Date(),
          // Only an account created from an su10 access request carries these (ADR 0266, D10).
          ...(hooks.mustChangePassword ? { mustChangePassword: true } : {}),
          ...(hooks.tempPasswordExpiresAt
            ? { tempPasswordExpiresAt: hooks.tempPasswordExpiresAt }
            : {}),
        })
        .returning({ id: users.id });
      await replaceUserObjects(tx, row!.id, objectIds, actor.id);
      await replaceUserDepartments(tx, row!.id, departmentIds, actor.id);
      await replaceUserApprovalDepartments(tx, row!.id, approvalDepartmentIds, actor.id);
      await replaceUserAddons(tx, row!.id, addons, actor.id);

      /*
       * Полномочия заведённой учётки (§5, шаги 3–8). Назначений у новой строки нет, поэтому
       * снимать нечего, а «роль до» — `null`: переключать сменой роли тут тоже нечего.
       *
       * Отсутствие поля означает «пусто» (§4.1): новой учётке нечего сохранять, и молчание здесь
       * законно всегда — в отличие от правки, где оно упирается в границы (§4.2).
       */
      const plan = planGrantStatements({
        assignments: [],
        roleBefore: null,
        roleAfter: body.role,
        statements: body.grants,
        catalog: await plannedGrantsOf(tx, locked),
      });
      if (plan.violations.length > 0) refuseGrantStatements(plan.violations);
      assertGrantVersions(plan.versionsToCheck);
      // Барьеры — по итоговому субъекту (Р5): роль, тип контрагента и наборы разом. У новой
      // учётки левая сторона пуста, и вся дельта операции — это то, что человек получил.
      const outcome = grantOperationOutcome({
        before: { role: null, counterpartyType: null, grants: [] },
        after: {
          role: body.role,
          counterpartyType: await counterpartyTypeOf(tx, counterpartyId),
          grants: plan.grantsAfter,
        },
        assigned: plan.toAssign,
      });
      if (outcome.violations.length > 0) {
        refuseGrantBarriers(outcome.violations, body.grants !== undefined);
      }
      assertApprovalDepartments(body.role, outcome.permissionsAfter, approvalDepartmentIds);
      const assignmentIds = await applyGrantPlan(tx, row!.id, plan, actor.id);

      // Письмо только активной учётке: звать человека в портал, который его не пустит, хуже
      // молчания. Ключ без времени — учётку заводят один раз, различать в нём нечего.
      notified = await queueAccessMail(tx, {
        requested: body.notifyUser && body.isActive && !hooks.suppressAccountCreatedMail,
        kind: 'account_created',
        dedupeKey: `account-created:${row!.id}`,
        to: body.email,
        subject: ACCOUNT_CREATED_SUBJECT,
        content: () => accountCreatedContent(body.role),
        userId: row!.id,
      });
      // The su10 request flow links the account here, so the card read below already carries the link.
      extra = await hooks.afterInsert?.(tx, {
        id: row!.id,
        email: body.email,
        role: body.role,
        isActive: body.isActive,
      });

      /*
       * Карточка заведённой учётки и событие журнала — той же транзакцией, тем же соединением.
       *
       * Заведение учётки — событие доступа (§5.1): человек получил роль, область и, вместе с
       * надстройками, полномочия. Учётка, заведённая без строки в журнале, отвечает на вопрос
       * «кто её завёл» пустотой — а спрашивают об этом ровно тогда, когда доступ оказался
       * лишним. Поэтому запись строгая: её сбой откатывает и саму учётку.
       *
       * Карточка снимается тут же и отсюда же уходит в ответ: вне транзакции она ещё не видна,
       * а второе чтение после коммита показывало бы уже чужие правки.
       */
      const dto = (await fetchUserDto(row!.id, tx))!;
      await writeAuditTx(tx, {
        actorUserId: actor.id,
        action: 'user.create',
        entityType: 'user',
        entityId: row!.id,
        // Надстройка — выданный доступ (ADR 0086), и в журнале она стоит рядом с ролью: вопрос «кто
        // сделал человека оператором оргтехники» задают так же, как «кто выдал ему роль».
        // Активность записывается тут же: заведённая сразу активной учётка и заготовка «на потом» —
        // разные события, а по одной лишь роли они неразличимы.
        metadata: {
          role: body.role,
          addons,
          isActive: body.isActive,
          notified,
          ...hooks.auditExtra,
          ...bindingMetadata(binding),
          // Состав заведённой учётки словами (ADR 0109): роль, доступ, объекты, отделы,
          // надстройки, работник. Признаки выше остаются рядом — их читают записи, сделанные до
          // этого перечня. Полномочия идут той же строкой перечня, а событием выдачи — ниже.
          changes: [...userAuditChanges(null, dto), ...grantChanges(plan)],
        },
      });
      // События выдачи — после `user.create` и той же транзакцией: до неё entity, на которую они
      // ссылаются, ещё не существует, а мимо неё выдача осталась бы без строки в реестре.
      await writeGrantEvents(tx, {
        actorId: actor.id,
        userId: row!.id,
        role: body.role,
        plan,
        delta: outcome.delta,
        assignmentIds,
      });
      return dto;
    });
  } catch (e) {
    throw asPersonConflict(asEmailConflict(e));
  }
  return { user: created, notified, extra: extra as T };
}

export default async function usersRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const guards = { preHandler: [app.authenticate, app.requirePermission('users.manage')] };

  r.get('/', { ...guards, schema: { querystring: userListQuerySchema } }, async (req) => {
    const q = req.query;
    // Архив просит право `archive.read`, как и в остальных списках: право вести учётки и право
    // видеть удалённое — разные, и одно другого не подразумевает.
    const showDeleted = q.includeDeleted && can(requirePrincipal(req), 'archive.read');
    const where = and(
      showDeleted ? undefined : isNull(users.deletedAt),
      q.role === undefined ? undefined : eq(users.role, q.role),
      q.isActive === undefined ? undefined : eq(users.isActive, q.isActive),
      q.pending ? unreviewedRegistration : undefined,
      // Объект в наборе учётки (ADR 0039): EXISTS, а не join, — иначе строка размножилась бы по
      // числу объектов и `total` считал бы привязки вместо людей.
      q.constructionObjectId === undefined
        ? undefined
        : exists(
            db
              .select({ one: sql`1` })
              .from(userConstructionObjects)
              .where(
                and(
                  eq(userConstructionObjects.userId, users.id),
                  eq(userConstructionObjects.constructionObjectId, q.constructionObjectId),
                ),
              ),
          ),
      q.counterpartyId === undefined ? undefined : eq(users.counterpartyId, q.counterpartyId),
      q.requestedRole === undefined ? undefined : eq(users.requestedRole, q.requestedRole),
      // Дата регистрации — календарные сутки Europe/Moscow: `created_at` хранит момент времени, и
      // без явных границ дня «с 1 июля» отрезало бы утро первого числа по UTC.
      q.createdFrom === undefined
        ? undefined
        : gte(users.createdAt, new Date(`${q.createdFrom}T00:00:00.000+03:00`)),
      q.createdTo === undefined
        ? undefined
        : lte(users.createdAt, new Date(`${q.createdTo}T23:59:59.999+03:00`)),
      // Поиск идёт по трём полям сразу: адрес и ФИО — подстрокой как есть, телефон — по цифрам,
      // потому что записан он свободно и «9261234567» обязано находить «+7 926 123-45-67».
      or(
        searchCondition(q.search, [users.email, users.fullName]),
        phoneSearchCondition(q.search, users.phone),
      ),
    );
    const sortCols = {
      email: users.email,
      fullName: users.fullName,
      role: users.role,
      counterpartyName: counterparties.name,
      isActive: users.isActive,
      createdAt: users.createdAt,
    };
    const p = pageParams(q);
    const [rows, totalRows] = await Promise.all([
      usersQuery()
        .where(where)
        .orderBy(orderByFrom(sortCols, q.sortBy, q.sortOrder, 'createdAt'))
        .limit(p.limit)
        .offset(p.offset),
      db.select({ c: count() }).from(users).where(where),
    ]);
    const ids = rows.map((row) => row.id);
    // Пометки, коды наборов и права — из назначенных полномочий, как и в карточке: списком и по одной
    // учётке ответ обязан быть одним и тем же.
    //
    // Четыре запроса на страницу, а не на строку, и права здесь ничего к этому счёту не добавляют
    // сверх пятого: витрина «Права» перебирает живые учётки целиком — по ним считаются держатели
    // права, группировка по фактическому набору и пометка «только у администратора», — и запрос на
    // учётку превратил бы такой перебор в сотню обращений к базе.
    const [
      objects,
      departments,
      approvalDepartments,
      grantCodes,
      grantPermissions,
      grants,
      identity,
    ] = await Promise.all([
      objectsByUserIds(ids),
      departmentsByUserIds(ids),
      approvalDepartmentsByUserIds(ids),
      grantCodesByUserIds(db, ids),
      grantPermissionsByUserIds(db, ids),
      grantRefsByUserIds(db, ids),
      // One query for the page: the su10 mark of every row (ADR 0266).
      identityBlocksByUserIds(db, ids),
    ]);
    return {
      items: rows.map((row) =>
        toDto(
          row,
          objects.get(row.id) ?? [],
          departments.get(row.id) ?? [],
          approvalDepartments.get(row.id) ?? [],
          grantCodes.get(row.id) ?? [],
          grantPermissions.get(row.id) ?? [],
          grants.get(row.id) ?? [],
          identity.get(row.id) ?? null,
        ),
      ),
      total: Number(totalRows[0]!.c),
      page: p.page,
      pageSize: p.pageSize,
    };
  });

  /**
   * Счётчик для бейджа в меню. Отдельным маршрутом, а не полем в списке: бейдж рисуется на
   * каждой странице портала, и тянуть ради него страницу пользователей — лишний трафик.
   */
  r.get('/pending-count', guards, async () => {
    const [row] = await db.select({ c: count() }).from(users).where(pendingRegistration);
    return { count: Number(row!.c) };
  });

  /**
   * Кандидаты на привязку к учётке водителя (ADR 0102, Р30).
   *
   * Ручка живёт здесь, под `users.manage`, а не в справочнике водителей: справочник наружу не
   * отдаётся (§8 плана), а подсказка нужна ровно в форме учётки и отвечает десятком строк.
   *
   * Ищется двумя способами, и это не удобство. Пока администратор ничего не набрал, приметы
   * берутся из самой заявки: точный телефон и точный адрес стоят выше похожего ФИО, потому что
   * фамилия совпадает у однофамильцев, а номер и ящик — почти никогда. Набранный запрос подсказку
   * отменяет: его набрали как раз потому, что предложенное не подошло.
   *
   * Занятый человек в предложения не попадает: живая учётка на него уже есть
   * (`users_person_unique`), и выбрать его всё равно нельзя. Своя учётка не в счёт — она и есть
   * та, которую сейчас правят, и без исключения по себе поле показывало бы пустой список там, где
   * работник уже выбран.
   */
  r.get(
    '/person-candidates',
    { ...guards, schema: { querystring: personCandidatesQuerySchema } },
    async (req) => {
      const { query, userId } = req.query;
      const term = query?.trim() ?? '';
      const [account] = userId
        ? await db
            .select({ fullName: users.fullName, phone: users.phone, email: users.email })
            .from(users)
            .where(eq(users.id, userId))
        : [];
      // Ни запроса, ни учётки — искать не по чему: выдать «первых десятерых из справочника»
      // значило бы предложить привязать случайного человека.
      if (!term && !account) return { items: [] };

      // Совпадение примет: точный номер и точный адрес читаются как «это он», похожее ФИО — как
      // «посмотрите». Признаки считаются в запросе, а не в памяти: по ним же идёт порядок строк.
      const phoneMatch = sql<boolean>`${persons.phone} <> '' AND ${persons.phone} = ${account?.phone ?? ''}`;
      const emailMatch = sql<boolean>`${persons.email} <> '' AND ${persons.email} = ${account?.email ?? ''}`;
      // Похожесть ФИО — оператором `%` из pg_trgm: он идёт по индексу `persons_full_name_trgm` и
      // находит смену фамилии и опечатку, которых подстрока не найдёт. Пустое сравнение (учётку не
      // назвали) даёт «не похоже» у всех — и остаётся выражением по колонке: константу в ORDER BY
      // Postgres не принимает вовсе («non-integer constant in ORDER BY»).
      const nameMatch = sql<boolean>`${persons.fullName} % ${account?.fullName ?? ''}`;

      const rows = await db
        .select({
          id: persons.id,
          lastName: persons.lastName,
          firstName: persons.firstName,
          middleName: persons.middleName,
          fullName: persons.fullName,
          phone: persons.phone,
          email: persons.email,
          // Должность действующего трудового отношения: однофамильцев различают по ней и по
          // номеру телефона, а не по идентификатору, которого администратор не знает.
          jobTitle: sql<string>`COALESCE((SELECT e.job_title FROM ${personEmployments} e WHERE e.person_id = ${persons.id} AND e.ended_on IS NULL AND e.job_title <> '' LIMIT 1), '')`,
          phoneMatch,
          emailMatch,
          nameMatch,
        })
        .from(persons)
        .where(
          and(
            isNull(persons.deletedAt),
            notExists(
              db
                .select({ one: sql`1` })
                .from(users)
                .where(
                  and(
                    eq(users.personId, persons.id),
                    isNull(users.deletedAt),
                    userId ? ne(users.id, userId) : undefined,
                  ),
                ),
            ),
            term
              ? or(
                  searchCondition(term, [persons.fullName, persons.email]),
                  phoneSearchCondition(term, persons.phone),
                )
              : or(phoneMatch, emailMatch, nameMatch),
          ),
        )
        .orderBy(desc(phoneMatch), desc(emailMatch), desc(nameMatch), asc(persons.fullName))
        .limit(PERSON_CANDIDATE_LIMIT);

      return {
        items: rows.map(
          ({ phoneMatch: byPhone, emailMatch: byEmail, nameMatch: byName, ...p }) => ({
            ...p,
            // Порядок пометок тот же, что порядок строк: сначала то, что решает дело.
            matchedBy: [
              ...(byPhone ? (['phone'] as const) : []),
              ...(byEmail ? (['email'] as const) : []),
              ...(byName ? (['name'] as const) : []),
            ],
          }),
        ),
      };
    },
  );

  /**
   * Карточка одной учётки. Заведена ради панели пути в журнале изменений (ADR 0109): она
   * показывает, чем учётка стала к сегодняшнему дню — роль, доступ, объекты, отделы, надстройки,
   * работник, — и без этого путь обрывался бы на последнем событии, не отвечая «а что сейчас».
   *
   * Архив здесь не спрятан, в отличие от списка: путь чаще всего спрашивают как раз у отправленной
   * в архив учётки, и 404 на неё означал бы пустую панель там, где разбор и начинается.
   */
  r.get('/:id', { ...guards, schema: { params: idParams } }, async (req) => {
    const user = await fetchUserDto(req.params.id);
    if (!user) throw err.notFound('Пользователь не найден');
    return { user };
  });

  r.post('/', { ...guards, schema: { body: createUserBodySchema } }, async (req, reply) => {
    const { user, notified } = await createUserAccount(requirePrincipal(req), req.body);
    reply.code(201);
    return { user, notified };
  });

  r.patch(
    '/:id',
    { ...guards, schema: { params: idParams, body: updateUserBodySchema } },
    async (req) => {
      const actor = requirePrincipal(req);
      const { id } = req.params;
      const body = req.body;

      const {
        scopeChanged,
        addonsChanged,
        roleChanged,
        counterpartyChanged,
        personChanged,
        deactivated,
        grantsChanged,
        notified,
        after,
      } = await withGrantLocks((extra) =>
        db.transaction(async (tx) => {
          /*
           * Шаг 1 порядка (Р6): назначения читаются **без блокировки** — множество наборов операции
           * известно только вместе с ними, а взять их под блокировкой значило бы держать строку
           * учётки раньше строк наборов, то есть встречным порядком захвата.
           */
          const seen = await assignmentsOfUser(tx, id);
          // Шаг 2: строки наборов — циклом и по возрастанию `id`, тем же вызовом, что берёт их
          // каталог. Кандидаты — названные в теле, уже выданные и добранные прошлой попыткой.
          const locked = await lockGrants(tx, grantLockCandidates(body.grants, seen, extra));
          // Шаг 3: строка учётки. Читается под блокировкой и внутри транзакции, а не перед ней:
          // решение по заявке считается по её состоянию, и снимок, взятый до транзакции, устаревает
          // ровно в тот момент, когда двое рассматривают одну заявку одновременно. Тот же приём — у
          // номера путевого листа и у состава рейса.
          const [existing] = await tx.select().from(users).where(eq(users.id, id)).for('update');
          if (!existing || existing.deletedAt) throw err.notFound('Пользователь не найден');
          /*
           * Шаг 4: назначения перечитываются под блокировкой. Появившийся между шагами 1 и 3 набор
           * лечится повтором транзакции с расширенным множеством, а не второй блокировкой после
           * строки учётки: та была бы встречным порядком захвата. Транзакция к этому моменту ничего
           * не записала, и повтор ей ничего не стоит.
           */
          const assignments = await assignmentsOfUser(tx, id);
          const missed = assignments.filter((assignment) => !locked.has(assignment.id));
          if (missed.length > 0) {
            throw new GrantLockMissed(missed.map((assignment) => assignment.id));
          }

          /**
           * Карточка «до» — для журнала изменений (ADR 0109): пары «было → стало» собираются по
           * названиям объектов, отделов и работника, а не по идентификаторам, и взять их можно
           * только из собранного DTO.
           *
           * Снимается уже **под блокировкой строки и тем же соединением**, что и сама правка: событие
           * пишется этой же транзакцией (§5.1), и левая часть пары обязана описывать то состояние, из
           * которого правка исходила. Снимок, взятый до транзакции, показывал бы чужую правку,
           * успевшую лечь между ним и блокировкой, — то есть врал бы про «было» у двух
           * администраторов, рассматривающих одну заявку.
           */
          const before = await fetchUserDto(id, tx);

          // защита от самоблокировки
          if (actor.id === id) {
            if (body.isActive === false)
              throw err.badRequest('Нельзя деактивировать собственный аккаунт');
            if (body.role && body.role !== existing.role) {
              throw err.badRequest('Нельзя менять собственную роль');
            }
            // Полномочия себе не правятся (инвариант 6 ADR 0106, Р9) — рядом с двумя запретами
            // выше и по той же причине: администратор не набирает себе доступ сам, даже вычитанием.
            if (body.grants !== undefined) {
              const issue = 'Нельзя менять полномочия собственной учётной записи';
              throw err.badRequest(issue, { grants: issue });
            }
          }

          const nextRole = body.role ?? existing.role;
          // Прежняя роль сохраняется: отказ ловит смену роли на упраздняемую, а не саму упраздняемую
          // роль в теле — иначе действующего штаба нельзя было бы даже переименовать.
          assertRoleAssignable(nextRole, existing.role);
          const nextIsActive = body.isActive ?? existing.isActive;
          // Активная учётка без роли не попадает ни под одно ограничение доступа: проверки
          // сформулированы от конкретных ролей («штаб — свой объект», «оператор — свой контрагент»),
          // и учётка без роли видит все заявки вывоза. Роль назначается вместе с активацией.
          if (nextIsActive && !nextRole) {
            throw err.badRequest('Нельзя активировать учётку без роли', { role: 'Выберите роль' });
          }
          // Доступ выдаётся тому, кто доказал, что ящик его (ADR 0072). Иначе заявку мог подать кто
          // угодно на чужой адрес, и портал выдал бы права по одному лишь совпадению ФИО с ожидаемым.
          // Учётки, заведённые администратором, подтверждены по факту создания и сюда не упираются.
          // Пока подтверждение выключено (EMAIL_VERIFICATION_ENABLED), проверка снята — иначе заявки,
          // поданные до отключения, остались бы неактивируемыми.
          const activating = body.isActive === true && !existing.isActive;
          if (EMAIL_VERIFICATION_ENABLED && activating && !existing.emailVerifiedAt) {
            throw err.badRequest(
              'Адрес не подтверждён — активировать учётку нельзя. Попросите пользователя перейти по ссылке из письма.',
            );
          }

          // Рассмотрение заявки — объявленное намерение, а не догадка по телу запроса (ADR 0087).
          //
          // Одной блокировки мало: `PATCH` здесь маршрут общей правки, и второй администратор,
          // дождавшись первого, спокойно переписал бы его решение о роли и области, оставив в
          // журнале вторую запись. Поэтому намерение сверяется с состоянием строки и с итогом
          // правки, а не с одним лишь состоянием.
          const wasRegistration = !existing.isActive && existing.role === null;
          const approvingNow = wasRegistration && nextIsActive && nextRole !== null;
          // Назначить заявке роль, не активируя её, нельзя вместе с тем же запретом на активацию:
          // иначе запись перестала бы быть заявкой, а следующая правка активировала бы её уже как
          // обычную учётку — мимо журнала одобрения и мимо письма.
          const decidesRegistration =
            wasRegistration && (body.role !== undefined || body.isActive === true);
          if (body.approveRegistration) {
            if (!wasRegistration) {
              throw err.conflict('Заявку уже рассмотрел другой администратор — обновите список');
            }
            if (!approvingNow) {
              throw err.badRequest(
                'Заявку рассматривают целиком: назначьте роль и включите «Активен» — или оставьте заявку в очереди',
              );
            }
          } else if (decidesRegistration) {
            throw err.badRequest(
              'Роль и активность заявки меняются только её рассмотрением: откройте карточку заявки и рассмотрите её целиком',
            );
          }

          // Чтение справочника контрагентов идёт своим соединением и блокировок не ждёт: строка
          // `users` заблокирована нами, а `counterparties` эта операция не трогает вовсе.
          const nextCounterpartyId = await resolveCounterpartyId(
            nextRole,
            body.counterpartyId !== undefined ? body.counterpartyId : existing.counterpartyId,
          );

          const roleWasChanged = body.role !== undefined && body.role !== existing.role;
          const wasDeactivated = body.isActive === false && existing.isActive;
          // Смена контрагента у исполнителя — это смена и модуля, и области видимости (ADR 0038):
          // права учётки после неё другие, поэтому выданные токены гасятся так же, как при смене роли.
          const counterpartyWasChanged = nextCounterpartyId !== existing.counterpartyId;

          // Отсутствие поля — «не трогать привязки»; при этом смена роли на объектную или
          // отдельскую требует области и без поля: набор, оставшийся от прежней роли, проверяется
          // наравне с присланным. Смена оси при этом обнуляет чужой набор сама — `resolve*`
          // возвращают пустой список всем, кроме своей роли.
          const [currentObjects, currentDepartments, currentApprovalDepartments, currentAddons] =
            await Promise.all([
              objectIdsOfUser(tx, id),
              departmentIdsOfUser(tx, id),
              approvalDepartmentIdsOfUser(tx, id),
              addonsOfUser(tx, id),
            ]);
          const nextObjectIds = resolveObjectIds(
            nextRole,
            body.constructionObjectIds ?? currentObjects,
          );
          const nextDepartmentIds = resolveDepartmentIds(
            nextRole,
            body.departmentIds ?? currentDepartments,
          );
          // An absent field keeps the visa departments (ADR 0245): bundles from before the release
          // never send it, and an edit from such a tab must not wipe the visa.
          const nextApprovalDepartmentIds = resolveApprovalDepartmentIds(
            nextRole,
            body.approvalDepartmentIds ?? currentApprovalDepartments,
          );
          /*
           * Тем же правилом, но с другим исходом: выданная надстройка от смены роли не отваливается,
           * а запрещает саму смену — 400 из `resolveAddons`. Транзакция при этом откатывается, и
           * учётка остаётся ровно такой, какой была.
           *
           * **Путь надстроек выключается целиком, когда в теле есть `grants`** (`null` вместо
           * набора). Оба поля правят одно множество назначений, и схема их вместе не пускает (§4.1);
           * оставь мы здесь `resolveAddons(nextRole, currentAddons)` — смена роли держателю
           * системного набора упиралась бы в `roleAddonIssue` до того, как высказывание успело бы
           * сказать о наборе хоть что-то, а у наборов исход другой: назначение остаётся, права по
           * нему гаснут (Р4). Чем учётка кончила, `replaceUserAddons` в этом случае не решает —
           * решает план высказывания, и надстройки после него считаются из его же итога.
           */
          const nextAddons =
            body.grants === undefined
              ? resolveAddons(nextRole, body.addons ?? currentAddons)
              : null;
          // Работник — четвёртая ось области (ADR 0102), и живёт она по своим правилам: набор
          // чужой оси `resolve*` обнуляют молча, а человека у водителя обнулить нельзя вовсе (Р6).
          // Сверяется он с учёткой **после** правки — иначе исправленная в том же запросе опечатка
          // в фамилии выглядела бы расхождением с карточкой.
          const nextBinding = await resolvePersonBinding(tx, {
            role: nextRole,
            currentPersonId: existing.personId,
            personId: body.personId,
            account: {
              id,
              lastName: body.lastName ?? existing.lastName,
              firstName: body.firstName ?? existing.firstName,
              middleName: body.middleName ?? existing.middleName,
              phone: body.phone ?? existing.phone,
              email: existing.email,
            },
            confirmNameMismatch: body.confirmNameMismatch,
            actorId: actor.id,
          });
          const personWasChanged = nextBinding.personId !== existing.personId;
          const objectsChanged = await replaceUserObjects(tx, id, nextObjectIds, actor.id);
          const departmentsChanged = await replaceUserDepartments(
            tx,
            id,
            nextDepartmentIds,
            actor.id,
          );
          const approvalDepartmentsChanged = await replaceUserApprovalDepartments(
            tx,
            id,
            nextApprovalDepartmentIds,
            actor.id,
          );
          // Visa departments change what the account may sign: tokens are revoked as for any other
          // scope change, so the portal's «Визировать» follows on the next refresh.
          const changed = objectsChanged || departmentsChanged || approvalDepartmentsChanged;
          const addonsSetChanged =
            nextAddons === null ? false : await replaceUserAddons(tx, id, nextAddons, actor.id);

          /*
           * Полномочия (§5, шаги 3–8) — после существующих проверок роли, области и работника и до
           * записи строки учётки: их итог входит в `authVersion` тем же условием, что область.
           *
           * Записью назначений распоряжается ровно один путь: либо надстройки (`replaceUserAddons`
           * выше, поля `grants` в теле нет), либо высказывание — планировщик при `statements ===
           * undefined` не выдаёт и не снимает ничего. Пересечься они не могут, и порядок «сначала
           * надстройки» оставлен затем, чтобы это оставалось верным и в случае, когда пересечение
           * кто-нибудь заведёт: разница надстроек считается от назначений, и посчитанная после
           * выдачи она вернула бы только что снятое.
           */
          const plan = planGrantStatements({
            assignments,
            roleBefore: existing.role,
            roleAfter: nextRole,
            statements: body.grants,
            catalog: await plannedGrantsOf(tx, locked),
          });
          if (plan.violations.length > 0) refuseGrantStatements(plan.violations);
          // Версии участвующих наборов — под блокировками и до записи (Р7): состав, который
          // администратор подписывает, мог измениться, пока карточка была открыта.
          assertGrantVersions(plan.versionsToCheck);
          /*
           * Барьеры по **итоговому** субъекту (Р5): роль после правки, тип контрагента после правки
           * и наборы после правки, причём права наборов — с гейтом совместимости.
           *
           * Считаются и тогда, когда поля `grants` в теле нет: пара, собранная суммой роли и набора,
           * сегодня не ловится никем, и смена роли держателю набора — ровно тот случай, ради
           * которого барьеры перенесены на итог.
           */
          const outcome = grantOperationOutcome({
            before: {
              role: existing.role,
              counterpartyType: before?.counterpartyType ?? null,
              grants: assignments,
            },
            after: {
              role: nextRole,
              counterpartyType: await counterpartyTypeOf(tx, nextCounterpartyId),
              grants: plan.grantsAfter,
            },
            assigned: plan.toAssign,
          });
          if (outcome.violations.length > 0) {
            refuseGrantBarriers(outcome.violations, body.grants !== undefined);
          }
          assertApprovalDepartments(nextRole, outcome.permissionsAfter, nextApprovalDepartmentIds);
          const assignmentIds = await applyGrantPlan(tx, id, plan, actor.id);
          const grantsWereChanged = plan.toAssign.length > 0 || plan.toRevoke.length > 0;

          try {
            await tx
              .update(users)
              .set({
                lastName: body.lastName ?? existing.lastName,
                firstName: body.firstName ?? existing.firstName,
                // Отчество и телефон — с оглядкой на карточку: пустое поле заполняется из неё
                // молча (Р31), заполненное остаётся тем, что прислали.
                middleName:
                  nextBinding.userFields.middleName ?? body.middleName ?? existing.middleName,
                // Телефон правится как ФИО: поле не прислали — не трогаем, прислали пустым — стёрли.
                phone: nextBinding.userFields.phone ?? body.phone ?? existing.phone,
                role: nextRole,
                isActive: nextIsActive,
                counterpartyId: nextCounterpartyId,
                personId: nextBinding.personId,
                authVersion:
                  roleWasChanged ||
                  counterpartyWasChanged ||
                  wasDeactivated ||
                  changed ||
                  addonsSetChanged ||
                  // Изменившееся множество назначений гасит токены по тому же правилу, что и
                  // надстройки (Р10): права после правки другие, а access-токен сверяется с
                  // `authVersion` на каждом запросе одинаково в обоих случаях.
                  grantsWereChanged ||
                  // Смена работника меняет всё, что учётка видит в кабинете: это другой человек с
                  // другими рейсами. Токены гасятся так же, как при смене роли и контрагента.
                  personWasChanged
                    ? existing.authVersion + 1
                    : existing.authVersion,
                updatedAt: new Date(),
              })
              .where(eq(users.id, id));
          } catch (e) {
            // Гонка двух привязок доходит до индекса: между выбором работника и этой записью его
            // мог занять параллельный запрос, и разобрать `23505` больше негде.
            throw asPersonConflict(e);
          }

          // Письмо об открытом доступе — той же транзакцией, что и само одобрение: заявка,
          // рассмотренная без письма, и письмо по нерассмотренной заявке одинаково недопустимы.
          // Ключ дедупликации без времени: одобрение по построению однократно (после него роль уже
          // назначена), и постоянный ключ вдобавок ловит повтор, если строка успела измениться дважды.
          const mailed = await queueAccessMail(tx, {
            requested: approvingNow && body.notifyUser,
            kind: 'registration_approved',
            dedupeKey: `registration-approved:${id}`,
            to: existing.email,
            subject: REGISTRATION_APPROVED_SUBJECT,
            content: () => registrationApprovedContent(nextRole!),
            userId: id,
          });

          // Карточка «после» — тем же соединением: правка ещё не закоммичена, и глобальному `db` она
          // не видна. Отсюда же она уходит в ответ ручки.
          const after = (await fetchUserDto(id, tx))!;

          /*
           * События правки — той же транзакцией и без глушителя ошибки (§5.1 плана «полномочия в
           * окне учётки»; ADR 0106, решение 7).
           *
           * Правка учётки — событие доступа: этим запросом назначают роль, открывают и закрывают
           * вход, меняют область и надстройки. Учётка, у которой доступ изменился, а строки в журнале
           * нет, — это в точности то состояние, ради разбора которого журнал и заведён: «кто сделал
           * человека диспетчером» останется без ответа именно там, где вопрос и задают. Остальной
           * журнал портала при этом остаётся мягким — перевод всего портала на строгую запись сюда
           * не входит.
           */
          // Перепривязка — своё событие журнала со старым и новым человеком (Р6). Внутри общей правки
          // от неё остался бы один флаг «что-то поменяли»: разбор «кому ушли задания Иванова» задают
          // именно парой «был — стал», а искать её потом по соседним записям нечем.
          if (personWasChanged && existing.personId && nextBinding.personId) {
            await writeAuditTx(tx, {
              actorUserId: actor.id,
              action: 'user.driver_person_relinked',
              entityType: 'user',
              entityId: id,
              metadata: {
                person: { from: existing.personId, to: nextBinding.personId },
                ...bindingMetadata(nextBinding),
                // Идентификаторы рядом с именами, а не вместо них (ADR 0109): «кому ушли задания
                // Иванова» спрашивают про человека, а `8f0c…` на этот вопрос не отвечает.
                changes: [
                  {
                    field: 'person',
                    from: before?.person?.fullName ?? null,
                    to: after.person?.fullName ?? null,
                  },
                ],
              },
            });
          }
          // У рассмотрения заявки своё действие журнала, а не признак внутри общей правки: одобрение и
          // отказ — два исхода одного решения, и в журнале они обязаны стоять рядом и одинаково
          // фильтроваться. Заодно «одобрение было ровно одно» становится проверяемым в один запрос.
          await writeAuditTx(tx, {
            actorUserId: actor.id,
            action: approvingNow ? 'user.approve_registration' : 'user.update',
            entityType: 'user',
            entityId: id,
            metadata: approvingNow
              ? {
                  role: nextRole,
                  // Надстройки берутся из карточки «после», а не из присланного набора: их у
                  // рассмотрения заявки может не быть вовсе — форма теперь высказывается наборами,
                  // и пометки рядом с ролью считаются из его итога (`systemAddonsOf`).
                  addons: after.addons,
                  notified: mailed,
                  ...bindingMetadata(nextBinding),
                  // Одобрение — та же правка учётки, только с назначением роли: заявка была без роли
                  // и без доступа, и пары «было → стало» показывают ровно это. Полномочия, выданные
                  // тем же решением, стоят в перечне рядом с ролью (Р11).
                  changes: [...userAuditChanges(before, after), ...grantChanges(plan)],
                }
              : {
                  roleChanged: roleWasChanged,
                  counterpartyChanged: counterpartyWasChanged,
                  deactivated: wasDeactivated,
                  scopeChanged: changed,
                  addonsChanged: addonsSetChanged,
                  // Привязка водителя (Р30) стоит рядом с остальными признаками правки, а
                  // перепривязка вдобавок пишется своим событием: первая учётку открывает, вторая
                  // переносит её к другому человеку, и в разборе это разные вопросы.
                  ...(personWasChanged ? bindingMetadata(nextBinding) : {}),
                  // Не только «роль менялась», но и чем она была и стала: подвкладка аудита обязана
                  // отвечать «кто сделал человека диспетчером», а по одному булеву флагу это вопрос
                  // без ответа. Тем же правилом — активность: раньше в журнале была видна только
                  // деактивация, и включение доступа не оставляло следа вовсе.
                  ...(roleWasChanged ? { role: { from: existing.role, to: nextRole } } : {}),
                  ...(nextIsActive !== existing.isActive
                    ? { isActive: { from: existing.isActive, to: nextIsActive } }
                    : {}),
                  // What the account kept, only when the set changed: revoking an add-on deletes its
                  // assignment row together with `granted_by`, and without this journal entry no
                  // trace of the access before the edit would remain.
                  ...(addonsSetChanged && nextAddons !== null ? { addons: nextAddons } : {}),
                  // Множество назначений менялось: признак стоит рядом с `addonsChanged` и по той же
                  // причине — по нему видно, что правка трогала доступ, а не только карточку.
                  ...(grantsWereChanged ? { grantsChanged: true } : {}),
                  // Полный перечень изменённого (ADR 0109). Признаки выше остаются рядом: по ним
                  // читаются записи, сделанные до перечня, и ломать их разбор незачем.
                  changes: [...userAuditChanges(before, after), ...grantChanges(plan)],
                },
          });
          // События выдачи и отзыва — после события правки и той же транзакцией: реестр выдач
          // обязан отвечать «кто выдал» одинаково, из какого бы окна выдачу ни сделали (Р11).
          await writeGrantEvents(tx, {
            actorId: actor.id,
            userId: id,
            role: nextRole,
            plan,
            delta: outcome.delta,
            assignmentIds,
          });

          return {
            scopeChanged: changed,
            addonsChanged: addonsSetChanged,
            roleChanged: roleWasChanged,
            counterpartyChanged: counterpartyWasChanged,
            personChanged: personWasChanged,
            deactivated: wasDeactivated,
            grantsChanged: grantsWereChanged,
            notified: mailed,
            after,
          };
        }),
      );

      // Сменившаяся область гасит токены наравне со сменой роли и контрагента: учётке стали
      // видны другие заявки. Сменившийся набор надстроек (ADR 0086) — то же самое с другой
      // стороны: заявки те же, но действий над ними стало больше или меньше. Сменившийся работник
      // (Р6) — самое сильное из этого: кабинет начинает показывать чужие рейсы.
      //
      // Refresh-сессии гасятся уже после коммита, в отличие от журнала: они живут своей таблицей, и
      // откатывать их вместе с правкой нечем.
      const bumpAuth =
        roleChanged ||
        counterpartyChanged ||
        deactivated ||
        scopeChanged ||
        addonsChanged ||
        // Изменившееся множество назначений — то же самое третьей осью (Р10): выданный набор обязан
        // начать действовать тогда, когда его выдали, а не когда истечёт последний выданный токен.
        grantsChanged ||
        personChanged;
      if (bumpAuth) await revokeAllForUser(id);
      return { user: after, notified };
    },
  );

  r.post(
    '/:id/password',
    { ...guards, schema: { params: idParams, body: setUserPasswordSchema } },
    async (req) => {
      const { id } = req.params;
      const [existing] = await db.select().from(users).where(eq(users.id, id));
      if (!existing || existing.deletedAt) throw err.notFound('Пользователь не найден');
      const passwordHash = await hashPassword(req.body.newPassword);
      await db
        .update(users)
        .set({
          passwordHash,
          mustChangePassword: true,
          // A password the administrator sets does not expire (ADR 0266); it also ends the
          // 14-day clock of the temporary password of an account created from an su10 request.
          tempPasswordExpiresAt: null,
          authVersion: existing.authVersion + 1,
          updatedAt: new Date(),
        })
        .where(eq(users.id, id));
      await revokeAllForUser(id);
      await writeAudit({
        actorUserId: requirePrincipal(req).id,
        action: 'user.reset_password',
        entityType: 'user',
        entityId: id,
      });
      return { ok: true };
    },
  );

  /**
   * Смена адреса учётной записи (ADR 0092).
   *
   * Своей ручкой, а не полем `PATCH`: адрес — это логин, и смена тянет за собой отзыв сессий,
   * гашение живых ссылок из писем и два уведомления. Приехав «ещё одним полем формы», всё это
   * случалось бы мимоходом при сохранении телефона — и неотличимо от него в журнале.
   *
   * Порядок проверок здесь — это порядок отказов, который увидит администратор, и он выстроен от
   * «кого трогать нельзя» к «на что менять нельзя»: сперва запреты по самой учётке, потом по
   * новому адресу. Обратный порядок сообщал бы «адрес занят» про учётку, которую всё равно не
   * дали бы тронуть.
   */
  r.post(
    '/:id/email',
    { ...guards, schema: { params: idParams, body: changeUserEmailSchema } },
    async (req): Promise<ChangeEmailResult> => {
      const actor = requirePrincipal(req);
      const { id } = req.params;
      const { newEmail, currentPassword } = req.body;
      const self = actor.id === id;

      let result;
      try {
        result = await db.transaction(async (tx) => {
          // Под блокировкой и внутри транзакции — по той же причине, что и рассмотрение заявки:
          // решение принимается по состоянию строки, а снимок, взятый до транзакции, устаревает
          // ровно тогда, когда двое правят одну учётку одновременно.
          const [existing] = await tx.select().from(users).where(eq(users.id, id)).for('update');
          if (!existing || existing.deletedAt) throw err.notFound('Пользователь не найден');

          // Учётку с полными правами уводит только её владелец: смена логина отдаёт доступ
          // целиком и тихо — владелец узнаёт о ней лишь письмом, — а администраторов в портале
          // несколько. Роль читается из заблокированной строки, а не из карточки, показанной
          // порталу: роль, выданную секундой раньше параллельной правкой, снимок бы не увидел.
          // Потерявшему доступ к ящику администратору путь остаётся прежний: второй сбрасывает
          // ему пароль, тот входит и меняет адрес себе.
          if (!self && existing.role === 'admin') {
            throw err.forbidden(
              'Адрес учётной записи администратора меняет только её владелец. Если доступ к ящику утрачен — сбросьте пароль и попросите сменить адрес самостоятельно',
            );
          }

          // Заявка на регистрацию — утверждение заявителя о себе, включая ящик. Переписав адрес и
          // одобрив заявку, администратор выдал бы доступ ящику, который заявку не подавал, а
          // подтверждение адреса (ADR 0072) перестало бы что-либо значить. Такую заявку отклоняют.
          if (!existing.isActive && existing.role === null) {
            throw err.badRequest(
              'У заявки на регистрацию адрес не меняют: отклоните её — человек подаст новую со своего адреса',
            );
          }

          // Сравнение регистронезависимое: адрес лежит в `citext`, и «Ivan@su10.ru» — тот же
          // адрес, что и «ivan@su10.ru». Письмо о несостоявшейся смене и запись в журнале о ней
          // одинаково вводят в заблуждение, поэтому это отказ, а не тихий успех.
          if (existing.email.toLowerCase() === newEmail.toLowerCase()) {
            throw err.badRequest('Адрес совпадает с текущим', {
              newEmail: 'Это и есть текущий адрес',
            });
          }

          // Свой адрес — с подтверждением паролем: он удостоверяет, что за клавиатурой владелец
          // учётки, а не тот, кому досталась оставленная открытой сессия. Проверка идёт под уже
          // взятой блокировкой — строка своя же, и ждать её больше некому.
          if (self) {
            if (!currentPassword) {
              throw err.badRequest('Подтвердите смену своего адреса текущим паролем', {
                currentPassword: 'Введите текущий пароль',
              });
            }
            const ok = await verifyPassword(existing.passwordHash, currentPassword);
            if (!ok) {
              throw err.badRequest('Текущий пароль неверен', {
                currentPassword: 'Неверный пароль',
              });
            }
          }

          // Архив адрес не занимает (ADR 0063) — та же проверка, что у создания и восстановления.
          await assertEmailFree(tx, newEmail);
          // ...но архивная учётка с таким адресом после смены станет невосстановимой:
          // восстановление требует свободного адреса. Мешать этому незачем — адрес освободила она
          // сама, — а вот узнать об этом администратор должен в момент решения.
          const shadowed = await tx
            .select({ id: users.id })
            .from(users)
            .where(and(eq(users.email, newEmail), isNotNull(users.deletedAt)));

          const changedAt = new Date();
          await tx
            .update(users)
            .set({
              email: newEmail,
              // Адрес, который ввёл администратор, он же и проверил — то же правило, что при
              // заведении учётки (ADR 0072). Сброс в `null` тихо выключил бы человеку ролевые
              // дайджесты: они рассылаются только подтверждённым.
              emailVerifiedAt: changedAt,
              // Сменился логин — выданные токены гасятся, как при смене пароля: адрес меняют в
              // том числе тогда, когда прежний ящик потерян или скомпрометирован.
              authVersion: existing.authVersion + 1,
              updatedAt: changedAt,
            })
            .where(eq(users.id, id));

          // Адрес карточки идёт следом (ADR 0102, Р31): владелец адреса — учётка, а на
          // `persons.email` шлёт письма рассылка «Задание водителю». Без переноса смена логина
          // оставила бы её писать на прежний ящик — то есть в пустоту, и обнаружилось бы это
          // тем, что человек просто перестал получать задания.
          //
          // Переносится только совпадавший или пустой: свой адрес карточки, заведённый кадрами,
          // смена логина не касается — он принадлежит справочнику, а не учётке. Версия растёт
          // выражением, а не чтением строки: карточка здесь только дописывается, и ради одного
          // поля брать её под блокировку незачем.
          if (existing.personId) {
            await tx
              .update(persons)
              .set({
                email: newEmail,
                updatedBy: actor.id,
                version: sql`${persons.version} + 1`,
                updatedAt: changedAt,
              })
              .where(
                and(
                  eq(persons.id, existing.personId),
                  or(eq(persons.email, existing.email), eq(persons.email, '')),
                ),
              );
          }

          // Живые ссылки из уже отправленных писем гасятся обе. Иначе ссылка сброса, ушедшая на
          // прежний ящик, остаётся действующим ключом от учётки — теперь уже с новым адресом.
          await revokeEmailTokens(id, 'password_reset', { tx });
          await revokeEmailTokens(id, 'verify_email', { tx });

          // Письма — правило, а не просьба администратора: на новый адрес человеку сообщают, чем
          // теперь входить, на прежний уходит сигнал владельцу ящика. Галочка «уведомить» здесь
          // превратила бы сигнал в необязательный — а снимут её как раз в том случае, ради
          // которого он и нужен. Время в ключе: адрес меняют и обратно, и это новое событие.
          const stamp = changedAt.getTime();
          const notifiedNew = await queueAccessMail(tx, {
            requested: true,
            kind: 'email_changed',
            dedupeKey: `email-changed:${id}:${stamp}:new`,
            to: newEmail,
            subject: EMAIL_CHANGED_SUBJECT,
            content: () => emailChangedContent(newEmail),
            userId: id,
          });
          const notifiedOld = await queueAccessMail(tx, {
            requested: true,
            kind: 'email_changed',
            dedupeKey: `email-changed:${id}:${stamp}:old`,
            to: existing.email,
            subject: EMAIL_CHANGED_SUBJECT,
            content: () => emailChangedNoticeContent(maskEmail(newEmail)),
            userId: id,
          });

          return {
            oldEmail: existing.email,
            notifiedNew,
            notifiedOld,
            shadowsArchived: shadowed.length > 0,
          };
        });
      } catch (e) {
        // Между проверкой и записью адрес мог занять параллельный запрос — удержать это может
        // только сам индекс, и человеку нужно то же сообщение, что и при обычном дубле.
        throw asEmailConflict(e);
      }

      // Сессии отзываются после фиксации: они живут своей транзакцией, и откат основной не должен
      // оставлять учётку без них. Сменивший адрес себе выходит из портала здесь же — и входит
      // заново уже по новому адресу.
      await revokeAllForUser(id);
      await writeAudit({
        actorUserId: actor.id,
        action: 'user.change_email',
        entityType: 'user',
        entityId: id,
        // Оба адреса: прежнего после смены нет больше нигде — в учётке лежит уже новый, — а
        // вопрос разбора звучит «с какого адреса и на какой увели вход». Тем же составом пишется
        // удаление учётки насовсем.
        metadata: {
          oldEmail: result.oldEmail,
          newEmail,
          notifiedNew: result.notifiedNew,
          notifiedOld: result.notifiedOld,
          shadowsArchived: result.shadowsArchived,
          self,
          // Та же пара перечнем изменений (ADR 0109): журнал показывает смену адреса такой же
          // строкой, что и смену роли, — читателю незачем знать, какой ручкой её сделали.
          changes: [{ field: 'email', from: result.oldEmail, to: newEmail }],
        },
      });

      return {
        user: (await fetchUserDto(id))!,
        notifiedNew: result.notifiedNew,
        notifiedOld: result.notifiedOld,
        shadowsArchived: result.shadowsArchived,
      };
    },
  );

  /**
   * Отказ по заявке на регистрацию. Технически это тот же soft delete, что и удаление учётки,
   * но отдельным действием: в аудите «отклонена заявка, потому что <причина>» и «удалён
   * сотрудник» — разные события, и разбирать их потом приходится по-разному.
   */
  r.post(
    '/:id/reject',
    { ...guards, schema: { params: idParams, body: rejectUserSchema } },
    async (req) => {
      const actor = requirePrincipal(req);
      const { id } = req.params;
      const { reason, notifyApplicant, applicantMessage } = req.body;

      const { email, notified } = await db.transaction(async (tx) => {
        // Под блокировкой и внутри транзакции — по той же причине, что и правка учётки: два
        // одновременных отказа иначе прошли бы оба и поставили два письма. Дедупликация здесь не
        // спасает — ключ содержит время отказа, и у двух запросов оно разное.
        const [existing] = await tx.select().from(users).where(eq(users.id, id)).for('update');
        if (!existing || existing.deletedAt) throw err.notFound('Пользователь не найден');
        // Отклонять можно только нерассмотренную заявку: у действующей учётки для этого есть
        // деактивация и удаление, и подменять их отказом — терять смысл записи в аудите.
        if (existing.isActive || existing.role) {
          throw err.badRequest('Отклонить можно только заявку, которая ещё не рассмотрена');
        }
        const rejectedAt = new Date();
        await tx
          .update(users)
          .set({
            deletedAt: rejectedAt,
            authVersion: existing.authVersion + 1,
            updatedAt: rejectedAt,
          })
          .where(eq(users.id, id));
        // A registrant the administrator linked by hand (plan A6) leaves the live set like an
        // archived account does: the link goes and its request returns to «Ожидают» (ADR 0266).
        await releaseIdentityOfUserTx(tx, id, 'reject_registration', actor.id);
        // Время отказа в ключе: восстановленную из архива заявку (ADR 0063) могут отклонить снова,
        // и это новое событие с новым письмом. От одновременных запросов защищает блокировка выше.
        const mailed = await queueAccessMail(tx, {
          requested: notifyApplicant,
          kind: 'registration_rejected',
          dedupeKey: `registration-rejected:${id}:${rejectedAt.getTime()}`,
          to: existing.email,
          subject: REGISTRATION_REJECTED_SUBJECT,
          content: () => registrationRejectedContent(applicantMessage!),
          userId: id,
        });
        return { email: existing.email, notified: mailed };
      });

      await revokeAllForUser(id);
      await writeAudit({
        actorUserId: actor.id,
        action: 'user.reject_registration',
        entityType: 'user',
        entityId: id,
        // Текст ответа — только если он действительно ушёл: сохранённая формулировка, которой
        // никто не получил, в разборе означала бы обратное тому, что было.
        metadata: {
          reason,
          email,
          notified,
          ...(notified === 'queued' ? { applicantMessage } : {}),
        },
      });
      return { ok: true, notified };
    },
  );

  r.delete('/:id', { ...guards, schema: { params: idParams } }, async (req) => {
    const actor = requirePrincipal(req);
    const { id } = req.params;
    if (actor.id === id) throw err.badRequest('Нельзя удалить собственный аккаунт');
    const [existing] = await db.select().from(users).where(eq(users.id, id));
    if (!existing || existing.deletedAt) throw err.notFound('Пользователь не найден');
    // The su10 link goes with the archive, in the same transaction (ADR 0266): «a link to an
    // archived account counts as absent everywhere», and its request returns to «Ожидают», ready to
    // link a new account with the same address. The row is updated first, so the order is the lock
    // order (`users`, then the identity tables).
    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({
          isActive: false,
          deletedAt: new Date(),
          authVersion: existing.authVersion + 1,
          updatedAt: new Date(),
        })
        .where(eq(users.id, id));
      await releaseIdentityOfUserTx(tx, id, 'archive', actor.id);
    });
    await revokeAllForUser(id);
    await writeAudit({
      actorUserId: actor.id,
      action: 'user.delete',
      entityType: 'user',
      entityId: id,
    });
    return { ok: true };
  });

  /**
   * Возврат учётки из архива (ADR 0063) — отдельной ручкой и отдельным правом (`archive.restore`),
   * как у контрагентов и техники: вести учётки и распоряжаться архивом — разные полномочия.
   *
   * Активность не поднимается. Восстановленный отказ снова становится нерассмотренной заявкой и
   * возвращается в очередь администратора — то есть проходит рассмотрение заново, а не получает
   * доступ обходным путём; у восстановленного сотрудника учётка деактивирована, и включает её
   * обычная правка карточки.
   *
   * У водителя (ADR 0102, Р8) восстановление спрашивает работника. Архивная учётка `person_id`
   * иметь не обязана — при удалении человека связь обнуляется (`ON DELETE SET NULL`), — поэтому
   * вернуть её вслепую нельзя: CHECK `users_driver_person_check` ответил бы пятисоткой ровно так
   * же, как раньше отвечал бы занятый адрес. Человек ставится той же транзакцией, что и снятие
   * `deleted_at`, и проходит те же проверки, что при обычной привязке: пока учётка лежала в
   * архиве, работника могли уволить или завести ему другую.
   */
  r.post(
    '/:id/restore',
    {
      preHandler: [app.authenticate, app.requirePermission('archive.restore')],
      // Тело схемой маршрута НЕ объявлено намеренно: у Fastify валидация идёт раньше стража, и
      // объявленное тело отвечало бы 400 на пустой запрос — в том числе неаутентифицированному,
      // который должен получить 401, и чужому, который должен получить 403. Восстановление же
      // тела не требует вовсе (Р8): его шлёт только водительская учётка без человека. Поэтому
      // разбор перенесён в обработчик — после проверки входа и права.
      schema: { params: idParams },
    },
    async (req) => {
      const actor = requirePrincipal(req);
      const { id } = req.params;
      const parsed = restoreUserSchema.safeParse(req.body ?? undefined);
      if (!parsed.success) {
        const fields: Record<string, string> = {};
        for (const issue of parsed.error.issues) {
          fields[issue.path.join('.') || 'body'] = issue.message;
        }
        throw err.validation(fields);
      }
      const body = parsed.data;
      const binding = await db
        .transaction(async (tx) => {
          const [existing] = await tx.select().from(users).where(eq(users.id, id)).for('update');
          if (!existing) throw err.notFound('Пользователь не найден');
          if (!existing.deletedAt) return null;
          // Пока учётка лежала в архиве, её адрес мог занять другой человек (ADR 0063 решение 1):
          // восстанавливать вслепую нельзя — упрёмся в тот же индекс, но уже пятисоткой.
          await assertEmailFree(tx, existing.email, {
            exceptId: id,
            message: `Email ${existing.email} занят другой учётной записью — восстановить нельзя`,
          });
          // Связь водителя проверяется заново, как при первой привязке (`currentPersonId: null`):
          // для архивной строки прежний работник не «уже привязан», а такой же кандидат, как
          // любой другой — за время в архиве его могли уволить или завести ему свою учётку.
          // У прочих ролей связь справочная (ADR 0008), восстановления не касается и остаётся как
          // была — пока работника не прислали явно.
          const revalidatePerson =
            isPersonScopedRole(existing.role) || body?.personId !== undefined;
          const restored = await resolvePersonBinding(tx, {
            role: existing.role,
            currentPersonId: revalidatePerson ? null : existing.personId,
            personId: revalidatePerson ? (body?.personId ?? existing.personId) : undefined,
            account: {
              id,
              lastName: existing.lastName,
              firstName: existing.firstName,
              middleName: existing.middleName,
              phone: existing.phone,
              email: existing.email,
            },
            confirmNameMismatch: body?.confirmNameMismatch ?? false,
            actorId: actor.id,
          });
          await tx
            .update(users)
            .set({
              deletedAt: null,
              personId: restored.personId,
              middleName: restored.userFields.middleName ?? existing.middleName,
              phone: restored.userFields.phone ?? existing.phone,
              // Строка побывала в архиве: выданных до неё токенов у неё быть не должно.
              authVersion: existing.authVersion + 1,
              updatedAt: new Date(),
            })
            .where(eq(users.id, id));
          return restored;
        })
        .catch((e: unknown) => {
          throw asPersonConflict(e);
        });
      await writeAudit({
        actorUserId: actor.id,
        action: 'user.restore',
        entityType: 'user',
        entityId: id,
        metadata: binding ? bindingMetadata(binding) : {},
      });
      return (await fetchUserDto(id))!;
    },
  );

  /**
   * Удаление учётки насовсем (ADR 0063) — общая механика справочников (ADR 0060), право
   * `records.purge`, только из архива.
   *
   * Кто держит учётку, решает БД: заявки, история статусов, назначения, путевые листы и рейсы
   * ссылаются на неё `ON DELETE RESTRICT` — учётка работавшего человека не удалится, и это
   * правильно. Объекты, отделы, надстройки роли и refresh-сессии уходят каскадом: они существуют
   * только при ней.
   */
  registerPurgeRoute(app, {
    load: async (id) => {
      const [row] = await db.select().from(users).where(eq(users.id, id));
      return row;
    },
    isDown: (row) => !!row.deletedAt,
    remove: async (tx, row) => {
      // An archived account has no link (archive removed it); this is for a stray one, so that its
      // request goes back to «Ожидают» before the cascade deletes the link (ADR 0266).
      await releaseIdentityOfUserTx(tx, row.id, 'purge', null);
      await tx.delete(users).where(eq(users.id, row.id));
    },
    notFound: 'Пользователь не найден',
    stillLive: 'Учётная запись не в архиве — сначала удалите её',
    subject: 'учётную запись',
    audit: {
      action: 'user.purge',
      entityType: 'user',
      // Адрес и ФИО — то, чем человека называют: после удаления по entityId искать уже нечего,
      // а вопрос «куда делась учётка Иванова» задают именно так.
      metadata: (row) => ({ email: row.email, fullName: row.fullName, role: row.role }),
    },
  });
}

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ROLE_PERMISSIONS, type Permission, type Role } from '@technic/contracts';
import type * as PortalSessions from '../src/auth/portal-sessions';
import type { CookieSession } from './cookie-session';
import { stubCookieSession } from './session-stub';
import {
  ACCESS_MANIFEST,
  allPermissionsOf,
  type AccessCondition,
  type ManifestRouteKey,
} from '../src/lib/access-manifest';

/**
 * Перебор доступа **по условию манифеста**, а не по перечню профилей (план §14).
 *
 * Чем это отличается от `access-matrix.test.ts`. Тот перебирает поставочные профили
 * (`ACCESS_PROFILES`) по таблице кейсов, написанной руками: он отвечает на вопрос «этой должности
 * маршрут открыт или закрыт». Вопрос правильный, но неполный сразу с двух сторон. Во-первых,
 * профилей больше, чем поставочных: схема допускает обе надстройки сразу, а после реформы —
 * произвольный набор прав, и «перебрать все субъекты» перестанет быть выполнимым в принципе.
 * Во-вторых, роль отвечает за все свои права разом: маршрут, закрытый **конъюнкцией**
 * (`waybills.read` + `vehicleRequests.status` + `waybills.correct` у коррекции задним числом),
 * профилем проверяется как одно целое — привяжи к нему на одно право меньше, и все перечни
 * сойдутся по-прежнему.
 *
 * Здесь субъект синтетический: роль, не дающая ни одного проверяемого права, плюс ровно те права,
 * которые нужны сценарию. Тогда на каждый маршрут приходится три вида случаев:
 *
 * 1. **минимальный разрешающий набор** — все обязательные права и ничего сверх: ожидается не 403 и
 *    не 401 (что вернёт обработчик — не наше дело: БД подменена, и дальше стража всё равно 500);
 * 2. **минус каждое право по очереди** — ожидается 403. Их столько, сколько прав в условии, и
 *    именно они доказывают, что каждое право обязательно, а не приписано рядом;
 * 3. **пустой набор** — 403.
 *
 * У дизъюнктивного условия (`anyOf`, ходы исполнителя заявки на обслуживание) случаи те же, но
 * вариантов запроса столько, сколько прав в выборе: каждое право проверяется **в одиночку** —
 * с ним маршрут пускает, без него (то есть с пустым набором) отказывает. Проверять их вместе
 * нельзя: субъект с обоими правами прошёл бы и через страж, требующий любое одно, и через страж,
 * требующий конкретное, — то есть ровно та подмена условия, которую перебор и ищет.
 *
 * Ожидание берётся из манифеста (`src/lib/access-manifest.ts`), который пишут и ревьюят руками, а
 * не из пометки `guard.authz`: перебор по пометке проверял бы код его же собственным утверждением
 * (см. преамбулу манифеста). Совпадение пометки с манифестом — дело `access-manifest.test.ts`;
 * здесь проверяется, что объявленное условие **работает**: настоящими HTTP-запросами к собранному
 * приложению.
 *
 * Чего перебор не проверяет: область видимости («над какими строками») и правила внутри
 * обработчиков. Он останавливается на границе доступа — «пустил страж или нет», — и ровно поэтому
 * ему довольно подменённой БД.
 *
 * Что остаётся за `access-matrix.test.ts` и почему он не удаляется. Перебор доказывает, что
 * **объявленное** условие работает; правильно ли оно объявлено, он не знает вовсе — маршрут,
 * закрытый `directories.read` вместо `drivers.read`, пройдёт здесь безупречно. На вопрос «то ли это
 * право» отвечают две независимые записи ожидания: манифест, написанный правами, и матрица,
 * написанная должностями («карточки водителей читает служба главного механика, а арендодатель —
 * нет»). Вторая ловит первую: перепутанное право почти всегда меняет состав ролей, и перечень
 * матрицы разойдётся с поведением. Плюс матрица держит то, чего в манифесте нет по построению:
 * коридоры сторон, маршруты «по самой записи» и полноту самих субъектов — каждый поставочный профиль
 * встречается хотя бы в одном разрешении, выдуманных ключей в перечнях нет, а профиль с надстройкой
 * проходит там, где его базовой роли отказано.
 */

const DB_CALL = 'вызов БД в переборе доступа';

/**
 * Любое обращение к db — ошибка: перебор доходит максимум до входа в обработчик. Заглушка та же,
 * что в `access-matrix.test.ts`, и падает она на `await`, а не на вызове: запрос drizzle собирается
 * цепочкой, и синхронный бросок из её середины оставлял бы соседний промис необработанным
 * (`Promise.all([...])` в журнале листов однажды именно так и уронил прогон).
 */
vi.mock('../src/db/client', () => {
  const fail = () => Promise.reject(new Error(DB_CALL));
  const chain: unknown = new Proxy(
    {},
    {
      get: (_target, prop): unknown =>
        prop === 'then'
          ? (_resolve: unknown, reject: (e: Error) => void) => reject(new Error(DB_CALL))
          : () => chain,
    },
  );
  const db = new Proxy({}, { get: () => () => chain });
  return { db, pingDb: fail, pool: { end: async () => {} } };
});

// The session row and the user load are stubbed: the sweep checks rights, not the mechanics of
// signing in. The guard itself (CSRF, Sec-Fetch-Site, session expiry) stays real; see `session-stub.ts`.
vi.mock('../src/auth/portal-sessions', async (importOriginal) => {
  const { stubPortalSessions } = await import('./session-stub');
  return stubPortalSessions(await importOriginal<typeof PortalSessions>());
});

vi.mock('../src/auth/principal', () => ({
  loadPrincipal: async () => ({
    id: 'user-1',
    email: 'user@test.local',
    lastName: 'Пользователь',
    firstName: 'Тестовый',
    middleName: '',
    fullName: 'Пользователь Тестовый',
    phone: '9000000000',
    role: currentSubject.role,
    isActive: true,
    mustChangePassword: false,
    /*
     * Области заполнены у всех четырёх осей, хотя роль перебора ни на одной из них не стоит:
     * проверяется граница доступа, а не то, кому область выдана. Пустая область у роли с осью
     * отвечала бы «работает только со своими объектами» — тем же 403, что и страж, — и негативные
     * случаи доказывали бы работу области вместо права.
     */
    constructionObjectIds: [OBJECT_ID],
    departmentIds: [DEPARTMENT_ID],
    departmentObjectIds: [OBJECT_ID],
    counterpartyId: COUNTERPARTY_ID,
    counterpartyType: null,
    personId: PERSON_ID,
    /*
     * Права приходят назначенными полномочиями (ADR 0106, шаг 1c) — четвёртым источником субъекта.
     * Это единственный источник, который выражает **произвольный** набор: роль несёт свой набор
     * целиком, надстройка — свой, и собрать из них «ровно эти два права» нельзя. Коды наборов при
     * этом пусты: состав набора живёт в базе, а матрица получает готовый список прав.
     */
    grantCodes: [],
    grantPermissions: [...currentSubject.grants],
    addons: [],
    authVersion: 1,
  }),
}));

// Валидные UUID: схемы проверяются до preHandler, и на кривом id перебор увидел бы 400 вместо 403.
const RECORD_ID = '33333333-3333-4333-8333-333333333333';
const OBJECT_ID = '11111111-1111-4111-8111-111111111111';
/** Модель механизации (ADR 0156): существования строки перебор не требует — он проверяет стража. */
const MECH_MODEL_ID = '11111111-1111-4111-8111-111111111133';
const COUNTERPARTY_ID = '22222222-2222-4222-8222-222222222222';
const PERSON_ID = '44444444-4444-4444-8444-444444444444';
const DEPARTMENT_ID = '55555555-5555-4555-8555-555555555555';

/** Заведомо будущая дата: рейс задним числом требует `waybills.correct` (ADR 0101 п. 4). */
const FUTURE_AT = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
const FUTURE_DATE = FUTURE_AT.slice(0, 10);
/**
 * Заведомо прошедшая дата — для показаний: их снимают с прибора, и день из будущего обработчик
 * отвергает («день ещё не наступил») до всякой БД, то есть 403 пришёл бы не от стража.
 */
const PAST_DATE = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * Отпечаток последствий нужного вида — 64 шестнадцатеричных знака (`expectedImpactHashSchema`).
 * Заведомо не совпадающий с настоящим: перебор доходит до стража, а до сверки отпечатка — нет.
 */
const IMPACT_HASH = 'a'.repeat(64);

/** Значения параметров пути по умолчанию: одно на каждое имя, встречающееся в манифесте. */
const PARAM_VALUES: Record<string, string> = {
  id: RECORD_ID,
  fileId: RECORD_ID,
  grantId: RECORD_ID,
  licenseId: RECORD_ID,
  pointId: RECORD_ID,
  requestId: RECORD_ID,
  specId: RECORD_ID,
  vehicleId: RECORD_ID,
  personId: PERSON_ID,
  date: FUTURE_DATE,
  key: 'objects',
  // Талоны вывоза (поток «Распознавание талонов»): идентификаторы записей и код проверки. Значения
  // те же, что у прочих записей, — перебор прав спрашивает страж, а не существование строки.
  ticketId: RECORD_ID,
  blindCheckId: RECORD_ID,
  checkCode: 'weight',
  // Рубильник событий модуля (`PATCH /admin/mail/events/:event`, выпуск почтового контура): в адресе
  // стоит не идентификатор строки, а КОД события из закрытого перечня `MODULE_MAIL_EVENTS`, и схема
  // маршрута его проверяет. Значение поэтому взято из перечня, а не выдумано: `RECORD_ID` дал бы 400
  // от схемы ещё до стража, и весь перебор прав по этому маршруту доказывал бы работу схемы.
  // Который именно код — безразлично: страж спрашивает право, а не существование настройки.
  event: 'service_request_waiting_it',
};

/**
 * Как построить запрос к маршруту. Пустая фикстура — обычное дело: у `GET` без обязательных
 * фильтров и у `DELETE` без версии в адресе строится всё по умолчанию.
 *
 * Правильность фикстуры проверяет сам перебор, и проверяет её строго: схема Fastify стоит **до**
 * preHandler, поэтому кривое тело даёт 400 раньше, чем страж — 403. Случай «пустой набор прав →
 * 403» есть у каждого маршрута с правами, и он же ловит любую негодную фикстуру — 400 вместо 403
 * означает, что до стража запрос не дошёл и доказывать было нечего.
 */
interface RouteFixture {
  /** Строка запроса без `?`. */
  query?: string;
  /** Тело запроса; у `POST`/`PATCH`/`PUT` по умолчанию `{}`. */
  payload?: unknown;
  /** Permission-specific body fields when an `anyOf` permission opens a distinct operation. */
  anyOfPayloadPatch?: Partial<Record<Permission, Record<string, unknown>>>;
  /** Значения параметров пути, если значение по умолчанию схему не проходит. */
  params?: Record<string, string>;
  /**
   * Права, которые обработчик спрашивает до первого запроса в БД, — сверх условия маршрута.
   * Нужны там, где отказ пришёл бы не от стража, а из обработчика (коридоры сторон заявки на
   * обслуживание, Р17), и положительный случай выглядел бы отказом стража.
   *
   * Пересекаться с условием они не могут — это проверяется отдельно: право из условия, выданное
   * «сверх», сделало бы негативный случай бессмысленным.
   */
  handlerNeeds?: readonly Permission[];
  /**
   * Как выглядит отказ **обработчика** этого маршрута — тот, что случается до первого запроса в БД.
   * Работает в обе стороны, и обе нужны:
   *
   * - в **положительном** случае такой отказ доказывает, что страж запрос пропустил (обработчик
   *   стоит после preHandler, и добраться до его проверки иначе нельзя). Другого доказательства
   *   там, где правило обработчика правом не выражается вовсе, не бывает: недельную заявку ведут по
   *   площадке (`assertWeeklyRequestScope`), а площадки у роли перебора нет ни при каком праве;
   * - в **негативном** случае — наоборот, признак беды: значит страж право не спросил, запрос
   *   пустили внутрь, и 403 пришёл от чужого правила. Код у обоих отказов один (`forbidden`), и
   *   снятую проверку прав перебор без этой сверки принял бы за работающую.
   *
   * Сверяется вхождением подстроки: в тексте отказа стоят имя роли и название статуса, а
   * опознаётся правило по неизменной части.
   */
  selfRefusal?: string;
  /**
   * Текст отказа условной проверки (`assertCan` в обработчике): им доказывается, что условное право
   * спрошено **своей** проверкой, а не стражем базового права. Без него негативный случай условного
   * права сошёлся бы с любым 403 — в том числе с отказом, к условному полю отношения не имеющим.
   */
  conditionalRefusal?: string;
  /**
   * Значения условного поля (`conditionalPermissions`), которые пропускает схема **этого**
   * маршрута: на каждое строится свой набор сценариев. `null` бывает только там, где поле
   * `nullable` (план §14).
   */
  conditionalValues?: Record<string, readonly { label: string; value: unknown }[]>;
}

/** Верифицированный адрес (ADR 0006): на запись схема принимает только выбранный из подсказок. */
const ADDRESS = { source: 'resolved', fiasId: 'fias-test-0001' };
/** Роль на точке маршрута: линейный день — самая короткая из двух форм (Р5а). */
const POINT_ROLE = { kind: 'linear', requestId: RECORD_ID, workDate: FUTURE_DATE };
const PASSWORD = 'Zx9-Portal-Proba-2026';
const CONTACT = { responsibleName: 'Петров П. П.', responsiblePhone: '+7 926 000-00-01' };
/**
 * Неизменная часть отказа коридора сторон (`assertSideAllowed`, Р17): «<Роль> не переводит заявку в
 * «<Статус>» — это шаг другой стороны». Правило живёт в обработчике и правом маршрута не выражается.
 */
const CORRIDOR_REFUSAL = 'это шаг другой стороны';
/**
 * Неизменная часть отказа заморозки и возврата (`canHoldService`): «<Роль> не откладывает заявку —
 * это шаг того, кто её ведёт». Правило живёт в обработчике и правом маршрута не выражается: у него
 * два источника (`serviceRequests.hold` и `serviceRequests.status`), а условие манифеста —
 * конъюнкция.
 */
const HOLD_REFUSAL = 'это шаг того, кто её ведёт';
/**
 * Отказ ДОПУСКА к массовому режиму (план массовых действий, Р5): страж пакетной ручки пускает по
 * любому из шести прав, а обработчик спрашивает сверх него две вещи — продуктовый допуск
 * `canUseServiceBulk` (закрывает Н11: держателя одного `serviceRequests.delete` в пачку не пускают)
 * и точное право названной операции. Отказы у них разные по смыслу, но начинаются одинаково — так
 * их и различает эта подстрока, одна на маршрут.
 */
const BULK_REFUSAL = 'Массовый режим';
/** Отказ условной проверки назначения исполнителя (`assertCan` в обработчике вывоза). */
const ASSIGN_OPERATOR_REFUSAL = 'Оператора назначает диспетчер или менеджер';
/**
 * Отказ условной проверки начального остатка расходника (`assertCan` в обработчике заведения).
 * Взята действенная половина текста: она называет выход, а не только запрет, и от правок хвоста
 * («…проставит тот, кому доверена правка остатка») не зависит.
 */
const INITIAL_STOCK_REFUSAL = 'Заведите позицию с нулевым остатком';
/**
 * Неизменная часть отказа сводной аналитики и книги показаний (`assertWholeOrganizationScope`, план
 * `docs/analytics-summary-export-plan.md`, Р3; ADR 0240): «Выгрузка сводит все площадки; у вашей учётки
 * область ограничена (<ось>)». Правило живёт в обработчике и правом маршрута не выражается вовсе —
 * область у ручки не сужается, а запрещается, — а роль перебора (`driver`) стоит на своей оси, то
 * есть под этот отказ попадает при любом наборе прав. Без строки здесь положительный случай
 * выглядел бы отказом стража, хотя страж как раз пропустил.
 *
 * Взята половина до скобки: название оси в хвосте берётся из `roleScopeAxisLabels` и меняется вместе
 * со словарём.
 */
const WHOLE_ORGANIZATION_REFUSAL = 'Выгрузка сводит все площадки';

/**
 * The handler's refusal at the list of unmatched reply letters (ADR 0258): the guard is the module's
 * read right, and the question «who may handle the letters» is `canHandleUnmatchedServiceMail`, a
 * rule of a set's code that no permission expresses. A literal, not the route's constant: the
 * expectation must not come from the checked code.
 */
const UNMATCHED_MAIL_REFUSAL = 'Нераспознанные письма разбирает ведущий заявки';

/**
 * The handler's refusal of a non-lessor at the mechanization lessor's reads (lessor receipt plan,
 * P12). A literal, not the server's constant: the expectation must not come from the checked code.
 */
const MECH_LESSOR_RENTALS_ONLY = 'открыт только учётке арендодателя механизации';

const FIXTURES: Partial<Record<ManifestRouteKey, RouteFixture>> = {
  // ── Вход и self-service ──
  // Тело валидное, потому что схема стоит до стража: с пустым телом невошедший получил бы 400, и
  // проверка «без токена — 401» доказывала бы работу схемы.
  'POST /api/v1/auth/change-password': {
    payload: { currentPassword: PASSWORD, newPassword: `${PASSWORD}-2` },
  },

  'POST /api/v1/auth/refresh': {
    // A public route that answers 401 by itself: since stage 1b (ADR 0261, decision 10) it refuses
    // whatever the request carries. The refusal is the route's, not the guard's — the guard would
    // say «Требуется авторизация», and a route that needs no login is not asking it.
    selfRefusal: 'Обновление токена больше не поддерживается',
  },
  // The exchange of a refresh cookie (ADR 0261) is public the same way: with no cookie it answers
  // 401 `no_session` itself, and the guard of a route that needs no login is not the one asking.
  'POST /api/v1/auth/session': {
    selfRefusal: 'Отсутствует refresh-токен',
  },

  // ── Внутренние ручки планировщика ──
  'POST /internal/mail/runs': { payload: { scheduleId: RECORD_ID, plannedAt: FUTURE_AT } },
  // Приём письма от аппарата (план `docs/office-equipment-mail-telemetry-plan.md`, §9.1): тело
  // обязательно схемой, и без него ручка отвечает 400 раньше, чем дойдёт до проверки секрета, —
  // проверка доступа мерила бы валидацию. Сырьё не нужно: до разбора запрос без секрета не доедет.
  'POST /internal/device-mail/messages': {
    payload: { account: 'default', uidValidity: 1, uid: 1, size: 0, skipReason: 'too_large' },
  },
  // Replies by mail (ADR 0258): the body is required by the schema, so the sweep sends a minimal
  // one — a letter over the cap carries no raw letter — and the secret check is what is measured.
  'POST /internal/service-reply-mail/messages': {
    payload: { account: 'replies', uidValidity: 1, uid: 1, size: 0, skipReason: 'too_large' },
  },
  // Очередь «Письма устройств»: у обеих ручек привязки схема стоит до стража, и без ключа со
  // значением ответом был бы 400 от схемы, а не 403 от права — проверка мерила бы валидацию.
  'GET /api/v1/device-mail/messages/:id/bind-targets': {
    query: 'kind=serial&value=W512P900123',
  },
  'POST /api/v1/device-mail/messages/:id/bind': {
    payload: { equipmentId: RECORD_ID, kind: 'serial', value: 'W512P900123' },
  },
  // Реестр ключей и правила разбора (ADR 0200): та же причина, что у привязки выше — схема стоит
  // до стража, и без годного тела перебор мерил бы валидацию, а не право.
  'POST /api/v1/device-mail/identities': {
    payload: { equipmentId: RECORD_ID, kind: 'serial', value: 'W512P900123' },
  },
  'GET /api/v1/device-mail/identities/targets': {
    query: 'kind=serial&value=W512P900123',
  },
  'POST /api/v1/device-mail/identities/:id/revoke': {
    payload: { note: 'перебор доступа' },
  },
  'POST /api/v1/device-mail/rules': {
    payload: {
      target: 'identity',
      keyKind: 'serial',
      matchKind: 'label',
      expression: 'machine id',
    },
  },
  'PATCH /api/v1/device-mail/rules/:id': {
    payload: {
      target: 'identity',
      keyKind: 'serial',
      matchKind: 'label',
      expression: 'machine id',
    },
  },
  'POST /api/v1/device-mail/rules/preview': {
    payload: {
      messageId: RECORD_ID,
      rule: { target: 'identity', keyKind: 'serial', matchKind: 'label', expression: 'machine id' },
    },
  },

  // ── Учётные записи ──
  'POST /api/v1/users': {
    payload: {
      email: 'new-user@test.local',
      lastName: 'Тестовый',
      firstName: 'Пользователь',
      role: 'manager',
      password: PASSWORD,
    },
  },
  'POST /api/v1/users/:id/email': { payload: { newEmail: 'other@test.local' } },
  // Отпечаток готового набора обязателен схемой (ADR 0155): без тела ручка отвечает 400 раньше,
  // чем дойдёт до проверки права, и проверка доступа мерила бы валидацию.
  'POST /api/v1/waste-requests/:id/tickets/confirm-ready': {
    payload: { fingerprint: 'x'.repeat(64) },
  },
  'POST /api/v1/users/:id/password': { payload: { newPassword: PASSWORD } },
  'POST /api/v1/users/:id/reject': {
    payload: { reason: 'учётка не подтверждена', notifyApplicant: false },
  },
  // su10 requests (ADR 0266): the schema stands before the guard, so the two routes with a body
  // need a valid one, or the sweep would measure validation instead of the right.
  'POST /api/v1/identity-requests/:id/create-user': {
    payload: {
      email: 'from-request@test.local',
      lastName: 'Тестовый',
      firstName: 'Пользователь',
      role: 'manager',
      password: PASSWORD,
    },
  },
  'POST /api/v1/identity-requests/:id/link': { payload: { userId: RECORD_ID } },

  // ── Каталог назначаемых полномочий (ADR 0106) ──
  // Тела валидные, потому что схема стоит до стража: без кода и названия негативный случай получил
  // бы 400 от схемы и доказывал бы её работу вместо работы права. Состав пустой намеренно — барьеры
  // выдачи проверяются своим тестом на живой базе, а здесь предмет один: пустил страж или нет.
  'POST /api/v1/grants': {
    payload: { code: 'access_sweep_probe', name: 'Набор перебора доступа' },
  },
  'PATCH /api/v1/grants/:id': { payload: { expectedVersion: 1, expectedImpactHash: IMPACT_HASH } },
  'POST /api/v1/grants/:id/preview': { payload: {} },

  // ── Выдача и отзыв полномочия (ADR 0106, решение 7) ──
  // Отпечаток последствий обязателен и проверяется схемой по формату: короткая строка дала бы 400 до
  // стража, и негативный случай доказывал бы работу схемы вместо работы права.
  'POST /api/v1/users/:id/grants': {
    payload: { grantId: RECORD_ID, expectedImpactHash: IMPACT_HASH },
  },
  'POST /api/v1/users/:id/grants/preview': {
    payload: { operation: 'assign', grantId: RECORD_ID },
  },
  'DELETE /api/v1/users/:id/grants/:grantId': { query: `expectedImpactHash=${IMPACT_HASH}` },

  // ── Почтовый контур ──
  'GET /api/v1/admin/mail/drivers-with-routes': { query: `date=${FUTURE_DATE}` },
  'GET /api/v1/admin/mail/recipient-candidates': { query: 'permissions=vehicleRequests.read' },
  'POST /api/v1/admin/mail/recipients': {
    payload: {
      event: 'service_request_waiting_it',
      toEmail: 'mail@test.local',
      replyToMode: 'portal',
    },
  },
  // Рубильник события: умолчаний у схемы нет намеренно (`updateModuleMailEventSettingSchema`),
  // поэтому оба поля обязаны быть в теле — иначе схема отвечает 400 раньше стража, и перебор прав
  // доказывал бы работу схемы вместо работы права.
  'PATCH /api/v1/admin/mail/events/:event': { payload: { isEnabled: true, version: 0 } },
  'PATCH /api/v1/admin/mail/recipients/:id': {
    payload: {
      toEmail: 'mail@test.local',
      isEnabled: true,
      replyToMode: 'portal',
      replyToEmail: '',
      comment: '',
      version: 0,
    },
  },
  'POST /api/v1/admin/mail/schedules': {
    payload: {
      type: 'driver_routes',
      name: 'Задание водителям',
      sendAt: '06:30',
      windowFromDays: 0,
      windowDays: 1,
    },
  },
  'PATCH /api/v1/admin/mail/schedules/:id': {
    payload: {
      type: 'driver_routes',
      name: 'Задание водителям',
      sendAt: '06:30',
      windowFromDays: 0,
      windowDays: 1,
      version: 0,
    },
  },
  'POST /api/v1/admin/mail/test': {
    payload: { kind: 'driver_routes', toUserId: RECORD_ID, date: FUTURE_DATE },
  },

  // ── Руководства пользователя (`docs/manuals-plan.md`) ──
  // Тело обязано быть годным: схема проверяется до `preHandler`, и без названия со ссылкой
  // негативные случаи получали бы 400 от разбора вместо 403 от стража — то есть не проверяли бы
  // ничего. Ссылка по `https`: `CHECK` базы того же требует, но здесь отказал бы zod.
  'POST /api/v1/manuals': {
    payload: { title: 'Краткая инструкция', url: 'https://disk.360.yandex.ru/i/example' },
  },

  // ── Справочники ──
  'POST /api/v1/objects': { payload: { code: 'OBJ-1', name: 'Объект', address: 'Москва' } },
  'POST /api/v1/departments': { payload: { code: 'DEP-1', name: 'Отдел' } },
  'POST /api/v1/counterparties': {
    payload: { type: 'contractor', name: 'ООО «Проба»', inn: '7700000000' },
  },
  'GET /api/v1/counterparties/resolve': { query: 'name=Проба' },
  'POST /api/v1/warehouses': {
    payload: { supplierId: COUNTERPARTY_ID, address: 'г. Мытищи, ул. Ленина, д. 1' },
  },
  'PATCH /api/v1/warehouses/:id': { payload: { address: 'г. Мытищи, ул. Ленина, д. 2' } },
  'POST /api/v1/container-types': { payload: { code: 'CT-1', name: 'Бункер 8 м³' } },
  'POST /api/v1/mech-models': {
    payload: { code: 'vibroplita-proba', name: 'Виброплита реверсивная Wacker DPU 3070Н' },
  },
  // Отбор машинистов на периоды листа (ADR 0190): периоды обязательны, и без них валидация ответит
  // 400 раньше стража прав — доказывать было бы нечего. Формат тот же, что шлёт форма ЭСМ-2.
  'GET /api/v1/drivers/machinists': { query: 'periods=2026-09-01..2026-09-07' },
  // Нормы расхода топлива: тело обязано проходить схему, иначе страж прав не успевает ответить —
  // валидация вернула бы 400 раньше, чем отказ 403, и доказывать было бы нечего.
  'POST /api/v1/vehicle-fuel-norms': {
    payload: {
      vehicleId: RECORD_ID,
      effectiveFrom: '2026-01-01',
      unit: 'l_per_100km',
      winterRate: 42,
      summerRate: 39,
    },
  },
  'PUT /api/v1/vehicle-fuel-norms/settings/current': {
    payload: { winterFromMd: '11-01', winterToMd: '03-31', tolerancePercent: 5 },
  },
  'POST /api/v1/waste-tariffs': {
    payload: {
      operatorCounterpartyId: COUNTERPARTY_ID,
      wasteTypeId: RECORD_ID,
      containerTypeId: RECORD_ID,
      pricePerM3: 1000,
    },
  },
  'GET /api/v1/waste-tariffs/resolve': {
    query: `operatorCounterpartyId=${COUNTERPARTY_ID}&wasteTypeId=${RECORD_ID}&containerTypeId=${RECORD_ID}`,
  },
  'POST /api/v1/vehicle-types': {
    payload: { kindId: RECORD_ID, code: 'vt_proba', name: 'Самосвал' },
  },
  'POST /api/v1/vehicle-types/:id/linear': { payload: { isLinear: true } },
  'GET /api/v1/vehicle-types/:id/linear-switch-preview': { query: 'isLinear=true' },
  'POST /api/v1/vehicle-types/:id/specs': { payload: { specId: RECORD_ID, sortOrder: 1 } },
  'PATCH /api/v1/vehicle-types/:id/specs/:specId': { payload: { sortOrder: 2 } },
  'POST /api/v1/vehicle-specs': { payload: { code: 'spec_proba', name: 'Грузоподъёмность' } },
  'POST /api/v1/vehicle-categories': {
    payload: { vehicleTypeId: RECORD_ID, values: [{ specId: RECORD_ID, value: '25' }] },
  },
  'POST /api/v1/vehicles': {
    payload: { ownership: 'own', vehicleTypeId: RECORD_ID, registrationNumber: 'А123ВС77' },
  },

  // ── Справочник прицепов ──
  // Тело нужно валидное: схема разбирается до `preHandler`, и пустой запрос вернул бы 400 раньше,
  // чем страж успел бы ответить 403, — перебор доступа проверял бы не то.
  'POST /api/v1/vehicle-trailers': {
    payload: { kind: 'semi_trailer', model: 'ШМИТЦ SPR-24', registrationNumber: 'ВХ933277' },
  },
  'POST /api/v1/vehicle-trailers/:id/hitch': {
    payload: { vehicleId: RECORD_ID, position: 1 },
  },

  // ── Справочник водителей ──
  'POST /api/v1/drivers': {
    payload: { lastName: 'Тестовый', firstName: 'Водитель', snils: '112-233-445 95' },
  },
  'PATCH /api/v1/drivers/:id': { payload: { version: 0 } },
  'POST /api/v1/drivers/:id/licenses': {
    payload: { number: '482645', categories: [{ categoryId: RECORD_ID }] },
  },
  'POST /api/v1/drivers/:id/licenses/:licenseId/revoke': {
    payload: { revokeReason: 'лишение права управления' },
  },
  'POST /api/v1/drivers/:id/licenses/:licenseId/verify': {
    payload: { verificationStatus: 'verified' },
  },
  'GET /api/v1/drivers/available': { query: `vehicleId=${RECORD_ID}&on=${FUTURE_DATE}` },

  // ── Обмен справочниками файлом ──
  'POST /api/v1/directories/:key/import': {
    payload: { dryRun: true, filename: 'objects.xlsx', contentBase64: 'UEsDBBQAAAAIAA==' },
  },

  // ── Орг.техника ──
  'POST /api/v1/office-equipment-types': { payload: { code: 'plotter', name: 'Плоттер' } },
  'PATCH /api/v1/office-equipment-types/:id': { payload: { name: 'Плоттеры' } },
  // Модель заводится парой «тип + наименование»: без них схема отвергла бы тело раньше стража, и
  // негативный случай показал бы 400 вместо 403.
  'POST /api/v1/office-equipment-models': {
    payload: { equipmentTypeId: RECORD_ID, name: 'Ricoh Aficio MP 201SPF' },
  },
  'PATCH /api/v1/office-equipment-models/:id': { payload: { manufacturer: 'Ricoh' } },
  // Расходник заводится парой «код + наименование»: без них схема отвергла бы тело раньше стража,
  // и негативный случай показал бы 400 вместо 403.
  // Заведение с нулём — работа одного `manage`, поэтому базовое тело остатка не называет вовсе:
  // `quantity` приезжает умолчанием схемы (ноль), и это законный случай базового права.
  'POST /api/v1/office-equipment-consumables': {
    payload: { code: 'Д0000093569', name: 'Тонер Ricoh 201 (шт)' },
    conditionalRefusal: INITIAL_STOCK_REFUSAL,
    conditionalValues: {
      /*
       * Значения ТОЛЬКО НЕНУЛЕВЫЕ, и это не выбор примера, а само правило: условное право
       * спрашивается по значению (`quantity > 0`), а не по присутствию поля, как у вывоза. Ноль
       * сценарием быть не может — заведение с нулём проходит с одним `manage`, и случай «минус
       * право на остаток → 403» на нём не сработал бы вовсе.
       *
       * Верхняя граница схемы (миллион) сюда не идёт: перебор доказывает право, а не длину
       * диапазона, и второе значение того же смысла удвоило бы число случаев без нового вопроса.
       */
      quantity: [{ label: 'ненулевой начальный остаток', value: 12 }],
    },
  },
  'PATCH /api/v1/office-equipment-consumables/:id': {
    payload: { name: 'Тонер Ricoh 201 (шт)' },
  },
  // У правки остатка обязательны все три поля (Р7): новое число, то, которое человек видел, и
  // причина. Любого из них не хватило бы до стража.
  'POST /api/v1/office-equipment-consumables/:id/stock': {
    payload: { quantity: 10, expectedQuantity: 12, reason: 'выдано на АЛ13' },
  },
  // Обе границы периода обязательны (В18): отчёт — это отрезок, и без дат схема отбила бы запрос
  // раньше стража, то есть 400 вместо доказательства права.
  'GET /api/v1/office-equipment-consumables/usage-report': {
    query: `from=${PAST_DATE}&to=${PAST_DATE}`,
  },
  'GET /api/v1/office-equipment-consumables/usage-report.xlsx': {
    query: `from=${PAST_DATE}&to=${PAST_DATE}`,
  },
  /*
   * Плановая закупка (ADR 0146). Схема тела у неё строгая с обеих сторон — состав непустой, снимок
   * расчёта по каждой строке, версия содержимого у правки и «Провести», подтверждение у закрытия,
   * причина у отмены, — и без полного тела перебор упирался бы в 400 схемы, не доехав до стража.
   *
   * Ключ идемпотентности перебору НЕ НУЖЕН, хотя маршрут и требует его: и заголовок, и тело
   * читаются уже В ОБРАБОТЧИКЕ, то есть после `preHandler`, а страж стоит именно там. Отказ по
   * праву обязан случиться раньше — и случается: субъект без права получает 403 и без заголовка.
   */
  'POST /api/v1/office-equipment-purchases': {
    payload: {
      items: [
        {
          consumableId: RECORD_ID,
          quantity: 12,
          expectedRequired: 20,
          expectedStock: 8,
          expectedAlreadyOrdered: 0,
        },
      ],
    },
  },
  'PATCH /api/v1/office-equipment-purchases/:id': {
    payload: {
      contentVersion: 1,
      items: [
        {
          consumableId: RECORD_ID,
          quantity: 12,
          expectedRequired: 20,
          expectedStock: 8,
          expectedAlreadyOrdered: 0,
        },
      ],
    },
  },
  'POST /api/v1/office-equipment-purchases/:id/submit': { payload: { expectedVersion: 1 } },
  // Подтверждение «приход занесён» объявлено литералом `true` (Р11): снятая галочка — это «не
  // закрывать», а не «закрыть без подтверждения», и другого значения схема не примет вовсе.
  'POST /api/v1/office-equipment-purchases/:id/close': {
    payload: { stockReceiptConfirmed: true },
  },
  'POST /api/v1/office-equipment-purchases/:id/cancel': {
    payload: { reason: 'заказали по другому каналу' },
  },
  // Правка заявленных реквизитов сообщения о технике (план кандидатов, Р12). Тело валидное и
  // ПОЛНОЕ — все шесть полей плюс версия: схема стоит до стража, и с пустым телом негативный
  // случай получил бы 400 от неё, доказывая работу схемы вместо работы права. Номер один из двух
  // (`…_identity_check`), объект — обычный `OBJECT_ID` перебора.
  'PATCH /api/v1/office-equipment-candidates/:id': {
    payload: {
      expectedVersion: 1,
      equipmentTypeId: RECORD_ID,
      declaredModel: 'Kyocera ECOSYS M3145',
      inventoryNumber: '0012345',
      objectId: OBJECT_ID,
      location: 'каб. 214',
    },
  },
  /*
   * The three decisions on an equipment report (candidate plan, Р13, Р15). The bodies are FULL and
   * valid for the reason the edit above has: the Fastify schema runs before the guard, and a
   * negative case with an empty body would get 400 from it — proving the schema where the right is
   * checked. The confirmation carries the whole nested fleet card form, the same one as
   * `POST /office-equipment` below: a number and the model by reference (ADR 0132, release B).
   */
  'POST /api/v1/office-equipment-candidates/:id/confirm': {
    payload: {
      expectedVersion: 1,
      equipment: {
        equipmentTypeId: RECORD_ID,
        modelId: RECORD_ID,
        inventoryNumber: '0012345',
        objectId: OBJECT_ID,
      },
    },
  },
  'POST /api/v1/office-equipment-candidates/:id/merge': {
    payload: { expectedVersion: 1, officeEquipmentId: RECORD_ID },
  },
  'POST /api/v1/office-equipment-candidates/:id/reject': {
    payload: { expectedVersion: 1, reason: 'такого аппарата в кабинете нет' },
  },
  'POST /api/v1/office-equipment': {
    payload: {
      equipmentTypeId: RECORD_ID,
      modelId: RECORD_ID,
      inventoryNumber: '0012345',
      objectId: OBJECT_ID,
    },
  },
  'POST /api/v1/office-equipment/:id/move': {
    payload: { objectId: OBJECT_ID, movedOn: FUTURE_DATE, reason: 'переезд кабинета' },
  },

  // ── Заявки на обслуживание ──
  'POST /api/v1/service-requests': {
    payload: {
      officeEquipmentId: RECORD_ID,
      description: 'не захватывает бумагу',
      responsibleName: CONTACT.responsibleName,
      responsiblePhone: '9000000000',
    },
  },
  /*
   * Тело без срочности, и это единственное, что здесь можно проверить перебором: право
   * `serviceRequests.urgency` спрашивается у этой ручки ПО ЭФФЕКТУ — по разнице со строкой заявки
   * (Р10), — а БД подменена, и строки нет. Условную половину доказывает направленный db-тест,
   * названный в `provenBy` самого условия.
   */
  'PATCH /api/v1/service-requests/:id': { payload: { description: 'не тянет бумагу', version: 1 } },
  'PATCH /api/v1/service-requests/:id/accept': { payload: { version: 1 } },
  /*
   * Коридоры сторон (Р17) стоят первой строкой обработчика, до чтения заявки: субъекту, у которого
   * этой дуги нет вовсе, отказывают сразу. Дуга исполнителя требует `serviceRequests.estimate`, дуга
   * оператора — `serviceRequests.status`, и на маршрутах ниже одно из двух прав в условии не
   * названо: дугу открывает не оно. Без добавки положительный случай упирался бы в коридор, а не в
   * стража; с добавкой негативные случаи остаются в силе — она не пересекается с условием (это
   * отдельная проверка ниже).
   *
   * Третьего члена выбора — `serviceRequests.execute` — добавка не касается: он открывает дугу сам,
   * предварительный отсев `assertSideAllowed` спрашивает коридор с признаками «мог бы быть
   * назначен» (`MAYBE_ASSIGNED`). Настоящее назначение считается по строке заявки, и до неё перебор
   * не доходит: БД подменена.
   */
  'PATCH /api/v1/service-requests/:id/complete': {
    payload: { completedOn: FUTURE_DATE, items: [], version: 1 },
    anyOfPayloadPatch: { 'serviceRequests.status': { forceWithoutDocument: true } },
    selfRefusal: CORRIDOR_REFUSAL,
  },
  /*
   * Состав строк заявки на расходники заполняет ИСПОЛНИТЕЛЬ, а не заявитель (план упрощения цикла,
   * Р15): маршрут переведён с «правки заявки» на дизъюнкцию стороны исполнителя — право сметы либо
   * `serviceRequests.execute`, — и оба члена проверяются поодиночке. До первого запроса в БД
   * обработчик спрашивает только вид заявки, а он читается из строки — то есть уже за подменённой
   * БД.
   */
  'PUT /api/v1/service-requests/:id/consumables': {
    payload: {
      items: [{ consumableId: RECORD_ID, requestedQuantity: 2 }],
      version: 1,
    },
  },
  /*
   * Правка факта выдачи (Р6): у маршрута дизъюнкция «право хода **или** назначение», и оба члена
   * проверяются поодиночке. Назначен ли субъект на эту заявку, решает обработчик — но до него
   * запрос доходит уже за подменённой БД, поэтому `selfRefusal` здесь не нужен.
   */
  'PATCH /api/v1/service-requests/:id/consumables/issued': {
    payload: {
      items: [{ id: RECORD_ID, issuedQuantity: 2, issueNote: '' }],
      version: 1,
    },
  },
  /*
   * Отказ перестал быть переходом (план упрощения цикла, Р7): дуги `assigned → new` нет, коридорного
   * отсева `assertSideAllowed` у ручки не осталось, и первым делом обработчик читает заявку — то
   * есть упирается в подменённую БД. Поэтому ни добавки «нужно обработчику», ни `selfRefusal` здесь
   * больше нет: отказывать до БД стало нечему, а сторону считает предикат `canDeclineServiceRequest`
   * по строке заявки — его доказывает db-тест цикла.
   */
  'PATCH /api/v1/service-requests/:id/decline': {
    payload: { reason: 'заняты до конца месяца', version: 1 },
  },
  'PUT /api/v1/service-requests/:id/estimate': {
    payload: {
      items: [{ kind: 'part', name: 'Ролик подачи', quantity: 1, unitPrice: 1800 }],
      version: 1,
    },
  },
  /*
   * Раскладка свободной записи по графам (план свободного объёма работ, Р2). Тело такое же, как у
   * соседки выше, и фикстура ей нужна по той же причине: схема проверяется ДО стража, и пустое тело
   * дало бы 400 вместо ожидаемого 403 — то есть перебор прав молча перестал бы что-либо доказывать.
   *
   * Ни добавки «нужно обработчику», ни `selfRefusal` здесь нет: право у ручки одно
   * (`serviceRequests.estimateRewrite`), а всё остальное — статус заявки и состояние ревизии —
   * обработчик спрашивает уже за подменённой БД.
   */
  'PUT /api/v1/service-requests/:id/estimate/breakdown': {
    payload: {
      items: [{ kind: 'part', name: 'Ролик подачи', quantity: 1, unitPrice: 1800 }],
      version: 1,
    },
  },
  /*
   * Согласование объёма работ (Р3, Р8). Статуса оно больше не меняет, коридора у него нет, и страж
   * стал дизъюнкцией «право согласования **или** назначение» — согласует назначенный сотрудник, а
   * не только «Ведение». До первого запроса в БД обработчик ничего не спрашивает: и сторону, и
   * висящее предъявление считает `canApproveServiceEstimate` по строке заявки, уже за подменённой
   * БД. Отсюда и снятые добавка с `selfRefusal`.
   */
  'PATCH /api/v1/service-requests/:id/estimate/approval': {
    payload: { approved: true, version: 1 },
  },
  /*
   * Возврат сметы в правку статуса не меняет (Н3): коридора у него нет, и добавка «нужно
   * обработчику» ему больше не требуется — маршрут закрыт выбором прав исполнителя, а дальше он
   * упирается в подменённую БД. Сторону такие ручки спрашивают по самой заявке
   * (`assertExecutorSide`), то есть уже за подменённой БД, — доказывает её db-тест цикла.
   */
  'PATCH /api/v1/service-requests/:id/estimate/reopen': {
    payload: { reason: 'нужен ещё термоузел', version: 1 },
  },
  /*
   * Предъявление объёма работ дугой быть перестало (Р8): оно поднимает ревизию и ставит
   * `estimate_pending_revision`, оставляя заявку в «В работе». Коридорного отсева у ручки поэтому
   * нет, маршрут закрыт выбором прав исполнителя — право сметы у стороны, `serviceRequests.execute`
   * у поимённого, — а «не поверх висящего» и «сторона» спрашиваются предикатом
   * `canSubmitServiceEstimate` уже за подменённой БД.
   */
  'PATCH /api/v1/service-requests/:id/estimate/submit': {
    payload: { version: 1 },
  },
  /*
   * СПОР ОБ ОСВОБОЖДЕНИИ ОТ ПОДПИСИ (план
   * `docs/office-equipment-on-site-and-invoice-estimate-plan.md`, Р9) — две ручки, и обеим нужно
   * ВАЛИДНОЕ ТЕЛО: схема стоит до стража, и перебор без права получал бы 400 разбора вместо 403,
   * то есть мерил бы валидацию, а не условие маршрута. Причина у открытия обязательна тем же
   * `reasonSchema`, что у отмены и заморозки; у разрешения тело — союз по исходу, и без `outcome`
   * он не собирается вовсе.
   *
   * Коридора статусов ни у той, ни у другой нет намеренно (вход в «Отложена» приходит правом
   * `hold`, а спор ведёт держатель `assign`), и «кто перед нами» спрашивают предикаты контрактов
   * уже за подменённой БД, — отсюда и отсутствие добавки `selfRefusal`.
   *
   * Исход выбран `keep` — самый дешёвый вариант союза: у `cancel` схема требует ещё и причину, и
   * забытая она давала бы ту же 400 вместо отказа.
   */
  'PATCH /api/v1/service-requests/:id/estimate/dispute': {
    payload: { reason: 'счёт вдвое выше прайса, подпись обязательна', version: 1 },
  },
  'PATCH /api/v1/service-requests/:id/estimate/dispute/resolution': {
    payload: { outcome: 'keep', version: 1 },
  },
  'POST /api/v1/service-requests/:id/files': { payload: { fileIds: [RECORD_ID], kind: 'act' } },
  /*
   * Заморозка и возврат — шаг ведущей стороны (ADR 0125, план переработки цикла §7.3). Право
   * маршрута — только чтение модуля: настоящее условие («есть `hold` **или** есть `status`»)
   * спрашивает обработчик предикатом контрактов `canHoldService`, потому что дизъюнкции в
   * манифесте нет. Отсюда и `selfRefusal` у обеих ручек: положительный случай доказывает, что
   * страж пропустил, отказом самого обработчика.
   */
  'PATCH /api/v1/service-requests/:id/hold': {
    payload: { reason: 'ждём запчасть с завода', version: 1 },
    selfRefusal: HOLD_REFUSAL,
  },
  'PATCH /api/v1/service-requests/:id/resume': {
    payload: { version: 1 },
    selfRefusal: HOLD_REFUSAL,
  },
  /*
   * СНЯТО: фикстура `PATCH /:id/it-approval`. Виза ИТ упразднена (план упрощения цикла, Р10) вместе
   * с самой ручкой, и строки под неё в манифесте нет — а фикстура на маршрут, которого не бывает,
   * ничего не проверяет и роняет сторожа «фикстуры описывают только живые маршруты».
   */
  /*
   * Кандидаты в исполнители спрашиваются ПРО ЗАЯВКУ (план аудита исполнителей, Р7): без
   * `requestId` схема отвечает 400 раньше стража, и перебор доказывал бы разбор запроса вместо
   * права. Сторону ручка не спрашивает вовсе — она у неё задана правом маршрута, — а область
   * читает по заявке, то есть уже за подменённой БД.
   */
  'GET /api/v1/service-requests/executor-candidates': { query: `requestId=${RECORD_ID}` },
  /*
   * МАССОВЫЕ ДЕЙСТВИЯ (план `docs/office-equipment-bulk-actions-plan.md`, §6.4).
   *
   * Тело валидно и нарочно взято самым дешёвым вариантом команды: схема стоит ДО стража, и пачка
   * без `operation`/`rows` дала бы 400 раньше 403 — перебор доказывал бы разбор тела вместо права.
   * Заголовка `Idempotency-Key` фикстура не шлёт, и это верно: он спрашивается в обработчике, то
   * есть уже за стражем, и положительный случай упирается в 400 — не в отказ доступа.
   *
   * `selfRefusal` обязателен: страж пускает по ЛЮБОМУ из шести прав, а обработчик отбивает и
   * держателя одного `delete` (допуск), и владельца не того права (точное право операции). Без
   * него положительный случай варианта «только `assign`» читался бы как отказ стража.
   *
   * У состояния пачки свой `:key` — это ключ идемпотентности, а не раздел портала: общее значение
   * `key: 'objects'` схема отбила бы как «Invalid UUID» ещё до стража.
   */
  'POST /api/v1/service-requests/bulk': {
    payload: { operation: 'urgency_off', rows: [{ id: RECORD_ID, version: 0 }] },
    selfRefusal: BULK_REFUSAL,
  },
  'GET /api/v1/service-requests/bulk/:key': { params: { key: RECORD_ID } },
  /*
   * Повтор письма службе получил сторону (Р9): её спрашивает `assertServiceOperatorSide` — и
   * спрашивает ПОСЛЕ `requireEditable`, то есть за подменённой БД. Добавка «нужно обработчику»
   * ручке поэтому не требуется: положительный случай упирается в БД, а не в отказ стороны.
   */
  'POST /api/v1/service-requests/:id/notify': { payload: { idempotencyKey: RECORD_ID } },
  'PATCH /api/v1/service-requests/:id/rework': {
    payload: { reason: 'подача по-прежнему не работает', version: 1 },
  },
  /*
   * «Решена» by hand (ADR 0257). The right `serviceRequests.status` opens the handler, and the
   * handler's first line is the side: the issued profile of «Ведение» or the administrator, which a
   * synthetic subject «a role plus exactly these rights» never is. The refusal of that line is the
   * proof the guard let the request in, and in the negative case — the sign that it did not ask.
   */
  'PATCH /api/v1/service-requests/:id/resolve': {
    payload: { reason: 'работу сделали сами, заявку закрываем', version: 1 },
    selfRefusal: 'это шаг ведущего заявку',
  },
  /*
   * Назначение перестало быть переходом (Р5): статуса оно не меняет, коридорного отсева у ручки нет,
   * и первым делом обработчик читает заявку. Доступность считает предикат
   * `canAssignServiceExecutors` — статус, право и «предъявление не висит», — то есть уже за
   * подменённой БД.
   */
  'PUT /api/v1/service-requests/:id/executors': {
    payload: { userIds: [], serviceCounterpartyId: COUNTERPARTY_ID, version: 1 },
  },
  /*
   * Обсуждение заявки (ADR 0141). Тело нужно обеим ручкам не ради содержания, а ради порядка
   * проверок: схема разбирается ДО `preHandler`, и запрос без тела упёрся бы в 400 раньше стража —
   * то есть перебор проверял бы валидацию, а не доступ.
   *
   * Отправка объявлена условной (`conditionalPermissions` с пустым перечнем): условие у неё —
   * участие в разговоре, а не право, и телом запроса оно не выражается. Перебор поэтому проверяет
   * базовую половину (`serviceRequests.read`), а «наблюдателю 403, в закрытой заявке 409»
   * доказывают db-тесты ленты.
   */
  'POST /api/v1/service-requests/:id/messages': {
    payload: { body: 'ждём запчасть', addressees: { sides: ['all'], users: [] } },
  },
  'POST /api/v1/service-requests/:id/messages/read': { payload: { throughSeq: 0 } },
  // «Принять в работу» — единственный шаг исполнителя, у которого дуга осталась: после упрощения
  // цикла она ведёт из «Новой» (`new → in_work`, Р6), а не из снятой «Назначенной». Коридорный
  // отсев `assertSideAllowed` у ручки поэтому жив, а в выборе прав маршрута стоит право хода —
  // открывает дугу не оно, и добавка «нужно обработчику» остаётся.
  'PATCH /api/v1/service-requests/:id/start': {
    payload: { version: 1 },
    handlerNeeds: ['serviceRequests.estimate'],
    selfRefusal: CORRIDOR_REFUSAL,
  },
  'PATCH /api/v1/service-requests/:id/status': {
    payload: { status: 'cancelled', reason: 'технику списали', version: 1 },
  },
  'PATCH /api/v1/service-requests/:id/urgency': {
    payload: { isUrgent: true, urgencyReason: 'печатают акты приёмки', version: 1 },
  },

  // ── Механизация (план `docs/mechanization-module-plan.md`) ──
  // Условных полей нет ни одного: всё, за чем стоят деньги, вынесено из общей формы в свои ручки со
  // своим правом (Р19), — поэтому у каждого тела здесь одна задача, пройти схему, чтобы отказ
  // пришёл ОТ СТРАЖА, а не от валидации.
  'POST /api/v1/mech-requests': {
    payload: {
      objectId: OBJECT_ID,
      // Модель — ссылка на справочник (ADR 0156): свободной строки в теле больше нет, и образец
      // без неё получал бы 400 от схемы вместо 403 от стража, то есть проверял бы не то.
      mechModelId: MECH_MODEL_ID,
      plannedFrom: FUTURE_DATE,
      plannedTo: FUTURE_DATE,
      ...CONTACT,
    },
  },
  // Версия обязательна у всякой мутации существующей строки (Р21), и у маршрутов без тела она едет
  // строкой запроса: `DELETE` тела не носит.
  'PATCH /api/v1/mech-requests/:id': { payload: { version: 1 } },
  'PATCH /api/v1/mech-requests/:id/deal': {
    payload: { lessorId: COUNTERPARTY_ID, rate: 1200, rateUnit: 'hour', version: 1 },
  },
  'PATCH /api/v1/mech-requests/:id/status': { payload: { status: 'confirmed', version: 1 } },
  // Виза площадки (план `docs/mechanization-approval-and-grants-plan.md`, Р1) — второй маршрут
  // модуля со своим правом: тело обязано пройти схему, иначе отказ придёт от валидации раньше
  // стража, и проверка права осталась бы непроверенной.
  'PATCH /api/v1/mech-requests/:id/approval': { payload: { approved: true, version: 1 } },
  // Продление — маршрут модуля со своим правом (`.extend`, диспетчер, Р9): страж у
  // него другой, чем у соседей, и тело обязано пройти схему, чтобы это было видно по отказу.
  'PATCH /api/v1/mech-requests/:id/extend': {
    payload: { plannedTo: FUTURE_DATE, reason: 'работы не закончены', version: 1 },
  },
  // The extension visa (ADR 0171, stage 3): asking and withdrawing under `.extend`, deciding under
  // `.approve`. The bodies pass the schemas, so a refusal comes from the guard, not the validation.
  'POST /api/v1/mech-requests/:id/extension': {
    payload: { plannedTo: FUTURE_DATE, reason: 'работы не закончены', version: 1 },
  },
  'PATCH /api/v1/mech-requests/:id/extension': { payload: { approved: true, version: 1 } },
  'DELETE /api/v1/mech-requests/:id/extension': { query: 'version=1' },
  // The lessor invoice (plan `docs/mechanization-lessor-receipt-plan.md`, P5–P7): attaching under
  // `.lessorReceipt`, deciding and the «без счёта» visa under `.approve`. The bodies pass the
  // schemas, so a refusal comes from the guard, not the validation.
  'POST /api/v1/mech-requests/:id/lessor-receipt': {
    payload: { fileId: RECORD_ID, version: 1 },
  },
  'PATCH /api/v1/mech-requests/:id/lessor-receipt': {
    payload: { receiptId: RECORD_ID, decision: 'approve', version: 1 },
  },
  'POST /api/v1/mech-requests/:id/lessor-receipt/waiver': {
    payload: { comment: 'арендодатель счетов не выдаёт', version: 1 },
  },
  // The lessor's reads (P12) answer only a mechanization lessor: the sweep's role is not one, so
  // past the guard the handler refuses it in its own words — the positive case proves the guard
  // let `.read` through, the negative one that it asks for it.
  'GET /api/v1/mech-requests/lessor-rentals': { selfRefusal: MECH_LESSOR_RENTALS_ONLY },
  'GET /api/v1/mech-requests/lessor-rentals/:id': { selfRefusal: MECH_LESSOR_RENTALS_ONLY },
  // The list of unmatched reply letters (ADR 0258): past the guard the sweep's subject is no
  // administrator and holds no code of «Ведение», so the handler refuses it in its own words — the
  // positive case proves the guard let `serviceRequests.read` through, the negative one that it asks
  // for it. Who the handler does let in is proved on a database (`service-reply-mail-letters.db.test.ts`).
  'GET /api/v1/service-reply-mail/letters/summary': { selfRefusal: UNMATCHED_MAIL_REFUSAL },
  'GET /api/v1/service-reply-mail/letters': { selfRefusal: UNMATCHED_MAIL_REFUSAL },
  'GET /api/v1/service-reply-mail/letters/:id': { selfRefusal: UNMATCHED_MAIL_REFUSAL },
  'POST /api/v1/service-reply-mail/letters/:id/attach': {
    payload: { requestNumber: 1 },
    selfRefusal: UNMATCHED_MAIL_REFUSAL,
  },
  'POST /api/v1/service-reply-mail/letters/:id/discard': {
    payload: {},
    selfRefusal: UNMATCHED_MAIL_REFUSAL,
  },
  // Фактическая дата не бывает в будущем (Р2), и проверяет это схема: `FUTURE_DATE` дал бы 400
  // раньше стража.
  'POST /api/v1/mech-requests/:id/issue': { payload: { actualFrom: PAST_DATE, version: 1 } },
  'POST /api/v1/mech-requests/:id/issue-revoke': {
    payload: { reason: 'отметили не ту заявку', version: 1 },
  },
  'DELETE /api/v1/mech-requests/:id': { query: 'version=1' },
  'POST /api/v1/mech-requests/:id/restore': { payload: { version: 1 } },
  'DELETE /api/v1/mech-requests/:id/purge': { query: 'version=1' },

  // ── Вывоз мусора ──
  'POST /api/v1/waste-requests': {
    payload: {
      objectId: OBJECT_ID,
      requestType: 'container_install',
      containerTypeId: RECORD_ID,
      deliveryAt: FUTURE_AT,
      deliveryTimeUnspecified: true,
      ...CONTACT,
    },
    conditionalRefusal: ASSIGN_OPERATOR_REFUSAL,
    conditionalValues: {
      // Схема заведения принимает необязательный UUID: `null` Zod отклонит раньше проверки права,
      // и сценарий на него доказывал бы работу схемы (план §14).
      operatorCounterpartyId: [{ label: 'идентификатор', value: COUNTERPARTY_ID }],
    },
  },
  'PATCH /api/v1/waste-requests/:id': {
    payload: { version: 1 },
    conditionalRefusal: ASSIGN_OPERATOR_REFUSAL,
    conditionalValues: {
      // У правки поле `nullable`: снять назначенного исполнителя — такое же назначение, и права
      // оно требует по присутствию поля, а не по истинности значения.
      operatorCounterpartyId: [
        { label: 'идентификатор', value: COUNTERPARTY_ID },
        { label: 'null — снятие исполнителя', value: null },
      ],
    },
  },
  'PATCH /api/v1/waste-requests/:id/comment': {
    payload: { operatorComment: 'будем после 15:00', version: 1 },
  },
  'PATCH /api/v1/waste-requests/:id/operator': {
    payload: { operatorCounterpartyId: COUNTERPARTY_ID, version: 1 },
  },
  'PATCH /api/v1/waste-requests/:id/status': { payload: { status: 'confirmed', version: 1 } },
  // Догрузка талонов к выполненной заявке (ADR 0189): тело обязано пройти схему, иначе отказ
  // пришёл бы от валидации раньше стража — и перебор доказывал бы работу Zod, а не прав.
  'POST /api/v1/waste-requests/:id/ticket-files': {
    payload: { ticketFileIds: [RECORD_ID], version: 1 },
  },
  'GET /api/v1/waste-requests/present-groups': { query: `objectId=${OBJECT_ID}` },
  /*
   * Статистика вывоза (план `docs/waste-stats-tab-plan.md`). Месяц в запросе обязателен: без него
   * схема ответила бы 400 раньше, чем страж — 403, и проверка прав доказывала бы работу схемы.
   *
   * `selfRefusal` — тот же приём, что у свода книги: обработчик отбивает учётку с узкой осью
   * (`assertWasteStatsAudience`), а роль перебора своей области не имеет ни при каком праве.
   * Положительный случай этим отказом и доказывает, что страж запрос пропустил.
   */
  'GET /api/v1/waste-requests/stats': {
    query: 'month=2026-08',
    selfRefusal: 'Статистика сводит площадки',
  },

  // ── Разбор талонов вывоза (ADR 0114) ──
  // У всех тел здесь одна задача: пройти схему, чтобы отказ пришёл ОТ СТРАЖА, а не от валидации.
  // Без описанного тела маршрут отвечал бы 400 раньше проверки права — и перебор доказывал бы
  // работу Zod вместо работы доступа.
  'POST /api/v1/waste-requests/:id/tickets': {
    payload: { number: '30476', issuedOn: FUTURE_DATE, volumeM3: 20, workKind: 'removal' },
  },
  'PATCH /api/v1/waste-requests/:id/tickets/:ticketId': { payload: { number: '30476' } },
  'POST /api/v1/waste-requests/:id/tickets/:ticketId/blind-check': {
    payload: { number: '30476', issuedOn: FUTURE_DATE, volumeM3: 20 },
  },
  'POST /api/v1/waste-requests/:id/blind-checks/:blindCheckId/arbitrate': {
    payload: { resolvedFields: ['volumeM3'], volumeM3: 20 },
  },
  'POST /api/v1/waste-requests/:id/checks/:checkCode/accept': {
    params: { checkCode: 'volume_mismatch' },
    payload: { comment: 'недогруз согласован' },
  },

  // ── Аудит распознавания талонов (ADR 0137) ──
  // Период задан явно, хотя без параметров ручка тоже дошла бы до стража: умолчание в 30 суток
  // она достраивает сама. Явный период страхует от дня, когда границы станут обязательными, —
  // схема стоит ДО стража, и с пустой строкой запроса негативный случай начал бы доказывать
  // работу Zod вместо работы права. Длина в пределах 92 дней (§4.3): отказ по длине приходит из
  // обработчика, то есть уже за стражем, и положительный случай выглядел бы 400 вместо ответа.
  'GET /api/v1/waste-requests/ticket-audit/summary': { query: 'from=2026-07-27&to=2026-08-26' },
  'GET /api/v1/waste-requests/ticket-audit/cohorts': { query: 'from=2026-07-27&to=2026-08-26' },
  // Лента и выгрузка: период тот же и по той же причине. Фильтров в строке запроса нет намеренно —
  // они отбор сужают, а до стража доходит любой; лишний параметр только притворялся бы, что перебор
  // проверяет ещё и их. Предел в 50 000 строк положительному случаю не мешает: он считается по
  // ответу БД, а БД в переборе подменена — до него запрос не доходит вовсе.
  'GET /api/v1/waste-requests/ticket-audit/events': { query: 'from=2026-07-27&to=2026-08-26' },
  'GET /api/v1/waste-requests/ticket-audit/events.csv': { query: 'from=2026-07-27&to=2026-08-26' },
  // Точность (§5.5): период тот же и по тем же причинам — она разбирает его общим помощником.
  'GET /api/v1/waste-requests/ticket-audit/blind': { query: 'from=2026-07-27&to=2026-08-26' },
  // А у состояния подсистемы (§5.4) фикстуры нет — и завести её было бы ошибкой. Строка запроса у
  // него пустая и строгая: любой параметр схема отвергает 400-м раньше стража, поэтому фикстура с
  // периодом сделала бы все случаи маршрута четырёхсотыми, и перебор доказывал бы работу Zod
  // вместо работы права. Без фикстуры запрос идёт голым путём — ровно тем, который схема и ждёт.

  // ── Недельная заявка на технику ──
  'POST /api/v1/weekly-vehicle-requests': {
    payload: { objectId: OBJECT_ID, weekStart: FUTURE_DATE, items: [] },
    // Недельную заявку ведут по площадке (`assertWeeklyRequestScope`), а роль перебора работает на
    // оси работника справочника — площадки у неё нет вовсе, и правом это не исправить. Поэтому
    // положительный случай доказывается тем, что отказ пришёл из обработчика: значит страж пропустил.
    selfRefusal: 'не ведёт недельные заявки',
  },
  'PATCH /api/v1/weekly-vehicle-requests/:id': { payload: { items: [], version: 0 } },
  'POST /api/v1/weekly-vehicle-requests/:id/approval': {
    payload: { approved: true, version: 0 },
  },
  'POST /api/v1/weekly-vehicle-requests/:id/status': {
    payload: { status: 'cancelled', reason: 'техника не понадобилась', version: 0 },
  },
  // Аннулирование (ADR 0218): страж ослаблен до чтения, право по ветви спрашивает обработчик — как
  // у визы. Тело обязано пройти схему, иначе до стража дело не доходит и проверка меряет 400.
  'POST /api/v1/weekly-vehicle-requests/:id/annul': {
    payload: { reason: 'завизировали не ту неделю', version: 0, fingerprint: 'preview' },
  },
  // Return for re-approval (ADR 0219): the guard carries the right, the body must pass the schema
  // so the check measures the guard and not a 400.
  'POST /api/v1/weekly-vehicle-requests/:id/return': {
    payload: { reason: 'забыли экскаватор', version: 0, fingerprint: 'preview' },
  },
  'GET /api/v1/weekly-vehicle-requests/suggestion': {
    query: `objectId=${OBJECT_ID}&weekStart=${FUTURE_DATE}`,
    selfRefusal: 'не ведёт недельные заявки',
  },

  // ── Заказ ТС ──
  'POST /api/v1/vehicle-requests': {
    payload: {
      requestType: 'special_equipment',
      objectId: OBJECT_ID,
      vehicleTypeId: RECORD_ID,
      dateFrom: FUTURE_DATE,
      dateTo: FUTURE_DATE,
      ...CONTACT,
    },
  },
  'PATCH /api/v1/vehicle-requests/:id': {
    payload: {
      requestType: 'special_equipment',
      objectId: OBJECT_ID,
      vehicleTypeId: RECORD_ID,
      dateFrom: FUTURE_DATE,
      dateTo: FUTURE_DATE,
      ...CONTACT,
      version: 1,
    },
  },
  'PATCH /api/v1/vehicle-requests/:id/approval': { payload: { approved: true, version: 1 } },
  'PATCH /api/v1/vehicle-requests/:id/assignment': {
    payload: { vehicleId: RECORD_ID, version: 1 },
  },
  /*
   * Предпросмотр смены техники: тело у него то же, что у боевой ручки (§8), и фикстура — та же
   * самая. Отпечатка в ней нет намеренно: он необязателен в схеме, а страж до него и не доходит.
   */
  'POST /api/v1/vehicle-requests/:id/assignment/preview': {
    payload: { vehicleId: RECORD_ID, version: 1 },
  },
  /*
   * Команда машиниста: тело — дискриминированный союз по `kind` (Р13), и пустая фикстура дала бы
   * 400 от схемы раньше, чем страж ответил бы 403. Форма названа самая короткая — `set`: у `cancel`
   * в теле стоит цель, а изменения, на которое она сослалась бы, у заявки перебора нет.
   */
  'POST /api/v1/vehicle-requests/:id/assignment-changes': {
    payload: {
      kind: 'set',
      dimension: 'driver',
      effectiveDate: FUTURE_DATE,
      driverPersonId: PERSON_ID,
      version: 1,
    },
  },
  /*
   * Дверь правки срока. Тело валидное, потому что схема стоит до стража: с пустым телом
   * невошедший получил бы 400 от валидации, и проверка «без права — 403» доказывала бы работу
   * схемы, а не стража.
   */
  'POST /api/v1/vehicle-requests/:id/period/preview': {
    payload: { version: 0, dateTo: FUTURE_DATE },
  },

  'PATCH /api/v1/vehicle-requests/:id/period': {
    payload: { version: 0, dateTo: FUTURE_DATE, previewFingerprint: 'a'.repeat(64) },
  },

  /*
   * Закрытие фактической датой (Э9 плана `docs/vehicle-request-actual-end-date-plan.md`). Тело —
   * минимальное валидное: фактическая дата в схеме необязательна (её спрашивает дверь по ветви,
   * Р3), а без факта и версии схема ответила бы 400 раньше стража, и перебор проверял бы Zod.
   */
  /*
   * Documents of a request (rental closing plan): the body is validated before the guard, so the
   * fixture is a minimal valid one — otherwise «without the right — 403» would test Zod.
   */
  'POST /api/v1/vehicle-requests/:id/documents': {
    payload: { fileId: RECORD_ID, docType: 'УПД', docDate: PAST_DATE },
  },

  // Working Sundays (ADR 0246): the same reason — a minimal valid body, or the check tests Zod.
  'PUT /api/v1/vehicle-requests/:id/working-days/:date': {
    payload: { working: true },
  },

  'POST /api/v1/vehicle-requests/:id/completion/preview': {
    payload: { version: 0, completion: { workedUnit: 'shifts', workedAmount: 1 } },
  },

  'POST /api/v1/vehicle-requests/:id/completion': {
    payload: {
      version: 0,
      completion: { workedUnit: 'shifts', workedAmount: 1 },
      previewFingerprint: 'a'.repeat(64),
    },
  },

  'POST /api/v1/vehicle-requests/:id/assignment-changes/preview': {
    payload: {
      kind: 'set',
      dimension: 'driver',
      effectiveDate: FUTURE_DATE,
      driverPersonId: PERSON_ID,
      version: 1,
    },
  },
  /*
   * Ремонт истории: тело — дискриминированный союз по `mode` (Ю1), и пустая фикстура дала бы 400 от
   * схемы раньше, чем страж ответил бы 403. Работа названа самая короткая — решение хвоста: якорям
   * и заполнению нужны даты, которых у заявки перебора нет.
   */
  'POST /api/v1/vehicle-requests/:id/assignment-changes/repair': {
    payload: { mode: 'repair', version: 1, tailResolution: { kind: 'assignment_wins' } },
  },
  'POST /api/v1/vehicle-requests/:id/assignment-changes/repair/preview': {
    payload: { mode: 'repair', version: 1, tailResolution: { kind: 'assignment_wins' } },
  },
  /*
   * Периодная коррекция: цель и машина обязательны схемой, и пустая фикстура дала бы 400 раньше,
   * чем страж ответил бы 403. Цель названа идентификатором — изменения с таким id у заявки перебора
   * нет, но до его разрешения запрос и не доходит: область и права спрашиваются раньше.
   */
  'POST /api/v1/vehicle-requests/:id/assignment-changes/correction': {
    payload: { target: { changeId: RECORD_ID }, vehicleId: RECORD_ID, version: 1 },
  },
  'POST /api/v1/vehicle-requests/:id/assignment-changes/correction/preview': {
    payload: { target: { changeId: RECORD_ID }, vehicleId: RECORD_ID, version: 1 },
  },
  /*
   * Пачка «4-П на весь период» (ADR 0207). Оба поля тела обязательны схемой
   * (`dayBatchApplySchema`), а схема Fastify разбирается ДО `preHandler`: с пустым телом негативные
   * случаи получали бы 400 от Zod вместо 403 от стража, то есть доказывали бы работу схемы вместо
   * работы права.
   *
   * Ни причины заднего числа, ни ключа операции здесь нет намеренно: схемой они необязательны, а
   * спрашивает их сервис пачки — и только у прошедших дней, — то есть уже за подменённой БД, куда
   * перебор не доходит вовсе (первым делом обработчик читает заявку). По той же причине
   * безразлично и значение `issueWaybills`: третьего права (`waybills.correct`) у маршрута нет,
   * его считает `backdateGuard` внутри, и телом запроса условие маршрута не меняется.
   */
  'POST /api/v1/vehicle-requests/:id/days/batch': {
    payload: { driverPersonId: PERSON_ID, issueWaybills: true },
  },
  'POST /api/v1/vehicle-requests/:id/days/:date/route': { payload: { routeId: RECORD_ID } },
  'POST /api/v1/vehicle-requests/:id/early-end': {
    payload: { newDateTo: FUTURE_DATE, reason: 'работы закончены', version: 1 },
  },
  'PATCH /api/v1/vehicle-requests/:id/early-end': { payload: { approved: true, version: 1 } },
  // Предпросмотры досрочного завершения (этап Э10 плана `vehicle-request-actual-end-date-plan.md`):
  // тела семантические — то же, что у боевых ветвей, минус рукопожатия, которых предпросмотр не
  // принимает вовсе. Без тела страж не успел бы ответить: схема разбирается раньше `preHandler`.
  'POST /api/v1/vehicle-requests/:id/early-end/preview': {
    payload: { newDateTo: FUTURE_DATE, reason: 'работы закончены', version: 1 },
  },
  'POST /api/v1/vehicle-requests/:id/early-end/decision/preview': {
    payload: { approved: true, version: 1 },
  },
  'POST /api/v1/vehicle-requests/:id/esm2': {
    payload: {
      weekOf: FUTURE_DATE,
      vehicleId: RECORD_ID,
      driverPersonId: PERSON_ID,
      version: 1,
    },
  },
  'POST /api/v1/vehicle-requests/:id/relocations': {
    payload: {
      purpose: 'delivery',
      routeDate: FUTURE_DATE,
      moveFrom: 'Москва, ул. Первая, 1',
      moveTo: 'Москва, ул. Вторая, 2',
    },
  },
  'PATCH /api/v1/vehicle-requests/:id/request-type': {
    // Смена типа приходит телом целой заявки: тип задаёт состав полей, и половина заявки нового
    // типа схему не проходит.
    payload: {
      requestType: 'special_equipment',
      objectId: OBJECT_ID,
      vehicleTypeId: RECORD_ID,
      dateFrom: FUTURE_DATE,
      dateTo: FUTURE_DATE,
      ...CONTACT,
      version: 1,
    },
  },
  'POST /api/v1/vehicle-requests/:id/rollback/preview': { payload: { version: 1 } },
  'PUT /api/v1/vehicle-requests/:id/shifts/:date': { payload: { machineHours: 8 } },
  'POST /api/v1/vehicle-requests/:id/shifts/:date/approval': { payload: { approved: true } },
  'PATCH /api/v1/vehicle-requests/:id/status': { payload: { status: 'confirmed', version: 1 } },
  'POST /api/v1/vehicle-requests/:id/status/preview': {
    payload: { status: 'confirmed', version: 1 },
  },

  // ── Рейсы и точки маршрута ──
  'POST /api/v1/vehicle-routes': { payload: { vehicleId: RECORD_ID, routeDate: FUTURE_DATE } },
  'PATCH /api/v1/vehicle-routes/:id': { payload: { version: 0 } },
  'GET /api/v1/vehicle-routes/:id/correction': {},
  'POST /api/v1/vehicle-routes/:id/correction': {
    // Пустая коррекция отклоняется схемой (Р31): в теле обязательно что-то меняется.
    payload: {
      operationId: RECORD_ID,
      version: 0,
      vehicleId: RECORD_ID,
      reason: 'ошибка при выписке',
    },
  },
  'POST /api/v1/vehicle-routes/:id/correction/transfer': {
    payload: {
      operationId: RECORD_ID,
      version: 0,
      source: { routeId: OBJECT_ID, version: 0 },
      requestId: RECORD_ID,
      reason: 'ошибка при выписке',
    },
  },
  'PUT /api/v1/vehicle-routes/:id/order': { payload: { requestIds: [RECORD_ID], version: 0 } },
  'POST /api/v1/vehicle-routes/:id/points': {
    payload: {
      location: 'Москва, ул. Первая, 1',
      address: ADDRESS,
      roles: [POINT_ROLE],
      version: 0,
    },
  },
  'PATCH /api/v1/vehicle-routes/:id/points/:pointId': {
    payload: {
      location: 'Москва, ул. Первая, 1',
      address: ADDRESS,
      roles: [POINT_ROLE],
      version: 0,
    },
  },
  'DELETE /api/v1/vehicle-routes/:id/points/:pointId': { query: 'version=0' },
  'PUT /api/v1/vehicle-routes/:id/points/:pointId/roles/order': {
    payload: { roles: [POINT_ROLE], version: 0 },
  },
  'POST /api/v1/vehicle-routes/:id/points/:pointId/split': {
    payload: { roles: [POINT_ROLE], version: 0 },
  },
  'POST /api/v1/vehicle-routes/:id/points/merge': {
    payload: { pointIds: [RECORD_ID, OBJECT_ID], version: 0 },
  },
  'PUT /api/v1/vehicle-routes/:id/points/order': {
    payload: { pointIds: [RECORD_ID], version: 0 },
  },
  'POST /api/v1/vehicle-routes/:id/requests': { payload: { requestId: RECORD_ID, version: 0 } },
  'DELETE /api/v1/vehicle-routes/:id/requests/:requestId': { query: 'version=0' },
  'POST /api/v1/vehicle-routes/:id/waybill': { payload: { version: 0 } },
  'GET /api/v1/vehicle-routes/suggest': { query: `vehicleId=${RECORD_ID}&date=${FUTURE_DATE}` },

  // ── Путевые листы ──
  'POST /api/v1/waybills/:id/cancel': { payload: { reason: 'испорчен при печати' } },
  'POST /api/v1/waybills/:id/files': { payload: { addFileIds: [RECORD_ID] } },
  'POST /api/v1/waybills/print-batch': { payload: { ids: [RECORD_ID] } },

  // ── Кабинет водителя ──
  'POST /api/v1/driver/reports/:date/submit': {
    params: { date: PAST_DATE },
    payload: {
      version: 0,
      items: [{ itemId: RECORD_ID, reading: { kind: 'values', odometerKm: 128_400 } }],
    },
  },

  // ── Показания одометра ──
  'POST /api/v1/vehicle-readings/items/:id/rebase': {
    payload: { reason: 'ошибка при вводе', reportVersions: {} },
  },
  // Вариант выгрузки обязателен (Р18), и берётся парковый: у журналов одной машины схема требует
  // ещё и `vehicleId`, а проверяется здесь право маршрута, а не полнота запроса.
  'GET /api/v1/vehicle-readings/export': {
    query: `kind=fleetSummary&from=${PAST_DATE}&to=${PAST_DATE}`,
  },
  // The readings report refuses a narrow area in the handler (ADR 0240), and the sweep's role
  // (`driver`) stands on the person axis — the same case as the analytics routes below.
  'GET /api/v1/vehicle-readings/admin-export': {
    query: `from=${PAST_DATE}&to=${PAST_DATE}`,
    selfRefusal: WHOLE_ORGANIZATION_REFUSAL,
  },
  'GET /api/v1/vehicle-readings/intake': { query: `from=${PAST_DATE}&to=${PAST_DATE}` },
  'GET /api/v1/vehicle-readings/journal/:vehicleId': {
    query: `from=${PAST_DATE}&to=${PAST_DATE}`,
  },
  // Список непустой намеренно: пустой пакет — законное тело, но с ним обработчик отвечает 200, ни
  // разу не спросив БД, и «положительный» случай проходил бы даже у маршрута без приёма внутри.
  'POST /api/v1/vehicle-readings/reports/accept-batch': {
    payload: { reports: [{ id: RECORD_ID, version: 0 }] },
  },
  'POST /api/v1/vehicle-readings/reports/:id/accept': { payload: { version: 0 } },
  'POST /api/v1/vehicle-readings/reports/:id/discrepancies': {
    payload: {
      kind: 'driver',
      fingerprint: 'проба',
      resolution: 'accepted_as_is',
      reason: 'источник переназначен',
      version: 0,
    },
  },
  'GET /api/v1/vehicle-readings/reports/:personId/:date': { params: { date: PAST_DATE } },
  'POST /api/v1/vehicle-readings/reports/:personId/:date/open': { params: { date: PAST_DATE } },
  'POST /api/v1/vehicle-readings/reports/:personId/:date/submit': {
    params: { date: PAST_DATE },
    payload: {
      version: 0,
      items: [{ itemId: RECORD_ID, reading: { kind: 'values', odometerKm: 128_400 } }],
    },
  },
  'PATCH /api/v1/vehicle-readings/shift-order': {
    payload: {
      vehicleId: RECORD_ID,
      date: PAST_DATE,
      expectedOrder: [RECORD_ID],
      order: [{ itemId: RECORD_ID, shiftOrder: 1 }],
      reportVersions: { [RECORD_ID]: 0 },
      reason: 'смены записали не в том порядке',
    },
  },
  'GET /api/v1/vehicle-readings/stats': { query: `from=${PAST_DATE}&to=${PAST_DATE}` },
  'GET /api/v1/vehicle-readings/stats/export': { query: `from=${PAST_DATE}&to=${PAST_DATE}` },
  'GET /api/v1/vehicle-readings/vehicles/:id/card': {
    query: `from=${PAST_DATE}&to=${PAST_DATE}`,
  },

  // ── Сводная аналитика (план `docs/analytics-summary-export-plan.md`) ──
  // Период и шаг обязательны схемой у обеих ручек, а схема стоит до стража: без них негативный
  // случай получал бы 400 и мерил бы валидацию вместо права. Шаг взят крупный намеренно — сутки
  // периода тут ни на что не влияют, а `week` упёрся бы в потолок отрезков, поменяй кто-нибудь
  // границы фикстуры.
  //
  // Площадки листа инфографики (`chartObjectId`) в запросе нет: поле необязательное, а лишнее
  // значение в фикстуре пришлось бы держать живым.
  'GET /api/v1/analytics/summary': {
    query: `from=${PAST_DATE}&to=${PAST_DATE}&step=month`,
    selfRefusal: WHOLE_ORGANIZATION_REFUSAL,
  },
  'GET /api/v1/analytics/export': {
    query: `from=${PAST_DATE}&to=${PAST_DATE}&step=month`,
    selfRefusal: WHOLE_ORGANIZATION_REFUSAL,
  },

  // ── Чеки на автозапчасти (план `docs/auto-part-receipts-plan.md`, §7) ──
  // Тела валидные целиком, потому что схема стоит до стража: чек без строки, без скана и без
  // номера отвергается схемой (Р6, Р11), и негативный случай показал бы 400 вместо 403. Дата —
  // прошедшая: будущую схема не пропускает вовсе (Р13).
  //
  // Ни `total`, ни `seq` в телах нет, и это не экономия примера: полей таких не существует ни в
  // одной схеме ввода (`.strict()`), а присланные они дали бы 400 — то есть перебор доказывал бы
  // работу схемы вместо работы права.
  'POST /api/v1/auto-part-receipts': {
    payload: {
      purchasedOn: PAST_DATE,
      documentNumber: 'ЧЕК-118',
      fileIds: [RECORD_ID],
      lines: [{ name: 'Фильтр масляный', quantity: 2, amount: 1250.5 }],
    },
  },
  'PATCH /api/v1/auto-part-receipts/:id': {
    payload: {
      purchasedOn: PAST_DATE,
      documentNumber: 'ЧЕК-118',
      fileIds: [RECORD_ID],
      lines: [{ name: 'Фильтр масляный', quantity: 2, amount: 1250.5 }],
      version: 0,
    },
  },
  // Пометка: причина и версия — без любой из них схема отвергла бы тело до стража (Р12).
  'POST /api/v1/auto-part-receipts/:id/deletion-mark': {
    payload: { reason: 'задвоили с чеком № 214', version: 0 },
  },
  'DELETE /api/v1/auto-part-receipts/:id/deletion-mark': { query: 'version=0' },
  'DELETE /api/v1/auto-part-receipts/:id': { query: 'version=0' },
  // Снапшот сумм: `ids` обязателен — пустого перечня схема не ждёт, а без параметра вовсе отказ
  // пришёл бы от неё, а не от права.
  'GET /api/v1/auto-part-receipts/vehicles/snapshot': {
    query: `to=${PAST_DATE}&ids=${RECORD_ID}`,
  },
  'GET /api/v1/auto-part-receipts/warehouse/export': {
    query: `month=${PAST_DATE.slice(0, 7)}`,
  },
  'POST /api/v1/auto-part-receipts/warehouse/lines/:lineId/applications': {
    params: { lineId: RECORD_ID },
    payload: {
      vehicleId: RECORD_ID,
      appliedOn: PAST_DATE,
      quantity: 1,
      documentNumber: 'АКТ-1',
    },
  },

  // ── Техническое обслуживание ──
  'PATCH /api/v1/vehicle-maintenance/:id': {
    payload: { performedOn: PAST_DATE, odometerKm: 128_400, version: 0 },
  },
  'DELETE /api/v1/vehicle-maintenance/:id': { query: 'version=0' },
  'GET /api/v1/vehicle-maintenance/snapshot': { query: `on=${PAST_DATE}&ids=${RECORD_ID}` },
  'POST /api/v1/vehicle-maintenance/vehicles/:id': {
    payload: { performedOn: PAST_DATE, odometerKm: 128_400, documentNumber: 'АКТ-17' },
  },
  // Аннулирование: версия и причина. Строк расхода в теле нет — их нет у акта вовсе с заморозки
  // склада (план `docs/auto-part-receipts-plan.md`, Р2), и все ручки акта закрыты одним правом.
  'POST /api/v1/vehicle-maintenance/:id/void': {
    payload: { version: 0, reason: 'акт заведён по ошибке' },
  },

  // ── Карантин файла (план `docs/office-equipment-on-site-and-invoice-estimate-plan.md`, Р6) ──
  // Причина обязательна схемой у обеих ручек, а схема стоит до стража: с пустым телом перебор
  // получал бы 400 и мерил бы валидацию вместо права. Причина здесь же и по существу — запись
  // журнала о карантине есть единственный носитель ответа «почему документ заперли».
  'POST /api/v1/files/:id/quarantine': {
    payload: { reason: 'в карточку попали чужие персональные данные' },
  },
  'POST /api/v1/files/:id/quarantine/release': {
    payload: { reason: 'обращение оказалось неосновательным' },
  },
};

// Versioned creation has the same schema and guard as the original route. Reconciliation validates
// only its envelope before authentication; the original body is parsed by the handler (a body that
// fails the schema is reconciled by key). The actor is identified from the receipt without asking
// for today's create permission. Reuse the bodies so the access sweep reaches those guards.
for (const kind of ['service', 'mech', 'waste', 'vehicle'] as const) {
  const base = `POST /api/v1/${kind}-requests` as ManifestRouteKey;
  const original = FIXTURES[base];
  if (!original?.payload) throw new Error(`${base}: missing create fixture`);
  FIXTURES[`POST /api/v1/${kind}-requests/_create-with-receipt`] = original;
  FIXTURES[`POST /api/v1/${kind}-requests/_create-attempts/reconcile`] = {
    payload: { originalBody: original.payload },
  };
}
FIXTURES['POST /api/v1/mech-requests/:id/_duplicate-with-receipt'] = { payload: {} };
FIXTURES['POST /api/v1/mech-requests/:id/_duplicate-attempts/reconcile'] = {
  payload: { originalBody: {} },
};

/** Субъект текущего запроса: подменённый `loadPrincipal` собирает из него принципала. */
interface Subject {
  role: Role;
  grants: readonly Permission[];
}

let currentSubject: Subject = { role: 'driver', grants: [] };
let app: FastifyInstance;
/** The cookie session of the stubbed row; a request sends it only when it runs under a subject. */
let session: CookieSession;

/**
 * Роль субъекта перебора: она обязана не давать ни одного права из условия маршрута, иначе
 * негативный случай «минус право» проходил бы за счёт роли и ничего не доказывал.
 *
 * Роли без прав в модели нет (самая узкая — `driver` с двумя правами кабинета), поэтому роль
 * выбирается под маршрут: `driver` не пересекается ни с чем, кроме собственного кабинета, а на
 * кабинете её подменяет `observer` — шесть прав чтения, среди которых кабинета нет. Обе роли
 * заодно стоят вне осей области (`driver` — на своей, четвёртой), и предикаты области их не
 * ограничивают: отказ, который увидит перебор, придёт от стража, а не от чужого объекта.
 */
const BASELINE_ROLES: readonly Role[] = ['driver', 'observer'];

function roleFor(condition: AccessCondition): Role {
  const needed = new Set<Permission>(allPermissionsOf(condition));
  const role = BASELINE_ROLES.find((r) => !ROLE_PERMISSIONS[r].some((p) => needed.has(p)));
  if (!role) throw new Error('нет роли, свободной от прав условия');
  return role;
}

/**
 * Каждый запрос идёт с собственного адреса: перебор бьёт по маршрутам шестью сотнями запросов, и с
 * одного адреса он упёрся бы в защиту от подбора (429) — она считает запросы по IP.
 */
let requestNo = 0;
function nextAddress(): string {
  requestNo += 1;
  return `10.${(requestNo >> 16) & 0xff}.${(requestNo >> 8) & 0xff}.${requestNo & 0xff}`;
}

function urlOf(key: string, fixture: RouteFixture | undefined): string {
  const path = key.slice(key.indexOf(' ') + 1);
  const filled = path
    .split('/')
    .map((seg) => {
      if (!seg.startsWith(':')) return seg;
      const name = seg.slice(1);
      const value = fixture?.params?.[name] ?? PARAM_VALUES[name];
      if (!value) throw new Error(`нет значения для параметра ${seg} (${key})`);
      return value;
    })
    .join('/');
  return fixture?.query ? `${filled}?${fixture.query}` : filled;
}

interface Request {
  method: string;
  url: string;
  payload?: unknown;
}

function requestOf(key: ManifestRouteKey, override?: unknown): Request {
  const fixture = FIXTURES[key];
  const method = key.slice(0, key.indexOf(' '));
  const hasBody = method === 'POST' || method === 'PATCH' || method === 'PUT';
  const payload =
    override !== undefined ? override : hasBody ? (fixture?.payload ?? {}) : fixture?.payload;
  return { method, url: urlOf(key, fixture), payload };
}

/** Запрос под субъектом: роль и набор прав — из сценария. */
async function inject(request: Request, subject?: Subject) {
  if (subject) currentSubject = subject;
  return app.inject({
    method: request.method as 'GET',
    url: request.url,
    remoteAddress: nextAddress(),
    ...(subject ? session.auth() : {}),
    ...(request.payload === undefined ? {} : { payload: request.payload as object }),
  });
}

/** Короткая выжимка ответа для сообщения об ошибке: код плюс тело, если оно не пустое. */
function describeResponse(res: { statusCode: number; body: string }): string {
  return `${res.statusCode} ${res.body.slice(0, 220)}`;
}

/** Текст отказа из тела ответа: им отличается отказ обработчика от отказа стража. */
function messageOf(res: { body: string }): string {
  try {
    return String((JSON.parse(res.body) as { message?: unknown }).message ?? '');
  } catch {
    return '';
  }
}

/**
 * Отказ выдал сам обработчик, а не страж. Значит запрос дошёл до тела обработчика — то есть страж
 * его пропустил, и для положительного случая это такое же доказательство, как ответ 200 или 500.
 */
function isSelfRefusal(key: ManifestRouteKey, res: { body: string }): boolean {
  const own = FIXTURES[key]?.selfRefusal;
  return !!own && messageOf(res).includes(own);
}

// ── Сценарии перебора ──

interface Scenario {
  /** Что проверяется: «минимальный набор», «минус право», «пустой набор». */
  title: string;
  grants: readonly Permission[];
  expect: 'pass' | 'forbidden';
  /** Тело запроса сценария (у условных прав оно своё). */
  payload?: unknown;
  /**
   * Чей отказ ожидается: пусто — стража, текст — условной проверки в обработчике. Снятое условное
   * право иначе доказывалось бы любым 403, включая чужой.
   */
  refusal?: string;
}

/**
 * Сценарии одного варианта запроса: разрешающий набор, минус каждое обязательное право, пустой
 * набор. Наборы, совпавшие по составу, не повторяются: у маршрута с одним правом «минус это право»
 * и «пустой набор» — один и тот же субъект, и второй запрос доказывал бы то же самое.
 */
function scenariosOf(
  variant: Variant,
  handlerNeeds: readonly Permission[],
  conditionalRefusal: string | undefined,
): Scenario[] {
  const suffix = variant.label ? ` (${variant.label})` : '';
  const withNeeds = (grants: readonly Permission[]): Permission[] => [...grants, ...handlerNeeds];
  const conditional = new Set<Permission>(variant.conditional);
  const out: Scenario[] = [
    {
      title: `минимальный разрешающий набор${suffix}`,
      grants: withNeeds(variant.required),
      expect: 'pass',
      payload: variant.payload,
    },
  ];
  const seen = new Set<string>();
  for (const dropped of variant.required) {
    const grants = variant.required.filter((p) => p !== dropped);
    seen.add([...grants].sort().join('|'));
    out.push({
      title: `без права ${dropped}${suffix}`,
      grants: withNeeds(grants),
      expect: 'forbidden',
      payload: variant.payload,
      // Условное право спрашивает обработчик, а не страж: отказ у него свой, и он же доказывает,
      // что сработала именно условная проверка.
      refusal: conditional.has(dropped) ? conditionalRefusal : undefined,
    });
  }
  if (!seen.has('')) {
    out.push({
      title: `пустой набор прав${suffix}`,
      grants: withNeeds([]),
      expect: 'forbidden',
      payload: variant.payload,
    });
  }
  return out;
}

interface Variant {
  label: string;
  payload?: unknown;
  /** Обязательные права этого варианта запроса. */
  required: readonly Permission[];
  /** Те из них, что требуются условным полем, а не маршрутом как таким. */
  conditional: readonly Permission[];
}

/**
 * Варианты запроса: один у обычного условия, по одному на **каждое значение условного поля**, которое
 * пропускает схема этого маршрута, — у условного (план §14). Без второго варианта условное право не
 * проверялось бы вовсе: запрос без поля законен и с одним базовым правом.
 */
function variantsOf(key: ManifestRouteKey, condition: AccessCondition): Variant[] {
  if (condition.kind === 'permissions') {
    return [
      { label: '', payload: requestOf(key).payload, required: condition.allOf, conditional: [] },
    ];
  }
  // Дизъюнкция: по варианту на каждое право, и в каждом оно **единственное**. Тогда «минимальный
  // разрешающий набор» доказывает, что этого права довольно, а «без него» — что пускает именно
  // оно, а не сосед по выбору.
  if (condition.kind === 'anyOf') {
    const payload = requestOf(key).payload;
    return condition.anyOf.map((permission) => {
      const patch = FIXTURES[key]?.anyOfPayloadPatch?.[permission];
      return {
        label: `только ${permission}`,
        payload: patch ? { ...(payload as Record<string, unknown>), ...patch } : payload,
        required: [permission],
        conditional: [],
      };
    });
  }
  // Условие ПО ЭФФЕКТУ (`effectConditionalPermissions`): перебор проверяет только базовую
  // половину, и большего он проверить не может по построению — эффект телом запроса не
  // выражается. Условную половину доказывает db-тест, названный в `provenBy` самого условия.
  //
  // Маршрут этого вида сегодня один — общая правка заявки на обслуживание: право срочности
  // спрашивается там по разнице пары со строкой заявки, а строки у перебора нет вовсе (БД
  // подменена). Ветка тем и важна, что пропускает такой маршрут в перебор БАЗОВОЙ половиной, а не
  // мимо него: пропущенный маршрут — худший исход, и ловит его случай «каждый маршрут манифеста
  // попал ровно в одну группу». Прежде под видом стояли три ручки акта обслуживания — они уехали
  // к простому `permissions` с заморозкой склада (план `docs/auto-part-receipts-plan.md`, Р2, Р3).
  if (condition.kind === 'effectConditionalPermissions') {
    return [
      {
        label: 'без эффекта',
        payload: requestOf(key).payload,
        required: condition.baseAllOf,
        conditional: [],
      },
    ];
  }
  if (condition.kind !== 'conditionalPermissions') return [];
  const fixture = FIXTURES[key];
  const base = requestOf(key).payload as Record<string, unknown>;
  const out: Variant[] = [
    {
      label: 'без условного поля',
      payload: base,
      required: condition.baseAllOf,
      conditional: [],
    },
  ];
  for (const rule of condition.conditionalAllOf) {
    for (const value of fixture?.conditionalValues?.[rule.when] ?? []) {
      out.push({
        label: `${rule.when} = ${value.label}`,
        payload: { ...base, [rule.when]: value.value },
        required: [...condition.baseAllOf, ...rule.allOf],
        conditional: rule.allOf,
      });
    }
  }
  return out;
}

interface RouteSweep {
  key: ManifestRouteKey;
  condition: AccessCondition;
  scenarios: Scenario[];
}

const MANIFEST = Object.entries(ACCESS_MANIFEST) as [ManifestRouteKey, AccessCondition][];

const SWEEPS: RouteSweep[] = MANIFEST.filter(
  ([, c]) =>
    c.kind === 'permissions' ||
    c.kind === 'anyOf' ||
    c.kind === 'conditionalPermissions' ||
    c.kind === 'effectConditionalPermissions',
).map(([key, condition]) => {
  const handlerNeeds = FIXTURES[key]?.handlerNeeds ?? [];
  return {
    key,
    condition,
    scenarios: variantsOf(key, condition).flatMap((v) =>
      scenariosOf(v, handlerNeeds, FIXTURES[key]?.conditionalRefusal),
    ),
  };
});

const BY_KIND = (kind: AccessCondition['kind']): [ManifestRouteKey, AccessCondition][] =>
  MANIFEST.filter(([, c]) => c.kind === kind);

beforeAll(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: 'https://portal.test',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/technic_test',
    JWT_PUBLIC_KEY_PEM: '-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----',
    COOKIE_SECRET: 'test-cookie-secret-value',
    CSRF_SECRET: 'test-csrf-secret-value',
    S3_ENDPOINT: 'https://s3.test.local',
    S3_BUCKET: 'test-bucket',
    S3_ACCESS_KEY_ID: 'test-key',
    S3_SECRET_ACCESS_KEY: 'test-secret',
    // Внутренние ручки закрыты общим секретом: без него они отвечают «внутренний доступ не
    // настроен» всем подряд, и перебор проверял бы отсутствие настройки, а не проверку токена.
    INTERNAL_API_TOKEN: 'test-internal-token',
    LOG_LEVEL: 'fatal',
  });
  const { buildApp } = await import('../src/app');
  app = await buildApp();
  await app.ready();
  session = await stubCookieSession();
  // Своя граница времени: на холодном кеше vite трансформация приложения занимает больше десяти
  // секунд, и умолчание vitest роняло бы прогон на сборке, а не на проверке.
}, 60_000);

afterAll(async () => {
  await app?.close();
});

describe('перебор построен из манифеста', () => {
  it('фикстуры описывают только живые маршруты', () => {
    const live = new Set<string>(Object.keys(ACCESS_MANIFEST));
    expect(Object.keys(FIXTURES).filter((key) => !live.has(key))).toEqual([]);
  });

  it('роль перебора не даёт ни одного проверяемого права', () => {
    const bad = SWEEPS.filter(({ condition }) => {
      const role = roleFor(condition);
      const needed = new Set<Permission>(allPermissionsOf(condition));
      return ROLE_PERMISSIONS[role].some((p) => needed.has(p));
    }).map(({ key }) => key);
    expect(bad).toEqual([]);
  });

  it('добавка «нужно обработчику» не пересекается с условием маршрута', () => {
    const bad: string[] = [];
    for (const { key, condition } of SWEEPS) {
      const needed = new Set<Permission>(allPermissionsOf(condition));
      for (const extra of FIXTURES[key]?.handlerNeeds ?? []) {
        if (needed.has(extra)) bad.push(`${key}: ${extra} есть в условии`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('у каждого условного поля есть хотя бы одно значение', () => {
    const bad: string[] = [];
    for (const [key, condition] of BY_KIND('conditionalPermissions')) {
      if (condition.kind !== 'conditionalPermissions') continue;
      for (const rule of condition.conditionalAllOf) {
        const values = FIXTURES[key]?.conditionalValues?.[rule.when] ?? [];
        if (values.length === 0) bad.push(`${key}: ${rule.when}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('на каждый маршрут с правами приходится набор плюс негативные случаи', () => {
    // Число случаев маршрута считается двумя способами: перечислением (`scenarios`) и формулой.
    // Разойтись они могут только если сценарии где-то потерялись — например, у условного маршрута
    // без значений условного поля: перебор тогда молча съёжился бы до одного варианта.
    const wrong = SWEEPS.filter(({ key, condition, scenarios }) => {
      const expected = variantsOf(key, condition).reduce(
        // На вариант: разрешающий набор, минус каждое право по очереди и пустой набор — последний
        // не считается отдельно там, где «минус единственное право» и есть пустой набор.
        (sum, v) => sum + 1 + v.required.length + (v.required.length > 1 ? 1 : 0),
        0,
      );
      return expected !== scenarios.length;
    }).map(({ key, scenarios }) => `${key}: ${scenarios.length}`);
    expect(wrong).toEqual([]);
  });

  it('каждый маршрут манифеста попал ровно в одну группу перебора', () => {
    // Иначе новый тип условия (или маршрут, выпавший из `SWEEPS` из-за ошибки в фикстуре) не
    // проверялся бы вовсе, а прогон оставался бы зелёным.
    const covered = [
      ...SWEEPS.map(({ key }) => key),
      ...BY_KIND('public').map(([key]) => key),
      ...BY_KIND('authenticated').map(([key]) => key),
      ...BY_KIND('internalToken').map(([key]) => key),
      ...BY_KIND('handlerAuthorized').map(([key]) => key),
    ];
    expect(new Set(covered).size).toBe(covered.length);
    expect([...covered].sort()).toEqual(Object.keys(ACCESS_MANIFEST).sort());
  });
});

/** Сколько HTTP-случаев строит перебор: число видно в отчёте прогона — это его цена. */
const CASE_COUNT = SWEEPS.reduce((sum, sweep) => sum + sweep.scenarios.length, 0);

describe(`маршруты с условием прав — ${SWEEPS.length} маршрутов, ${CASE_COUNT} случаев`, () => {
  for (const { key, scenarios } of SWEEPS) {
    const condition = ACCESS_MANIFEST[key] as AccessCondition;
    it(`${key} — ${scenarios.length} случаев`, async () => {
      const role = roleFor(condition);
      const problems: string[] = [];
      for (const scenario of scenarios) {
        const request = requestOf(key, scenario.payload);
        const res = await inject(request, { role, grants: scenario.grants });
        const own = isSelfRefusal(key, res);
        if (scenario.expect === 'forbidden') {
          if (res.statusCode !== 403) {
            problems.push(`${scenario.title}: ожидался 403, получен ${describeResponse(res)}`);
          } else if (own) {
            // 403 от чужого правила означает, что страж право не спросил: запрос пустили внутрь, и
            // отказал уже обработчик — по своей причине, которая к проверяемому праву не относится.
            problems.push(`${scenario.title}: 403 не от стража — ${describeResponse(res)}`);
          } else if (scenario.refusal && !messageOf(res).includes(scenario.refusal)) {
            problems.push(
              `${scenario.title}: ожидался отказ условной проверки — ${describeResponse(res)}`,
            );
          }
        } else if ((res.statusCode === 403 || res.statusCode === 401) && !own) {
          problems.push(`${scenario.title}: отказ стража — ${describeResponse(res)}`);
        }
      }
      expect(problems).toEqual([]);
    });
  }
});

describe('маршруты без права', () => {
  for (const [key] of BY_KIND('public')) {
    it(`${key} — отвечает без сессии`, async () => {
      const res = await inject(requestOf(key));
      // Отказ маршрута по его собственной причине (нет refresh-cookie) — не отказ стража: страж
      // ответил бы «Требуется авторизация», а входа здесь как раз не требуется.
      if (isSelfRefusal(key, res)) return;
      expect(describeResponse(res), key).not.toMatch(/^(401|403)/);
    });
  }

  for (const [key] of BY_KIND('authenticated')) {
    it(`${key} — без сессии 401, с любой ролью проходит`, async () => {
      const anon = await inject(requestOf(key));
      expect(anon.statusCode, `${key} без сессии`).toBe(401);
      for (const role of BASELINE_ROLES) {
        const res = await inject(requestOf(key), { role, grants: [] });
        expect(describeResponse(res), `${key} под ${role}`).not.toMatch(/^(401|403)/);
      }
    });
  }

  for (const [key] of BY_KIND('internalToken')) {
    it(`${key} — без секрета отказ, с секретом проходит`, async () => {
      const request = requestOf(key);
      const anon = await inject(request);
      expect(anon.statusCode, `${key} без секрета`).toBe(401);
      const res = await app.inject({
        method: request.method as 'GET',
        url: request.url,
        remoteAddress: nextAddress(),
        headers: { 'x-internal-token': 'test-internal-token' },
        ...(request.payload === undefined ? {} : { payload: request.payload as object }),
      });
      expect(describeResponse(res), `${key} с секретом`).not.toMatch(/^(401|403)/);
    });
  }
});

describe('маршруты, где решает обработчик', () => {
  /**
   * Перебор прав для них не строится — доступ к файлу выводится из связанной заявки, и перебирать
   * тут нечего. Зато ссылка на тест, который правило доказывает, обязана быть живой: `provenBy`,
   * указывающий на удалённый файл, — это дыра, выглядящая как проверка.
   */
  for (const [key, condition] of BY_KIND('handlerAuthorized')) {
    it(`${key} — доказывается своим тестом`, () => {
      if (condition.kind !== 'handlerAuthorized') return;
      expect(
        existsSync(resolve(import.meta.dirname, '..', condition.provenBy)),
        condition.provenBy,
      ).toBe(true);
    });
  }
});

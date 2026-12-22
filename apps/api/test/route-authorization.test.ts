import { beforeAll, describe, expect, it } from 'vitest';
import type { RouteOptions } from 'fastify';

/**
 * Страж авторизации: каждый маршрут API обязан объявить, чем он проверяет доступ.
 *
 * Полностью забытая проверка не ломает ни один тест и никак не проявляется в поведении — она
 * просто открывает маршрут всем ролям сразу. Маршруты здесь перечисляет само приложение,
 * поэтому маршрут без `requirePermission` (или без явного `authorizeInHandler` с причиной)
 * роняет тест, а не уезжает в прод (ADR 0021).
 *
 * Чего этот тест НЕ проверяет: что к маршруту привязано правильное право и что проверка внутри
 * обработчика действительно что-то запрещает. Это дело `access-matrix.test.ts` (запросы под
 * каждой ролью) и `file-access.test.ts` (правило доступа к файлу) — страж без них показывает
 * лишь то, что строчка проверки на месте.
 */

/**
 * Маршруты, которые обязаны работать без входа: проверки живости для nginx и сам вход.
 *
 * Сравниваются по пути, а не по паре «метод + путь», и это про смысл списка, а не про удобство:
 * разрешение здесь означает «маршрут открыт целиком». Записи в трёх списках ниже — `PUBLIC_ROUTES`,
 * `SELF_SERVICE_ROUTES`, `INTERNAL_ROUTES` — читаются так же; методами сужен только
 * `COMMON_ROUTES`, где на одном пути живут ручки с разным условием.
 */
const PUBLIC_ROUTES = new Set([
  '/health/live',
  '/health/ready',
  '/metrics',
  '/api/v1/auth/register',
  '/api/v1/auth/captcha',
  '/api/v1/auth/login',
  '/api/v1/auth/refresh',
  '/api/v1/auth/logout',
  // su10 sign-in (ADR 0266, stage 3): the settings the login screen reads, and the browser entry and
  // return of the sign-in itself. The caller has no session yet; the callback's proof is the state
  // cookie and the verified tokens.
  '/api/v1/auth/sso',
  '/api/auth/oidc/login',
  '/api/auth/oidc/callback',
  // Exchange of a refresh cookie for a portal session (ADR 0261): the caller has no session yet.
  '/api/v1/auth/session',
  // Ссылки из писем (ADR 0072): по ним ходит тот, кто ещё не вошёл, — и войти как раз не может.
  // Владение ящиком доказывает одноразовый токен, а запросы письма закрыты капчей и лимитами.
  '/api/v1/auth/verify-email',
  '/api/v1/auth/verify-email/resend',
  '/api/v1/auth/password-reset/request',
  '/api/v1/auth/password-reset/confirm',
]);

/**
 * Внутренние маршруты (ADR 0075): ими планировщик из worker просит API собрать рассылку. Прав у них
 * нет и быть не может — у планировщика нет человека, от чьего имени он действует; доступ закрыт
 * общим секретом `INTERNAL_API_TOKEN`, который обработчик проверяет первым делом, а наружу префикс
 * `/internal/` не проксируется (`deploy/nginx/spa.conf`).
 *
 * Перечислены поимённо намеренно: список из двух строк заметен в ревью, а «пропустить всё под
 * /internal/» однажды прикрыло бы забытую ручку без всякой проверки.
 */
const INTERNAL_ROUTES = new Set([
  '/internal/mail/schedules/due',
  '/internal/mail/runs',
  // Автозакрытие «Решена» → «Закрыта» (Н7): пачку закрывает портал, человека за ручкой нет.
  '/internal/service-requests/auto-close',
  // Уборка пакетных операций (план массовых действий, §6.3): та же дверь по общему секрету.
  '/internal/service-requests/bulk-sweep',
  // Приём писем от оргтехники (план `docs/office-equipment-mail-telemetry-plan.md`, §9.1): курсор
  // ящика, сдача письма и перечитывание — три ручки одного внутреннего контура, прав у них нет.
  '/internal/device-mail/cursor',
  '/internal/device-mail/messages',
  '/internal/device-mail/messages/:id/reparse',
  // Replies by mail to the letters about a request (ADR 0258): the cursor and the hand-over, no
  // rights, the shared secret.
  '/internal/service-reply-mail/cursor',
  '/internal/service-reply-mail/messages',
]);

/** Маршруты «про себя»: доступны любому вошедшему независимо от роли. */
const SELF_SERVICE_ROUTES = new Set([
  '/api/v1/auth/me',
  '/api/v1/auth/logout-all',
  '/api/v1/auth/change-password',
  // Reconciliation binds the original actor in its receipt even if create permission was revoked.
  '/api/v1/vehicle-requests/_create-attempts/reconcile',
  '/api/v1/waste-requests/_create-attempts/reconcile',
  '/api/v1/mech-requests/_create-attempts/reconcile',
  '/api/v1/mech-requests/:id/_duplicate-attempts/reconcile',
  '/api/v1/service-requests/_create-attempts/reconcile',
]);

/**
 * Маршруты «про сам портал»: тоже без права, но по другой причине. Журнал обновлений (ADR 0077) и
 * список руководств (`docs/manuals-plan.md` §3.2) персональных данных не содержат, а право,
 * закрывающее «что нового в портале» и «как порталом пользоваться», пришлось бы выдать всем — то
 * есть оно не различало бы никого.
 *
 * Строкой в списке, а не молчаливым исключением: каждое «права нет» должно быть видно в ревью
 * рядом с остальными.
 *
 * **Единственный из четырёх списков, который сравнивается по паре «метод + путь».** У руководств по
 * корневому пути живут и чтение, и заведение: строка `/api/v1/manuals` разрешила бы заодно `POST`,
 * и забытый на нём `manuals.manage` перестал бы ловиться — ровно та тихая дыра, ради которой страж
 * и написан. `PATCH` с `DELETE` стоят на `/manuals/:id` и под исключение корневого пути не попали
 * бы, но полагаться на это нельзя: любая следующая ручка по корню — массовая правка порядка,
 * импорт списком — вернула бы дыру молча.
 */
const COMMON_ROUTES = new Set(['GET /api/v1/releases', 'GET /api/v1/manuals']);

interface RouteInfo {
  key: string;
  /** Метод в том виде, в каком его показало приложение: `HEAD` приводится к `GET` ниже. */
  method: string;
  url: string;
  /**
   * Пометки стражей как есть: право из матрицы, `anyOf:<право>|<право>` либо `handler:<причина>`
   * (см. auth/plugin.ts).
   */
  authz: string[];
  requiresLogin: boolean;
  /**
   * Marks of the route's own `preValidation` hooks, in order (`UNMARKED` for a hook without one).
   * Read after the app is built, not in `onRoute`:
   * a module installs its guard by an `onRoute` hook of its own instance, which runs after this
   * file's root hook on the same options object.
   */
  validators: string[];
  /** The route's config opens it to the mechanization lessor (lessor receipt plan, P11). */
  mechLessorDoor: boolean;
}

/**
 * The mark of the mechanization lessor door guard (`routes/mech-lessor-door.ts`). A literal, like
 * `handler:` and `anyOf:`: checking the mark with the module that writes it would check the code by
 * its own claim.
 */
const MECH_LESSOR_DOOR_GUARD = 'scope:mech-lessor-door';

/**
 * Пометка стража «одно из перечисленных прав» (`auth/plugin.ts`): префикс плюс перечень через `|`.
 * Литералом, как и `handler:` ниже: сверять пометку тем же модулем, который её пишет, значило бы
 * проверять код его собственным утверждением.
 */
const ANY_OF = 'anyOf:';

/**
 * Права, которые страж на самом деле спрашивает: дизъюнкция разворачивается в свои члены.
 *
 * Разворачивать обязательно. Проверки ниже читают пометки как имена прав («модуль закрыт своими
 * правами», «удаление насовсем — под `records.purge`»), и нетронутая пометка `anyOf:…` для них —
 * просто незнакомая строка: маршрут молча выпал бы из-под правила, ради которого оно написано.
 */
function permissionsOf(route: RouteInfo): string[] {
  return route.authz
    .filter((a) => !a.startsWith('handler:'))
    .flatMap((a) => (a.startsWith(ANY_OF) ? a.slice(ANY_OF.length).split('|') : [a]));
}

/**
 * Ключ строки `COMMON_ROUTES`. `HEAD` приводится к `GET`: Fastify заводит его к каждому `GET` сам,
 * и перечислять оба написания значило бы удваивать список ради того, чего никто не регистрировал
 * руками.
 */
function commonKey(r: RouteInfo): string {
  return `${r.method === 'HEAD' ? 'GET' : r.method} ${r.url}`;
}

const routes: RouteInfo[] = [];

/**
 * Корень префикса Fastify заводит в двух написаниях — `/api/v1/releases` и с завершающим слешем
 * (`prefixTrailingSlash`). Списки выше перечисляют путь один раз, поэтому слеш снимаем здесь: иначе
 * маршрут, разрешённый поимённо, вернулся бы в отчёт своим вторым написанием.
 */
function pathOf(url: string): string {
  return url.length > 1 && url.endsWith('/') ? url.slice(0, -1) : url;
}

function handlersOf(route: RouteOptions): Record<string, unknown>[] {
  const pre = route.preHandler;
  if (!pre) return [];
  return (Array.isArray(pre) ? pre : [pre]) as unknown as Record<string, unknown>[];
}

/**
 * The route's own `preValidation` hooks in their order, each by its mark; a hook without one is
 * `UNMARKED`, not dropped — the guard must be FIRST, and dropping the unmarked would hide a hook
 * that runs before it.
 */
const UNMARKED = '<unmarked>';
function validatorMarksOf(route: RouteOptions): string[] {
  const hooks = route.preValidation;
  if (!hooks) return [];
  return ((Array.isArray(hooks) ? hooks : [hooks]) as unknown as Record<string, unknown>[]).map(
    (h) => (h.authz ? String(h.authz) : UNMARKED),
  );
}

beforeAll(async () => {
  // Конфиг читается из окружения при импорте модуля, поэтому значения ставим до него.
  // Сборка приложения не ходит ни в БД, ни в S3 — маршруты регистрируются оффлайн.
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
  });
  const { buildApp } = await import('../src/app');
  const options = new Map<RouteInfo, RouteOptions>();
  const app = await buildApp({
    onRoute: (route) => {
      const handlers = handlersOf(route);
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) {
        const info: RouteInfo = {
          key: `${method} ${route.url}`,
          method,
          url: pathOf(route.url),
          authz: handlers.flatMap((h) => (h.authz ? [String(h.authz)] : [])),
          // Вход проверяет `authenticate` — единственный страж без пометки authz.
          requiresLogin: handlers.some((h) => !h.authz),
          validators: [],
          mechLessorDoor: route.config?.mechLessorDoor === true,
        };
        routes.push(info);
        options.set(info, route);
      }
    },
  });
  await app.close();
  for (const [info, route] of options) info.validators = validatorMarksOf(route);
  /*
   * Тридцать секунд вместо умолчания в десять — не «тест бывает медленным», а мерка выросшего
   * приложения: сборка со всеми маршрутами занимает около восьми секунд транспиляции, и вместе с
   * накладными расходами прогона умолчание пробивается стабильно, а под параллельной нагрузкой —
   * с запасом. Падал при этом не тест, а хук, и падение читалось как поломка манифеста, хотя ни
   * одного факта о маршрутах проверить не успевали.
   */
}, 30_000);

describe('авторизация маршрутов', () => {
  it('receipt creation has a separate route while reconciliation only needs the signed-in actor', () => {
    for (const [kind, permission] of [
      ['vehicle', 'vehicleRequests.create'],
      ['waste', 'wasteRequests.create'],
      ['mech', 'mechRequests.create'],
      ['service', 'serviceRequests.create'],
    ]) {
      const prefix =
        kind === 'vehicle'
          ? 'vehicle-requests'
          : kind === 'waste'
            ? 'waste-requests'
            : kind === 'mech'
              ? 'mech-requests'
              : 'service-requests';
      const create = routes.find((r) => r.key === `POST /api/v1/${prefix}/_create-with-receipt`);
      const reconcile = routes.find(
        (r) => r.key === `POST /api/v1/${prefix}/_create-attempts/reconcile`,
      );
      expect(create?.requiresLogin).toBe(true);
      expect(permissionsOf(create!)).toContain(permission);
      expect(reconcile?.requiresLogin).toBe(true);
      expect(permissionsOf(reconcile!)).toEqual([]);
    }
  });

  it('маршруты собраны из приложения, а не перечислены в тесте', () => {
    expect(routes.length).toBeGreaterThan(40);
  });

  it('каждый маршрут либо публичный, либо проверяет право', () => {
    const unguarded = routes
      .filter(
        (r) =>
          !PUBLIC_ROUTES.has(r.url) &&
          !SELF_SERVICE_ROUTES.has(r.url) &&
          !COMMON_ROUTES.has(commonKey(r)) &&
          !INTERNAL_ROUTES.has(r.url),
      )
      .filter((r) => r.authz.length === 0)
      .map((r) => r.key);
    expect(unguarded).toEqual([]);
  });

  it('непубличные маршруты требуют входа', () => {
    const anonymous = routes
      .filter((r) => !PUBLIC_ROUTES.has(r.url) && !INTERNAL_ROUTES.has(r.url))
      .filter((r) => !r.requiresLogin)
      .map((r) => r.key);
    expect(anonymous).toEqual([]);
  });

  /**
   * Проверка самого сужения списка методами: чтение руководств стоит без права намеренно, а запись
   * по тому же пути обязана остаться под `manuals.manage`. До перехода на пары «метод + путь» одна
   * строка `/api/v1/manuals` покрывала бы оба маршрута сразу.
   */
  it('список без права сужен методом: запись по тому же пути осталась в проверке', () => {
    const manuals = routes.filter((r) => r.url.startsWith('/api/v1/manuals'));
    expect(manuals.length).toBeGreaterThan(0);
    for (const route of manuals) {
      const openByList = COMMON_ROUTES.has(commonKey(route));
      // `GET` (и заведённый к нему Fastify `HEAD`) — в списке и без пометки права; всё остальное —
      // наоборот. Ни один маршрут не может оказаться сразу в списке и под правом.
      expect(openByList, route.key).toBe(route.method === 'GET' || route.method === 'HEAD');
      expect(permissionsOf(route), route.key).toEqual(openByList ? [] : ['manuals.manage']);
    }
  });

  it('доступ «по самой записи, а не по роли» оставлен только файлам', () => {
    const inHandler = routes
      .filter((r) => r.authz.some((a) => a.startsWith('handler:')))
      .map((r) => r.url);
    expect(inHandler.length).toBeGreaterThan(0);
    for (const url of inHandler) expect(url.startsWith('/api/v1/files')).toBe(true);
  });

  it('модуль «Вывоз мусора» закрыт правами, а не запретами для отдельных ролей', () => {
    const waste = routes.filter((r) => r.url.startsWith('/api/v1/waste-requests'));
    expect(waste.length).toBeGreaterThan(0);
    for (const route of waste) {
      expect(
        permissionsOf(route).every(
          (a) =>
            a.startsWith('wasteRequests.') ||
            a.startsWith('archive.') ||
            // Удаление насовсем — общее действие над архивом, а не право модуля (ADR 0070):
            // заявки сносит тот же `records.purge`, что и записи справочников.
            a === 'records.purge',
        ),
      ).toBe(true);
    }
  });

  /**
   * Удаление насовсем (ADR 0060) — единственное действие над справочником, которое не отменить.
   * Ведут справочники менеджер и диспетчер (`directories.write`), а сносить записи может только
   * администратор, и разница между двумя правами здесь — вся защита. Маршруты собраны из
   * приложения, поэтому очередной справочник, закрытый не тем правом, роняет тест.
   */
  it('окончательное удаление закрыто правом `records.purge`', () => {
    const purge = routes.filter((r) => r.url.endsWith('/purge'));
    expect(purge.length).toBeGreaterThan(0);
    for (const route of purge) expect(permissionsOf(route)).toContain('records.purge');
  });

  /**
   * Страж «одно из перечисленных прав» открывает ручку двум сторонам сразу, и оставлен он ровно
   * там, где сторон действительно две: у ходов исполнителя заявки на обслуживание (план
   * переработки цикла §7.3) и у карточки сообщения об отсутствующей технике (план кандидатов, Р9).
   * Инвариант тот же, что у доступа «по самой записи» выше: дизъюнкция, приписанная соседнему
   * маршруту, — это удвоенный круг допущенных, и заметить её иначе можно только в бою.
   *
   * ВТОРОЙ АДРЕС ПОЯВИЛСЯ ВМЕСТЕ С КАНДИДАТАМИ, и перечислен он поимённо, а не открыт префиксом
   * «всё, где две стороны»: карточку кандидата читают участники видимой заявки
   * (`serviceRequests.read`) и проверяющий (`officeEquipment.review`), которому связанная заявка
   * может быть не видна вовсе, — а вот очередь и правка того же предмета закрыты ОДНИМ правом, и
   * дизъюнкция на них означала бы, что очередь проверки открыли каждому заявителю.
   *
   * Какая пара прав стоит на каждой ручке, здесь не проверяется: это ожидание живёт в манифесте
   * (`access-manifest.test.ts`), а тут — только место и форма пометки.
   */
  it('страж «одно из прав» оставлен ходам заявок и карточке кандидата', () => {
    const ALLOWED_DISJUNCTIVE = [
      '/api/v1/service-requests/',
      '/api/v1/office-equipment-candidates/:id',
      // The waste status door, by its full address (snow-removal plan, §3.2): the ticket reviewer
      // places «Завершена» without the ordinary status right. Every other waste route keeps one.
      '/api/v1/waste-requests/:id/status',
    ];
    /*
     * Directory doors the executors keep (owner decision O16, 04.12.2026): the whole company reads
     * them by `directories.read`, the executor by its narrow read or its module's read — two sides
     * again. Exact addresses, not prefixes: the card, edit and purge doors under the same path
     * keep one right, and a prefix would let a disjunction slip onto them unseen.
     */
    const EXACT_DISJUNCTIVE = [
      '/api/v1/objects',
      '/api/v1/departments',
      '/api/v1/counterparties',
      '/api/v1/container-types',
      '/api/v1/waste-tariffs/resolve',
      '/api/v1/vehicle-classifications',
      '/api/v1/vehicles',
    ];
    const disjunctive = routes.filter((r) => r.authz.some((a) => a.startsWith(ANY_OF)));
    expect(disjunctive.length).toBeGreaterThan(0);
    for (const route of disjunctive) {
      expect(
        ALLOWED_DISJUNCTIVE.some((prefix) => route.url.startsWith(prefix)) ||
          EXACT_DISJUNCTIVE.includes(route.url),
        route.key,
      ).toBe(true);
      // Один страж на маршрут: два «одного из прав» подряд — это уже конъюнкция дизъюнкций,
      // которую манифест не выражает, а ревьюер не прочитает.
      expect(route.authz.filter((a) => a.startsWith(ANY_OF)).length, route.key).toBe(1);
      // Пометка обязана называть права: перечень из одного члена — обычное `requirePermission`,
      // записанное так, что сверка с манифестом перестала бы отличать выбор от единственного права.
      expect(permissionsOf(route).length, route.key).toBeGreaterThan(1);
    }
  });

  /**
   * The mechanization module refuses counterparty-scoped principals by default (lessor receipt
   * plan, P11): its guard sits in each route's own `preValidation`, put there by the module's
   * instance. A mechanization route registered on another instance would not get it and would
   * open to the lessor on his permission alone — this check is what catches that.
   */
  it('every mechanization route carries the lessor door guard as its first preValidation', () => {
    const mech = routes.filter((r) => r.url.startsWith('/api/v1/mech-requests'));
    expect(mech.length).toBeGreaterThan(30);
    // FIRST, not merely present: a hook of the route placed before the guard would run for the
    // lessor before he is refused — whatever it reads or writes, it would do it for him.
    const unguarded = mech
      .filter((r) => r.validators[0] !== MECH_LESSOR_DOOR_GUARD)
      .map((r) => `${r.key}: [${r.validators.join(', ')}]`);
    expect(unguarded).toEqual([]);
    const elsewhere = routes
      .filter((r) => !r.url.startsWith('/api/v1/mech-requests'))
      .filter((r) => r.validators.includes(MECH_LESSOR_DOOR_GUARD))
      .map((r) => r.key);
    expect(elsewhere, 'the guard belongs to the mechanization module only').toEqual([]);
  });

  /**
   * The lessor's doors are named one by one: a fourth mark is a widening of what an external
   * party reaches, and it must show up here in review, not in the logs.
   */
  it('the mechanization lessor doors are exactly the three of the plan', () => {
    const doors = routes
      .filter((r) => r.mechLessorDoor && r.method !== 'HEAD')
      .map((r) => `${r.method} ${r.url}`)
      .sort();
    expect(doors).toEqual([
      'GET /api/v1/mech-requests/lessor-rentals',
      'GET /api/v1/mech-requests/lessor-rentals/:id',
      'POST /api/v1/mech-requests/:id/lessor-receipt',
    ]);
  });
});

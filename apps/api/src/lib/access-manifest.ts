import type { Permission } from '@technic/contracts';

/**
 * Манифест доступа маршрутов — **ожидаемое** условие доступа для каждой пары «метод + путь».
 *
 * Зачем отдельный файл, если условие и так объявлено на маршруте. Тест, построенный на пометке
 * `guard.authz`, проверяет код его же собственным утверждением: разработчик, привязавший к
 * маршруту не то право, получит от стража это же неверное право — тест сойдётся и промолчит.
 * Поэтому сторон две: здесь **ожидание**, которое пишут и ревьюят руками, а факт снимается с
 * собранного приложения (`test/access-manifest.test.ts`). Строка «здесь теперь другое право»
 * обязана быть видна в диффе рядом с правкой маршрута — это то место, где ревьюер спрашивает
 * «почему» (см. docs/permissions-restructure-plan.md §14).
 *
 * Почему в `src`, а не рядом с тестом: `apps/api/tsconfig.json` не включает каталог `test/`, и
 * ожидание, положенное туда, перестало бы быть типизированным — ни опечатка в праве, ни лишний
 * ключ не поймались бы компилятором, а вся конструкция держится ровно на этом. Доказательство
 * уже было в репозитории: union ключей профилей в `access-matrix.test.ts` писался руками и молча
 * отстал от контрактов.
 *
 * Чего манифест НЕ описывает: область видимости («над какими строками») и проверки внутри
 * обработчиков, которые уточняют поведение, а не открывают маршрут (`archive.read`,
 * `files.manageAny`, `waybills.issueBlank`, `waybills.correctBeyondLimit`). Условие здесь — это
 * «что нужно, чтобы обработчик вообще начал работать».
 */

/** Методы, которыми регистрируются маршруты API. `HEAD` Fastify заводит к каждому `GET` сам. */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Ключ строки манифеста: «метод + пробел + путь», как его показывает само приложение (с
 * параметрами Fastify — `/:id`). Шаблонный тип ловит перепутанный регистр метода и путь без
 * ведущего слеша; повтор ключа компилятор ловит сам как дубль свойства объекта.
 */
export type RouteKey = `${HttpMethod} /${string}`;

/**
 * Непустой набор прав: «прав не нужно» выражается отдельным типом условия, а не пустым списком.
 * Пустой `allOf` означал бы «пройдёт кто угодно вошедший» — то есть `authenticated`, только
 * незаметно.
 */
export type PermissionSet = readonly [Permission, ...Permission[]];

/**
 * Выбор из прав для условия «хотя бы одно»: не меньше двух членов. Дизъюнкция из одного члена —
 * это `permissions`, записанное так, что в манифесте его не отличить от настоящего выбора, а в
 * ревью не спросить «почему их два».
 */
export type PermissionChoice = readonly [Permission, Permission, ...Permission[]];

/** Право, которое требуется только при определённом поле в теле запроса. */
export interface ConditionalRequirement {
  /**
   * Имя поля тела запроса. Условие срабатывает по **присутствию** поля (`!== undefined`), а не по
   * истинности значения: присланный `null` (снятие исполнителя) — такое же назначение и требует
   * того же права.
   */
  readonly when: string;
  readonly allOf: PermissionSet;
}

/**
 * Восемь типов условия. Пять простых, шестой и седьмой — условные (по полю тела и по эффекту),
 * восьмой — дизъюнктивный.
 *
 * Условный нужен потому, что без него правило «строка на каждый маршрут» несовместимо с
 * маршрутами, у которых права нет законно, а условное право попало бы в манифест постоянным
 * `allOf` — и половина законных запросов оказалась бы в нём запрещённой.
 *
 * Дизъюнктивный (`anyOf`) заведён под ходы исполнителя заявки на обслуживание (план переработки
 * цикла §7.3). Они закрыты правом стороны — `serviceRequests.status` либо `.estimate`, — а
 * поимённому исполнителю дугу открывает назначение вместе с `serviceRequests.execute`; ни первого,
 * ни второго права у набора «Оргтехника: ИТ-служба» нет и быть не должно. Записанное конъюнкцией,
 * такое условие отобрало бы ручку у обеих сторон сразу.
 */
export type AccessCondition =
  /** Доступ без входа: вход, регистрация, ссылки из писем, health. */
  | { readonly kind: 'public'; readonly why: string }
  /** Внутренняя ручка по общему секрету `INTERNAL_API_TOKEN`: человека за ней нет. */
  | { readonly kind: 'internalToken'; readonly why: string }
  /** Нужен вход, права не спрашиваются: self-service, `/auth/me`, журнал выпусков. */
  | { readonly kind: 'authenticated'; readonly why: string }
  /** Обычный случай: конъюнкция прав из одного, двух или трёх членов. */
  | { readonly kind: 'permissions'; readonly allOf: PermissionSet }
  /**
   * Хотя бы одно из перечисленных прав: ручку держат две стороны, и права у них разные. Что
   * субъекту доступно **на самой записи**, условие не описывает — это дело коридора в обработчике.
   */
  | { readonly kind: 'anyOf'; readonly anyOf: PermissionChoice; readonly why: string }
  /** Базовые права плюс те, что требуются только при определённом поле тела запроса. */
  | {
      readonly kind: 'conditionalPermissions';
      readonly baseAllOf: PermissionSet;
      readonly conditionalAllOf: readonly ConditionalRequirement[];
      /**
       * Объявлено ли условие структурно на самом маршруте. Пока `false`, условие живёт внутри
       * обработчика (`assertCan`) и в `guard.authz` не попадает вовсе — сверять с фактом можно
       * только `baseAllOf`, а условная половина доказывается сценариями HTTP-перебора. Пометка
       * явная, а не подразумеваемая: маршрут с непереведённым условием видно в диффе.
       */
      readonly conditionDeclaredOnRoute: boolean;
    }
  /**
   * Базовые права плюс те, что требуются только при ЭФФЕКТЕ запроса (план автозапчастей, Р19).
   *
   * Отличие от `conditionalPermissions` не в оттенке, а в том, где живёт условие. Там оно в ТЕЛЕ:
   * поле прислали — право спрашиваем. Здесь тело ответа не даёт вовсе:
   *
   *   · акт обслуживания присылает строки расхода и тогда, когда набор не изменился, — склад не
   *     двигается, и требовать второе право не за что; условие «поле есть» отобрало бы у диспетчера
   *     правку номера документа у акта с расходом;
   *   · аннулирование акта про запчасти в теле не говорит ничего (там версия и причина), а движение
   *     будет — и сразу по всем строкам;
   *   · правка заявки на обслуживание присылает пару срочности всегда — порознь её не принимают ни
   *     схема, ни `CHECK`, — и «поле есть» закрыло бы правом срочности всю форму заявителя (Р10
   *     плана профилей оргтехники). Этот случай сегодня и есть единственный живой держатель вида.
   *
   * Поэтому условие считается ПО ФАКТУ, под блокировкой, уже внутри обработчика: ненулевая разница
   * зовёт `assertCan`, нулевая молчит. Страж маршрута объявляет только `baseAllOf` — сверять с
   * фактом можно его одного, и `conditionDeclaredOnRoute` у этого вида нет вовсе: структурно
   * объявить эффект нельзя по построению.
   *
   * `handlerAuthorized` для этого не годится: он означает «решает обработчик по самой записи»,
   * базовой половины у него нет, и записав туда акт, мы спрятали бы в обработчик и право на сам
   * акт — то есть убрали бы из манифеста то, что там как раз есть.
   */
  | {
      readonly kind: 'effectConditionalPermissions';
      readonly baseAllOf: PermissionSet;
      /** Что спрашивается сверх базового, когда эффект наступил. */
      readonly effectAllOf: PermissionSet;
      /** Сам эффект СЛОВАМИ: «ненулевая разница строк расхода». Ревьюер читает правило, а не код. */
      readonly effect: string;
      /**
       * Тест, доказывающий правило. Перебором прав по манифесту его не доказать: телом запроса
       * эффект не выражается, и структурная сверка «манифест ↔ факт» видит только базовую половину.
       */
      readonly provenBy: string;
    }
  /** Решает обработчик по самой записи: доступ к файлу выводится из связанной заявки. */
  | {
      readonly kind: 'handlerAuthorized';
      readonly why: string;
      /** Тест, который доказывает правило вместо перебора прав. */
      readonly provenBy: string;
    };

export type AccessConditionKind = AccessCondition['kind'];

/**
 * Все виды условия, перечисленные для прогона. Тип union'ом рантайму не виден, а тест обязан уметь
 * сказать «видов восемь» — поэтому реестр записан руками, а полноту его держит компилятор
 * (`_EveryKindListed` ниже): вид, заведённый в union и забытый здесь, уронит сборку, а не прогон.
 *
 * Незанятых видов сейчас нет: `effectConditionalPermissions` пустовал с заморозки склада
 * автозапчастей (три его строки стояли у ручек обслуживания и уехали вместе со складским расходом,
 * план `docs/auto-part-receipts-plan.md`, Р2, Р3) и снова занят — правкой заявки на обслуживание,
 * где право срочности спрашивается по разнице со строкой, а не по присланному полю (Р10 плана
 * профилей оргтехники). Тем и оправдалось решение оставить пустующий вид описанным: приём «право по
 * факту, а не по телу» не пришлось переизобретать. Вид без единого маршрута — состояние законное, и
 * тест реестра его допускает поимённо, а не молча.
 */
export const ACCESS_CONDITION_KINDS = [
  'public',
  'internalToken',
  'authenticated',
  'permissions',
  'anyOf',
  'conditionalPermissions',
  'effectConditionalPermissions',
  'handlerAuthorized',
] as const satisfies readonly AccessConditionKind[];

/** Виды, забытые в реестре. Пусто (`never`) — все перечислены; иначе имя забытого встаёт в ошибку. */
type KindsNotListed = Exclude<AccessConditionKind, (typeof ACCESS_CONDITION_KINDS)[number]>;
const everyKindListed: KindsNotListed extends never ? true : KindsNotListed = true;
void everyKindListed;

/**
 * Права, которые обязан объявить страж маршрута для этого условия. У обоих условных типов — только
 * базовая половина: условная применяется к телу запроса или к его эффекту, а не к маршруту целиком.
 */
export function guardPermissionsOf(condition: AccessCondition): readonly Permission[] {
  switch (condition.kind) {
    case 'permissions':
      return condition.allOf;
    case 'anyOf':
      // Все перечисленные: страж обязан назвать их в пометке целиком, хотя требует любое одно.
      return condition.anyOf;
    case 'conditionalPermissions':
    case 'effectConditionalPermissions':
      return condition.baseAllOf;
    default:
      return [];
  }
}

/** Все права, упомянутые условием, — включая условные (для перебора сценариев на будущих этапах). */
export function allPermissionsOf(condition: AccessCondition): readonly Permission[] {
  if (condition.kind === 'conditionalPermissions') {
    return [...condition.baseAllOf, ...condition.conditionalAllOf.flatMap((c) => [...c.allOf])];
  }
  // Обе половины и здесь. Перебору прав условная половина не поможет (эффект телом не выразить), но
  // «какие права вообще упомянуты манифестом» обязано отвечать одинаково для обоих условных видов —
  // иначе право, спрашиваемое только по эффекту, выглядело бы в сводках неиспользуемым.
  if (condition.kind === 'effectConditionalPermissions') {
    return [...condition.baseAllOf, ...condition.effectAllOf];
  }
  return guardPermissionsOf(condition);
}

/**
 * Ожидание по каждому маршруту приложения. `satisfies` вместо аннотации типа намеренно: ключи
 * остаются литералами (тест сверяет их с фактом по именам), но шаблонный тип и union условий
 * проверяются компилятором.
 */
export const ACCESS_MANIFEST = {
  // ── Служебные ручки ──
  // Живость и готовность спрашивает nginx и деплой, метрики — сборщик. Ни у одного из них нет
  // человека, от чьего имени они ходят, поэтому права здесь не бывает вовсе.
  'GET /health/live': { kind: 'public', why: 'проверка живости для nginx и деплоя' },
  'GET /health/ready': { kind: 'public', why: 'проверка готовности для nginx и деплоя' },
  'GET /metrics': {
    kind: 'public',
    why: 'метрики процесса; наружу префикс не проксируется (deploy/nginx/spa.conf)',
  },

  // ── Внутренние ручки планировщика (ADR 0075) ──
  // Ими worker просит API собрать рассылку и отдаёт результат. Доступ закрыт общим секретом
  // `INTERNAL_API_TOKEN`, который обработчик проверяет первым делом; наружу префикс `/internal/`
  // не проксируется (`deploy/nginx/spa.conf`).
  'POST /internal/mail/runs': {
    kind: 'internalToken',
    why: 'планировщик отдаёт результат отправки (ADR 0075)',
  },
  'GET /internal/mail/schedules/due': {
    kind: 'internalToken',
    why: 'планировщик из worker спрашивает, какие рассылки пора собрать (ADR 0075)',
  },
  // Автозакрытие «Решена» → «Закрыта» (Н7): пачку закрывает сам портал, человека за ней нет.
  'POST /internal/service-requests/auto-close': {
    kind: 'internalToken',
    why: 'worker просит закрыть заявки, простоявшие сутки в «Решена» (Н7)',
  },
  // Уборка пакетных операций (план массовых действий, §6.3): за ней тоже нет человека.
  'POST /internal/service-requests/bulk-sweep': {
    kind: 'internalToken',
    why: 'worker просит закрыть брошенные пачки и снять завершённые по сроку хранения',
  },
  // Приём писем от оргтехники (план `docs/office-equipment-mail-telemetry-plan.md`, §9.1, Р2): за
  // письмом аппарата нет человека, от чьего имени оно действует, — дверь та же, общий секрет.
  'GET /internal/device-mail/cursor': {
    kind: 'internalToken',
    why: 'worker спрашивает курсор ящика перед заходом (Р23)',
  },
  'POST /internal/device-mail/messages': {
    kind: 'internalToken',
    why: 'worker сдаёт письмо аппарата целиком, разбор и сырьё берёт на себя API (Р2, Р25)',
  },
  'POST /internal/device-mail/messages/:id/reparse': {
    kind: 'internalToken',
    why: 'задача очереди просит перечитать письмо нынешними правилами разбора (Р26)',
  },
  // Replies by mail to the letters about a request (ADR 0258): nobody acts for a letter, the door is
  // the shared secret, like the device mailbox's two above.
  'GET /internal/service-reply-mail/cursor': {
    kind: 'internalToken',
    why: 'worker asks for the cursor of the replies mailbox before a visit (ADR 0258)',
  },
  'POST /internal/service-reply-mail/messages': {
    kind: 'internalToken',
    why: 'worker hands over a reply letter whole; what it becomes is decided by the API (ADR 0258)',
  },

  // ── Вход, письма и self-service ──
  // Публичны те ручки, по которым ходит ещё не вошедший: сам вход, регистрация, ссылки из писем
  // (ADR 0072). «Про себя» — вошедший без всякого права: роль здесь ничего не различает.
  'GET /api/v1/auth/captcha': {
    kind: 'public',
    why:
      'клиентский ключ виджета SmartCaptcha: ручку зовёт ещё не вошедший, ' +
      'и по ответу форма понимает, показывать ли проверку',
  },
  'POST /api/v1/auth/change-password': {
    kind: 'authenticated',
    why: 'смена собственного пароля — self-service',
  },
  'POST /api/v1/auth/login': { kind: 'public', why: 'сам вход' },
  'POST /api/v1/auth/logout': {
    kind: 'public',
    why:
      'выход гасит cookie и работает без живой сессии; с живой сессией сам проверяет CSRF и ' +
      'отзывает именно её (ADR 0261, решение 10)',
  },
  'POST /api/v1/auth/logout-all': {
    kind: 'authenticated',
    why:
      "sign-out of every session of the caller's own account (ADR 0266): self-service, the " +
      'guard checks the session and CSRF',
  },
  'GET /api/v1/auth/me': {
    kind: 'authenticated',
    why: 'учётка спрашивает про себя: роль, область и эффективные права',
  },
  'GET /api/v1/auth/sso': {
    kind: 'public',
    why:
      'su10 settings for the login screen (ADR 0266): whether to draw the button, the entry path, ' +
      'the origins that count as arriving from su10; no secret, asked before any sign-in',
  },
  'GET /api/auth/oidc/login': {
    kind: 'public',
    why:
      'browser entry of the su10 sign-in (ADR 0266): the caller has no session yet; PKCE, state and ' +
      'nonce travel in an encrypted cookie; outside /api/v1 and both gates (plan A14)',
  },
  'GET /api/auth/oidc/callback': {
    kind: 'public',
    why:
      'return of the su10 sign-in (ADR 0266): the caller has no session yet; the one-time code is ' +
      'bound to the state cookie, and the tokens are verified against the realm keys',
  },
  'POST /api/v1/auth/password-reset/confirm': {
    kind: 'public',
    why: 'смена пароля по одноразовому токену из письма',
  },
  'POST /api/v1/auth/password-reset/request': {
    kind: 'public',
    why: 'восстановление пароля: войти как раз нельзя',
  },
  'POST /api/v1/auth/refresh': {
    kind: 'public',
    why:
      'снят этапом 1b (ADR 0261): всегда 401 после проверки Origin; маршрут остаётся ради ' +
      'проверки выката и честного ответа старой вкладке, до этапа 1c',
  },
  'POST /api/v1/auth/register': {
    kind: 'public',
    why: 'заявка на регистрацию: учётки у заявителя ещё нет (закрыта капчей и лимитом)',
  },
  'POST /api/v1/auth/session': {
    kind: 'public',
    why:
      'exchange of a refresh cookie for a portal session (ADR 0261): the caller has no session ' +
      'yet, the refresh token is the credential (consumed by the exchange), guarded by Origin and ' +
      'Sec-Fetch-Site',
  },
  'POST /api/v1/auth/verify-email': {
    kind: 'public',
    why: 'ссылка из письма (ADR 0072): по ней ходит тот, кто ещё не вошёл',
  },
  'POST /api/v1/auth/verify-email/resend': {
    kind: 'public',
    why: 'повторное письмо подтверждения — тому же невошедшему',
  },

  // ── Журнал выпусков портала (ADR 0077) ──
  'GET /api/v1/releases': {
    kind: 'authenticated',
    why: 'журнал выпусков портала (ADR 0077): ПДн не содержит, а право пришлось бы выдать всем',
  },

  // ── Руководства пользователя (`docs/manuals-plan.md`) ──
  // Единственный префикс портала, где чтение и запись расходятся по условию: список читает любой
  // вошедший, а ведёт его держатель `manuals.manage`. Строки здесь и разделены по методам — на
  // одном пути `GET` без права и `POST` под правом.
  'GET /api/v1/manuals': {
    kind: 'authenticated',
    why: 'список руководств: право, закрывающее «как пользоваться порталом», выдали бы всем',
  },
  'POST /api/v1/manuals': { kind: 'permissions', allOf: ['manuals.manage'] },
  'PATCH /api/v1/manuals/:id': { kind: 'permissions', allOf: ['manuals.manage'] },
  // Удаление насовсем, но не `records.purge` (план §3.4): ссылок на строку нет и восстанавливать
  // нечего — ошибочно вставленную ссылку убирает тот же, кто её вставил.
  'DELETE /api/v1/manuals/:id': { kind: 'permissions', allOf: ['manuals.manage'] },

  // ── Учётные записи ──
  // `users.manage` невыдаваемое (ADR 0106): учётками распоряжается только администратор.
  'GET /api/v1/users': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/users': { kind: 'permissions', allOf: ['users.manage'] },
  'GET /api/v1/users/:id': { kind: 'permissions', allOf: ['users.manage'] },
  'PATCH /api/v1/users/:id': { kind: 'permissions', allOf: ['users.manage'] },
  'DELETE /api/v1/users/:id': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/users/:id/email': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/users/:id/password': { kind: 'permissions', allOf: ['users.manage'] },
  'DELETE /api/v1/users/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'POST /api/v1/users/:id/reject': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/users/:id/restore': { kind: 'permissions', allOf: ['archive.restore'] },
  'GET /api/v1/users/pending-count': { kind: 'permissions', allOf: ['users.manage'] },
  'GET /api/v1/users/person-candidates': { kind: 'permissions', allOf: ['users.manage'] },
  // su10 single sign-on, admin side (ADR 0266): the same non-grantable `users.manage` as the
  // accounts themselves — the requests are a queue of people to give accounts to, and the unlink
  // changes how an account signs in. No right of its own: it would be a second key to one lock.
  'GET /api/v1/identity-requests': { kind: 'permissions', allOf: ['users.manage'] },
  'GET /api/v1/identity-requests/pending-count': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/identity-requests/sync': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/identity-requests/:id/create-user': {
    kind: 'permissions',
    allOf: ['users.manage'],
  },
  'POST /api/v1/identity-requests/:id/link': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/identity-requests/:id/reject': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/identity-requests/:id/reopen': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/identity-requests/holds/apply': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/identity-requests/holds/dismiss': { kind: 'permissions', allOf: ['users.manage'] },
  'DELETE /api/v1/users/:id/identity': { kind: 'permissions', allOf: ['users.manage'] },
  // Выдача и отзыв полномочия учётке (ADR 0106, этап 3) — префикс учёток, потому что цель операции
  // человек, но право то же невыдаваемое: собранный набор, дающий право выдавать наборы, замкнул бы
  // модель саму на себя (решение 6, инвариант 1).
  'POST /api/v1/users/:id/grants': { kind: 'permissions', allOf: ['users.manage'] },
  // Предпросмотр — чтение, и своего права у него нет: он показывает, что операция сделает с
  // доступом, то есть ровно то, что и сама операция. Право «посмотреть, но не менять» открыло бы
  // расчёт эффективных прав чужой учётки тому, кто учётками не ведает.
  'POST /api/v1/users/:id/grants/preview': { kind: 'permissions', allOf: ['users.manage'] },
  'DELETE /api/v1/users/:id/grants/:grantId': { kind: 'permissions', allOf: ['users.manage'] },

  // ── Каталог назначаемых полномочий (ADR 0106, этап 3) ──
  // То же невыдаваемое `users.manage`, что у учёток, и отдельного права каталог не заводит
  // намеренно: право, которым набирают права, собранное набором, замкнуло бы модель саму на себя
  // (решение 6, инвариант 1). «Только администратор» здесь означает ровно это, а не проверку роли
  // по имени.
  'GET /api/v1/grants': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/grants': { kind: 'permissions', allOf: ['users.manage'] },
  'GET /api/v1/grants/:id': { kind: 'permissions', allOf: ['users.manage'] },
  'PATCH /api/v1/grants/:id': { kind: 'permissions', allOf: ['users.manage'] },
  'POST /api/v1/grants/:id/preview': { kind: 'permissions', allOf: ['users.manage'] },
  'DELETE /api/v1/grants/:id': { kind: 'permissions', allOf: ['users.manage'] },

  // ── Журнал действий ──
  'GET /api/v1/audit': { kind: 'permissions', allOf: ['audit.read'] },

  // ── Почтовый контур: аккаунты, рассылки по ролям, адресаты модулей ──
  // Три файла маршрутов на один префикс `/api/v1/admin/mail` (`admin-mail`, `admin-mailings`,
  // `module-mail`), но пара прав у них общая: смотрит `mailings.read`, правит `mailings.manage`.
  'GET /api/v1/admin/mail/accounts': { kind: 'permissions', allOf: ['mailings.read'] },
  'GET /api/v1/admin/mail/digest-sample-users': { kind: 'permissions', allOf: ['mailings.read'] },
  'GET /api/v1/admin/mail/drivers-with-routes': { kind: 'permissions', allOf: ['mailings.read'] },
  // Рубильники событий почты модуля: читает их тот же, кто видит адресатов, — список рядом с
  // копиями в той же вкладке, и прятать «уходит ли письмо вообще» строже, чем «кому копия», не за
  // что. Щелчок закрыт правом правки: он меняет доставку наружу, подрядчику.
  'GET /api/v1/admin/mail/events': { kind: 'permissions', allOf: ['mailings.read'] },
  'PATCH /api/v1/admin/mail/events/:event': { kind: 'permissions', allOf: ['mailings.manage'] },
  // Журнал отправки (ADR 0199): что портал отправлял и чем это кончилось. Право читающее — то же,
  // что у настроек контура: тело письма содержит рабочие данные заявки, и отдавать его можно тому,
  // кто и так видит их в портале, а `mailings.read` за пределы администратора не выдаётся. Правящей
  // ручки у журнала нет вовсе: повтор письма модуля делает карточка заявки, а не строка очереди.
  'GET /api/v1/admin/mail/log': { kind: 'permissions', allOf: ['mailings.read'] },
  'GET /api/v1/admin/mail/log/:id': { kind: 'permissions', allOf: ['mailings.read'] },
  // Единственное чтение контура под правом правки: список кандидатов нужен только форме
  // добавления адресата, и в нём ФИО с адресами тех, кого ещё не выбрали.
  'GET /api/v1/admin/mail/recipient-candidates': {
    kind: 'permissions',
    allOf: ['mailings.manage'],
  },
  'GET /api/v1/admin/mail/recipients': { kind: 'permissions', allOf: ['mailings.read'] },
  'POST /api/v1/admin/mail/recipients': { kind: 'permissions', allOf: ['mailings.manage'] },
  'PATCH /api/v1/admin/mail/recipients/:id': { kind: 'permissions', allOf: ['mailings.manage'] },
  'DELETE /api/v1/admin/mail/recipients/:id': { kind: 'permissions', allOf: ['mailings.manage'] },
  'GET /api/v1/admin/mail/runs': { kind: 'permissions', allOf: ['mailings.read'] },
  'GET /api/v1/admin/mail/schedules': { kind: 'permissions', allOf: ['mailings.read'] },
  'POST /api/v1/admin/mail/schedules': { kind: 'permissions', allOf: ['mailings.manage'] },
  'PATCH /api/v1/admin/mail/schedules/:id': { kind: 'permissions', allOf: ['mailings.manage'] },
  'DELETE /api/v1/admin/mail/schedules/:id': { kind: 'permissions', allOf: ['mailings.manage'] },
  'POST /api/v1/admin/mail/schedules/:id/run': { kind: 'permissions', allOf: ['mailings.manage'] },
  'POST /api/v1/admin/mail/test': { kind: 'permissions', allOf: ['mailings.manage'] },
  'GET /api/v1/admin/mail/test-recipients': { kind: 'permissions', allOf: ['mailings.read'] },

  // ── Справочники ──
  // The module is closed by a pair of rights for the whole section, not per tab: every internal
  // role holds `directories.read` (no request form without it), `directories.write` belongs to
  // whoever runs the directories. Permanent removal goes under `records.purge` (ADR 0060),
  // restoring under `archive.restore`.
  //
  // External executors hold neither (owner decision O16, 04.12.2026). Their screens read three
  // lists by `directories.readLimited` — sites, departments, counterparties, each shaped in the
  // handler — and four module dictionaries by the module's own read. Every other directory door
  // answers them 403: no executor screen calls it.
  'GET /api/v1/objects': {
    kind: 'anyOf',
    anyOf: ['directories.read', 'directories.readLimited'],
    why: 'Every executor filters by site; the narrow reader gets sites without their operators',
  },
  'POST /api/v1/objects': { kind: 'permissions', allOf: ['directories.write'] },
  'PATCH /api/v1/objects/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/objects/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/objects/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'GET /api/v1/departments': {
    kind: 'anyOf',
    anyOf: ['directories.read', 'directories.readLimited'],
    why: 'Every executor filters by department; the narrow reader gets code and name only, no heads or sites',
  },
  'POST /api/v1/departments': { kind: 'permissions', allOf: ['directories.write'] },
  'PATCH /api/v1/departments/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/departments/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/departments/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'GET /api/v1/counterparties': {
    kind: 'anyOf',
    anyOf: ['directories.read', 'directories.readLimited'],
    why: 'Executor filters list names of its own type; the narrow row keeps id, name, type, isActive and the timestamps, with INN, e-mail, comment, synonyms and site links emptied',
  },
  'POST /api/v1/counterparties': { kind: 'permissions', allOf: ['directories.write'] },
  'GET /api/v1/counterparties/:id': { kind: 'permissions', allOf: ['directories.read'] },
  'PATCH /api/v1/counterparties/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/counterparties/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/counterparties/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'POST /api/v1/counterparties/:id/restore': { kind: 'permissions', allOf: ['archive.restore'] },
  'GET /api/v1/counterparties/resolve': { kind: 'permissions', allOf: ['directories.read'] },
  'GET /api/v1/warehouses': { kind: 'permissions', allOf: ['directories.read'] },
  'POST /api/v1/warehouses': { kind: 'permissions', allOf: ['directories.write'] },
  'GET /api/v1/warehouses/:id': { kind: 'permissions', allOf: ['directories.read'] },
  'PATCH /api/v1/warehouses/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/warehouses/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'GET /api/v1/container-types': {
    kind: 'anyOf',
    anyOf: ['directories.read', 'wasteRequests.read'],
    why: "The waste operator's feed filters by container type, a public catalogue",
  },
  'POST /api/v1/container-types': { kind: 'permissions', allOf: ['directories.write'] },
  'PATCH /api/v1/container-types/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/container-types/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'GET /api/v1/waste-types': { kind: 'permissions', allOf: ['directories.read'] },
  'PATCH /api/v1/waste-types/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/waste-types/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'GET /api/v1/waste-tariffs': { kind: 'permissions', allOf: ['directories.read'] },
  'POST /api/v1/waste-tariffs': { kind: 'permissions', allOf: ['directories.write'] },
  'PATCH /api/v1/waste-tariffs/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/waste-tariffs/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'GET /api/v1/waste-tariffs/resolve': {
    kind: 'anyOf',
    anyOf: ['directories.read', 'wasteRequests.read'],
    why: "The waste operator's completion window prices its own request; others' prices refused",
  },
  'GET /api/v1/vehicle-kinds': { kind: 'permissions', allOf: ['directories.read'] },
  'GET /api/v1/vehicle-types': { kind: 'permissions', allOf: ['directories.read'] },
  'POST /api/v1/vehicle-types': { kind: 'permissions', allOf: ['directories.write'] },
  'GET /api/v1/vehicle-types/:id': { kind: 'permissions', allOf: ['directories.read'] },
  'PATCH /api/v1/vehicle-types/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'POST /api/v1/vehicle-types/:id/linear': { kind: 'permissions', allOf: ['directories.write'] },
  // Чтение под правом правки — намеренно: предпросмотр существует только для диалога
  // переключения признака «Линейная техника», а переключает его тот, кто ведёт типы.
  'GET /api/v1/vehicle-types/:id/linear-switch-preview': {
    kind: 'permissions',
    allOf: ['directories.write'],
  },
  'DELETE /api/v1/vehicle-types/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'GET /api/v1/vehicle-types/:id/specs': { kind: 'permissions', allOf: ['directories.read'] },
  'POST /api/v1/vehicle-types/:id/specs': { kind: 'permissions', allOf: ['directories.write'] },
  'PATCH /api/v1/vehicle-types/:id/specs/:specId': {
    kind: 'permissions',
    allOf: ['directories.write'],
  },
  'DELETE /api/v1/vehicle-types/:id/specs/:specId': {
    kind: 'permissions',
    allOf: ['directories.write'],
  },
  'GET /api/v1/vehicle-specs': { kind: 'permissions', allOf: ['directories.read'] },
  'POST /api/v1/vehicle-specs': { kind: 'permissions', allOf: ['directories.write'] },
  'GET /api/v1/vehicle-specs/:id': { kind: 'permissions', allOf: ['directories.read'] },
  'PATCH /api/v1/vehicle-specs/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/vehicle-specs/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'GET /api/v1/vehicle-categories': { kind: 'permissions', allOf: ['directories.read'] },
  'POST /api/v1/vehicle-categories': { kind: 'permissions', allOf: ['directories.write'] },
  'GET /api/v1/vehicle-categories/:id': { kind: 'permissions', allOf: ['directories.read'] },
  'PATCH /api/v1/vehicle-categories/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/vehicle-categories/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'GET /api/v1/vehicle-classifications': {
    kind: 'anyOf',
    anyOf: ['directories.read', 'vehicleRequests.read'],
    why: "The lessor's feed filters by the ordered classification, a catalogue of kinds and types",
  },
  'GET /api/v1/vehicle-models': { kind: 'permissions', allOf: ['directories.read'] },
  'GET /api/v1/vehicles': {
    kind: 'anyOf',
    anyOf: ['directories.read', 'vehicleRequests.read'],
    why: "The lessor's vehicle filter and vehicle-change window; the narrow reader gets its own",
  },
  'POST /api/v1/vehicles': { kind: 'permissions', allOf: ['directories.write'] },
  'PATCH /api/v1/vehicles/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/vehicles/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/vehicles/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'POST /api/v1/vehicles/:id/restore': { kind: 'permissions', allOf: ['archive.restore'] },

  // ── Реестр прицепов (план `docs/vehicle-trailers-plan.md`) ──
  // Права те же, что у техники, и это не копипаста: прицеп — такая же строка справочника, которую
  // ведёт тот же человек, а отдельная пара прав означала бы, что закрепление полуприцепа за
  // тягачом кому-то доступно без права на саму машину.
  'GET /api/v1/vehicle-trailers': { kind: 'permissions', allOf: ['directories.read'] },
  'POST /api/v1/vehicle-trailers': { kind: 'permissions', allOf: ['directories.write'] },
  'GET /api/v1/vehicle-trailers/:id': { kind: 'permissions', allOf: ['directories.read'] },
  'PATCH /api/v1/vehicle-trailers/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/vehicle-trailers/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'POST /api/v1/vehicle-trailers/:id/restore': {
    kind: 'permissions',
    allOf: ['archive.restore'],
  },
  'DELETE /api/v1/vehicle-trailers/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  // Привязка — команда, а не поле карточки (план §4.2.1), но право у неё то же самое: это правка
  // того же справочника, только с единым порядком блокировок.
  'POST /api/v1/vehicle-trailers/:id/hitch': {
    kind: 'permissions',
    allOf: ['directories.write'],
  },
  'POST /api/v1/vehicle-trailers/:id/unhitch': {
    kind: 'permissions',
    allOf: ['directories.write'],
  },

  // ── Справочник водителей ──
  // Своя пара прав, а не `directories.*`: в карточке ФИО и СНИЛС. Удаление документа — тоже
  // `records.purge`: аннулирование его не заменяет (см. комментарий у маршрута в `drivers.ts`).
  'GET /api/v1/drivers': { kind: 'permissions', allOf: ['drivers.read'] },
  'POST /api/v1/drivers': { kind: 'permissions', allOf: ['drivers.write'] },
  'GET /api/v1/drivers/:id': { kind: 'permissions', allOf: ['drivers.read'] },
  'PATCH /api/v1/drivers/:id': { kind: 'permissions', allOf: ['drivers.write'] },
  'DELETE /api/v1/drivers/:id': { kind: 'permissions', allOf: ['drivers.write'] },
  'POST /api/v1/drivers/:id/licenses': { kind: 'permissions', allOf: ['drivers.write'] },
  'DELETE /api/v1/drivers/:id/licenses/:licenseId': {
    kind: 'permissions',
    allOf: ['records.purge'],
  },
  'POST /api/v1/drivers/:id/licenses/:licenseId/revoke': {
    kind: 'permissions',
    allOf: ['drivers.write'],
  },
  'POST /api/v1/drivers/:id/licenses/:licenseId/verify': {
    kind: 'permissions',
    allOf: ['drivers.write'],
  },
  'DELETE /api/v1/drivers/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'GET /api/v1/drivers/available': { kind: 'permissions', allOf: ['drivers.read'] },
  /*
   * Отбор машинистов на периоды листа (ADR 0190): то же право, что у соседнего `/available`, и по
   * той же причине — это выбор человека из справочника, а не чтение бумаги. Отдельным маршрутом он
   * стоит потому, что спрашивает другое: у недельного ЭСМ-2 нет ни требуемой категории, ни
   * документов, зато есть периоды документа, по которым считается годность снятой карточки.
   */
  'GET /api/v1/drivers/machinists': { kind: 'permissions', allOf: ['drivers.read'] },
  'GET /api/v1/drivers/job-titles': { kind: 'permissions', allOf: ['drivers.read'] },
  'GET /api/v1/drivers/license-categories': { kind: 'permissions', allOf: ['drivers.read'] },

  // ── Обмен справочниками файлом Excel (ADR 0073) ──
  // Выгрузка и загрузка разведены двумя правами: риск у них разный. Витрина обмена (`GET /`)
  // закрыта правом выгрузки — она перечисляет то, что можно вынести.
  'GET /api/v1/directories': { kind: 'permissions', allOf: ['directories.export'] },
  'GET /api/v1/directories/:key/export': { kind: 'permissions', allOf: ['directories.export'] },
  'POST /api/v1/directories/:key/import': { kind: 'permissions', allOf: ['directories.import'] },

  // ── Орг.техника ──
  'GET /api/v1/office-equipment-types': { kind: 'permissions', allOf: ['officeEquipment.read'] },
  'POST /api/v1/office-equipment-types': { kind: 'permissions', allOf: ['officeEquipment.write'] },
  // Характеристики типа (план `docs/office-equipment-specs-plan.md`, Р4): «спрашивают ли здесь
  // цветность и какая она бывает». Правом чтения справочника — вопрос про его устройство, а не про
  // парк, и области у него нет: ответ одинаков для всех, кому справочник открыт.
  'GET /api/v1/office-equipment-types/:id/specs': {
    kind: 'permissions',
    allOf: ['officeEquipment.read'],
  },
  'PATCH /api/v1/office-equipment-types/:id': {
    kind: 'permissions',
    allOf: ['officeEquipment.write'],
  },
  'DELETE /api/v1/office-equipment-types/:id': {
    kind: 'permissions',
    allOf: ['officeEquipment.write'],
  },
  // Справочник моделей (план `docs/office-equipment-consumables-plan.md`, Р10): права те же, что у
  // самой техники, — расходники и парк ведёт один человек. Области в условии нет и здесь: она
  // сужает не доступ к перечню, а счётчик карточек в строке (Р12).
  'GET /api/v1/office-equipment-models': { kind: 'permissions', allOf: ['officeEquipment.read'] },
  'POST /api/v1/office-equipment-models': { kind: 'permissions', allOf: ['officeEquipment.write'] },
  'PATCH /api/v1/office-equipment-models/:id': {
    kind: 'permissions',
    allOf: ['officeEquipment.write'],
  },
  'DELETE /api/v1/office-equipment-models/:id': {
    kind: 'permissions',
    allOf: ['officeEquipment.write'],
  },
  // Расходники (Р10): чтение широкое — подобрать картридж при заведении заявки должен каждый, кому
  // видна оргтехника. Запись — своя пара прав, отдельная от `officeEquipment.write`: то открывает
  // весь парк, а номенклатуру ведёт один человек. Ручка остатка закрыта третьим правом, потому что
  // пересчитать коробки на полке и завести позицию — разные работы.
  'GET /api/v1/office-equipment-consumables': {
    kind: 'permissions',
    allOf: ['officeEquipment.read'],
  },
  // Заведение позиции — работа `manage`, но НЕНУЛЕВОЙ начальный остаток требует сверх него
  // `stock`: иначе разделение прав держалось бы только у уже заведённых позиций, а то же число
  // ставилось бы заведением в обход ручки остатка. Условие живёт в обработчике
  // (`routes/office-equipment-consumables.ts`, `assertCan` при `quantity > 0`), поэтому страж
  // объявляет одно базовое право — сверять с фактом можно `baseAllOf`, условную половину
  // доказывают сценарии перебора.
  //
  // ОТЛИЧИЕ ОТ УСЛОВНЫХ РУЧЕК ВЫВОЗА: там право спрашивается по ПРИСУТСТВИЮ поля
  // (`operatorCounterpartyId !== undefined`), здесь — по ЗНАЧЕНИЮ (`> 0`). Разница не вкусовая:
  // `quantity` приезжает умолчанием схемы, то есть присутствует в теле всегда, и условие «есть
  // поле» потребовало бы `stock` на каждое заведение — включая заведение с нулём, которое никакого
  // утверждения о складе не делает. Отсюда требование к фикстуре перебора: значения условного поля
  // здесь только ненулевые, а ноль сценарием быть не может — он законен и с одним `manage`.
  'POST /api/v1/office-equipment-consumables': {
    kind: 'conditionalPermissions',
    baseAllOf: ['officeEquipmentConsumables.manage'],
    conditionalAllOf: [{ when: 'quantity', allOf: ['officeEquipmentConsumables.stock'] }],
    conditionDeclaredOnRoute: false,
  },
  // Отчёт по расходу за период (Р10, опрос В18) — под тем же чтением, что и справочник: он
  // собирает те же события журнала, что видны в карточке позиции, только за отрезок времени.
  // Своего права у него нет намеренно — оно запирало бы сводку от того, кому открыты сами строки.
  'GET /api/v1/office-equipment-consumables/usage-report': {
    kind: 'permissions',
    allOf: ['officeEquipment.read'],
  },
  'GET /api/v1/office-equipment-consumables/usage-report.xlsx': {
    kind: 'permissions',
    allOf: ['officeEquipment.read'],
  },
  'GET /api/v1/office-equipment-consumables/:id': {
    kind: 'permissions',
    allOf: ['officeEquipment.read'],
  },
  // Лента журнала остатка (Р4 плана вкладки и закупки): читается тем же широким правом, что и сама
  // карточка, — отдельного права у журнала нет и не должно быть. Он не показывает ничего, чего не
  // показывала бы карточка до переезда ленты в своё окно, а видимость ЗАЯВОК, на которые лента
  // ссылается, признак `requestAccessible` считает внутри — правом ручки её не подменить.
  'GET /api/v1/office-equipment-consumables/:id/stock-entries': {
    kind: 'permissions',
    allOf: ['officeEquipment.read'],
  },
  'PATCH /api/v1/office-equipment-consumables/:id': {
    kind: 'permissions',
    allOf: ['officeEquipmentConsumables.manage'],
  },
  'DELETE /api/v1/office-equipment-consumables/:id': {
    kind: 'permissions',
    allOf: ['officeEquipmentConsumables.manage'],
  },
  'POST /api/v1/office-equipment-consumables/:id/stock': {
    kind: 'permissions',
    allOf: ['officeEquipmentConsumables.stock'],
  },
  // Плановая закупка расходников (ADR 0146, Р12): ОДНО право на все семь ручек — чтение списка,
  // карточка, предзаполнение, заведение, правка черновика и три хода цикла.
  //
  // ОДНО, А НЕ ПАРА «ЧИТАТЬ / ВЕСТИ», потому что у закупки одна сторона. Права разводят там, где
  // разные люди делают разные работы: у расходников это «вести номенклатуру» и «пересчитать
  // коробки на полке». Здесь же заводит, проводит, закрывает и отменяет один и тот же человек, и
  // второе право означало бы должность, которой нет.
  //
  // ЧТЕНИЕ СПРАВОЧНИКА В УСЛОВИИ НЕ ПОВТОРЯЕТСЯ, хотя закупка и показывает номенклатуру: связь
  // объявлена в `PERMISSION_REQUIRES` (`officeEquipmentPurchases.manage` → `officeEquipment.read`)
  // и проверяется при ВЫДАЧЕ набора, а не на каждом запросе. Записав её вторым членом здесь, мы
  // получили бы то же правило в двух местах — и первая же правка одного из них разошлась бы со
  // вторым молча.
  //
  // ОБЛАСТИ У УСЛОВИЯ НЕТ И БЫТЬ НЕ ДОЛЖНО (Р9): остаток расходников один на компанию, значит
  // потребность, дефицит и заказ по дефициту глобальны — ни площадки, ни отдела у такого документа
  // не бывает, и предиката области в маршруте нет ни одного.
  'GET /api/v1/office-equipment-purchases': {
    kind: 'permissions',
    allOf: ['officeEquipmentPurchases.manage'],
  },
  // Предзаполнение формы (Р16) — под тем же правом, что и заведение, а не под чтением справочника:
  // оно отвечает не «что у нас есть», а «что заказать прямо сейчас», то есть готовит документ.
  'GET /api/v1/office-equipment-purchases/prefill': {
    kind: 'permissions',
    allOf: ['officeEquipmentPurchases.manage'],
  },
  'GET /api/v1/office-equipment-purchases/:id': {
    kind: 'permissions',
    allOf: ['officeEquipmentPurchases.manage'],
  },
  'POST /api/v1/office-equipment-purchases': {
    kind: 'permissions',
    allOf: ['officeEquipmentPurchases.manage'],
  },
  'PATCH /api/v1/office-equipment-purchases/:id': {
    kind: 'permissions',
    allOf: ['officeEquipmentPurchases.manage'],
  },
  // Три хода цикла (Р10). Условия «можно ли отсюда» в манифесте нет намеренно: это коридор
  // состояний, а не доступ, и держит его условная запись с `ROW_COUNT = 1` в обработчике. Манифест
  // отвечает на вопрос «что нужно, чтобы обработчик вообще начал работать».
  'POST /api/v1/office-equipment-purchases/:id/submit': {
    kind: 'permissions',
    allOf: ['officeEquipmentPurchases.manage'],
  },
  'POST /api/v1/office-equipment-purchases/:id/close': {
    kind: 'permissions',
    allOf: ['officeEquipmentPurchases.manage'],
  },
  'POST /api/v1/office-equipment-purchases/:id/cancel': {
    kind: 'permissions',
    allOf: ['officeEquipmentPurchases.manage'],
  },
  // Сообщения об отсутствующей технике (план кандидатов, Р9, Р12–Р15, §8). Ручек здесь ШЕСТЬ:
  // очередь, карточка, правка и три решения проверяющего.
  //
  // ОБЛАСТИ В УСЛОВИИ НЕТ НИ У ОДНОЙ, и это не пропуск: манифест отвечает на вопрос «что нужно,
  // чтобы обработчик вообще начал работать», а «какие сообщения видно» — три основания Р9
  // (`officeEquipmentCandidateScopeWhere`), и живут они в обработчике. Ровно поэтому вне видимости
  // ответ 404, а не 403: страж пропускает, а строки для смотрящего не существует.
  'GET /api/v1/office-equipment-candidates': {
    kind: 'permissions',
    allOf: ['officeEquipment.review'],
  },
  // Карточка сообщения — ВЫБОР ИЗ ДВУХ ПРАВ, потому что читателей у неё две стороны с разными
  // правами: заявитель и все, кому видна его заявка (`serviceRequests.read`), и проверяющий, у
  // которого своё право и которому связанная заявка может быть не видна вовсе. Записанное
  // конъюнкцией, условие отобрало бы ручку у обеих сторон сразу — у первой нет `review`, у второй
  // может не быть чтения заявок. Что смотрящему доступна ИМЕННО ЭТА строка, условие не описывает:
  // это дело предиката Р9 в обработчике.
  'GET /api/v1/office-equipment-candidates/:id': {
    kind: 'anyOf',
    anyOf: ['serviceRequests.read', 'officeEquipment.review'],
    why: 'Карточку сообщения читают участники видимой заявки и проверяющий: права у сторон разные',
  },
  // Правка заявленных реквизитов до решения (Р12) — только проверяющий. Автору она закрыта после
  // отправки намеренно, и держит это отсутствие у него `officeEquipment.review`, а не отдельная
  // проверка «не автор ли»: кандидат есть свидетельство о том, что человек видел в кабинете, и
  // переписанное задним числом свидетельство ничего не доказывает. Условия «только в `pending`» в
  // манифесте нет по тому же правилу, что у ходов закупки: это коридор состояний, а не доступ, и
  // держит его условная запись с `ROW_COUNT = 1`.
  'PATCH /api/v1/office-equipment-candidates/:id': {
    kind: 'permissions',
    allOf: ['officeEquipment.review'],
  },
  // Три решения (Р13, Р15) — одно и то же право, и второго рядом с ним нет, хотя подтверждение
  // ЗАВОДИТ КАРТОЧКУ ПАРКА. `officeEquipment.write` держателю `review` и так принадлежит: его
  // требует `PERMISSION_REQUIRES` (Р8), и набор без него не собирается вовсе — проверяет это
  // `access-conditions.test.ts`. Записанное здесь вторым правом, оно означало бы, что требование
  // прав живёт в двух местах, и первое же расхождение читалось бы как «решать можно без ведения
  // справочника».
  //
  // Условий «только в `pending`», «версия совпала» и «цель объединения активна» в манифесте нет по
  // тому же правилу, что у ходов закупки: это коридор состояний, а не доступ. Держат его условная
  // запись с `ROW_COUNT = 1` и проверки обработчика, а манифест отвечает на вопрос «что нужно,
  // чтобы обработчик вообще начал работать».
  'POST /api/v1/office-equipment-candidates/:id/confirm': {
    kind: 'permissions',
    allOf: ['officeEquipment.review'],
  },
  'POST /api/v1/office-equipment-candidates/:id/merge': {
    kind: 'permissions',
    allOf: ['officeEquipment.review'],
  },
  'POST /api/v1/office-equipment-candidates/:id/reject': {
    kind: 'permissions',
    allOf: ['officeEquipment.review'],
  },
  'GET /api/v1/office-equipment': { kind: 'permissions', allOf: ['officeEquipment.read'] },
  'POST /api/v1/office-equipment': { kind: 'permissions', allOf: ['officeEquipment.write'] },
  // Проекция для выбора предмета заявки (план `docs/office-equipment-request-subject-plan.md`, Р1).
  // Прав ДВА, и второе не декорация: по этой выдаче от трёх набранных символов виден весь активный
  // парк компании, и открывать его наблюдателю, который заявок не заводит, не за что.
  'GET /api/v1/office-equipment/selector': {
    kind: 'permissions',
    allOf: ['officeEquipment.read', 'serviceRequests.create'],
  },
  'GET /api/v1/office-equipment/selector/:id': {
    kind: 'permissions',
    allOf: ['officeEquipment.read', 'serviceRequests.create'],
  },
  'GET /api/v1/office-equipment/:id': { kind: 'permissions', allOf: ['officeEquipment.read'] },
  'PATCH /api/v1/office-equipment/:id': { kind: 'permissions', allOf: ['officeEquipment.write'] },
  'DELETE /api/v1/office-equipment/:id': { kind: 'permissions', allOf: ['officeEquipment.write'] },
  'GET /api/v1/office-equipment/:id/history': {
    kind: 'permissions',
    allOf: ['officeEquipment.read'],
  },
  'GET /api/v1/office-equipment/:id/history.xlsx': {
    kind: 'permissions',
    allOf: ['officeEquipment.read'],
  },
  // Три бизнес-проекции истории (план `docs/office-equipment-history-blocks-plan.md`, Р1). У блока
  // заявок прав ДВА: справочник открывает карточку, а ремонты по ней — свой модуль со своей
  // областью. Разойдись эти строки с ручками — блок отдавал бы заявки тому, кому модуль закрыт.
  'GET /api/v1/office-equipment/:id/requests': {
    kind: 'permissions',
    allOf: ['officeEquipment.read', 'serviceRequests.read'],
  },
  'GET /api/v1/office-equipment/:id/changes': {
    kind: 'permissions',
    allOf: ['officeEquipment.read'],
  },
  'GET /api/v1/office-equipment/:id/movements': {
    kind: 'permissions',
    allOf: ['officeEquipment.read'],
  },
  // Показания и события (план `docs/office-equipment-mail-telemetry-plan.md`, Р30): ЧТЕНИЕ блока
  // остаётся по `officeEquipment.read` — новое право `officeEquipment.telemetry` закрывает действия
  // очереди разбора, а не показания в карточке, открытой тем же читателям.
  'GET /api/v1/office-equipment/:id/telemetry': {
    kind: 'permissions',
    allOf: ['officeEquipment.read'],
  },
  // Очередь «Письма устройств» (Р30). Новое право закрывает и ДЕЙСТВИЯ, и само ЧТЕНИЕ: это
  // служебный экран, а не карточка — строка очереди несёт серийник, сетевое имя и адрес
  // неопознанного аппарата, то есть срез парка в обход области видимости карточек. Требование
  // `officeEquipment.read` объявлено в `PERMISSION_REQUIRES` и вторым членом здесь не повторяется.
  'GET /api/v1/device-mail/queue': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'GET /api/v1/device-mail/messages/:id/bind-targets': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'POST /api/v1/device-mail/messages/:id/bind': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'POST /api/v1/device-mail/messages/:id/reviewed': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'POST /api/v1/device-mail/messages/:id/reparse': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  // «Игнорировать» — выход для письма, которое разбирать не надо (§10). Право то же: отбрасывание
  // меняет статус, то есть выводит письмо и из очереди, и из отбора пачки, — это решение того же
  // порядка, что и привязка.
  'POST /api/v1/device-mail/messages/:id/ignore': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  // The list of unmatched reply letters (ADR 0258, the list section). The guard is the module's read
  // right, and it is only the first lock: the handler of every route asks `canHandleUnmatchedServiceMail`
  // (the administrator and «Ведение», never a contractor) before reading anything. A set code is not
  // a permission and the permission that fits (`serviceRequests.status`) is the contractor's too, so
  // the real door cannot be written as a right here; `access-conditions.test.ts` names the handler's
  // refusal (`selfRefusal`) and `service-reply-mail-letters.db.test.ts` proves who passes it.
  'GET /api/v1/service-reply-mail/letters/summary': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  'GET /api/v1/service-reply-mail/letters': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  'GET /api/v1/service-reply-mail/letters/:id': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  'POST /api/v1/service-reply-mail/letters/:id/attach': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  'POST /api/v1/service-reply-mail/letters/:id/discard': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  // Реестр ключей опознания аппарата: тот же служебный экран и то же право, что у очереди писем, —
  // предмет другой (привязки, а не письма), а срез парка строка несёт тот же.
  'GET /api/v1/device-mail/identities': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'POST /api/v1/device-mail/identities': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'GET /api/v1/device-mail/identities/targets': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'POST /api/v1/device-mail/identities/:id/revoke': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'POST /api/v1/device-mail/identities/:id/apply': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  // Правила разбора писем: чем вынимать ключ и показание. То же право — правило меняет то, как
  // портал читает письма всего парка, и это решение того же порядка, что привязка ключа.
  'GET /api/v1/device-mail/rules': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'POST /api/v1/device-mail/rules': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'PATCH /api/v1/device-mail/rules/:id': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'DELETE /api/v1/device-mail/rules/:id': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  'POST /api/v1/device-mail/rules/preview': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  // Письма на выбор для проверки правила. Право то же и по той же причине, что у очереди: строка
  // несёт тему и адрес отправителя аппарата, которого портал ещё не опознал, — то есть срез парка
  // в обход области видимости карточек.
  'GET /api/v1/device-mail/rules/samples': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  // Опрос аппаратов по сети (ADR 0205). То же право, что у очереди и правил: это снятие показаний
  // тем же кругом людей с тех же аппаратов. Область видимости карточек здесь ни при чём — цели
  // заданы настройкой окружения, а не справочником, и человек, которому телеметрия открыта,
  // опрашивает их все.
  'GET /api/v1/device-poll/targets': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  // Единственная ручка портала, которая ходит в сеть от имени сервера: право у неё то же, а
  // перечень адресов закрыт настройкой — из интерфейса адрес задать нельзя (ADR 0205, §Последствия).
  'POST /api/v1/device-poll/targets/:key/poll': {
    kind: 'permissions',
    allOf: ['officeEquipment.telemetry'],
  },
  // Перемещение — своё право (план `docs/office-equipment-move-from-request-plan.md`, Р1), и
  // единственная строка модуля, где ведение справочника ключом не служит: подтверждает переезд
  // тот, кто видел аппарат на месте. Требование `officeEquipment.read` объявлено в
  // `PERMISSION_REQUIRES` — перемещать вслепую нельзя, — а вот `write` требованием НЕ объявлен, и
  // в этом весь смысл: потребуй он его, круг держателей остался бы прежним.
  'POST /api/v1/office-equipment/:id/move': {
    kind: 'permissions',
    allOf: ['officeEquipment.move'],
  },
  'DELETE /api/v1/office-equipment/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'POST /api/v1/office-equipment/:id/restore': { kind: 'permissions', allOf: ['archive.restore'] },

  // ── Service requests ──
  // Permissions are cut by the sides of the process, not by HTTP verbs: `serviceRequests.estimate`
  // means "the service works on the request" (the estimate, submitting and reopening it, the
  // consumables list, closing the work), `serviceRequests.status` moves the request, and
  // `approveEstimate` signs the scope of work. The executor note route is gone (ADR 0141 release B):
  // the request chat replaced it and needs no permission of its own.
  //
  // There is ONE signature now: the IT approval was abolished (cycle simplification plan, Р10)
  // together with `PATCH /:id/it-approval`, so the manifest has no row for it. The
  // `serviceRequests.approveIt` permission was taken out of the issued sets by a separate release
  // (office-equipment profiles plan, Э9, migration E); it stays in the dictionary and in the
  // administrator matrix but opens no route from here.
  //
  // Executor routes are declared as a disjunction (`anyOf`): for a side it is its own permission,
  // for a named executor it is `serviceRequests.execute`, by which they are listed on the request.
  // The condition answers "may this subject reach the route at all"; whose move it is on the request
  // itself is decided by the contract predicate (`isServiceExecutor` and the Р11 action table), so a
  // holder of `execute` without an assignment is refused by it, not by the guard. The paragraph
  // deliberately gives no route count: it went stale on every module change, and
  // `access-manifest.test.ts` checks the correspondence anyway.
  'GET /api/v1/service-requests': { kind: 'permissions', allOf: ['serviceRequests.read'] },
  'POST /api/v1/service-requests': { kind: 'permissions', allOf: ['serviceRequests.create'] },
  'POST /api/v1/service-requests/_create-with-receipt': {
    kind: 'permissions',
    allOf: ['serviceRequests.create'],
  },
  'POST /api/v1/service-requests/_create-attempts/reconcile': {
    kind: 'authenticated',
    why: 'The receipt binds the original creator even if create permission was later revoked.',
  },
  // Кандидаты в поимённые исполнители: страж — право назначения, а не `users.manage`. Иначе поле
  // выбора заполнялось бы только у администратора портала, а у того, кто заявки распределяет,
  // оставалось бы пустым.
  'GET /api/v1/service-requests/executor-candidates': {
    kind: 'permissions',
    allOf: ['serviceRequests.assign'],
  },
  /*
   * МАССОВЫЕ ДЕЙСТВИЯ НАД ЗАЯВКАМИ (план `docs/office-equipment-bulk-actions-plan.md`, §6.4).
   *
   * Страж отвечает ровно на один вопрос: «бывает ли у этого субъекта хоть ОДНА пакетная операция».
   * Какая именно — решает `canRunServiceBulkOperation` в обработчике, а «на этой ли строке» —
   * доменный шаг; подменять один вопрос другим нельзя ни в какую сторону.
   *
   * МАНИФЕСТ ШИРЕ ДОПУСКА, и оба расхождения названы здесь, чтобы их не приняли за ошибку:
   *
   *   · `delete` он принимает — без него архивирование не прошло бы стража вовсе, — а продуктовый
   *     допуск `canUseServiceBulk` держателя ОДНОГО лишь `delete` отбивает: так закрыта находка
   *     Н11 плана, «заявителю массовые действия не показывать» строже одиночных прав;
   *   · `estimate` он не принимает вовсе — то же сужение, что и в Р5: массовый «Принять в работу»
   *     открыт только назначенным, потому что иначе держатель права на объём работ набрал бы
   *     полсотни чужих заявок и взял их в работу одним нажатием.
   */
  'POST /api/v1/service-requests/bulk': {
    kind: 'anyOf',
    anyOf: [
      'serviceRequests.assign',
      'serviceRequests.status',
      'serviceRequests.execute',
      'serviceRequests.hold',
      'serviceRequests.cancel',
      'serviceRequests.urgency',
      'serviceRequests.delete',
    ],
    why: 'девять операций одной ручкой: страж пускает к пачке, точное право спрашивает обработчик',
  },
  // Состояние пачки по ключу: ничего не меняет и отвечает только своему автору — область у него
  // не заявка, а `actor_user_id`, и чужой ключ получает 404.
  'GET /api/v1/service-requests/bulk/:key': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  'GET /api/v1/service-requests/:id': { kind: 'permissions', allOf: ['serviceRequests.read'] },
  /*
   * Срочность спрашивает своё право и в ОБЩЕЙ правке, а не только у своей ручки (план профилей
   * оргтехники, Р10; находка Н1). Прежде пара `isUrgent`/`urgencyReason` приезжала сюда вместе с
   * `serviceRequests.update` — то есть всякому, кто правит заявку: заявитель ставил себе «Срочная»
   * правкой собственной «Новой», а право срочности отбирало у него одну лишь ручку
   * `PATCH /:id/urgency`. Дверь была вторая, и закрыты обязаны быть обе.
   *
   * ПО ЭФФЕКТУ, А НЕ ПО ТЕЛУ, и это не оттенок. Форма правки шлёт пару ВСЕГДА
   * (`apps/web/src/pages/service/serviceRequestSubmit.ts:96-119`), потому что порознь её не
   * принимают ни схема, ни `CHECK` базы: «сняли флаг, забыли причину» — состояние, которого не
   * бывает. Условие «поле прислали» на такой форме означало бы «правку заявки закрыли правом
   * срочности целиком» — заявитель потерял бы и описание, и телефон, и заказчика, а не только
   * красную метку. Поэтому право спрашивается по РАЗНИЦЕ со строкой заявки: прислал то же, что
   * было, — решения об очереди не принимал.
   *
   * Снятие срочности при этом закрыто ровно так же, как постановка: снять — значит изменить флаг,
   * то есть эффект есть. Смысл прежней формулировки «по присутствию» («снятие — то же решение, что
   * и постановка») уцелел целиком, а её издержка — нет.
   *
   * ЗАВЕДЕНИЕ (`POST /api/v1/service-requests`) СРОЧНОСТЬ ТЕПЕРЬ ТОЖЕ СПРАШИВАЕТ (план
   * `docs/office-equipment-request-subject-plan.md`, Р9): прежняя формулировка «объявить срочность
   * при подаче — просьба заявителя» отменена заказчиком, и `isUrgent: true` без права отвечает 403 в
   * обработчике. Строка манифеста при этом остаётся простым `permissions`, и вот почему: условием
   * здесь ПАРА полей (`isUrgent` + `urgencyReason`, порознь их не принимает схема), а
   * `conditionalPermissions` подставляет в тело ровно одно поле — объявленное таким видом условие
   * упиралось бы в 400 схемы вместо 403 стража, то есть проверяло бы схему. Тем же — и по той же
   * причине — не объявлены два соседних условия этой ручки (`serviceRequests.createWithoutEquipment`
   * и `officeEquipment.propose`): все три живут в обработчике одним разбором предмета и доказываются
   * направленными db-тестами (`service-request-urgency.db.test.ts`,
   * `service-request-without-equipment.db.test.ts`, `service-request-candidate-intake.db.test.ts`).
   *
   * Считается разница в обработчике, по уже загруженной строке (`routes/service-requests.ts`), и
   * страж объявляет одно базовое право: сверять с фактом можно `baseAllOf`, а эффект телом запроса
   * не выражается вовсе — его доказывает направленный тест из `provenBy`.
   */
  'PATCH /api/v1/service-requests/:id': {
    kind: 'effectConditionalPermissions',
    baseAllOf: ['serviceRequests.update'],
    effectAllOf: ['serviceRequests.urgency'],
    effect: 'изменение флага срочности или её причины относительно строки заявки',
    provenBy: 'test/service-request-flow.db.test.ts',
  },
  'DELETE /api/v1/service-requests/:id': { kind: 'permissions', allOf: ['serviceRequests.delete'] },
  'PATCH /api/v1/service-requests/:id/accept': {
    kind: 'permissions',
    allOf: ['serviceRequests.status'],
  },
  'PATCH /api/v1/service-requests/:id/complete': {
    kind: 'anyOf',
    anyOf: ['serviceRequests.estimate', 'serviceRequests.execute', 'serviceRequests.status'],
    why: 'ordinary completion belongs to the executor; status permits only the explicit document override after a row-level check',
  },
  // Состав заявки на расходники заполняет ИСПОЛНИТЕЛЬ, а не заявитель (план упрощения цикла, Р15):
  // заявитель говорит словами («закончился чёрный тонер»), номенклатуру подбирает тот, кто повезёт.
  // Право поэтому сменилось с «заказчик, пока заявку никому не отдали» на пару стороны исполнителя.
  //
  // Пара — `estimate` + `execute`, и выбрана она НЕ по смыслу слова «смета». У сервисной компании
  // набор прав — `read`, `estimate`, `status`, `files` (роль `service` в
  // `packages/contracts/src/permissions.ts`), и ни `update`, ни `execute` в нём нет вовсе. Возьми мы
  // напрашивающуюся пару `update` + `execute`, назначенный подрядчик — то есть ровно тот, ради кого
  // ручка и переписывалась, — не смог бы заполнить состав ни одной веткой. `estimate` + `execute`
  // читается как «сторона исполнителя» — та же пара стоит у трёх ручек сметы и у `complete`.
  //
  // Заводить третье право под номенклатуру нельзя (Р17, §8 «Границы»): выданные наборы пришлось бы
  // переписывать ради названия. Назначение на ЭТУ заявку и здесь проверяет тело ручки
  // (`assertExecutorSide`), а страж только отсеивает посторонних.
  'PUT /api/v1/service-requests/:id/consumables': {
    kind: 'anyOf',
    anyOf: ['serviceRequests.estimate', 'serviceRequests.execute'],
    why: 'состав подбирает исполнитель: у стороны — право на объём работ, у поимённого — назначение',
  },
  // Правка факта выдачи (Р6). Дизъюнкция та же, что у статусных ходов исполнителя: у оператора
  // назначенного контрагента и у «Ведения» это `serviceRequests.status`, у поимённого исполнителя —
  // `serviceRequests.execute`. Отдельного права на списание нет: оно следствие закрытия заявки, а
  // не действие над складом (Р8), — иначе исполнитель без прав на справочник не смог бы закрыть
  // собственную заявку. Назначен ли субъект на ЭТУ заявку, решает обработчик
  // (`assertConsumableIssuer`), а не страж.
  'PATCH /api/v1/service-requests/:id/consumables/issued': {
    kind: 'anyOf',
    anyOf: ['serviceRequests.status', 'serviceRequests.execute'],
    why: 'выдачу отмечает исполнитель: у стороны — право хода, у поимённого — назначение',
  },
  'PATCH /api/v1/service-requests/:id/decline': {
    kind: 'anyOf',
    anyOf: ['serviceRequests.status', 'serviceRequests.execute'],
    why: 'ход исполнителя: у стороны — право хода, у поимённого — назначение',
  },
  'PUT /api/v1/service-requests/:id/estimate': {
    kind: 'anyOf',
    anyOf: ['serviceRequests.estimate', 'serviceRequests.execute'],
    why: 'работа исполнителя: у стороны — право на объём работ, у поимённого — назначение',
  },
  // Раскладка свободной записи по графам (план свободного объёма работ, Р2). ОДНО право, и НЕ
  // дизъюнкция стороны исполнителя, стоящая у всех соседних ручек объёма работ: здесь другая
  // работа и другой держатель. `serviceRequests.estimateRewrite` уходит в набор «Ведение» — оно
  // переносит присланный подрядчиком перечень в графы, — и по СОГЛАСОВАННОЙ ревизии эта дверь
  // переиздаёт документ: поднимает номер, снимает подпись и ставит новое предъявление. Припиши мы
  // сюда `estimate`/`execute`, исполнитель получил бы обход собственного замка «согласованный
  // состав не правится», причём тем же телом запроса, что у соседней ручки.
  'PUT /api/v1/service-requests/:id/estimate/breakdown': {
    kind: 'permissions',
    allOf: ['serviceRequests.estimateRewrite'],
  },
  // Согласование объёма работ (план упрощения цикла, Р3). Согласует НАЗНАЧЕННЫЙ сотрудник, а не
  // только «Ведение», — поэтому пара та же, что у `decline`: у стороны согласования это её
  // собственное право, у поимённого исполнителя — `serviceRequests.execute`, которым он значится в
  // заявке. Оставь мы один `approveEstimate`, назначенный сотрудник, ради которого правка и
  // делалась, упёрся бы в стража ещё до предиката.
  //
  // Назначение **на эту заявку** проверяет тело ручки, а не страж: держатель `execute` без строки в
  // заявке получает отказ от предиката (`canApproveServiceEstimate`), и это то же разделение труда,
  // что у прочих ручек исполнителя.
  'PATCH /api/v1/service-requests/:id/estimate/approval': {
    kind: 'anyOf',
    anyOf: ['serviceRequests.approveEstimate', 'serviceRequests.execute'],
    why: 'согласует назначенный сотрудник: у стороны — право согласования, у поимённого — назначение',
  },
  'PATCH /api/v1/service-requests/:id/estimate/reopen': {
    kind: 'anyOf',
    anyOf: ['serviceRequests.estimate', 'serviceRequests.execute'],
    why: 'работа исполнителя: у стороны — право на объём работ, у поимённого — назначение',
  },
  // Спор об освобождении от подписи (план освобождения от согласования, Р9): открывает и разрешает
  // тот, кто ведёт заявки, — тем же правом, что и распределяет их. Оператор подрядчика отбит
  // предикатами явно: спорить с собственным освобождением — не спор, а отмена задним числом.
  'PATCH /api/v1/service-requests/:id/estimate/dispute': {
    kind: 'permissions',
    allOf: ['serviceRequests.assign'],
  },
  'PATCH /api/v1/service-requests/:id/estimate/dispute/resolution': {
    kind: 'permissions',
    allOf: ['serviceRequests.assign'],
  },
  'PATCH /api/v1/service-requests/:id/estimate/submit': {
    kind: 'anyOf',
    anyOf: ['serviceRequests.estimate', 'serviceRequests.execute'],
    why: 'работа исполнителя: у стороны — право на объём работ, у поимённого — назначение',
  },
  'POST /api/v1/service-requests/:id/files': {
    kind: 'permissions',
    allOf: ['serviceRequests.files'],
  },
  'DELETE /api/v1/service-requests/:id/files/:fileId': {
    kind: 'permissions',
    allOf: ['serviceRequests.files'],
  },
  'GET /api/v1/service-requests/:id/history': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  /*
   * Обсуждение заявки (ADR 0141). Пять маршрутов, и НОВЫХ ПРАВ переписка не заводит вовсе (решение 4
   * ADR): все стоят на чтении модуля. Отдельное «право переписки» пришлось бы выдавать руками рядом
   * с правом видеть заявку, и первая же забытая выдача дала бы участника цикла, который заявку
   * ведёт, но написать по ней не может, — причём без единого следа в интерфейсе.
   *
   * Чтение ленты, курсор и счётчик — просто `serviceRequests.read`: текст реплик видят все, кому
   * видна заявка (адресат — пометка, а не ограничение видимости), а курсор прочтения есть даже у
   * наблюдателя, который писать не может.
   */
  'GET /api/v1/service-requests/:id/messages': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  /*
   * Отправка — условная, и условие у неё не право, а УЧАСТИЕ в разговоре: пишут стороны цикла и
   * автор заявки, остальные читают. Выразить это правом нельзя по построению — сторона считается из
   * фактов заявки (автор ли я, в области ли заказчика, назначен ли подрядчик, назван ли я поимённо),
   * а не из матрицы, — поэтому `conditionalAllOf` пуст, и это единственное такое место.
   *
   * Условие живёт в обработчике: `canWriteChat` внутри транзакции, под блокировкой заявки —
   * назначение и статус к моменту отправки успевают измениться. Отсюда `conditionDeclaredOnRoute:
   * false`: сверять с фактом можно только `baseAllOf`, а условную половину доказывают db-тесты
   * ленты (`service-request-chat.db.test.ts`) — 403 наблюдателю, 409 в закрытой заявке.
   */
  'POST /api/v1/service-requests/:id/messages': {
    kind: 'conditionalPermissions',
    baseAllOf: ['serviceRequests.read'],
    conditionalAllOf: [],
    conditionDeclaredOnRoute: false,
  },
  'POST /api/v1/service-requests/:id/messages/read': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  'POST /api/v1/service-requests/messages/read-all': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  'GET /api/v1/service-requests/unread-count': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  'GET /api/v1/service-requests/unread-list': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  /*
   * Заморозка и возврат: право спрашивает **обработчик** предикатом контрактов `canHoldService`
   * («есть `hold` **или** есть `status`»), а не страж. Дизъюнкции в манифесте нет и заводить её
   * ради двух маршрутов нельзя, поэтому условие маршрута — чтение модуля, а решение — за
   * обработчиком; его отказ проверяется сценарием `selfRefusal` в `access-conditions.test.ts`.
   *
   * Почему не `serviceRequests.hold` напрямую: до выката каталога наборов (В5) «Ведение» приходит
   * носителям надстройки `office_equipment_operator`, а права `hold` в ней нет — строгая проверка
   * отобрала бы заморозку у тех, кто ею пользуется сегодня.
   */
  'PATCH /api/v1/service-requests/:id/hold': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  'POST /api/v1/service-requests/:id/notify': {
    kind: 'permissions',
    allOf: ['serviceRequests.status'],
  },
  'DELETE /api/v1/service-requests/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'PATCH /api/v1/service-requests/:id/resume': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  'POST /api/v1/service-requests/:id/restore': { kind: 'permissions', allOf: ['archive.restore'] },
  'PATCH /api/v1/service-requests/:id/rework': {
    kind: 'permissions',
    allOf: ['serviceRequests.status'],
  },
  // «Решена» by hand (ADR 0257). The right only opens the handler: the contractor holds
  // `serviceRequests.status` too, and the side («Ведение» or the administrator, by the issued
  // profile) is asked by the handler before it reads the request.
  'PATCH /api/v1/service-requests/:id/resolve': {
    kind: 'permissions',
    allOf: ['serviceRequests.status'],
  },
  'PUT /api/v1/service-requests/:id/executors': {
    kind: 'permissions',
    allOf: ['serviceRequests.assign'],
  },
  'PATCH /api/v1/service-requests/:id/start': {
    kind: 'anyOf',
    anyOf: ['serviceRequests.status', 'serviceRequests.execute'],
    why: 'ход исполнителя: у стороны — право хода, у поимённого — назначение; «Ведение» берёт в работу руками (ADR 0257) тем же правом хода',
  },
  // The guard admits `status` OR the cancel right of its own (workflow-fixes plan Р2); which move
  // is allowed is decided inside by the corridor, and the cancel alone opens only the cancel arcs.
  'PATCH /api/v1/service-requests/:id/status': {
    kind: 'anyOf',
    anyOf: ['serviceRequests.status', 'serviceRequests.cancel'],
    why: 'отмена — своё право ИТ-службы, остальные ходы по статусам — право «Ведения»; какой именно, решает коридор',
  },
  // Срочность — своё право (Н12 плана переработки цикла): прежде флаг приходил вместе с
  // `serviceRequests.update`, то есть всякому, кто правит заявку, и составом набора его было не
  // отобрать ни у ИТ-службы, ни у заказчика.
  'PATCH /api/v1/service-requests/:id/urgency': {
    kind: 'permissions',
    allOf: ['serviceRequests.urgency'],
  },
  'GET /api/v1/service-requests/waiting-count': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },
  'GET /api/v1/service-requests/warranties': {
    kind: 'permissions',
    allOf: ['serviceRequests.read'],
  },

  // ── Механизация: аренда малой механизации (план `docs/mechanization-module-plan.md`) ──
  // Условных строк здесь нет ни одной, и это следствие Р19: всё, за чем стоят деньги, вынесено из
  // общей формы в свои ручки со своим правом. Договорённость правит `mechRequests.status` — тот же,
  // которым её и поставили; отметка выдачи и её снятие им же. Форма остаётся под `update`, и
  // спрашивать в ней второе право не за что: чужого действия она больше не несёт.
  //
  // Единственное исключение из «всё офисное — под `.status`» — продление: у него своё право
  // (диспетчер), потому что срок аренды не двигает заявку по циклу, а означает согласие платить
  // дальше (Р9). Спроси у него `.status` — и разведение прав перестало бы что-либо значить.
  'GET /api/v1/mech-requests': { kind: 'permissions', allOf: ['mechRequests.read'] },
  'GET /api/v1/mech-requests/summary': { kind: 'permissions', allOf: ['mechRequests.read'] },
  // Журнал закрытых аренд и его итог (Э3) — то же право, что у списка: журнал не второй способ
  // читать заявки, а тот же реестр с другого конца, и область у него та же самая. Выгрузка
  // отдельной строкой, но с тем же условием: файл собирается той же выборкой, и спрашивать за него
  // второе право значило бы, что портал показывает больше, чем отдаёт.
  'GET /api/v1/mech-requests/history': { kind: 'permissions', allOf: ['mechRequests.read'] },
  'GET /api/v1/mech-requests/history/summary': {
    kind: 'permissions',
    allOf: ['mechRequests.read'],
  },
  'GET /api/v1/mech-requests/history/export': {
    kind: 'permissions',
    allOf: ['mechRequests.read'],
  },
  'GET /api/v1/mech-requests/:id': { kind: 'permissions', allOf: ['mechRequests.read'] },
  'GET /api/v1/mech-requests/:id/history': { kind: 'permissions', allOf: ['mechRequests.read'] },
  'POST /api/v1/mech-requests': { kind: 'permissions', allOf: ['mechRequests.create'] },
  'POST /api/v1/mech-requests/_create-with-receipt': {
    kind: 'permissions',
    allOf: ['mechRequests.create'],
  },
  'POST /api/v1/mech-requests/_create-attempts/reconcile': {
    kind: 'authenticated',
    why: 'The receipt binds the original creator even if create permission was later revoked.',
  },
  // «Дублировать» — это заведение новой заявки, а не копия строки: право то же, и пара
  // «отдел — площадка» проверяется заново.
  'POST /api/v1/mech-requests/:id/duplicate': {
    kind: 'permissions',
    allOf: ['mechRequests.create'],
  },
  'POST /api/v1/mech-requests/:id/_duplicate-with-receipt': {
    kind: 'permissions',
    allOf: ['mechRequests.create'],
  },
  'POST /api/v1/mech-requests/:id/_duplicate-attempts/reconcile': {
    kind: 'authenticated',
    why: 'The receipt binds the original duplicator even if create permission was later revoked.',
  },
  'PATCH /api/v1/mech-requests/:id': { kind: 'permissions', allOf: ['mechRequests.update'] },
  'PATCH /api/v1/mech-requests/:id/deal': { kind: 'permissions', allOf: ['mechRequests.status'] },
  'PATCH /api/v1/mech-requests/:id/status': { kind: 'permissions', allOf: ['mechRequests.status'] },
  // The old immediate extension, kept only for tabs of bundles with contract 6 or older; release R2
  // removes the route and this line together (ADR 0171, stage 3; ADR 0226, S-21).
  'PATCH /api/v1/mech-requests/:id/extend': { kind: 'permissions', allOf: ['mechRequests.extend'] },
  // The extension visa (ADR 0171, stage 3): the dispatcher asks and withdraws (`.extend`), the
  // site's visa holder decides (`.approve`). "Is it this site's holder" is a question of the row
  // (`canApproveMechExtension`), not of the route.
  'POST /api/v1/mech-requests/:id/extension': {
    kind: 'permissions',
    allOf: ['mechRequests.extend'],
  },
  'PATCH /api/v1/mech-requests/:id/extension': {
    kind: 'permissions',
    allOf: ['mechRequests.approve'],
  },
  'DELETE /api/v1/mech-requests/:id/extension': {
    kind: 'permissions',
    allOf: ['mechRequests.extend'],
  },
  // The lessor invoice (plan `docs/mechanization-lessor-receipt-plan.md`, P5–P7): the office and the
  // lessor attach (`.lessorReceipt`), the request visa circle decides and waives (`.approve`). Whose
  // visa it is, and which rental is the lessor's, are questions of the row, not of the route.
  'POST /api/v1/mech-requests/:id/lessor-receipt': {
    kind: 'permissions',
    allOf: ['mechRequests.lessorReceipt'],
  },
  'PATCH /api/v1/mech-requests/:id/lessor-receipt': {
    kind: 'permissions',
    allOf: ['mechRequests.approve'],
  },
  'POST /api/v1/mech-requests/:id/lessor-receipt/waiver': {
    kind: 'permissions',
    allOf: ['mechRequests.approve'],
  },
  // The mechanization lessor's own reads (lessor receipt plan, P12): his rentals «В работе» in his
  // own DTO. The route asks only `.read`; that the caller is a mechanization lessor, and which
  // rentals are his, is asked by the handler — an office account gets 403, a foreign rental 404.
  'GET /api/v1/mech-requests/lessor-rentals': {
    kind: 'permissions',
    allOf: ['mechRequests.read'],
  },
  'GET /api/v1/mech-requests/lessor-rentals/:id': {
    kind: 'permissions',
    allOf: ['mechRequests.read'],
  },
  // Виза площадки и её отзыв — одной ручкой и своим правом (план
  // `docs/mechanization-approval-and-grants-plan.md`, Р1, Р3). Область считает предикат
  // `canApproveMechRequest` уже внутри: манифест отвечает за право, а «своя ли это заявка» —
  // вопрос строки, а не маршрута.
  'PATCH /api/v1/mech-requests/:id/approval': {
    kind: 'permissions',
    allOf: ['mechRequests.approve'],
  },
  'POST /api/v1/mech-requests/:id/issue': { kind: 'permissions', allOf: ['mechRequests.status'] },
  'POST /api/v1/mech-requests/:id/issue-revoke': {
    kind: 'permissions',
    allOf: ['mechRequests.status'],
  },
  'DELETE /api/v1/mech-requests/:id': { kind: 'permissions', allOf: ['mechRequests.delete'] },
  'POST /api/v1/mech-requests/:id/restore': { kind: 'permissions', allOf: ['archive.restore'] },
  'DELETE /api/v1/mech-requests/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  // Модели механизации — обычный справочник: читают под `directories.read`, ведут под
  // `directories.write`, сносят погашенное под `records.purge` (ADR 0060). Прав модуля механизации
  // здесь нет намеренно: справочник ведёт держатель справочников, а не тот, кто заводит заявки.
  'GET /api/v1/mech-models': { kind: 'permissions', allOf: ['directories.read'] },
  'POST /api/v1/mech-models': { kind: 'permissions', allOf: ['directories.write'] },
  'PATCH /api/v1/mech-models/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/mech-models/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },

  /*
   * Нормы расхода топлива (план `docs/fuel-norms-plan.md`, §5). Права — общие права модуля
   * справочников: своего волна не заводит, потому что у справочников они одни на весь раздел, а не
   * по вкладкам. Следствие названо в плане вслух: нормы правит всякий, кто ведёт любой справочник.
   *
   * Ручек «очистить» и «восстановить» здесь нет намеренно: снятие версии мягкое и необратимое по
   * устройству частичной уникальности (Р7б), а чистить нечего — норма не бумага, а число приказа.
   */
  'GET /api/v1/vehicle-fuel-norms': { kind: 'permissions', allOf: ['directories.read'] },
  'GET /api/v1/vehicle-fuel-norms/count': { kind: 'permissions', allOf: ['directories.read'] },
  'POST /api/v1/vehicle-fuel-norms': { kind: 'permissions', allOf: ['directories.write'] },
  'PATCH /api/v1/vehicle-fuel-norms/:id': { kind: 'permissions', allOf: ['directories.write'] },
  'DELETE /api/v1/vehicle-fuel-norms/:id': { kind: 'permissions', allOf: ['directories.write'] },
  /*
   * Настройки сверки — границы сезона и допуск (Р8). Чтение под правом справочников, а не показаний:
   * их читает окно норм. Сводке и карточке они приезжают ВМЕСТЕ с числами (Р12б), поэтому читателю
   * статистики это право не нужно.
   */
  'GET /api/v1/vehicle-fuel-norms/settings/current': {
    kind: 'permissions',
    allOf: ['directories.read'],
  },
  'PUT /api/v1/vehicle-fuel-norms/settings/current': {
    kind: 'permissions',
    allOf: ['directories.write'],
  },

  // ── Вывоз мусора ──
  // Два маршрута условные: назначить исполнителя прямо в форме заявки — то же назначение
  // оператора, что и `PATCH /:id/operator`, поэтому право спрашивается по факту присутствия поля.
  'GET /api/v1/waste-requests': { kind: 'permissions', allOf: ['wasteRequests.read'] },
  // Условие живёт в обработчике (`routes/waste-requests.ts`, `assertCan` после
  // `if (body.operatorCounterpartyId !== undefined)`), поэтому страж объявляет только базовое
  // право: сверять с фактом можно `baseAllOf`, условная половина — за сценариями перебора.
  // Схема заведения принимает `uuidSchema.optional()`, значит сценариев два: без поля и с
  // идентификатором. `null` Zod отклонит раньше всякой проверки права.
  'POST /api/v1/waste-requests': {
    kind: 'conditionalPermissions',
    baseAllOf: ['wasteRequests.create'],
    conditionalAllOf: [{ when: 'operatorCounterpartyId', allOf: ['wasteRequests.assignOperator'] }],
    conditionDeclaredOnRoute: false,
  },
  'POST /api/v1/waste-requests/_create-with-receipt': {
    kind: 'conditionalPermissions',
    baseAllOf: ['wasteRequests.create'],
    conditionalAllOf: [{ when: 'operatorCounterpartyId', allOf: ['wasteRequests.assignOperator'] }],
    conditionDeclaredOnRoute: false,
  },
  'POST /api/v1/waste-requests/_create-attempts/reconcile': {
    kind: 'authenticated',
    why: 'The receipt binds the original creator even if create permission was later revoked.',
  },
  // Журнал закрытых заявок — вкладка «История» (ADR 0135). Право то же, что у списка: закрытая
  // заявка — это те же сведения, по которым уже нечего решать, а границы видимости (свой объект,
  // свои заявки) журнал повторяет за списком.
  'GET /api/v1/waste-requests/history': { kind: 'permissions', allOf: ['wasteRequests.read'] },
  'GET /api/v1/waste-requests/history/summary': {
    kind: 'permissions',
    allOf: ['wasteRequests.read'],
  },
  // Вкладка «Статистика» (план `docs/waste-stats-tab-plan.md`, Р8): право то же, что у списка —
  // стоимость закрытия эта роль уже видит колонкой в журнале, и своё право означало бы, что
  // администратор обязан раздать его всем, кто и так видит те же деньги строкой ниже.
  //
  // Область манифест не описывает, как обычно: площадочную область ставит предикат внутри слоя, а
  // отказ роли от контрагента и кабинету работника живёт в обработчике (`assertWasteStatsAudience`)
  // — он не открывает маршрут, а закрывает свод площадок тому, кто видит модуль своими заявками.
  'GET /api/v1/waste-requests/stats': { kind: 'permissions', allOf: ['wasteRequests.read'] },
  // Capability negotiation (snow-removal plan, §3.5): what the serving API supports. The same read
  // right as the list — the answer only tells a portal which request shapes it may use, and every
  // request it then sends passes its own permission and scope checks.
  'GET /api/v1/waste-requests/capabilities': {
    kind: 'permissions',
    allOf: ['wasteRequests.read'],
  },
  'GET /api/v1/waste-requests/:id': { kind: 'permissions', allOf: ['wasteRequests.read'] },
  // То же условие у правки, но схема здесь `uuidSchema.nullable().optional()` — сценариев три:
  // без поля, с идентификатором и `null`. Снять назначенного исполнителя — такое же назначение,
  // и право спрашивается по `!== undefined`, а не по истинности значения.
  'PATCH /api/v1/waste-requests/:id': {
    kind: 'conditionalPermissions',
    baseAllOf: ['wasteRequests.update'],
    conditionalAllOf: [{ when: 'operatorCounterpartyId', allOf: ['wasteRequests.assignOperator'] }],
    conditionDeclaredOnRoute: false,
  },
  'DELETE /api/v1/waste-requests/:id': { kind: 'permissions', allOf: ['wasteRequests.delete'] },
  'PATCH /api/v1/waste-requests/:id/comment': {
    kind: 'permissions',
    allOf: ['wasteRequests.operatorComment'],
  },
  'GET /api/v1/waste-requests/:id/history': { kind: 'permissions', allOf: ['wasteRequests.read'] },
  'PATCH /api/v1/waste-requests/:id/operator': {
    kind: 'permissions',
    allOf: ['wasteRequests.assignOperator'],
  },
  'DELETE /api/v1/waste-requests/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'POST /api/v1/waste-requests/:id/restore': { kind: 'permissions', allOf: ['archive.restore'] },
  // Two sides hold the status door (snow-removal plan, §3.2): whoever drives the cycle
  // (`wasteRequests.status`) and the ticket reviewer, who places the terminal «Завершена» after
  // settling the paper and may lack the ordinary status right. Which move is open on the request is
  // the contract corridor's answer in the handler (`allowedStatusTransitions`), not this entry's.
  'PATCH /api/v1/waste-requests/:id/status': {
    kind: 'anyOf',
    anyOf: ['wasteRequests.status', 'wasteRequests.ticketReview'],
    why: 'The cycle is driven by the status right; the terminal move belongs to the ticket reviewer',
  },
  // Догрузка талонов к выполненной заявке (ADR 0189) — тем же правом, что и закрытие: бумагу
  // приносит тот, кто отмечает заявку выполненной. Соседняя ручка `POST .../:id/tickets` живёт под
  // правом разбора и делает другое — заводит РАСПОЗНАННЫЙ талон руками; здесь подшивается скан.
  'POST /api/v1/waste-requests/:id/ticket-files': {
    kind: 'permissions',
    allOf: ['wasteRequests.status'],
  },
  'GET /api/v1/waste-requests/present': { kind: 'permissions', allOf: ['wasteRequests.read'] },
  'GET /api/v1/waste-requests/present-groups': {
    kind: 'permissions',
    allOf: ['wasteRequests.read'],
  },
  'GET /api/v1/waste-requests/summary': { kind: 'permissions', allOf: ['wasteRequests.read'] },

  // ── Разбор талонов вывоза (ADR 0114, Р25, Р26) ──
  // Все под одним правом `wasteRequests.ticketReview`, и это не «право на модуль»: вешать разбор
  // на `wasteRequests.status` нельзя — оно есть у внешнего исполнителя, который талон и приносит,
  // и он закрывал бы замечания к собственной бумаге.
  //
  // Права мало: оно говорит, что человек разбирает талоны, но не говорит, ЧЬИ. Связь файла с
  // заявкой, `request_files.kind = 'ticket'`, живость файла, статус заявки и объектную с
  // операторской область проверяет каждый обработчик отдельно — из манифеста этого не видно, и
  // здесь стоит только право.
  'GET /api/v1/waste-requests/:id/tickets': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  'POST /api/v1/waste-requests/:id/tickets': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  'PATCH /api/v1/waste-requests/:id/tickets/:ticketId': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  'POST /api/v1/waste-requests/:id/tickets/:ticketId/confirm': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  // Кнопка «подтвердить сошедшееся» из строки списка (ADR 0155): то же право, что и у поштучного
  // подтверждения, — она делает ровно его, только пакетом и не открывая карточку.
  'POST /api/v1/waste-requests/:id/tickets/confirm-ready': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  'POST /api/v1/waste-requests/:id/tickets/:ticketId/dismiss': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  'POST /api/v1/waste-requests/:id/tickets/:ticketId/blind-check': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  'POST /api/v1/waste-requests/:id/blind-checks/:blindCheckId/arbitrate': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  'POST /api/v1/waste-requests/:id/checks/:checkCode/accept': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  'POST /api/v1/waste-requests/:id/ticket-files/:fileId/recognize': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  // Предложение перераспознавания (Р13): принять — это правка талона, отклонить — уборка строки.
  // Право то же: и то и другое делает разбирающий, и оба действия про распознанное.
  'POST /api/v1/waste-requests/:id/tickets/:ticketId/proposal/accept': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  'POST /api/v1/waste-requests/:id/tickets/:ticketId/proposal/dismiss': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  // Очередь заданий слепой перепроверки (Р31): своя работа того же человека, и право то же.
  // Значений в ответе нет ни одного — иначе слепота держалась бы вёрсткой.
  'GET /api/v1/waste-requests/ticket-blind-checks': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },
  // Состояние подсистемы: тем же правом, что и разбор. Доля отказов и срок молчания — сведения о
  // том, работает ли распознавание, и спрашивают их те же экраны (Р29).
  'GET /api/v1/waste-requests/ticket-recognition/health': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketReview'],
  },

  // ── Аудит распознавания талонов (ADR 0137, план аудита §4.1, §6) ──
  // Соседняя строка выше закрыта разбором, эта — своим правом, и разводит их не предмет, а
  // область: разбор вложен в заявку и проходит область объекта с оператором, а сводка считается
  // по всем площадкам сразу. Дай её `ticketReview` — и сквозная картина досталась бы всей
  // диспетчерской разом, мимо поимённой выдачи набора `waste_ticket_audit`.
  //
  // Чего манифест не показывает: область здесь не применяется вовсе — намеренно, а не по
  // недосмотру. Причина записана у самого маршрута (`routes/ticket-audit.ts`), и проверена она
  // запросом: `test/ticket-audit-route.db.test.ts`.
  'GET /api/v1/waste-requests/ticket-audit/summary': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketAudit'],
  },
  // Когорты (§5.2) закрыты тем же правом, что и сводка, и это не копия строки по инерции: экраны
  // читают одни и те же наблюдения, и разведи их права — держатель одного собрал бы картину
  // второго по разнице чисел, а запрет читался бы как соблюдённый.
  'GET /api/v1/waste-requests/ticket-audit/cohorts': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketAudit'],
  },
  // Лента (§5.3) и её выгрузка (§4.3) — тем же правом. У выгрузки соблазн развести права сильнее
  // всего: файл уносит из портала адреса площадок и фамилии правивших, и «пусть смотрят все, а
  // выгружает избранный» звучит осторожнее. Это было бы самообманом — лента отдаёт те же строки,
  // только страницами, и второе право отделяло бы кнопку от способа сделать то же руками. Учётным
  // событием выгрузка при этом остаётся: её пишет `audit_log` действием
  // `waste_request.ticket_audit_export`, и это единственная ручка раздела, которая вообще пишет.
  'GET /api/v1/waste-requests/ticket-audit/events': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketAudit'],
  },
  'GET /api/v1/waste-requests/ticket-audit/events.csv': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketAudit'],
  },
  // Точность среди неисправленных подтверждённых талонов (§5.5) — тем же правом. Соблазн отдать
  // её разбору силён: числа считаются по слепой перепроверке, а перепроверку делает как раз
  // держатель `ticketReview`. Но делает он одну бумагу, а экран показывает долю по всем сразу —
  // ту же сквозную картину, что и сводка, только с другой стороны. Разведи права — и держатель
  // разбора собрал бы недостающее из процента и знаменателя.
  'GET /api/v1/waste-requests/ticket-audit/blind': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketAudit'],
  },
  // Состояние подсистемы (§5.4) — правом АУДИТА, хотя строкой выше состоянием же закрыт разбор
  // (`ticket-recognition/health`). Двух строк здесь не по недосмотру: у ручек разный предмет.
  // Health отвечает разбирающему «работает ли прямо сейчас» и живёт в окне часа; эта отдаёт цену
  // работы по всему порталу — токены, очередь, отказы по кодам и размер журнала. Отдай её
  // `ticketReview` — расход на модель и глубина очереди достались бы всей диспетчерской разом,
  // мимо поимённой выдачи набора `waste_ticket_audit`.
  //
  // Периода ручка не принимает, и строгая схема отвергает его раньше стража: манифест этого не
  // показывает, потому что предмет манифеста — право, а не форма запроса. Проверено запросом:
  // `test/ticket-audit-route.db.test.ts`.
  'GET /api/v1/waste-requests/ticket-audit/operations': {
    kind: 'permissions',
    allOf: ['wasteRequests.ticketAudit'],
  },

  // ── Недельная заявка на технику ──
  // Своего права на статус у модуля нет: смену состояния ведёт `weeklyRequests.update`, визу —
  // `weeklyRequests.approve` у будущей недели и `waybills.correct` у просроченной (см. строку
  // `/approval` ниже: право выбирается по неделе, и потому спрашивается в обработчике).
  'POST /api/v1/weekly-vehicle-requests': { kind: 'permissions', allOf: ['weeklyRequests.create'] },
  'GET /api/v1/weekly-vehicle-requests/:id': {
    kind: 'permissions',
    allOf: ['weeklyRequests.read'],
  },
  'PATCH /api/v1/weekly-vehicle-requests/:id': {
    kind: 'permissions',
    allOf: ['weeklyRequests.update'],
  },
  /*
   * Решение по заявке закрыто чтением модуля, а само право визы спрашивает обработчик, и это
   * единственное место манифеста, где так сделано намеренно.
   *
   * Прав у визы два, и какое требуется, решает **неделя заявки** (ADR 0101,
   * `weeklyApprovalPermission`): у будущей — `weeklyRequests.approve`, у уже начавшейся или
   * прошедшей — право прошлого `waybills.correct`. Конъюнкцией это не пишется: жёсткое
   * `weeklyRequests.approve` на страже закрыло бы просроченную неделю ровно тому, кто её проводит
   * (диспетчеру), а жёсткое `waybills.correct` отняло бы обычную визу у руководителя строительства.
   * Условным правом (`conditionalPermissions`) — тоже: там право **добавляется** по полю тела, а
   * здесь оно **заменяется**, и решает это не тело, а неделя из шапки заявки.
   *
   * Что остаётся проверенным: без `weeklyRequests.read` маршрут не начинает работу вовсе, а оба
   * права визы вместе с областью площадки спрашивает `canApproveWeeklyRequest` первым делом в
   * обработчике. Доказывается это сценариями db-теста визы, а не перебором прав.
   */
  'POST /api/v1/weekly-vehicle-requests/:id/approval': {
    kind: 'permissions',
    allOf: ['weeklyRequests.read'],
  },
  // Предпросмотр проведения просроченной недели — под чтением карточки: понять, почему кнопка
  // недоступна, должен и тот, кто провести неделю не вправе. Отказ маршрута объяснил бы
  // отсутствие права, но не то, что делать дальше, — это отвечают поля ответа.
  'GET /api/v1/weekly-vehicle-requests/:id/correction': {
    kind: 'permissions',
    allOf: ['weeklyRequests.read'],
  },
  // Предпросмотр аннулирования — тем же приёмом и по той же причине (ADR 0218 решение 8).
  'GET /api/v1/weekly-vehicle-requests/:id/annul': {
    kind: 'permissions',
    allOf: ['weeklyRequests.read'],
  },
  /*
   * Аннулирование применённой недели (ADR 0218 решение 7) — второе и последнее место манифеста,
   * где право спрашивает обработчик, а страж ослаблен до чтения. Причина та же, что у визы: прав
   * два, и какое требуется, решает **ветвь операции**, а не тело запроса. Обычную неделю
   * аннулирует `weeklyRequests.approve` в области площадки либо `waybills.correct`; неделю, чьи
   * дни уже идут, — только право прошлого. Страж умеет конъюнкцию, и жёсткое право на нём
   * закрыло бы одну из ветвей ровно тому, кто её и исполняет.
   *
   * Что остаётся проверенным: без `weeklyRequests.read` маршрут не начинает работу, а право по
   * ветви и область спрашивает `canAnnulWeeklyRequest` вместе с `weeklyAnnulNeedsSiteScope` до
   * первой записи. Доказывается это сценариями db-теста аннулирования.
   */
  'POST /api/v1/weekly-vehicle-requests/:id/annul': {
    kind: 'permissions',
    allOf: ['weeklyRequests.read'],
  },
  // Preview of the return for re-approval (ADR 0219) — under reading the card, as the annulment
  // preview. It is the window's source for the holder of the right: why the command refuses now
  // (header, blocked rows, worked facts) is a property of the week, not of the right. The one reader
  // it is closed to is a lessor (403 in the handler): the plan lists the site's whole fleet.
  'GET /api/v1/weekly-vehicle-requests/:id/return': {
    kind: 'permissions',
    allOf: ['weeklyRequests.read'],
  },
  // The return itself has one right in both branches, so no handler-side exception is needed: the
  // guard carries it.
  'POST /api/v1/weekly-vehicle-requests/:id/return': {
    kind: 'permissions',
    allOf: ['weeklyRequests.read', 'waybills.correct'],
  },
  'GET /api/v1/weekly-vehicle-requests/:id/documents': {
    kind: 'permissions',
    allOf: ['weeklyRequests.read'],
  },
  'GET /api/v1/weekly-vehicle-requests/:id/history': {
    kind: 'permissions',
    allOf: ['weeklyRequests.read'],
  },
  'POST /api/v1/weekly-vehicle-requests/:id/status': {
    kind: 'permissions',
    allOf: ['weeklyRequests.update'],
  },
  // Подсказка по прошлой неделе — под правом заведения: её спрашивает форма новой заявки, и
  // читателю (`weeklyRequests.read`) она не нужна.
  'GET /api/v1/weekly-vehicle-requests/suggestion': {
    kind: 'permissions',
    allOf: ['weeklyRequests.create'],
  },

  // ── Заказ ТС ──
  // Часть маршрутов заявки живёт по правам рейсов, а не заявки: план по дням, водитель, рейсы и
  // листы показывают ФИО собственного парка и номера бланков, которых заказчику со стороны
  // объекта не видно (ADR 0037 п. 13), поэтому там `waybills.read`, а у действий над рейсом —
  // пара `waybills.read` + `vehicleRequests.status`, объявленная инлайн у каждого (ADR 0050 п. 11).
  'GET /api/v1/vehicle-requests': { kind: 'permissions', allOf: ['vehicleRequests.read'] },
  'POST /api/v1/vehicle-requests': { kind: 'permissions', allOf: ['vehicleRequests.create'] },
  'POST /api/v1/vehicle-requests/_create-with-receipt': {
    kind: 'permissions',
    allOf: ['vehicleRequests.create'],
  },
  'POST /api/v1/vehicle-requests/_create-attempts/reconcile': {
    kind: 'authenticated',
    why: 'The receipt binds the original creator even if create permission was later revoked.',
  },
  'GET /api/v1/vehicle-requests/:id': { kind: 'permissions', allOf: ['vehicleRequests.read'] },
  'PATCH /api/v1/vehicle-requests/:id': { kind: 'permissions', allOf: ['vehicleRequests.update'] },
  'DELETE /api/v1/vehicle-requests/:id': { kind: 'permissions', allOf: ['vehicleRequests.delete'] },
  'PATCH /api/v1/vehicle-requests/:id/approval': {
    kind: 'permissions',
    allOf: ['vehicleRequests.approve'],
  },
  'PATCH /api/v1/vehicle-requests/:id/assignment': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status'],
  },
  /*
   * Documents of a request (rental closing plan, D7). Reading is reading the request; adding and
   * removing is running it — the permission of the status corridor, which the lessor holds through
   * its counterparty type. The status corridor and «who added it» are checked inside, under the
   * request lock, and are not a route condition.
   */
  'GET /api/v1/vehicle-requests/:id/documents': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read'],
  },
  'POST /api/v1/vehicle-requests/:id/documents': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status'],
  },
  'DELETE /api/v1/vehicle-requests/:id/documents/:fileId': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status'],
  },
  // Working Sundays of a request (ADR 0246): read with the card, set by whoever assigns vehicles.
  'GET /api/v1/vehicle-requests/:id/working-days': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read'],
  },
  'PUT /api/v1/vehicle-requests/:id/working-days/:date': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status'],
  },
  /*
   * Предпросмотр смены техники (`docs/assignment-periods-plan.md` §8, «новая ручка у старой двери»).
   *
   * Право **то же самое**, что у самой двери, а не пара «видит заявку + видит бланки», которой
   * закрыты предпросмотры новых дверей истории. Разница по делу: у тех и боевая ручка требует
   * `waybills.read`, а эта — нет, и добавь мы второе право предпросмотру, просмотр последствий
   * оказался бы закрыт тому, кому открыта сама операция. После переключения чтения отпечаток
   * предпросмотра становится обязательным (Ж5, И5), то есть такая роль осталась бы без входа
   * вовсе. Коррекционные права здесь по той же причине, что и у соседей, не значатся: предпросмотр
   * ничего не пишет и ни одного номера не жжёт — он их только называет.
   */
  'POST /api/v1/vehicle-requests/:id/assignment/preview': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status'],
  },
  /*
   * История назначения — команда машиниста (`docs/assignment-periods-plan.md` §8, этап 3).
   *
   * Чтение и предпросмотр закрыты парой «видит заявку + видит бланки»: состав по датам показывает
   * фамилии парка и номера ЭСМ-2, и без `waybills.read` показывать его нечем. Боевая команда меняет
   * второе право на `vehicleRequests.status`: смотреть состав вправе тот, кто видит заявку, а
   * менять — тот, кто ведёт её состояние.
   *
   * Коррекционные права (`waybills.correct`, `waybills.correctBeyondLimit`) в манифест не попадают,
   * и это то же решение, что у визы недельной заявки выше: право спрашивает **обработчик**, потому
   * что нужно оно не всегда. Плановая смена машиниста с понедельника — обычная работа диспетчера, а
   * та же команда мартовской датой переоформляет выданную бумагу; исход считается под блокировкой
   * (Р32), из тела он не виден, и страж, потребовавший коррекционного права у всех, закрыл бы
   * обычную работу тому, кому она и поручена. Условным правом это тоже не пишется: там право
   * добавляется **по полю тела**, а здесь — по посчитанному исходу. Доказывается сценариями
   * db-теста команды (`test/assignment-crew.db.test.ts`).
   */
  'GET /api/v1/vehicle-requests/:id/assignment-changes': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read', 'waybills.read'],
  },
  'POST /api/v1/vehicle-requests/:id/assignment-changes': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status', 'waybills.read'],
  },
  'POST /api/v1/vehicle-requests/:id/assignment-changes/preview': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read', 'waybills.read'],
  },
  /*
   * Дверь ремонта истории (Р29) — безусловная пара та же, а всё остальное её условный контракт, и
   * ни одна его часть манифестом не выражается. `waybills.correct` и `correctBeyondLimit`
   * спрашиваются по посчитанному под блокировкой исходу (Р32), а не по полю тела. `archive.restore`
   * добавляется полем `restore`, но условным правом здесь тоже не пишется: манифест сверяется с
   * `guard.authz`, а это право спрашивает шаг 9 канона вместе с проверкой «а заявка вообще в
   * архиве». И, наконец, архивная заявка открывается **по идентификатору без `archive.read`**
   * (Ц3) — отступление, у которого в манифесте нет строки по построению: манифест описывает то,
   * что нужно, а не то, чего намеренно не спрашивают. Всё это доказывается сценариями
   * `test/assignment-repair.db.test.ts`.
   */
  'POST /api/v1/vehicle-requests/:id/assignment-changes/repair': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status', 'waybills.read'],
  },
  'POST /api/v1/vehicle-requests/:id/assignment-changes/repair/preview': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status', 'waybills.read'],
  },
  /*
   * Осмотр двери ремонта (подэтап 6a): «что чинить». Пара та же, что у остальных её ручек, хотя
   * ручка ничего не пишет: она показывает номера бланков и фамилии парка — ровно то, ради чего
   * `waybills.read` у двери и стоит, — а `vehicleRequests.status` держит её в одном ряду с
   * предпросмотром, чтобы окно не открывалось тому, кто всё равно не сможет нажать.
   */
  'GET /api/v1/vehicle-requests/:id/assignment-changes/repair/state': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status', 'waybills.read'],
  },
  /*
   * Периодная коррекция (Р7, Р10, Р11) — безусловная пара та же, а коррекционные права спрашивает
   * шаг 9 канона: коррекция отрезка, целиком лежащего в будущем, правит принятое решение
   * (`assignment_tail`) и `waybills.correct` не требует, а та же команда мартовской датой требует.
   * Из тела это не видно — исход считается под блокировкой (Р32). Предпросмотр читающий: смотреть
   * последствия вправе тот, кто видит заявку, а править — тот, кто ведёт её состояние.
   */
  'POST /api/v1/vehicle-requests/:id/assignment-changes/correction': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status', 'waybills.read'],
  },
  'POST /api/v1/vehicle-requests/:id/assignment-changes/correction/preview': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read', 'waybills.read'],
  },
  /*
   * Правка срока — своя дверь (Ж4, З5). Безусловная пара здесь другая, чем у соседних дверей
   * истории, и это по существу: срок — поле заявки, и правит его тот, кто правит заявку
   * (`vehicleRequests.update`, то же право, каким срок двигает широкий `PATCH /:id`), а не тот, кто
   * ведёт её состояние. `waybills.read` — за просмотр последствий: рабочий путь идёт через
   * предпросмотр, и роль без него упиралась бы в 403 посреди операции.
   *
   * Коррекционные права (`waybills.correct`, `waybills.correctBeyondLimit`) в манифест не попадают
   * по той же причине, что у соседей: исход считается под блокировкой (Р32, Е3) — продление вперёд
   * коррекции не требует, а сокращение, гасящее отработанную группу, требует, — и из тела он не
   * виден. Условным правом это не пишется: там право добавляется по полю тела, а здесь — по
   * посчитанному исходу. Доказывается сценариями `test/assignment-period.db.test.ts`.
   */
  'POST /api/v1/vehicle-requests/:id/period/preview': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read', 'waybills.read'],
  },
  'PATCH /api/v1/vehicle-requests/:id/period': {
    kind: 'permissions',
    allOf: ['vehicleRequests.update', 'waybills.read'],
  },
  /*
   * Закрытие фактической датой (план `docs/vehicle-request-actual-end-date-plan.md`, Р22) — две
   * строки одного вида, потому что вопрос у предпросмотра и боевого вызова один и тот же.
   *
   * Базовое право — `vehicleRequests.status`: закрытие это решение о ходе заявки, то же самое,
   * которым её закрывают сегодня статусной ручкой, а не правка заказа (`vehicleRequests.update`
   * есть у площадки, и подбор дверей по нему отдал бы ей закрытие).
   *
   * Второе право **условное, и условие здесь — эффект, а не поле тела**. `waybills.read` нужно
   * всем, кроме одной ветви: арендодатель закрывает свой заказ плановым сроком, бумаги не касается
   * вовсе и права на журнал листов не имеет (`COUNTERPARTY_TYPE_PERMISSIONS`). Напиши мы простую
   * пару `['vehicleRequests.status', 'waybills.read']` — закрылся бы его единственный коридор;
   * оставь один `status` — из машинного реестра пропало бы условное право, а он для того и заведён,
   * чтобы права читались из него, а не из кода. Телом ветвь не выражается: её считает сервер по
   * субъекту и арендодателю назначенной машины, под блокировкой, — значит и `conditionalPermissions`
   * (условие по присланному полю) здесь не годится.
   *
   * Спрашивает право сама дверь, и мест ровно три: предпросмотр после расчёта ветви, `authorize`
   * боевой команды и `authorizeRepeat` — последний обязателен, потому что повтор по ключу выходит
   * на шаге 2 канона и до `authorize` не доходит. Доказывает это `provenBy`: перебором прав такое
   * правило не проверить — структурная сверка «манифест ↔ факт» видит только базовую половину.
   */
  'POST /api/v1/vehicle-requests/:id/completion/preview': {
    kind: 'effectConditionalPermissions',
    baseAllOf: ['vehicleRequests.status'],
    effectAllOf: ['waybills.read'],
    effect: 'ветвь команды не `paperlessLessorCompletion`',
    provenBy: 'test/vehicle-request-completion.db.test.ts',
  },
  'POST /api/v1/vehicle-requests/:id/completion': {
    kind: 'effectConditionalPermissions',
    baseAllOf: ['vehicleRequests.status'],
    effectAllOf: ['waybills.read'],
    effect: 'ветвь команды не `paperlessLessorCompletion`',
    provenBy: 'test/vehicle-request-completion.db.test.ts',
  },
  'GET /api/v1/vehicle-requests/:id/days': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read'],
  },
  /*
   * Пачка дней «4-П на весь период» (ADR 0207) — та же пара, что у подённой двери, и третьего
   * права здесь нет намеренно. `waybills.correct` спрашивается не стражем, а `backdateGuard`
   * внутри — по каждому дню срока и от общей даты: поставь его на маршрут, и пачка на будущий
   * срок стала бы недоступна всем, кроме коррекционных ролей, а глубина (`correctBeyondLimit`)
   * из тела запроса не видна вовсе.
   */
  'POST /api/v1/vehicle-requests/:id/days/batch': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'POST /api/v1/vehicle-requests/:id/days/:date/route': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'DELETE /api/v1/vehicle-requests/:id/days/:date/route': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'GET /api/v1/vehicle-requests/:id/driver': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read'],
  },
  /*
   * Досрочное завершение: два предпросмотра последствий (план
   * `docs/vehicle-request-actual-end-date-plan.md`, Р22, Р26, этап Э10). Боевые маршруты ниже
   * прежние и свои строки уже имеют.
   *
   * Строки ПРОСТЫЕ, а не условные, — в отличие от соседнего закрытия фактической датой, и причин
   * тому три. Тело ответа одно на всех и **обезличено** (Р26): числа, даты и требования, без
   * номеров бланков и фамилий, — поэтому `waybills.read` здесь не спрашивается ни у кого, включая
   * администратора, у которого оно есть. Права ни одной ветви не растут (Р19): предпросмотр
   * доступен ровно тому, кто вызовет ту же ветвь боевым запросом. А объектная и административная
   * граница визы живёт в `canApproveRequest` — там же, где у боевой ручки решения, — и реестр её
   * не дублирует: манифест описывает «что нужно, чтобы обработчик начал работать», а не «над
   * какими строками».
   */
  'POST /api/v1/vehicle-requests/:id/early-end/preview': {
    kind: 'permissions',
    allOf: ['vehicleRequests.update'],
  },
  'POST /api/v1/vehicle-requests/:id/early-end/decision/preview': {
    kind: 'permissions',
    allOf: ['vehicleRequests.approve'],
  },
  'POST /api/v1/vehicle-requests/:id/early-end': {
    kind: 'permissions',
    allOf: ['vehicleRequests.update'],
  },
  'PATCH /api/v1/vehicle-requests/:id/early-end': {
    kind: 'permissions',
    allOf: ['vehicleRequests.approve'],
  },
  'DELETE /api/v1/vehicle-requests/:id/early-end': {
    kind: 'permissions',
    allOf: ['vehicleRequests.update'],
  },
  'POST /api/v1/vehicle-requests/:id/esm2': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'GET /api/v1/vehicle-requests/:id/history': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read'],
  },
  'DELETE /api/v1/vehicle-requests/:id/purge': { kind: 'permissions', allOf: ['records.purge'] },
  'GET /api/v1/vehicle-requests/:id/relocations': { kind: 'permissions', allOf: ['waybills.read'] },
  'POST /api/v1/vehicle-requests/:id/relocations': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'PATCH /api/v1/vehicle-requests/:id/request-type': {
    kind: 'permissions',
    allOf: ['vehicleRequests.update'],
  },
  'POST /api/v1/vehicle-requests/:id/restore': { kind: 'permissions', allOf: ['archive.restore'] },
  // The rollback preview (ADR 0211) is under the door's own right and nothing more: the rollback
  // comes in grants without the waybill journal, so `waybills.read` here would hide the preview
  // from exactly the holder who needs it. Sheet numbers inside the answer are gated separately.
  'POST /api/v1/vehicle-requests/:id/rollback/preview': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status'],
  },
  'GET /api/v1/vehicle-requests/:id/route-prefill': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  // A freight request's recorded stop times and its share of the route (readings-shifts-merge
  // plan §8): read like the shift table — the request's own right, the driver diagnostics inside
  // gated by `vehicleReadings.read` (D10).
  'GET /api/v1/vehicle-requests/:id/route-time': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read'],
  },
  'GET /api/v1/vehicle-requests/:id/shifts': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read'],
  },
  'PUT /api/v1/vehicle-requests/:id/shifts/:date': {
    kind: 'permissions',
    allOf: ['vehicleRequests.update'],
  },
  'DELETE /api/v1/vehicle-requests/:id/shifts/:date': {
    kind: 'permissions',
    allOf: ['vehicleRequests.update'],
  },
  // Не `update`, хотя соседние ручки смен — под ним: подпись объекта под днём работы принимает
  // тот, кто мог бы эту заявку завести (ADR 0025 п. 6), — заказчик, а не тот, кто её правит.
  'POST /api/v1/vehicle-requests/:id/shifts/:date/approval': {
    kind: 'permissions',
    allOf: ['vehicleRequests.create'],
  },
  'PATCH /api/v1/vehicle-requests/:id/status': {
    kind: 'permissions',
    allOf: ['vehicleRequests.status'],
  },
  'POST /api/v1/vehicle-requests/:id/status/preview': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'GET /api/v1/vehicle-requests/:id/waybills': { kind: 'permissions', allOf: ['waybills.read'] },
  'GET /api/v1/vehicle-requests/feed': { kind: 'permissions', allOf: ['vehicleRequests.read'] },
  'GET /api/v1/vehicle-requests/history': { kind: 'permissions', allOf: ['vehicleRequests.read'] },
  'GET /api/v1/vehicle-requests/history/summary': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read'],
  },
  'GET /api/v1/vehicle-requests/on-site': { kind: 'permissions', allOf: ['vehicleRequests.read'] },
  'GET /api/v1/vehicle-requests/on-site/summary': {
    kind: 'permissions',
    allOf: ['vehicleRequests.read'],
  },
  'GET /api/v1/vehicle-requests/summary': { kind: 'permissions', allOf: ['vehicleRequests.read'] },

  // ── Рейсы и точки маршрута ──
  // Общий страж модуля — пара `waybills.read` + `vehicleRequests.status`; три ручки коррекции
  // задним числом добавляют к ней `waybills.correct` (ADR 0101). Глубину коррекции
  // (`waybills.correctBeyondLimit`) страж не решает — она зависит от даты рейса.
  'GET /api/v1/vehicle-routes': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'POST /api/v1/vehicle-routes': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'GET /api/v1/vehicle-routes/:id': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'PATCH /api/v1/vehicle-routes/:id': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'DELETE /api/v1/vehicle-routes/:id': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'GET /api/v1/vehicle-routes/:id/correction': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status', 'waybills.correct'],
  },
  'POST /api/v1/vehicle-routes/:id/correction': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status', 'waybills.correct'],
  },
  'POST /api/v1/vehicle-routes/:id/correction/transfer': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status', 'waybills.correct'],
  },
  'PUT /api/v1/vehicle-routes/:id/order': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'POST /api/v1/vehicle-routes/:id/points': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'PATCH /api/v1/vehicle-routes/:id/points/:pointId': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'DELETE /api/v1/vehicle-routes/:id/points/:pointId': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'PUT /api/v1/vehicle-routes/:id/points/:pointId/roles/order': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'POST /api/v1/vehicle-routes/:id/points/:pointId/split': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'POST /api/v1/vehicle-routes/:id/points/merge': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'PUT /api/v1/vehicle-routes/:id/points/order': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'POST /api/v1/vehicle-routes/:id/requests': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'DELETE /api/v1/vehicle-routes/:id/requests/:requestId': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'POST /api/v1/vehicle-routes/:id/waybill': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },
  'GET /api/v1/vehicle-routes/suggest': {
    kind: 'permissions',
    allOf: ['waybills.read', 'vehicleRequests.status'],
  },

  // ── Путевые листы ──
  'GET /api/v1/waybills': { kind: 'permissions', allOf: ['waybills.read'] },
  'GET /api/v1/waybills/:id': { kind: 'permissions', allOf: ['waybills.read'] },
  'POST /api/v1/waybills/:id/cancel': { kind: 'permissions', allOf: ['waybills.cancel'] },
  'GET /api/v1/waybills/:id/export': { kind: 'permissions', allOf: ['waybills.read'] },
  'POST /api/v1/waybills/:id/files': { kind: 'permissions', allOf: ['waybills.files'] },
  'DELETE /api/v1/waybills/:id/files/:fileId': { kind: 'permissions', allOf: ['waybills.files'] },
  'GET /api/v1/waybills/:id/print': { kind: 'permissions', allOf: ['waybills.read'] },
  // `POST` ради списка листов в теле, а действие — чтение: право то же, что у печати одного.
  'POST /api/v1/waybills/print-batch': { kind: 'permissions', allOf: ['waybills.read'] },

  // ── Гараж (ADR 0076) ──
  'GET /api/v1/garage/drivers': { kind: 'permissions', allOf: ['garage.read'] },
  'GET /api/v1/garage/drivers/summary': { kind: 'permissions', allOf: ['garage.read'] },
  // The month of one driver of the list: the same permission and the same people as the list.
  'GET /api/v1/garage/drivers/:personId/schedule': { kind: 'permissions', allOf: ['garage.read'] },
  'GET /api/v1/garage/vehicles': { kind: 'permissions', allOf: ['garage.read'] },
  'GET /api/v1/garage/vehicles/summary': { kind: 'permissions', allOf: ['garage.read'] },

  // ── Кабинет водителя (ADR 0102/0103) ──
  // Права `driverCabinet.*` невыдаваемые (ADR 0106): они приходят только с ролью `driver`.
  'GET /api/v1/driver/assignment': { kind: 'permissions', allOf: ['driverCabinet.read'] },
  'GET /api/v1/driver/reports/:date': { kind: 'permissions', allOf: ['driverCabinet.read'] },
  'POST /api/v1/driver/reports/:date/open': {
    kind: 'permissions',
    allOf: ['driverCabinet.submit'],
  },
  'POST /api/v1/driver/reports/:date/submit': {
    kind: 'permissions',
    allOf: ['driverCabinet.submit'],
  },

  // ── Показания одометра: приём и статистика ──
  /**
   * Выгрузки (план «Показания техники», Р18): одна ручка на шесть книг, вариант параметром.
   * Условие — то же чтение показаний: выгружают ровно то, что видят на экране. Колонки ТО в
   * варианте «Срез на дату» приходят под `vehicleMaintenance.read` уже внутри обработчика (Р14а),
   * и правом маршрута это право не является: без него книга просто идёт без колонок ТО.
   */
  'GET /api/v1/vehicle-readings/export': {
    kind: 'permissions',
    allOf: ['vehicleReadings.read'],
  },
  /**
   * The readings report of the administration (ADR 0240). Its own right, not a duplicate of the
   * export above: that one gives what is open on the garage screen, this one the whole fleet by
   * request days for an arbitrary period, with names — it takes data out. Request reading is part
   * of the condition because the rows are requests; the handler then refuses a narrow area
   * (`assertWholeOrganizationScope`), which no permission expresses.
   */
  'GET /api/v1/vehicle-readings/admin-export': {
    kind: 'permissions',
    allOf: ['vehicleReadings.export', 'vehicleRequests.read'],
  },
  'POST /api/v1/vehicle-readings/items/:id/rebase': {
    kind: 'permissions',
    allOf: ['vehicleReadings.write'],
  },
  'GET /api/v1/vehicle-readings/intake': {
    kind: 'permissions',
    allOf: ['vehicleReadings.read'],
  },
  'GET /api/v1/vehicle-readings/journal/:vehicleId': {
    kind: 'permissions',
    allOf: ['vehicleReadings.read'],
  },
  'GET /api/v1/vehicle-readings/reports/:id': {
    kind: 'permissions',
    allOf: ['vehicleReadings.read'],
  },
  'POST /api/v1/vehicle-readings/reports/accept-batch': {
    kind: 'permissions',
    allOf: ['vehicleReadings.write'],
  },
  'POST /api/v1/vehicle-readings/reports/:id/accept': {
    kind: 'permissions',
    allOf: ['vehicleReadings.write'],
  },
  'POST /api/v1/vehicle-readings/reports/:id/discrepancies': {
    kind: 'permissions',
    allOf: ['vehicleReadings.write'],
  },
  'GET /api/v1/vehicle-readings/reports/:personId/:date': {
    kind: 'permissions',
    allOf: ['vehicleReadings.read'],
  },
  'POST /api/v1/vehicle-readings/reports/:personId/:date/open': {
    kind: 'permissions',
    allOf: ['vehicleReadings.write'],
  },
  'POST /api/v1/vehicle-readings/reports/:personId/:date/submit': {
    kind: 'permissions',
    allOf: ['vehicleReadings.write'],
  },
  'PATCH /api/v1/vehicle-readings/shift-order': {
    kind: 'permissions',
    allOf: ['vehicleReadings.write'],
  },
  'GET /api/v1/vehicle-readings/stats': { kind: 'permissions', allOf: ['vehicleReadings.read'] },
  'GET /api/v1/vehicle-readings/stats/export': {
    kind: 'permissions',
    allOf: ['vehicleReadings.read'],
  },
  'GET /api/v1/vehicle-readings/vehicles/:id/card': {
    kind: 'permissions',
    allOf: ['vehicleReadings.read'],
  },

  // ── Сводная аналитика по заказчикам (`docs/analytics-summary-export-plan.md`) ──
  //
  // Право своё — `analytics.export`, и требований у него нет намеренно (Р2): свод сводит заказ
  // техники, вывоз мусора и механизацию, и требование читать все три модуля закрыло бы его
  // финансовой службе, ради которой он и заводится. Персональных данных в ответе нет вовсе —
  // объекты, техника, количества и деньги.
  //
  // Область манифест, как обычно, не описывает: требование «вся организация» (Р3) проверяется в
  // самом обработчике — оно не открывает маршрут, а отказывает держателю права с узкой областью,
  // чтобы свод не приходил молча усечённым.
  'GET /api/v1/analytics/summary': { kind: 'permissions', allOf: ['analytics.export'] },
  'GET /api/v1/analytics/export': { kind: 'permissions', allOf: ['analytics.export'] },

  // ── Auto-part receipts and receipt-backed warehouse (ADR 0216) ──
  //
  // Read operations use the broad `garage.read` permission because receipts, warehouse balances,
  // vehicle spending, and the monthly report are facets of the same garage accounting record.
  // Creating an application document changes the derived warehouse balance, so it is protected by
  // `autoParts.manage`; the balance itself is never edited directly.
  //
  // Permanent receipt deletion keeps the non-grantable `autoParts.delete` permission. Both write
  // permissions require `garage.read`, so nobody can manage records hidden from them.
  'GET /api/v1/auto-part-receipts': { kind: 'permissions', allOf: ['garage.read'] },
  'GET /api/v1/auto-part-receipts/summary': { kind: 'permissions', allOf: ['garage.read'] },
  'GET /api/v1/auto-part-receipts/warehouse': { kind: 'permissions', allOf: ['garage.read'] },
  'GET /api/v1/auto-part-receipts/warehouse/export': {
    kind: 'permissions',
    allOf: ['garage.read'],
  },
  'GET /api/v1/auto-part-receipts/vehicles/snapshot': {
    kind: 'permissions',
    allOf: ['garage.read'],
  },
  'GET /api/v1/auto-part-receipts/vehicles/:id': { kind: 'permissions', allOf: ['garage.read'] },
  'GET /api/v1/auto-part-receipts/:id': { kind: 'permissions', allOf: ['garage.read'] },
  'POST /api/v1/auto-part-receipts': { kind: 'permissions', allOf: ['autoParts.manage'] },
  'PATCH /api/v1/auto-part-receipts/:id': { kind: 'permissions', allOf: ['autoParts.manage'] },
  'POST /api/v1/auto-part-receipts/warehouse/lines/:lineId/applications': {
    kind: 'permissions',
    allOf: ['autoParts.manage'],
  },
  // A deletion mark is a reversible management action; permanent deletion remains separate.
  'POST /api/v1/auto-part-receipts/:id/deletion-mark': {
    kind: 'permissions',
    allOf: ['autoParts.manage'],
  },
  'DELETE /api/v1/auto-part-receipts/:id/deletion-mark': {
    kind: 'permissions',
    allOf: ['autoParts.manage'],
  },
  'DELETE /api/v1/auto-part-receipts/:id': { kind: 'permissions', allOf: ['autoParts.delete'] },
  /*
   * Чтение скана моделью (план `docs/auto-part-receipt-ocr-plan.md`, Р5). Право то же, что у
   * ведения чеков: распознавание — способ заполнить форму, а не отдельная работа, и новых прав
   * выпуск не заводит. «Чей это файл» правом не выражается вовсе и проверяется сервисом:
   * непривязанный скан читает загрузивший, подшитый — тот, кому виден сам чек.
   */
  'POST /api/v1/auto-part-receipts/scans/:fileId/recognize': {
    kind: 'permissions',
    allOf: ['autoParts.manage'],
  },
  'GET /api/v1/auto-part-receipts/scans/:fileId/recognition': {
    kind: 'permissions',
    allOf: ['autoParts.manage'],
  },
  'GET /api/v1/auto-part-receipts/recognition/health': {
    kind: 'permissions',
    allOf: ['autoParts.manage'],
  },

  // ── Техническое обслуживание ──
  //
  // Все ручки акта — простой вид `permissions`, и это состояние ПОСЛЕ заморозки склада (план
  // `docs/auto-part-receipts-plan.md`, Р2, Р3). До неё три из них стояли под условием по ЭФФЕКТУ:
  // акт был основанием складского расхода, и ненулевая разница строк требовала `autoParts.stock`
  // сверх права на акт. Строк расхода у акта больше нет вовсе — второе право спрашивать не за что,
  // и `vehicleMaintenance.write` снова единственная дверь ко всем трём.
  //
  // `DELETE` условия не имеет и не имел: акт с историческими движениями склада не удаляется вовсе
  // — ни с правом, ни без него (409 маршрута и `RESTRICT` журнала).
  'PATCH /api/v1/vehicle-maintenance/:id': {
    kind: 'permissions',
    allOf: ['vehicleMaintenance.write'],
  },
  'POST /api/v1/vehicle-maintenance/:id/void': {
    kind: 'permissions',
    allOf: ['vehicleMaintenance.write'],
  },
  'DELETE /api/v1/vehicle-maintenance/:id': {
    kind: 'permissions',
    allOf: ['vehicleMaintenance.write'],
  },
  'GET /api/v1/vehicle-maintenance/snapshot': {
    kind: 'permissions',
    allOf: ['vehicleMaintenance.read'],
  },
  'POST /api/v1/vehicle-maintenance/vehicles/:id': {
    kind: 'permissions',
    allOf: ['vehicleMaintenance.write'],
  },
  'GET /api/v1/vehicle-maintenance/vehicles/:id/history': {
    kind: 'permissions',
    allOf: ['vehicleMaintenance.read'],
  },
  'GET /api/v1/vehicle-maintenance/vehicles/:id/summary': {
    kind: 'permissions',
    allOf: ['vehicleMaintenance.read'],
  },

  // ── Файлы: доступ по самой записи, а не по роли ──
  // Право на файл выводится из связанной заявки: кому видна заявка, тому виден и её файл.
  // Перебором прав это не проверяется, поэтому четыре маршрута объявлены `handlerAuthorized` —
  // и остаются перечислимыми: `route-authorization.test.ts` держит инвариант «`handler:` бывает
  // только у файлов», а само правило доказывает `test/file-access.test.ts`.
  //
  // Карантин — исключение из этого правила, и потому он обычное право: запирают файл НЕ по той
  // заявке, к которой он подшит, а по инциденту с его содержимым (план
  // `docs/office-equipment-on-site-and-invoice-estimate-plan.md`, Р6, п. 4). Видимость заявки тут
  // не критерий вовсе — карантин закрывает содержимое всем, включая автора загрузки, — и оба
  // маршрута закрыты статическим стражем, который перебор прав проверяет обычным порядком.
  'DELETE /api/v1/files/:id': {
    kind: 'handlerAuthorized',
    why: 'файл виден тому, кому видна связанная заявка',
    provenBy: 'test/file-access.test.ts',
  },
  'POST /api/v1/files/:id/complete': {
    kind: 'handlerAuthorized',
    why: 'файл виден тому, кому видна связанная заявка',
    provenBy: 'test/file-access.test.ts',
  },
  'GET /api/v1/files/:id/download': {
    kind: 'handlerAuthorized',
    why: 'файл виден тому, кому видна связанная заявка',
    provenBy: 'test/file-access.test.ts',
  },
  'POST /api/v1/files/upload-session': {
    kind: 'handlerAuthorized',
    why: 'файл виден тому, кому видна связанная заявка',
    provenBy: 'test/file-access.test.ts',
  },
  // Постановка и снятие — одно право на обе стороны намеренно: запирать, не видя содержимого,
  // значит запирать наугад, а пара «закрыть может один, открыть другой» теряет документ
  // (довод целиком — у самого права в `packages/contracts/src/permissions.ts`).
  'POST /api/v1/files/:id/quarantine': {
    kind: 'permissions',
    allOf: ['files.quarantineAudit'],
  },
  'POST /api/v1/files/:id/quarantine/release': {
    kind: 'permissions',
    allOf: ['files.quarantineAudit'],
  },
} as const satisfies Record<RouteKey, AccessCondition>;

/** Ключи манифеста как литеральный union — чтобы ссылка на маршрут не разъезжалась молча. */
export type ManifestRouteKey = keyof typeof ACCESS_MANIFEST;

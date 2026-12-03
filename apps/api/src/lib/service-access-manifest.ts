import type { HttpMethod } from './access-manifest';

/**
 * Манифест ОБЛАСТИ и СТОРОНЫ маршрутов заявок на обслуживание оргтехники — вторая ось ожидания,
 * рядом с манифестом прав (`access-manifest.ts`).
 *
 * ЗАЧЕМ ВТОРОЙ ФАЙЛ, ЕСЛИ МАНИФЕСТ ДОСТУПА УЖЕ ЕСТЬ. Тот описывает ровно одно: «что нужно, чтобы
 * обработчик вообще начал работать», и прямо оговаривает, что область видимости и проверки внутри
 * обработчика в него не входят. Именно там, где живут находки аудита Н1–Н4, доказательства и нет:
 * ни один тест не утверждает, что у ручки `X` стоит проверка области, а у ручки `Y` — сторона
 * (находка Н5 плана `docs/office-equipment-executor-access-audit-plan.md`). Дописать поля в
 * `AccessCondition` нельзя: условие маршрута — свойство ВСЕГО портала, а область и сторона —
 * понятия этого модуля, и третье поле у трёхсот чужих строк означало бы «не применимо» в двухстах
 * девяноста из них.
 *
 * ЧТО ЗДЕСЬ НЕ ОПИСЫВАЕТСЯ: право маршрута. Оно живёт в `ACCESS_MANIFEST` и сверяется своим тестом;
 * повтори мы его здесь — получили бы два ожидания одного факта, и первая же правка одного из них
 * разошлась бы со вторым молча.
 *
 * ПОЧЕМУ В `src`, А НЕ РЯДОМ С ТЕСТОМ: та же причина, что у манифеста прав, — `apps/api/tsconfig.json`
 * не включает каталог `test/`, и ожидание, положенное туда, перестало бы быть типизированным: ни
 * опечатка в имени предиката, ни ключ чужого модуля не поймались бы компилятором.
 *
 * ЭТАП Э1 ЗАФИКСИРОВАЛ СТАТУС-КВО И НИЧЕГО НЕ ЧИНИЛ. Строки были написаны по тогдашнему коду вместе
 * с его дырами: `POST /:id/files` объявлялась `side: 'any'`, потому что стороны не спрашивала вовсе
 * (находка Н2), а `DELETE /:id/purge` — `scope: 'none'`, потому что области у общей ручки удаления
 * насовсем нет (Н8). Первая строка изменилась на Э5 вместе с кодом (`side: 'executor'`, Р3) — ровно
 * так это и задумано: «здесь теперь другая сторона» обязано быть видно в диффе рядом с правкой
 * маршрута, это то место, где ревьюер спрашивает «почему». Вторая осталась решением.
 *
 * ОТКУДА ВЗЯТЫ СТРОКИ: чтением кода вместе с машинным инвентарём этапа Э0
 * (`pnpm --filter @technic/api report:service-access`) — он печатает по каждой ручке модуля её
 * стража и проверки, встреченные в теле. Карта §2.2 плана — пересказ того же, и расхождение с ней
 * считается находкой, а не опечаткой манифеста.
 *
 * ЧЕМ ЭТО ДОКАЗЫВАЕТСЯ. `test/service-access-manifest.test.ts` (без базы) сверяет полноту перечня с
 * собранным приложением и объявленную область — со статическим разбором файла маршрутов. Что
 * заявленная сторона и правда отбивает чужого субъекта, доказывает прогон запросов — он принадлежит
 * этапу Э2 и требует базы; до него `side` и `state` остаются объявлением, которое читает ревьюер, а
 * не проверкой.
 */

/**
 * Ключ строки: «метод + пробел + путь», как его показывает само приложение. Шаблон уже, чем у
 * манифеста прав: сюда попадают только два префикса модуля — маршрут соседнего модуля, случайно
 * вписанный в этот файл, обязан упереться в компилятор, а не в прогон теста.
 */
export type ServiceRouteKey =
  | `${HttpMethod} /api/v1/service-requests${string}`
  | `${HttpMethod} /internal/service-requests/${string}`;

/**
 * Чья это дверь ПО ФАКТУ сегодняшнего кода.
 *
 * Правило чтения одно на все строки: сторона — это либо та, которую ручка спрашивает В ТЕЛЕ
 * (предикатом стороны: `assertExecutorSide`, `canStartServiceWork`, `assertSideAllowed` и прочие),
 * либо — если такой проверки в теле нет — та, которую ОДНОЗНАЧНО задаёт право маршрута.
 * `'any'` означает «сторона не спрашивается ничем»: ни телом, ни правом, потому что право есть у
 * нескольких сторон сразу.
 *
 * АДМИНИСТРАТОР СТОРОНОЙ НЕ СЧИТАЕТСЯ. Права у него все, и учитывай мы его — каждая дверь модуля
 * оказалась бы `'any'`, а поле перестало бы отвечать хоть на что-нибудь. По той же причине не
 * считается стороной и «Ведение», доводящее заявку за исполнителя по праву `serviceRequests.estimate`
 * (`assertExecutorSide`): такие ходы объявлены `'executor'` — это дверь исполнителя, у которой есть
 * ключ у того, кто разбирает застрявшее.
 */
export type ServiceSide =
  /** Ход исполнителя: назначенный подрядчик либо поимённый исполнитель (`isServiceExecutor`). */
  | 'executor'
  /** Тот, кто распределяет заявки: право `serviceRequests.assign`. */
  | 'assigner'
  /** «Ведение» — тот, кто ведёт заявку по циклу: `status`, `hold`, `urgency`, `approveEstimate`. */
  | 'operator'
  /** Заказчик: заводит, правит и удаляет свою заявку (`SERVICE_REQUEST_CUSTOMER_PERMISSIONS`). */
  | 'customer'
  /**
   * The body determines the side. A bulk route has several operations; completion has an explicit
   * document override reserved for the operator while its ordinary path belongs to the executor.
   * Each path checks its side again after locking the request row.
   *
   * Это НЕ `'any'`: там сторона не спрашивается вовсе, здесь — спрашивается всегда, просто разная.
   * Объявить такую дверь `'any'` значило бы записать в манифест «стороны нет» ровно у той ручки,
   * которая берётся выполнить девять чужих ходов подряд.
   */
  | 'byOperation'
  /** Сторона не спрашивается вовсе — включая места, где это находка, а не решение (Н2, Н8). */
  | 'any';

/**
 * Все стороны, перечисленные для прогона. Union рантайму не виден, а тест обязан уметь пересчитать
 * их поимённо, — поэтому реестр записан руками, а полноту его держит компилятор (`sideListed`
 * ниже): сторона, заведённая в union и забытая здесь, уронит сборку, а не прогон.
 */
export const SERVICE_SIDES = [
  'executor',
  'assigner',
  'operator',
  'customer',
  'byOperation',
  'any',
] as const satisfies readonly ServiceSide[];

/** Стороны, забытые в реестре. Пусто (`never`) — все перечислены. */
type SidesNotListed = Exclude<ServiceSide, (typeof SERVICE_SIDES)[number]>;
const sideListed: SidesNotListed extends never ? true : SidesNotListed = true;
void sideListed;

/**
 * Имя предиката состояния — то, чем ручка отвечает на вопрос «может ли этот ход состояться сейчас».
 *
 * ЗАКРЫТЫМ UNION'ОМ, А НЕ СВОБОДНОЙ СТРОКОЙ: имя тут — ссылка в код, и переименованный предикат
 * обязан ронять сборку этого файла, а не оставлять в манифесте слово, которого больше нет.
 *
 * ИМЯ ОДНО, ХОТЯ ПРОВЕРОК В РУЧКЕ БЫВАЕТ НЕСКОЛЬКО. Названа та, что отвечает полнее прочих; вид
 * заявки (`assertRepairKind` — 422 «заявка на расходники объёма работ не имеет») сюда не попадает
 * ни разу намеренно: это про ПРЕДМЕТ заявки, а не про её состояние, и у каждой сметной ручки рядом
 * есть предикат, отвечающий и про состояние, и про сторону.
 *
 * Три имени из перечня — не идентификаторы кода, и это оговорено отдельно у каждого: коридор,
 * записанный перечнем статусов прямо в теле, называть в коде нечем.
 */
export type ServiceStateGate =
  /** Отбор списка прячет архив (`archiveWhere` в `listWhere`). */
  | 'archiveWhere'
  /** Архивная строка отвечает 404, а не 403 (`assertArchiveVisible`). */
  | 'assertArchiveVisible'
  /**
   * Заказчик правит заявку только до назначения (`isServiceRequestEditable`), и правит её только
   * СВОЮ: та же функция спрашивает сторону заказчика (`canChangeRequestAsCustomer`, находка Н8
   * плана профилей оргтехники) — по собственной оси субъекта либо по авторству.
   */
  | 'assertServiceRequestEditable'
  /**
   * Заказчик удаляет заявку, пока по ней не начали работать (`isServiceRequestDeletable`), и
   * удаляет тоже только свою — сторона там та же, что у правки.
   */
  | 'assertServiceRequestDeletable'
  /** Коридор переходов контрактов (`allowedServiceStatusTransitions`). */
  | 'assertTransition'
  /** Таблица «вид документа × статус» при подшивке. */
  | 'assertFileKindAllowed'
  /** Предикаты действий Р11: состояние и сторона одним ответом. */
  | 'canStartServiceWork'
  /** «Решена» by hand (ADR 0257): the profile of «Ведение», an open status, not archived. */
  | 'canResolveServiceRequest'
  | 'canDeclineServiceRequest'
  | 'canSubmitServiceEstimate'
  | 'canApproveServiceEstimate'
  | 'canReopenServiceEstimate'
  | 'canAssignServiceExecutors'
  /** Спор об освобождении от подписи (Р9 плана освобождения): кто вправе открыть и кто разрешить. */
  | 'canOpenServiceEstimateDispute'
  | 'canResolveServiceEstimateDispute'
  /** Участие в разговоре и закрытость заявки — внутри транзакции, под блокировкой (ADR 0141). */
  | 'canWriteChat'
  /** Куда возвращается отложенная заявка; `null` означает «она не отложена». */
  | 'serviceResumeTarget'
  /** Непогашенное предъявление объёма работ — замок Р9. */
  | 'serviceEstimatePending'
  /** У статуса есть повторяемое письмо (Р70). */
  | 'serviceMailRepeatable'
  /** Заявка закрыта — правке конец. */
  | 'isServiceRequestClosed'
  /** Заявка «мертва»: `isDown` общей ручки удаления насовсем (`services/directory-purge.ts`). */
  | 'isDown'
  /** Созревшая для автозакрытия строка — условие `MATURE` (`routes/internal-service-requests.ts`). */
  | 'MATURE'
  /**
   * НЕ ИДЕНТИФИКАТОР: коридор записан перечнем статусов прямо в теле ручки («состав правят в
   * „Новой“ и „В работе“»), и назвать его в коде нечем. Слово выбрано так, чтобы не притворяться
   * ссылкой на функцию.
   */
  | 'statusList'
  /**
   * НЕ ИДЕНТИФИКАТОР: ручка работает только над архивной строкой (`if (!row.deletedAt) return
   * false`) — своего предиката у этого условия нет.
   */
  | 'archivedOnly';

/**
 * Строка манифеста. Область — размеченный union, а не пара полей: `why` обязан быть у каждой
 * `'none'` по типу, а не по договорённости. «Область не спрашивается» — это всегда решение либо
 * находка, и молчащей такая строка быть не должна.
 */
export type ServiceRouteAccess =
  | {
      /** Ручка спрашивает область заявки: `requireEditable`/`assertScope` либо `visibility()` в выборке. */
      readonly scope: 'visibility';
      readonly side: ServiceSide;
      readonly state: ServiceStateGate | null;
    }
  | {
      /**
       * Область — НЕ ЗАЯВКА, А АВТОР ЗАПИСИ: строка читается только тем, кто её и завёл
       * (`actor_user_id = subject.id`), а чужой ключ отвечает 404. Заведено под состояние пачки
       * (план массовых действий, §6.4): заявок эта ручка не отдаёт вовсе — она отдаёт отчёт,
       * который сама же пачка и сложила уже под областью каждой строки.
       *
       * Третьим видом, а не `'visibility'` и не `'none'`: первое было бы неправдой (области заявки
       * ручка не спрашивает), второе — тоже (область у неё есть, просто своя). Что она и правда
       * есть, доказывает разбор: в теле обязан стоять отбор по `actorUserId`.
       */
      readonly scope: 'actor';
      /** Чем именно ограничен читатель — словами, а не ссылкой на строку кода. */
      readonly why: string;
      readonly side: ServiceSide;
      readonly state: ServiceStateGate | null;
    }
  | {
      /** Ручка область НЕ спрашивает. */
      readonly scope: 'none';
      /** Почему не спрашивает — словами, а не ссылкой на строку кода. */
      readonly why: string;
      readonly side: ServiceSide;
      readonly state: ServiceStateGate | null;
    };

/**
 * Ожидание по каждой ручке модуля. `satisfies` вместо аннотации типа намеренно: ключи остаются
 * литералами (тест сверяет их с фактом по именам), но шаблон ключа и union полей проверяет
 * компилятор.
 */
export const SERVICE_ACCESS_MANIFEST = {
  // ── Списки и счётчики ──
  // Область у всех четырёх — предикат выборки `visibility()` (обе оси: заказчик заявки и
  // назначенный исполнитель), а не проверка по строке: спрятать чужое здесь дешевле, чем отвечать
  // 403 на каждую вторую строку. Сторона у них не спрашивается — право `serviceRequests.read` есть
  // у всех сторон сразу, и это правильно: список показывает СВОЁ каждому.
  'GET /api/v1/service-requests': { scope: 'visibility', side: 'any', state: 'archiveWhere' },
  // Реестр действующих гарантий (§9.5). Состояния заявки он не спрашивает вовсе: отбирает
  // непросроченные гарантии, а не ход заявки, — отсюда `state: null`.
  'GET /api/v1/service-requests/warranties': {
    scope: 'visibility',
    side: 'any',
    state: null,
  },
  // «Ждут меня» и бейдж непрочитанного. Очередь считается ПО СТОРОНЕ (`waitingOnMeWhere`,
  // `namedExecutorHere`), но дверь этим не сужается ни на строку: спрашивать счётчик вправе любой,
  // кому открыт модуль, а ответ у каждого свой. Поэтому `side: 'any'`, а не «исполнитель».
  'GET /api/v1/service-requests/waiting-count': {
    scope: 'visibility',
    side: 'any',
    state: null,
  },
  'GET /api/v1/service-requests/unread-count': {
    scope: 'visibility',
    side: 'any',
    state: null,
  },
  // The rows behind the bell: the counter's scope and side, read as a list (ADR 0255).
  'GET /api/v1/service-requests/unread-list': {
    scope: 'visibility',
    side: 'any',
    state: null,
  },
  // «Отметить все прочитанными» по текущему отбору: область приходит тем же `listWhere`, что и у
  // списка, — кнопка обязана гасить ровно то, что человек видит.
  'POST /api/v1/service-requests/messages/read-all': {
    scope: 'visibility',
    side: 'any',
    state: null,
  },
  /*
   * Кандидаты в поимённые исполнители. НАХОДКА Н8 ЗАКРЫТА (Р7), и строка изменилась вместе с кодом:
   * `scope: 'none'` означало, что ручка отвечает «кого вообще можно назначить» — без заявки, а
   * значит и без области, — и из этого списка назначали «мёртвых» исполнителей (Н1.2). Теперь
   * заявка в запросе обязательна, область спрашивается у НАЗЫВАЮЩЕГО (`requireEditable`), а
   * пригодность кандидата — тем же предикатом, которым её проверяет само назначение.
   *
   * Область КАНДИДАТА при этом не спрашивается ни здесь, ни в назначении, и это не пропуск, а Р1:
   * назначение как раз и открывает заявку сисадмину соседней площадки. Спроси мы её — третья ось
   * видимости отменялась бы в единственном месте, где она и нужна.
   *
   * `state: null` — своего состояния у ручки нет: живость заявки приносит `requireEditable`
   * (архивная отвечает 404), а «живая учётка с действующим `execute`» — это состояние КАНДИДАТА, а
   * не заявки, и полем, которое отвечает про заявку, оно не выражается.
   */
  'GET /api/v1/service-requests/executor-candidates': {
    scope: 'visibility',
    side: 'assigner',
    state: null,
  },

  // ── Карточка, история и обсуждение ──
  // Карточку достают по id, минуя условия списка, поэтому область спрашивается по строке
  // (`assertScope`), а архив отвечает 404: удалённую заявку не показывают и по известному id.
  'GET /api/v1/service-requests/:id': {
    scope: 'visibility',
    side: 'any',
    state: 'assertArchiveVisible',
  },
  'GET /api/v1/service-requests/:id/history': {
    scope: 'visibility',
    side: 'any',
    state: 'assertArchiveVisible',
  },
  'GET /api/v1/service-requests/:id/messages': {
    scope: 'visibility',
    side: 'any',
    state: 'assertArchiveVisible',
  },
  // Отправка реплики. `side: 'any'` — не оговорка: `canWriteChat` спрашивает УЧАСТИЕ В РАЗГОВОРЕ
  // (автор заявки, область заказчика, назначенный подрядчик, поимённый исполнитель), а это не
  // сторона цикла: писать вправе каждая из них, и закрыт разговор только наблюдателю. Единственное
  // место модуля, где сторона считается внутри транзакции, под блокировкой, — эталон для Р4.
  //
  // FILES (ADR 0254, decision 4). A message may carry `fileIds`, and the right to attach is the
  // right to write — `canWriteChat`, not `serviceRequests.files`. One more refusal sits behind the
  // `state` below and is not a manifest state: the contractor's side on a `consumable` request
  // (`serviceConsumablesHiddenFrom`) gets 403 for a message WITH files, because he could not open
  // the file he sent (Р7); a text-only message from him goes through. The portal hides the paperclip
  // for the same pair, so the refusal is the server's own answer to a direct call.
  'POST /api/v1/service-requests/:id/messages': {
    scope: 'visibility',
    side: 'any',
    state: 'canWriteChat',
  },
  'POST /api/v1/service-requests/:id/messages/read': {
    scope: 'visibility',
    side: 'any',
    state: 'assertArchiveVisible',
  },

  // ── Заведение, правка, удаление: сторона заказчика ──
  // У заведения область спрашивается не по заявке (её ещё нет), а по ПРЕДМЕТУ будущей:
  // `resolveRequestSubject` зовёт `assertServiceRequestScope` по площадке и отделу-заказчику.
  // Ручка объявлена `'visibility'` именно поэтому: вопрос «моя ли это область» здесь задаётся.
  'POST /api/v1/service-requests': { scope: 'visibility', side: 'customer', state: null },
  'POST /api/v1/service-requests/_create-with-receipt': {
    scope: 'visibility',
    side: 'customer',
    state: null,
  },
  'POST /api/v1/service-requests/_create-attempts/reconcile': {
    scope: 'none',
    why: 'The receipt verifies the original actor and body without reading a request or its subject.',
    side: 'any',
    state: null,
  },
  'PATCH /api/v1/service-requests/:id': {
    scope: 'visibility',
    side: 'customer',
    state: 'assertServiceRequestEditable',
  },
  // Срочность — своё право (Н12 плана переработки цикла), и держит его только «Ведение»: у
  // заказчика и у подрядчика его нет вовсе, поэтому дверь операторская, хотя стороны в теле нет.
  'PATCH /api/v1/service-requests/:id/urgency': {
    scope: 'visibility',
    side: 'operator',
    state: 'isServiceRequestClosed',
  },
  'DELETE /api/v1/service-requests/:id': {
    scope: 'visibility',
    side: 'customer',
    state: 'assertServiceRequestDeletable',
  },

  // ── Массовые действия (план `docs/office-equipment-bulk-actions-plan.md`, §6.4) ──
  /*
   * Пакетная ручка сохраняет ПОСТРОЧНУЮ проверку видимости: область спрашивает тот же
   * `requireEditable`, что и одиночная, — внутри доменного шага, по каждой строке отдельно. Чужая
   * строка отвечает своим исходом в отчёте и соседей не закрывает (находка Н7 плана: отсев стороны
   * обязан оставаться построчным).
   *
   * `state: null` — своего состояния у маршрута нет: у девяти операций оно разное (коридор, замок
   * предъявления, `canStartServiceWork`, удаляемость), и назвать его ОДНИМ именем нечем. Каждое из
   * них спрашивается своим шагом и объявлено строкой ЭТОЙ ЖЕ таблицы у одиночной ручки.
   */
  'POST /api/v1/service-requests/bulk': {
    scope: 'visibility',
    side: 'byOperation',
    state: null,
  },
  'GET /api/v1/service-requests/bulk/:key': {
    scope: 'actor',
    why: 'отчёт пачки читает только её автор: область — `actor_user_id`, а не заявка; чужой ключ — 404',
    // Сторона у чтения отчёта не спрашивается: пачку заводит кто угодно из допущенных к массовому
    // режиму, а её отчёт — про его собственную работу.
    side: 'any',
    state: null,
  },

  // ── Распределение ──
  'PUT /api/v1/service-requests/:id/executors': {
    scope: 'visibility',
    side: 'assigner',
    state: 'canAssignServiceExecutors',
  },

  // ── Ходы исполнителя ──
  // Все семь спрашивают сторону в теле, а не стражем: маршрут открыт «одному из прав»
  // (`estimate`/`status` ∨ `execute`), и назначение на ЭТУ заявку решает предикат. Признаки
  // назначения считаются ДО транзакции и в ней не пересчитываются — находка Н3, закрывает Р4.
  'PATCH /api/v1/service-requests/:id/decline': {
    scope: 'visibility',
    side: 'executor',
    state: 'canDeclineServiceRequest',
  },
  // Two sides at one door, like the estimate approval below (ADR 0257): the executor named here, and
  // «Ведение», who takes an ASSIGNED request into work by hand for the people who do not open the
  // portal. Both are answered by `canStartServiceWork`; the run of requests must check both.
  'PATCH /api/v1/service-requests/:id/start': {
    scope: 'visibility',
    side: 'executor',
    state: 'canStartServiceWork',
  },
  // Editing the estimate lines: the side is asked by `assertEstimateAuthor` (the contractor's
  // operator or the estimate permission, workflow-fixes plan Р6 — narrower than the executor side
  // by the own employee of a mixed assignment), the state by the Р9 lock («предъявление не висит»);
  // the `in_work` status and the repair kind are checked there too.
  'PUT /api/v1/service-requests/:id/estimate': {
    scope: 'visibility',
    side: 'executor',
    state: 'serviceEstimatePending',
  },
  /*
   * Раскладка свободной записи по графам (план свободного объёма работ, Р2). Сторона — `'operator'`,
   * и это ЕДИНСТВЕННАЯ сметная дверь, у которой она не `'executor'`: право `serviceRequests.estimateRewrite`
   * уходит в набор «Ведение» и больше никому, и предикатов стороны исполнителя в теле нет вовсе —
   * ни `assertExecutorSide`, ни `executorAssignment`. Дверь принадлежит тому, кто ведёт заявку и
   * переносит присланный подрядчиком перечень в графы, а не тому, кто перечень составил.
   *
   * Состояние названо `serviceEstimatePending` — тем же именем, что у соседней правки состава, и по
   * той же причине: это единственная проверка ручки с собственным предикатом. Статус «В работе» и
   * снимок согласования читаются прямо в теле полями заявки, называть их в коде нечем.
   */
  'PUT /api/v1/service-requests/:id/estimate/breakdown': {
    scope: 'visibility',
    side: 'operator',
    state: 'serviceEstimatePending',
  },
  'PATCH /api/v1/service-requests/:id/estimate/submit': {
    scope: 'visibility',
    side: 'executor',
    state: 'canSubmitServiceEstimate',
  },
  /*
   * Approval of the estimate is one of the TWO rows of the module where a door has two sides at once
   * (the other is `PATCH /:id/start`, which «Ведение» now shares with the executor, ADR 0257), and
   * here the field is unambiguous by construction. `canApproveServiceEstimate` lets in the holder of
   * `serviceRequests.approveEstimate` («Ведение») OR the named executor (Р3 of the cycle
   * simplification plan, ADR 0145) and explicitly turns away the operator of the service
   * counterparty: a signature under his own invoice is not an approval.
   *
   * The side named is the one the handler exists for; the second is written here in words, and the
   * Э2 run must check BOTH — otherwise the manifest row would prove half of the rule.
   */
  'PATCH /api/v1/service-requests/:id/estimate/approval': {
    scope: 'visibility',
    side: 'operator',
    state: 'canApproveServiceEstimate',
  },
  'PATCH /api/v1/service-requests/:id/estimate/reopen': {
    scope: 'visibility',
    side: 'executor',
    state: 'canReopenServiceEstimate',
  },
  /*
   * СПОР ОБ ОСВОБОЖДЕНИИ ОТ ПОДПИСИ (Р9 плана `office-equipment-on-site-and-invoice-estimate-plan.md`).
   *
   * Сторона — «Ведение» (право `serviceRequests.assign`), и оператор контрагента-сервиса отбит
   * предикатами явно: спорить со своим же освобождением — не спор, а его отмена задним числом.
   * Область приходит через `requireEditable`, как у всех изменяющих ручек модуля.
   *
   * Коридор статусов у обеих дверей НЕ спрашивается, и это то же решение, что у согласования выше:
   * дуги «Отложена» и «Отменена» приходят правами `hold` и `status`, а спор ведёт держатель
   * `assign` — спроси мы коридор, сторона Р9 получила бы ручку и не смогла бы ею воспользоваться.
   */
  'PATCH /api/v1/service-requests/:id/estimate/dispute': {
    scope: 'visibility',
    side: 'operator',
    state: 'canOpenServiceEstimateDispute',
  },
  'PATCH /api/v1/service-requests/:id/estimate/dispute/resolution': {
    scope: 'visibility',
    side: 'operator',
    state: 'canResolveServiceEstimateDispute',
  },
  // Состав расходников подбирает исполнитель, а не заявитель (Р15 плана упрощения цикла).
  // Состояние — перечень статусов поимённо («Новая» и «В работе»), своего предиката у него нет.
  'PUT /api/v1/service-requests/:id/consumables': {
    scope: 'visibility',
    side: 'executor',
    state: 'statusList',
  },
  // Факт выдачи: `assertConsumableIssuer` пускает назначенного исполнителя ЛИБО держателя
  // `serviceRequests.status` — то есть «Ведение», отмечающее выдачу за него. Дверь названа по
  // тому, кто картриджи вёз; вторая ветка — тот же приём «довести за исполнителя», что у
  // `assertExecutorSide`.
  'PATCH /api/v1/service-requests/:id/consumables/issued': {
    scope: 'visibility',
    side: 'executor',
    state: 'statusList',
  },
  // Ordinary completion checks the executor corridor. An explicit document override asks the
  // operator predicate instead; both paths retain the same visibility and locked-row checks.
  'PATCH /api/v1/service-requests/:id/complete': {
    scope: 'visibility',
    side: 'byOperation',
    state: 'assertTransition',
  },

  // ── Ходы «Ведения» ──
  // Приёмка и возврат на доработку: дуги `done → accepted` и `done → in_work` есть только в
  // операторском коридоре (`SERVICE_OPERATOR_TRANSITIONS`), и подрядчик своей работы не принимает.
  'PATCH /api/v1/service-requests/:id/accept': {
    scope: 'visibility',
    side: 'operator',
    state: 'assertTransition',
  },
  'PATCH /api/v1/service-requests/:id/rework': {
    scope: 'visibility',
    side: 'operator',
    state: 'assertTransition',
  },
  // «Решена» by hand (ADR 0257) is a door of its own and not an arc of the corridor: the profile of
  // «Ведение» and the administrator, from `new`, `in_work` and `on_hold`, with a reason.
  'PATCH /api/v1/service-requests/:id/resolve': {
    scope: 'visibility',
    side: 'operator',
    state: 'canResolveServiceRequest',
  },
  // Отмена и административные откаты. Целевой статус называет тело, поэтому сторона спрашивается
  // дважды: `assertSideAllowed` по одной цели и `assertTransition` по паре «откуда → куда».
  // Сторона названа `operator` по главному держателю; отмену открывает ещё и право
  // `serviceRequests.cancel` ИТ-службы (workflow-fixes plan Р2) — только её дуги, коридор
  // `SERVICE_CANCEL_TRANSITIONS`. Пятизначный `side` этого не выражает, доказывает разницу прогон.
  'PATCH /api/v1/service-requests/:id/status': {
    scope: 'visibility',
    side: 'operator',
    state: 'assertTransition',
  },
  // Заморозка и возврат: право спрашивает обработчик (`canHoldService`/`canResumeService`), а не
  // страж — на маршруте стоит чтение модуля. Держит и отпускает заявку тот, кто её ведёт;
  // исполнителю заморозка закрыта при любом праве.
  'PATCH /api/v1/service-requests/:id/hold': {
    scope: 'visibility',
    side: 'operator',
    state: 'assertTransition',
  },
  'PATCH /api/v1/service-requests/:id/resume': {
    scope: 'visibility',
    side: 'operator',
    state: 'serviceResumeTarget',
  },
  /*
   * Повторная отправка письма службе. НАХОДКА Н8 ЗАКРЫТА (Р9), и строка изменилась вместе с кодом:
   * `side: 'any'` означало, что стороны у ручки нет вовсе, — а право `serviceRequests.status` есть
   * и у «Ведения», и у типа контрагента `service`, то есть повтор служебной рассылки заводил
   * всякий, у кого это право, включая подрядчика по СВОЕЙ заявке. Спасала его только область: оба
   * повторяемых события исполнителя не сохраняют, и до стороны дело не доходило.
   *
   * Теперь сторона спрашивается в теле (`assertServiceOperatorSide` → `actsAsServiceOperator`):
   * администратор либо держатель набора «Ведение», по коду набора, а не по сумме прав. Ни
   * назначение, ни `serviceRequests.execute` двери не открывают — письмо зовёт службу РАЗОБРАТЬ
   * заявку, и повторяет его тот, кто её ведёт.
   */
  'POST /api/v1/service-requests/:id/notify': {
    scope: 'visibility',
    side: 'operator',
    state: 'serviceMailRepeatable',
  },

  // ── Документы ──
  /*
   * Attaching a document. The route guard is `serviceRequests.files`, which the service
   * counterparty no longer holds (ADR 0257, section 2, decision 6): the contractor neither uploads
   * nor deletes files, and a mailed act or invoice is laid on the card by «Ведение». The closing
   * document is not a bar of anything any more — no completion, acceptance or auto-close asks for
   * one — so attaching `act`, `invoice` or `warranty_card` moves no request; what the door still
   * decides is whose paper it is.
   *
   * FINDING Н2 STAYS CLOSED (Р3): `side: 'any'` would mean the door asks no side at all, while
   * `serviceRequests.files` is held by the customer, the IT service company-wide and others. The
   * side is asked in the body (`assertFileKindAllowed` → `canAttachServiceFileSide`) and is
   * declared `'executor'` by the main kind of the table. The second side the table names is written
   * here as a comment, as at `estimate/approval`: `act`, `invoice` and `warranty_card` are laid by
   * «Ведение» (`serviceRequests.status`) too. `attachment` has no side (the requester loads the
   * photo of the breakdown), and `estimate` is refused to everyone with one 422 — nobody is the
   * author of an estimate any more. A five-valued `side` cannot express this, and the run of
   * §6.11–§6.13 proves the difference, not this field alone.
   */
  'POST /api/v1/service-requests/:id/files': {
    scope: 'visibility',
    side: 'executor',
    state: 'assertFileKindAllowed',
  },
  // Снятие документа стороны тоже не спрашивает, но по другой причине, и находкой это не является:
  // здесь проверяется АВТОРСТВО вложения (снимает тот, кто приложил) либо `files.manageAny`, а
  // авторство — не сторона цикла. Все проверки стоят под `FOR UPDATE` по строке заявки.
  'DELETE /api/v1/service-requests/:id/files/:fileId': {
    scope: 'visibility',
    side: 'any',
    state: 'serviceEstimatePending',
  },

  // ── Архив ──
  // Возврат из архива: область спрашивается ДО разбора состояния — иначе чужую живую заявку можно
  // было бы прочитать этой ручкой в обход `serviceRequests.read`.
  'POST /api/v1/service-requests/:id/restore': {
    scope: 'visibility',
    side: 'any',
    state: 'archivedOnly',
  },
  // Удаление насовсем — общая ручка `registerPurgeRoute`, области у неё нет ни у одного модуля.
  // Записано как ЗАФИКСИРОВАННОЕ РЕШЕНИЕ (Н8): право `records.purge` невыдаваемое, за ручкой
  // администратор, и заводить ради него область в общей ручке дороже, чем назвать это вслух.
  'DELETE /api/v1/service-requests/:id/purge': {
    scope: 'none',
    why:
      'общая ручка удаления насовсем (`registerPurgeRoute`) области не спрашивает ни в одном ' +
      'модуле; за `records.purge` стоит администратор (Н8)',
    side: 'any',
    state: 'isDown',
  },

  // ── Внутренняя ручка планировщика ──
  // Автозакрытие «Решена» → «Закрыта»: за ней нет человека, от чьего имени она действует, — доступ
  // по общему секрету. Спрашивать область не у кого и не за кого.
  'POST /internal/service-requests/auto-close': {
    scope: 'none',
    why: 'системный субъект по общему секрету: человека за ручкой нет, и области у него не бывает',
    side: 'any',
    state: 'MATURE',
  },
  // Уборка пакетных операций — тот же системный субъект и та же дверь. Область не спрашивается и
  // здесь: пачки чистятся по срокам, а не по тому, чьи они, — за уборкой не стоит ни один человек.
  'POST /internal/service-requests/bulk-sweep': {
    scope: 'none',
    why: 'системный субъект по общему секрету: уборка идёт по срокам, а не по области субъекта',
    side: 'any',
    state: 'MATURE',
  },
} as const satisfies Record<ServiceRouteKey, ServiceRouteAccess>;

/** Ключи манифеста как литеральный union — чтобы ссылка на ручку модуля не разъезжалась молча. */
export type ServiceManifestRouteKey = keyof typeof SERVICE_ACCESS_MANIFEST;

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { serviceExecutorCandidatesQuery } from '../src/entities/service-request/api/queries';
import { serviceRequestsApi } from '../src/entities/service-request/api/serviceRequestsApi';
import { mockHttp, takeUnmatchedHttp, type RecordedCall } from './http';

/**
 * Караул мёртвого кода: серверная ручка модуля заявок на обслуживание ↔ вход с экрана
 * (план `docs/office-equipment-request-actions-menu-plan.md`, §7.4, критерий К8).
 *
 * WHY. Cleaning up menus removes items, and it is easy to end up with a live server door nobody
 * opens any more: it stays reachable by a direct request and does real work (sends a letter to a
 * real service, moves the status) while no screen reaches it. The inventory already found one
 * (Н9 of the plan): `PATCH /:id/service-comment` never had a client method at all, and ADR 0141
 * release B removed the route itself. The neighbouring guard (`service-request-entries.test.tsx`)
 * watches the MENU and knows nothing about server doors, while `report:service-access` knows the
 * doors and nothing about the screen. A dead route falls into the gap between them; this registry
 * closes it.
 *
 * ПОЧЕМУ В `apps/web`, А НЕ РЯДОМ С МАНИФЕСТОМ. Реестр сшивает два конца, и дорогой здесь ровно
 * один — портальный: «портал зовёт эту ручку» доказывается не поиском строки, а ПРОГОНОМ клиента
 * с подменённой сетью (`mockHttp`), и повторить это из `apps/api` нечем — там нет ни алиасов
 * слоёв, ни jsdom. Серверный конец, наоборот, дёшев: перечень ручек модуля — литеральные ключи
 * манифеста, и читаются они текстом файла, без импорта чужого пакета (зависимости `apps/web` на
 * `apps/api` от этого не возникает — ни сборочной, ни типовой).
 *
 * ЧТО ЗДЕСЬ СЧИТАЕТСЯ ФАКТОМ, А ЧТО ОЖИДАНИЕМ. Ожидание — таблица `DOORS` ниже: её пишут и
 * ревьюют руками. Факты берутся из кода с обеих сторон: перечень ручек — из манифеста сервера,
 * адрес каждого входа — из журнала подменённой сети, наличие входа на экране — из исходников
 * портала. Ни один из трёх фактов в тесте не переписан руками, иначе перечень сошёлся бы сам с
 * собой и промолчал ровно про ту ручку, о которой забыли.
 *
 * ЧЕГО ЭТОТ КАРАУЛ НЕ ПРОВЕРЯЕТ: что вход УДОБЕН и что он показан тому, кому надо, — это права,
 * условия показа и приёмка (§7.1–§7.3, §7.5 плана). Здесь вопрос один: осталась ли у двери хоть
 * одна ручка снаружи.
 */

/* ─── факт первый: какие двери есть у модуля ─────────────────────────────────────────────────── */

/**
 * Перечень ручек модуля — из манифеста области и стороны сервера.
 *
 * Манифест выбран источником не потому, что он ближе, а потому, что его полноту доказывает свой
 * тест: `apps/api/test/service-access-manifest.test.ts` сверяет ключи манифеста с маршрутами
 * СОБРАННОГО приложения. То есть «ручка есть в манифесте» и «ручка есть у приложения» — уже одно
 * и то же утверждение, и повторять здесь разбор регистраций (то, чем занят
 * `scripts/service-access-inventory.ts`) значило бы завести второй разбор, способный разойтись с
 * первым.
 */
const MANIFEST_FILE = join(import.meta.dirname, '../../api/src/lib/service-access-manifest.ts');

/**
 * Ключ строки манифеста: `'МЕТОД /путь':`. Двоеточие в шаблоне обязательно — без него выражение
 * ловило бы и упоминания маршрутов в комментариях самого манифеста, а их там десятки.
 */
const MANIFEST_KEY =
  /'((?:GET|POST|PUT|PATCH|DELETE) \/(?:api\/v1|internal)\/service-requests[^']*)':/g;

/** Меньше этого числа ручек означает, что разбор манифеста сломался, а не что модуль похудел. */
const SANE_ROUTE_COUNT = 30;

function moduleRoutes(): string[] {
  const source = readFileSync(MANIFEST_FILE, 'utf8');
  const keys = [...source.matchAll(MANIFEST_KEY)].map((match) => match[1]!);
  if (keys.length < SANE_ROUTE_COUNT) {
    throw new Error(
      `Из ${MANIFEST_FILE} вычитано всего ${keys.length} ручек: манифест переехал или сменил ` +
        'форму ключа. Почините разбор — молчащий караул хуже отсутствующего',
    );
  }
  return keys;
}

const ROUTES = moduleRoutes();

/* ─── факт второй: что портал зовёт с экрана ─────────────────────────────────────────────────── */

const SRC = join(import.meta.dirname, '../src');

/**
 * Комментарии снимаются перед поиском, и это не мелочь: `ServiceChatFeed.tsx` УПОМИНАЕТ мёртвую
 * `PATCH /:id/service-comment` — объясняет, чем она заменена, — и поиск по сырому тексту счёл бы
 * упоминание вызовом. Заодно перестаёт считаться входом закомментированный вызов: он ровно
 * настолько же недостижим с экрана, как удалённый.
 *
 * Разбор грубый (регулярным выражением, а не компилятором): двоеточие и кавычка перед `//`
 * отсекают `https://` внутри строк, а больше от него ничего и не требуется — вопрос у скана один
 * и тот же, «встречается ли имя в живом коде».
 */
function withoutComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/gm, '$1');
}

interface Source {
  /** Путь относительно `apps/web/src` — им называют место в сообщении о падении. */
  file: string;
  code: string;
}

function readSources(dir: string): Source[] {
  const out: Source[] = [];
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, item.name);
    if (item.isDirectory()) {
      out.push(...readSources(full));
      continue;
    }
    if (!/\.tsx?$/.test(item.name)) continue;
    out.push({ file: relative(SRC, full), code: withoutComments(readFileSync(full, 'utf8')) });
  }
  return out;
}

const SOURCES = readSources(SRC);

/**
 * Обвязка самого слайса: объявление клиента и общий вход слайса.
 *
 * Из поиска ВХОДА они исключены, потому что ничего не открывают: `index.ts` только пересылает имя
 * дальше, а `api/` — то место, где дверь объявляется. Считай мы их входом, мёртвая ручка с живым
 * клиентским методом выглядела бы вызываемой: метод объявлен, метод экспортирован — а нажать его
 * негде. Из поиска УПОМИНАНИЙ (ниже) они, наоборот, не исключены: там вопрос обратный.
 */
const SLICE_PLUMBING = [
  join('entities', 'service-request', 'api'),
  join('entities', 'service-request', 'index.ts'),
];

const isPlumbing = (file: string): boolean =>
  SLICE_PLUMBING.some((part) => file === part || file.startsWith(`${part}/`));

/** Экраны, зовущие это звено портала по имени. Пусто — с экрана его не зовёт никто. */
function callersOf(name: string): string[] {
  return SOURCES.filter((src) => !isPlumbing(src.file) && src.code.includes(name)).map(
    (src) => src.file,
  );
}

/** Любое упоминание литерала в живом коде портала — включая обвязку слайса и прямые `apiFetch`. */
function mentionsOf(literal: string): string[] {
  return SOURCES.filter((src) => src.code.includes(literal)).map((src) => src.file);
}

/**
 * The same search for the tail of a PATH, with its two edges: `/consumables` (the retired
 * composition door) must not match `/consumables/issued` (the live issue mark) or the import path
 * `../model/consumables`, and `/estimate` must not match a longer word. A path tail starts right
 * after a template placeholder or a quote, and ends where the next character cannot continue a
 * path segment.
 */
function mentionsOfPath(literal: string): string[] {
  const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<=[}'"\`])${escaped}(?![\\w/-])`);
  return SOURCES.filter((src) => pattern.test(src.code)).map((src) => src.file);
}

/**
 * Хвост пути за последним параметром: `POST /api/v1/service-requests/:id/notify` → `/notify`. Им и
 * ищется прямой вызов закрытой двери — по нему запрос узнаётся, как бы ни собирался путь: через
 * объект API, через `apiFetch` шаблонной строкой или через будущую фабрику.
 *
 * У пути без параметров (служебный контур) берётся путь целиком: хвостом там была бы `auto-close`,
 * а такое слово встречается и само по себе.
 */
function absenceLiteral(key: string): string {
  const path = key.slice(key.indexOf(' ') + 1);
  const param = path.lastIndexOf(':');
  if (param < 0) return path;
  const tail = path.indexOf('/', param);
  return tail < 0 ? path : path.slice(tail);
}

/* ─── реестр ─────────────────────────────────────────────────────────────────────────────────── */

/**
 * Законные причины не иметь пункта в меню действий — закрытым перечнем, а не свободной строкой:
 * причина, придуманная на месте, и есть способ усыпить караул. Каждая проверяется машиной там, где
 * это возможно: «служебная» — префиксом пути, «чтение» — методом, «архив» — файлом, из которого
 * зовут (см. проверки ниже).
 */
type Exemption = 'read' | 'archive' | 'internal' | 'release-b' | 'retired';

const EXEMPTIONS: Record<Exemption, string> = {
  read: 'чтение и списки: их запрашивает сам экран при открытии, командой человека они не являются',
  archive:
    'распоряжение записью с вкладки «Архив» (ADR 0060, ADR 0070), а не ход заявки по циклу: в меню ' +
    'действий такого пункта нет и быть не должно',
  internal:
    'служебный контур планировщика по общему секрету: за ручкой нет ни человека, ни экрана — её ' +
    'зовёт `apps/worker`',
  'release-b':
    'вход снят выпуском A, ручка ждёт выпуска B (В1 плана): сервер полон, пока пол клиента не ' +
    'поднят, иначе старый браузер получит 404 на кнопку, которой в новом бандле уже нет',
  retired:
    'вход снят вместе с функцией (ADR 0257, раздел 3): сервер оставил дверь для бандлов ' +
    'предыдущего контракта и отвечает на неё отказом либо игнорирует тело, а портал её не зовёт',
};

/** Звено портала, которым дверь открывается: имя для поиска по коду и сам вызов для прогона. */
interface PortalCall {
  name: string;
  run: () => Promise<unknown>;
  /** Canonical query factory called by the screen when it no longer calls the API method directly. */
  screenName?: string;
}

/**
 * Строка реестра. Размеченный union, а не пара необязательных полей: причина обязана быть у
 * всякого «входа нет» ПО ТИПУ, а не по договорённости, — ровно тем же приёмом, что у `scope: 'none'`
 * в манифесте сервера. Написать «входа нет» молча компилятор не даст.
 */
type Door =
  | {
      /** Чем портал открывает дверь: метод клиента либо описанный запрос слайса. */
      readonly call: PortalCall;
      /** Где это на экране: вкладка, окно, кнопка, — словами, для человека. */
      readonly entry: string;
      /** Почему у двери нет пункта в меню действий, если его и не должно быть. */
      readonly exempt?: Exemption;
    }
  | {
      readonly call: null;
      readonly exempt: Exemption;
      /** Почему входа нет ИМЕННО У ЭТОЙ ручки — сверх общей причины исключения. */
      readonly why: string;
    };

/**
 * Тела запросов реестру безразличны: он проверяет АДРЕС двери, а не полезную нагрузку — что
 * отправляется внутрь, доказывают контрактные и сценарные тесты. Поэтому клиент зовётся через
 * ослабленный вид, а не через свои типы: иначе на каждую из тридцати трёх ручек пришлось бы
 * сочинить правдоподобное тело, и реестр читался бы как набор фикстур, а не как таблица.
 */
const LOOSE = serviceRequestsApi as unknown as Record<
  string,
  (...args: unknown[]) => Promise<unknown>
>;

/** Приметные значения: по ним путь запроса возвращается к шаблону манифеста (`:id`, `:fileId`). */
const REQUEST_ID = 'REQUEST-ID';
const FILE_ID = 'FILE-ID';

/**
 * Вызов метода клиента. Имя типизировано ключом объекта API: переименованный метод роняет сборку
 * реестра, а не оставляет в нём слово, которого больше нет.
 *
 * Аргументы одни и те же у всех: лишние JS отбрасывает, а на путь влияют только эти два.
 */
const via = (name: keyof typeof serviceRequestsApi, screenName?: string): PortalCall => ({
  name: `serviceRequestsApi.${String(name)}`,
  run: () => LOOSE[String(name)]!(REQUEST_ID, FILE_ID, 'act'),
  screenName,
});

/**
 * Состояние пачки адресуется не заявкой, а КЛЮЧОМ ИДЕМПОТЕНТНОСТИ (план массовых действий, Р1), и
 * на сервере параметр так и назван — `:key`. Общий `via` подставил бы сюда идентификатор заявки, и
 * сверка честно показала бы расхождение форм: у неё нет способа узнать имя параметра из
 * перехваченного адреса — в нём стоит значение, а не имя.
 *
 * Поэтому у этого звена своя константа и своя нормализация ниже: путь по-прежнему сверяется целиком
 * и посегментно, но параметр называется тем же словом, что и на сервере.
 */
const BULK_KEY = 'BULK-KEY';
const bulkStatusCall: PortalCall = {
  name: 'serviceRequestsApi.bulkStatus',
  run: () => LOOSE.bulkStatus!(BULK_KEY),
};

// Candidate intake shares the create method but keeps the root route and its own receipt.
const createCandidateCall: PortalCall = {
  name: 'serviceRequestsApi.create',
  run: () => LOOSE.create!({ equipmentCandidate: {} }, FILE_ID),
};

/** Запрос слайса, живущий мимо объекта API: у кандидатов в исполнители свой `queryOptions`. */
const candidates: PortalCall = {
  name: 'serviceExecutorCandidatesQuery',
  run: () => (serviceExecutorCandidatesQuery(REQUEST_ID).queryFn as () => Promise<unknown>)(),
};

/**
 * Реестр «ручка ↔ вход». Порядок строк — порядок манифеста сервера: так две таблицы читаются
 * рядом, и пропущенная строка видна глазом раньше, чем прогоном.
 */
const DOORS: Record<string, Door> = {
  // ── Списки, счётчики, карточка ──
  'GET /api/v1/service-requests': {
    call: via('list'),
    entry: 'сам список раздела: вкладки «Заявки» и «Архив»',
    exempt: 'read',
  },
  'GET /api/v1/service-requests/warranties': {
    call: via('warranties'),
    entry: 'вкладка «Гарантии» раздела',
    exempt: 'read',
  },
  'GET /api/v1/service-requests/waiting-count': {
    call: via('waitingCount', 'serviceWaitingCountQuery'),
    entry: 'бейдж «ждут меня» у пункта раздела в меню портала (`AppLayout`)',
    exempt: 'read',
  },
  'GET /api/v1/service-requests/unread-count': {
    call: via('chatUnreadCount', 'serviceChatUnreadCountQuery'),
    entry: 'синий бейдж непрочитанного у пункта раздела (`AppLayout`)',
    exempt: 'read',
  },
  'GET /api/v1/service-requests/unread-list': {
    call: via('chatUnreadList', 'serviceChatUnreadListQuery'),
    entry: 'выпадающий список колокольчика обсуждений (`ServiceChatBell`, ADR 0255)',
    exempt: 'read',
  },
  'POST /api/v1/service-requests/messages/read-all': {
    call: via('markAllChatRead'),
    entry: 'кнопка «Отметить все прочитанными» над списком заявок',
  },
  /*
   * Массовые действия (план `docs/office-equipment-bulk-actions-plan.md`, Р16): полоса выбора —
   * ОБЪЯВЛЕННЫЙ второй вход в те же операции, и берёт она готовые пункты набора действий, а не
   * считает доступность заново. Поэтому строка реестра здесь одна на девять операций: вход у них
   * общий — полоса и её окно.
   */
  'POST /api/v1/service-requests/bulk': {
    call: via('bulk'),
    entry: 'полоса выбора строк в реестре заявок → окно подтверждения пачки',
  },
  'GET /api/v1/service-requests/bulk/:key': {
    call: bulkStatusCall,
    entry: 'то же окно: прогресс пачки и восстановление отчёта после обрыва',
    exempt: 'read',
  },
  'GET /api/v1/service-requests/executor-candidates': {
    call: candidates,
    entry: 'поле выбора сотрудников в окне «Исполнители»',
    exempt: 'read',
  },
  'GET /api/v1/service-requests/:id': {
    call: via('get'),
    entry: 'карточка заявки — открытие строки списка и архива',
    exempt: 'read',
  },
  'GET /api/v1/service-requests/:id/history': {
    call: via('history'),
    entry: 'вкладка «История» карточки',
    exempt: 'read',
  },

  // ── Обсуждение (ADR 0141) ──
  'GET /api/v1/service-requests/:id/messages': {
    call: via('chatPage'),
    entry: 'лента окна «Обсуждение» — открытие и подгрузка вверх',
    exempt: 'read',
  },
  'POST /api/v1/service-requests/:id/messages': {
    call: via('sendChatMessage'),
    entry: 'кнопка отправки в окне «Обсуждение»',
  },
  // Отметка о прочтении — не команда человека и не чтение: её шлёт лента после успешного показа.
  // Своей строки исключения такому не заведено намеренно — вход у неё есть, и он в том же окне.
  'POST /api/v1/service-requests/:id/messages/read': {
    call: via('markChatRead'),
    entry: 'окно «Обсуждение»: курсор прочтения после показа ленты',
  },

  // ── Заведение, правка, удаление ──
  'POST /api/v1/service-requests': {
    call: createCandidateCall,
    entry: 'кнопка «Завести заявку» → форма заявки с сообщением об отсутствующем аппарате',
  },
  'POST /api/v1/service-requests/_create-with-receipt': {
    call: via('create'),
    entry: 'кнопка «Завести заявку» → обычная форма заявки',
  },
  'POST /api/v1/service-requests/_create-attempts/reconcile': {
    call: via('reconcileCreate'),
    entry: 'проверка исхода прошлой отправки в форме заявки',
  },
  'PATCH /api/v1/service-requests/:id': {
    call: via('update'),
    entry: 'пункт «Редактировать» и главная кнопка подвала карточки → форма заявки',
  },
  'PATCH /api/v1/service-requests/:id/urgency': {
    call: via('setUrgency'),
    entry: 'пункт «Отметить срочной» / «Снять срочность» → окно срочности',
  },
  'DELETE /api/v1/service-requests/:id': {
    call: via('remove'),
    entry: 'пункт «Удалить» в меню списка и карточки',
  },

  // ── Распределение ──
  'PUT /api/v1/service-requests/:id/executors': {
    call: via('putExecutors'),
    entry:
      'кнопка у поля «Исполнители» и пункт «Назначить / Изменить исполнителей» → окно назначения',
  },

  // ── Ходы исполнителя ──
  'PATCH /api/v1/service-requests/:id/decline': {
    call: via('decline'),
    entry: 'пункт «Отказаться от заявки» → запрос причины',
  },
  'PATCH /api/v1/service-requests/:id/start': {
    call: via('start'),
    entry: 'кнопка «Принять в работу» в подвале карточки, быстрая кнопка списка и пункт меню',
  },
  // «Ведение» closes a request by hand: one reason, no completion window (ADR 0257).
  'PATCH /api/v1/service-requests/:id/resolve': {
    call: via('resolve'),
    entry: 'пункт «Решить заявку» в меню и на теге статуса → окно «Решена» с причиной',
  },
  /*
   * The estimate circle and the composition of consumables left the portal (ADR 0257, section 3).
   * The server keeps the doors for bundles of the previous contract: the estimate doors answer one
   * 422 (`assertEstimateApplies`), the composition door is untouched but nobody opens it any more.
   * The rows disappear with the doors, when the client floor passes the bundle that drew them.
   */
  'PUT /api/v1/service-requests/:id/estimate': {
    call: null,
    exempt: 'retired',
    why: 'окно «Объём работ» снято вместе со сметой: сервер отвечает 422',
  },
  'PUT /api/v1/service-requests/:id/estimate/breakdown': {
    call: null,
    exempt: 'retired',
    why: 'раскладка по графам была кнопкой вкладки «Объём работ», которой больше нет',
  },
  'PATCH /api/v1/service-requests/:id/estimate/submit': {
    call: null,
    exempt: 'retired',
    why: 'предъявление объёма работ снято: исполнитель закрывает работы датой и словами',
  },
  'PATCH /api/v1/service-requests/:id/estimate/approval': {
    call: null,
    exempt: 'retired',
    why: 'согласовывать нечего: объём работ портал не составляет',
  },
  'PATCH /api/v1/service-requests/:id/estimate/reopen': {
    call: null,
    exempt: 'retired',
    why: 'возвращать в правку нечего: правки объёма работ в портале нет',
  },
  'PATCH /api/v1/service-requests/:id/estimate/dispute': {
    call: null,
    exempt: 'retired',
    why: 'спор об освобождении от подписи снят вместе с подписью',
  },
  'PATCH /api/v1/service-requests/:id/estimate/dispute/resolution': {
    call: null,
    exempt: 'retired',
    why: 'спор об освобождении от подписи снят вместе с подписью',
  },
  'PUT /api/v1/service-requests/:id/consumables': {
    call: null,
    exempt: 'retired',
    why: 'вкладка «Расходники» только для чтения: состав старой заявки больше не правят',
  },
  'PATCH /api/v1/service-requests/:id/consumables/issued': {
    call: via('setConsumablesIssued'),
    entry: 'пункт «Отметить выдачу» → окно выдачи',
  },
  'PATCH /api/v1/service-requests/:id/complete': {
    call: via('complete'),
    entry: 'пункт «Закрыть работы» на теге статуса → окно закрытия',
  },
  // ── Ходы «Ведения» ──
  'PATCH /api/v1/service-requests/:id/accept': {
    call: via('accept'),
    entry: 'пункт «Принять работу» → окно приёмки',
  },
  'PATCH /api/v1/service-requests/:id/rework': {
    call: via('rework'),
    entry: 'кнопка «Вернуть на доработку» в окне приёмки',
  },
  'PATCH /api/v1/service-requests/:id/status': {
    call: via('changeStatus'),
    entry: 'пункт «Отменить заявку» и административные откаты → запрос причины',
  },
  'PATCH /api/v1/service-requests/:id/hold': {
    call: via('hold'),
    entry: 'пункт «Отложить» → окно заморозки',
  },
  'PATCH /api/v1/service-requests/:id/resume': {
    call: via('resume'),
    entry: 'пункт «Возобновить» → то же окно',
  },
  /*
   * РАДИ ЧЕГО ВСЁ И ЗАТЕВАЛОСЬ (Н4, Р2, В1). Выпуск A снял вертикаль повтора письма с портала:
   * пункт, мутацию, ключ идемпотентности и метод клиента. Ручка на сервере жива до выпуска B, и
   * это осознанное окно совместимости, а не забытый хвост.
   *
   * Строка обязана исчезнуть вместе с ручкой: перечень ручек берётся из манифеста, и как только
   * выпуск B снимет там маршрут, реестр потребует убрать и эту строку — иначе караул сторожил бы
   * несуществующее.
   */
  'POST /api/v1/service-requests/:id/notify': {
    call: null,
    exempt: 'release-b',
    why: 'кнопка «Отправить письмо службе ещё раз» и метод клиента сняты выпуском A (Э2)',
  },

  // ── Документы ──
  'POST /api/v1/service-requests/:id/files': {
    call: via('attachFiles'),
    entry: 'загрузка документа на вкладке «Документы» карточки',
  },
  'DELETE /api/v1/service-requests/:id/files/:fileId': {
    call: via('detachFile'),
    entry: 'кнопка снятия у строки документа на вкладке «Документы»',
  },

  // ── Архив ──
  'POST /api/v1/service-requests/:id/restore': {
    call: via('restore'),
    entry: 'кнопка «Вернуть» в строке вкладки «Архив»',
    exempt: 'archive',
  },
  'DELETE /api/v1/service-requests/:id/purge': {
    call: via('purge'),
    entry: 'кнопка «Удалить насовсем» в строке вкладки «Архив»',
    exempt: 'archive',
  },

  // ── Служебный контур ──
  'POST /internal/service-requests/auto-close': {
    call: null,
    exempt: 'internal',
    why: 'автозакрытие «Решена» → «Закрыта» заводит планировщик по общему секрету, а не человек',
  },
  'POST /internal/service-requests/bulk-sweep': {
    call: null,
    exempt: 'internal',
    why: 'уборку брошенных пачек и снятие завершённых по сроку заводит тот же планировщик',
  },
};

const REGISTRY_KEYS = Object.keys(DOORS);

const keysWhere = (pick: (door: Door) => boolean): string[] =>
  REGISTRY_KEYS.filter((key) => pick(DOORS[key]!));

const sorted = (keys: Iterable<string>): string[] => [...keys].sort();

/* ─── факт третий: куда уходит объявленный вход ──────────────────────────────────────────────── */

/**
 * Адрес запроса возвращается к шаблону манифеста: приметные значения — обратно в параметры, префикс
 * `/api/v1` — обратно на место (`mockHttp` его срезает).
 */
function routeKeyOf(call: RecordedCall): string {
  const path = call.path
    .split('/')
    .map((segment) =>
      segment === REQUEST_ID
        ? ':id'
        : segment === FILE_ID
          ? ':fileId'
          : segment === BULK_KEY
            ? ':key'
            : segment,
    )
    .join('/');
  return `${call.method} /api/v1${path}`;
}

/** What each registered invocation sent: route key → actual request paths. */
const SENT = new Map<string, string[]>();

beforeAll(async () => {
  /*
   * Роутер пустой намеренно: ответ реестру не нужен — нужен адрес. Каждый вызов поэтому падает
   * («нет мока»), и падение это гасится здесь же: `takeUnmatchedHttp` снимает список
   * незамоканного, иначе общая сверка `test/setup.ts` объявила бы его пропущенным маршрутом
   * экрана.
   */
  const http = mockHttp({});
  for (const key of REGISTRY_KEYS) {
    const door = DOORS[key]!;
    if (!door.call) continue;
    const before = http.calls.length;
    await door.call.run().catch(() => undefined);
    SENT.set(key, http.calls.slice(before).map(routeKeyOf));
  }
  takeUnmatchedHttp();
});

describe('перечень ручек модуля и реестр входов сходятся (К8)', () => {
  it('у каждой ручки сервера есть строка реестра', () => {
    for (const route of ROUTES) {
      expect(
        REGISTRY_KEYS.includes(route),
        `ручка «${route}» появилась мимо реестра входов: объявите, чем она открывается с экрана ` +
          '(метод клиента и место — вкладка, окно, кнопка), либо назовите причину, по которой ' +
          'входа у неё нет и не должно быть (§7.4 плана меню действий)',
      ).toBe(true);
    }
  });

  it('в реестре нет строк, которых на сервере уже нет', () => {
    for (const key of REGISTRY_KEYS) {
      expect(
        ROUTES.includes(key),
        `реестр держит «${key}», а манифест сервера такой ручки больше не знает: снимите строку ` +
          'вместе с ручкой — караул, сторожащий несуществующее, только мешает читать падения',
      ).toBe(true);
    }
  });

  it('все методы клиента названы в реестре', () => {
    /*
     * Обратная сторона того же правила и вторая половина «мёртвого кода»: метод клиента, не
     * названный ни одной строкой, — либо забытая дверь, либо вызов в 404. Проверяется по самому
     * объекту API, а не по его тексту: фабрики (`createListApi`, `createWriteApi`) дают ключи,
     * которых в файле нет ни одной строкой.
     */
    const declared = new Set(
      REGISTRY_KEYS.map((key) => DOORS[key]!.call?.name).filter(Boolean) as string[],
    );
    for (const method of Object.keys(serviceRequestsApi)) {
      expect(
        declared.has(`serviceRequestsApi.${method}`),
        `у клиента появился метод «${method}», не названный ни одной строкой реестра: либо он ` +
          'открывает ручку модуля — и тогда строка обязана его назвать, — либо не зовёт никто, и ' +
          'тогда это мёртвый код на портальной стороне',
      ).toBe(true);
    }
  });
});

describe('объявленный вход и правда открывает свою дверь', () => {
  it('каждое звено портала уходит ровно в ту ручку, под которой записано', () => {
    for (const key of keysWhere((door) => door.call !== null)) {
      const call = DOORS[key]!.call!;
      expect(
        SENT.get(key),
        `«${call.name}» записан входом в «${key}», а уходит не туда: реестр разошёлся с клиентом`,
      ).toEqual([key]);
    }
  });

  it('вход существует на экране, а не только объявлен словами', () => {
    // A query factory can sit between a screen and the API method. Both links must remain live:
    // otherwise a declared server door can lose its only reachable entry without this test noticing.
    for (const key of keysWhere((door) => door.call !== null)) {
      const { call, entry } = DOORS[key]! as { call: PortalCall; entry: string };
      expect(
        callersOf(call.screenName ?? call.name),
        `реестр обещает вход «${entry}» (${call.name}), но в исходниках портала его не зовёт ни ` +
          'один экран: либо вход сняли и не убрали строку, либо ручку пора снимать вместе с ' +
          'методом клиента',
      ).not.toHaveLength(0);
      if (call.screenName) {
        expect(
          SOURCES.filter(
            (src) => src.code.includes(call.screenName!) && src.code.includes(call.name),
          ),
          `${call.screenName} no longer calls ${call.name}`,
        ).not.toHaveLength(0);
      }
    }
  });
});

describe('двери без входа объявлены и остаются закрытыми', () => {
  it('у каждой названа причина из закрытого перечня', () => {
    for (const key of keysWhere((door) => door.call === null)) {
      const door = DOORS[key]! as { exempt: Exemption; why: string };
      expect(EXEMPTIONS[door.exempt], `у «${key}» причина не из перечня`).toBeTruthy();
      expect(
        door.why,
        `у «${key}» не сказано, почему входа нет именно у неё: общей причины «${door.exempt}» ` +
          'мало — реестр читают через полгода',
      ).toBeTruthy();
    }
  });

  it('портал их не зовёт: ни методом клиента, ни прямым запросом', () => {
    /*
     * Двух проверок здесь мало по одной: журнал сети видит только то, что объявлено реестром, а
     * прямой `apiFetch` мимо объекта API в портале встречается (так живут кандидаты в исполнители)
     * — поэтому хвост пути ищется ещё и текстом по всем исходникам. Комментарии из них сняты:
     * упоминание мёртвой ручки в пояснении к чату — это не вызов.
     */
    for (const key of keysWhere((door) => door.call === null)) {
      const literal = absenceLiteral(key);
      expect(
        mentionsOfPath(literal),
        `дверь «${key}» объявлена реестром закрытой, а портал ходит в «${literal}»: если вход ` +
          'вернули — опишите его строкой реестра, если нет — уберите вызов',
      ).toEqual([]);
    }
  });

  it('мёртвая дверь — ровно та, что известна плану', () => {
    /*
     * The list is written a second time on purpose (the first is in the rows themselves). Without
     * it the "dead" mark becomes a way to put the guard to sleep: a new route without an entry gets
     * declared as waiting for release B and stays silent. Here it cannot: either the command has an
     * entry or the route is removed by its own plan, and then two places change at once and the
     * reviewer sees the question. The executor note adapter (Н9) left this list with ADR 0141
     * release B, which removed the route itself.
     */
    expect(sorted(keysWhere((door) => door.call === null && door.exempt === 'release-b'))).toEqual([
      'POST /api/v1/service-requests/:id/notify',
    ]);
    // The doors retired by ADR 0257, section 3: the seven of the estimate circle and the
    // composition of consumables. A new door cannot slip into this mark without two places changing.
    expect(sorted(keysWhere((door) => door.call === null && door.exempt === 'retired'))).toEqual([
      'PATCH /api/v1/service-requests/:id/estimate/approval',
      'PATCH /api/v1/service-requests/:id/estimate/dispute',
      'PATCH /api/v1/service-requests/:id/estimate/dispute/resolution',
      'PATCH /api/v1/service-requests/:id/estimate/reopen',
      'PATCH /api/v1/service-requests/:id/estimate/submit',
      'PUT /api/v1/service-requests/:id/consumables',
      'PUT /api/v1/service-requests/:id/estimate',
      'PUT /api/v1/service-requests/:id/estimate/breakdown',
    ]);
  });

  it('повтор письма службе снят с портала целиком (К1, выпуск A)', () => {
    // Точечно, а не общим поиском слова `notify`: в портале остаются законные браузерные и
    // почтовые уведомления, и общий поиск был бы красным всегда (§7.4).
    expect(Object.keys(serviceRequestsApi)).not.toContain('notify');
    expect(mentionsOf('/notify')).toEqual([]);
  });
});

describe('исключения из правила «команда обязана иметь вход» проверяемы', () => {
  it('«чтение» стоит только у читающих ручек', () => {
    for (const key of keysWhere((door) => door.exempt === 'read')) {
      expect(
        key.startsWith('GET '),
        `«${key}» помечена чтением, а меняет состояние: у изменяющей ручки вход обязателен, и ` +
          'пометка «чтение» здесь снимает вопрос вместо ответа',
      ).toBe(true);
    }
  });

  it('«служебная» стоит только у внутреннего контура', () => {
    for (const key of keysWhere((door) => door.exempt === 'internal')) {
      expect(
        key.includes(' /internal/'),
        `«${key}» помечена служебной, но живёт на прикладном префиксе: её открывает человек, а ` +
          'значит, у неё обязан быть вход',
      ).toBe(true);
    }
  });

  it('«архив» и правда открывается с вкладки «Архив»', () => {
    for (const key of keysWhere((door) => door.exempt === 'archive')) {
      const call = DOORS[key]!.call!;
      expect(
        callersOf(call.name).filter((file) => file.includes('Archive')),
        `«${key}» объявлена входом с вкладки «Архив», но зовут её из других мест: ` +
          `${callersOf(call.name).join(', ')}. Либо вход переехал — и строка врёт, — либо пометка ` +
          'не та',
      ).not.toHaveLength(0);
    }
  });
});

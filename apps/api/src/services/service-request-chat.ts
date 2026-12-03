import { and, asc, desc, eq, gt, inArray, lt, sql, type SQL } from 'drizzle-orm';
import {
  actsForCounterparty,
  chatMailTargets,
  audienceMatches,
  canWriteChat,
  formatServiceRequestNumber,
  participantSidesOf,
  SERVICE_CHAT_MAX_FILES,
  SERVICE_CHAT_SIDES,
  SERVICE_CHAT_UNREAD_LIST_LIMIT,
  serviceChatSideLabels,
  serviceConsumablesHiddenFrom,
  serviceConsumablesHiddenFromContractors,
  serviceRequestAudienceOf,
  serviceRequestStatusLabels,
  splitChatAttachments,
  type ChatAttachmentReader,
  type SendServiceChatMessageInput,
  type ServiceChatAttachmentDto,
  type ServiceChatFacts,
  type ServiceChatFileAudience,
  type ServiceChatMessageDto,
  type ServiceChatOrigin,
  type ServiceChatPageDto,
  type ServiceChatPageQuery,
  type ServiceChatSide,
  type ServiceChatUnreadListDto,
  type ServiceRequestChatSummaryDto,
  type ServiceRequestKind,
  type ServiceRequestStatus,
} from '@technic/contracts';
import { db } from '../db/client';
import { config } from '../config';
import {
  prepareServiceMail,
  queueServiceMailForIntent,
  readServiceSide,
  SERVICE_MAIL_ACCOUNT,
  type ServiceMailPreparation,
} from './service-request-mail';
import { readServiceMailEventEnabled } from './service-request-mail-audience';
import { queueRequesterMail, requesterCommentMailEnabled } from './service-request-requester-mail';
import {
  files,
  officeEquipment,
  serviceRequestExecutors,
  serviceRequestMessageAddressees,
  serviceRequestMessageFiles,
  serviceRequestMessageReads,
  serviceRequestMessages,
  serviceRequests,
  users,
} from '../db/schema';
import { attachedFileView } from './file-view';
import { assertFilesAttachable } from './request-files';
import type { Principal } from '../auth/principal';
import { err } from '../lib/errors';
import { isoOf } from '../lib/raw-sql';
import { inServiceRequestCustomerScope, serviceRequestCustomerScopeWhere } from '../lib/access';

/**
 * Обсуждение заявки на обслуживание оргтехники (ADR 0141, `docs/office-equipment-chat-plan.md`).
 *
 * Здесь живёт всё, что переписка делает с базой: выдача номера реплики под блокировкой заявки,
 * страница ленты, курсор прочтения и счёт непрочитанного. Правила сторон сюда НЕ переезжают — они
 * в контрактах (`participantSidesOf`, `audienceMatches`, `canWriteChat`), а этот модуль считает для
 * них факты и зовёт их. Второе правило рядом с первым разошлось бы молча: подсветка показывала бы
 * одно, а ручка отвечала бы другое (§3.2 плана).
 *
 * ПОЧЕМУ СЫРОЙ SQL У СЧЁТЧИКОВ. Счёт непрочитанного держится на `EXISTS`-подзапросе, цепляющемся за
 * внешнюю строку. Собирая список колонок односоставного запроса, drizzle переписывает колоночные
 * чанки в голые идентификаторы, и такая ссылка разрешается уже в таблицу подзапроса — молча, без
 * отказа, с ответом «ничего нет» (`office-equipment-sql-correlation.test.ts`). В сыром запросе
 * переписывать нечего: текст уходит в базу таким, каким написан.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Строки заявки, из которых считаются факты разговора. `RequestRow` подходит целиком. */
export interface ChatRequestRow {
  id: string;
  status: ServiceRequestStatus;
  createdBy: string;
  /** Площадка предмета; `null` — заявка без аппарата, заведённая от отдела (Р6, Р8). */
  equipmentObjectId: string | null;
  customerDepartmentId: string | null;
  equipmentDepartmentId: string | null;
  serviceCounterpartyId: string | null;
}

/**
 * Что сервер знает о паре «этот человек ↔ эта заявка». Из этих четырёх признаков контракты считают
 * стороны; сам принципал уходит к ним вторым аргументом — права спрашиваются у него, а не
 * раскладываются по фактам (иначе у матрицы прав завелось бы второе представление).
 *
 * `inCustomerScope` берётся тем же правилом, что и область видимости
 * (`inServiceRequestCustomerScope` рядом с `serviceRequestScopeWhere`): разойдись они, человек
 * получал бы яркую метку на реплику «Заявителю» в заявке, которой он не видит, — или не получал бы
 * в той, которую ведёт.
 *
 * `actsForAssignedService` — это назначение ИМЕННО этой заявки, а не «работает в сервисной
 * компании»: подрядчик, которому заявку не отдали, стороной разговора по ней не является.
 */
export function chatFactsFor(
  p: Principal,
  row: ChatRequestRow,
  executorIds: readonly string[],
): ServiceChatFacts {
  return {
    userId: p.id,
    isAuthor: row.createdBy === p.id,
    inCustomerScope: inServiceRequestCustomerScope(p, {
      objectId: row.equipmentObjectId,
      customerDepartmentId: row.customerDepartmentId,
      equipmentDepartmentId: row.equipmentDepartmentId,
    }),
    actsForAssignedService:
      actsForCounterparty(p, 'service') &&
      row.serviceCounterpartyId !== null &&
      row.serviceCounterpartyId === p.counterpartyId,
    isNamedExecutor: executorIds.includes(p.id),
  };
}

/**
 * Who is reading, for the attachments of a message (ADR 0254): the audience of THIS request and the
 * consumables cut — the two answers `isChatAttachmentVisible` needs, computed from the same rows the
 * rest of the card uses (`serviceRequestAudienceOf` with the assignment, `serviceConsumablesHiddenFrom`).
 *
 * The assignment is read as the card reads it: the assigned counterparty AND the named rows. Taking
 * the audience from `chatFactsFor` instead would repeat the executor condition a third time, and a
 * file visible in the card but not in the feed (or the other way round) is the silent kind of bug.
 */
export function chatAttachmentReaderFor(
  p: Principal,
  row: { kind: ServiceRequestKind; serviceCounterpartyId: string | null },
  executorIds: readonly string[],
): ChatAttachmentReader {
  return {
    audience: serviceRequestAudienceOf(p, {
      actsForAssignedCounterparty:
        row.serviceCounterpartyId !== null && row.serviceCounterpartyId === p.counterpartyId,
      isNamedExecutor: executorIds.includes(p.id),
    }),
    consumablesHidden: serviceConsumablesHiddenFrom(row, p),
  };
}

// ── Аудитория адресата на языке SQL ──

/**
 * Признаки заявки — те четыре поля `ServiceChatFacts`, ответ по которым зависит от строки, а не от
 * учётки. Ровно им ниже сопоставляются предикаты SQL.
 */
const REQUEST_FACT_KEYS = [
  'isAuthor',
  'inCustomerScope',
  'actsForAssignedService',
  'isNamedExecutor',
] as const;
type RequestFactKey = (typeof REQUEST_FACT_KEYS)[number];

/** Факты, где истинен ровно один признак заявки (или ни одного): ими опрашиваются контракты. */
function probeFacts(p: Principal, only?: RequestFactKey): ServiceChatFacts {
  return {
    userId: p.id,
    isAuthor: only === 'isAuthor',
    inCustomerScope: only === 'inCustomerScope',
    actsForAssignedService: only === 'actsForAssignedService',
    isNamedExecutor: only === 'isNamedExecutor',
  };
}

/**
 * «Эта реплика адресована мне?» — предикатом SQL, над строками `service_request_messages m` и
 * `service_requests` (без псевдонима: колонки подставляются объектами схемы и приезжают
 * квалифицированными).
 *
 * ПРАВИЛО НЕ ПЕРЕПИСЫВАЕТСЯ, А ОПРАШИВАЕТСЯ. Счётчик непрочитанного не может перебрать заявки
 * поштучно — он считает их сразу по всей области субъекта, — значит стороны обязаны стать условием
 * запроса. Написать это условие руками означало бы завести вторую формулу сторон рядом с
 * контрактной; она разошлась бы с ней на первой же правке модели, и разошлась бы молча.
 *
 * Поэтому SQL СОБИРАЕТСЯ ИЗ ОТВЕТОВ `audienceMatches`: у каждой стороны спрашивается, подходит ли
 * она субъекту при пустых признаках заявки (тогда сторона верна всегда — так отвечают `all`,
 * `operator` и `it`, считающиеся по правам), а затем — при каждом признаке по отдельности (тогда в
 * дизъюнкцию входит предикат этого признака). Разложение точное, потому что каждая сторона в
 * контрактах — дизъюнкция признаков: `customer` это «автор ∪ область заказчика», `service` —
 * «назначенный подрядчик ∪ поимённый исполнитель». Заведись там конъюнкция, разложение стало бы
 * шире правила, и это заметил бы db-тест счёта, а не читатель.
 *
 * Поимённый адресат сравнивается напрямую (`a.user_id = :me`) — это и есть весь ответ контрактов
 * для адресата-учётки, выводить его из прав нечем.
 */
function addressedToMeSql(p: Principal): SQL {
  const factSql: Record<RequestFactKey, SQL> = {
    isAuthor: eq(serviceRequests.createdBy, p.id),
    inCustomerScope: serviceRequestCustomerScopeWhere(
      p,
      serviceRequests.equipmentObjectId,
      serviceRequests.customerDepartmentId,
      serviceRequests.equipmentDepartmentId,
    ),
    // «Оператор назначенного контрагента» — две половины: тип контрагента у учётки и совпадение с
    // исполнителем заявки. Без первой любой контрагент с совпавшим идентификатором стал бы
    // сервисной стороной; без второй — сервисной стороной по чужой заявке.
    actsForAssignedService:
      actsForCounterparty(p, 'service') && p.counterpartyId
        ? eq(serviceRequests.serviceCounterpartyId, p.counterpartyId)
        : sql`false`,
    isNamedExecutor: sql`EXISTS (
      SELECT 1 FROM ${serviceRequestExecutors}
       WHERE ${serviceRequestExecutors.requestId} = ${serviceRequests.id}
         AND ${serviceRequestExecutors.userId} = ${p.id}
    )`,
  };

  const parts: SQL[] = [sql`a.user_id = ${p.id}`];
  for (const side of SERVICE_CHAT_SIDES) {
    if (audienceMatches({ side }, p, probeFacts(p))) {
      parts.push(sql`a.side = ${side}`);
      continue;
    }
    const needs = REQUEST_FACT_KEYS.filter((key) =>
      audienceMatches({ side }, p, probeFacts(p, key)),
    ).map((key) => factSql[key]);
    if (needs.length === 0) continue;
    parts.push(sql`(a.side = ${side} AND (${sql.join(needs, sql` OR `)}))`);
  }

  return sql`EXISTS (
    SELECT 1 FROM ${serviceRequestMessageAddressees} a
     WHERE a.message_id = m.id AND (${sql.join(parts, sql` OR `)})
  )`;
}

/**
 * «Эта реплика для меня непрочитана» — три сомножителя, и каждый закрывает свою беду.
 *
 * `m.seq > COALESCE(rd.read_through_seq, 0)` — курсор, а не отметка времени: отправка, начавшаяся
 * до открытия окна и закоммиченная после отметки, при сравнении по времени рождалась бы прочитанной
 * (§3.4).
 *
 * `IS DISTINCT FROM`, А НЕ `<>`, и это не стилистика. У перенесённых реплик автор бывает пустым
 * (§3.9), а `NULL <> :me` даёт не «истину», а `UNKNOWN`: такая реплика не попала бы в непрочитанные
 * НИ У КОГО — то есть перенесённое примечание молча исчезло бы из подсветки у всех сразу.
 *
 * Отсечка по `users.created_at` читателя: стороны считаются динамически, и без неё сотрудник, чья
 * учётка заведена вчера, получил бы непрочитанной годовую переписку по всем видимым ему заявкам —
 * бейдж, который невозможно погасить работой. Дата спрашивается подзапросом без корреляции: он
 * считается один раз на весь запрос, а лишнее обращение к базе за одним полем ничего не экономит.
 */
function unreadSql(p: Principal): SQL {
  return sql`m.seq > COALESCE(rd.read_through_seq, 0)
    AND m.author_id IS DISTINCT FROM ${p.id}
    AND m.created_at >= (SELECT u.created_at FROM ${users} u WHERE u.id = ${p.id})`;
}

/**
 * «This request carries an unread message addressed to me» as a condition on a request row — the
 * bell's set (ADR 0255), the one `chatUnreadCount` counts, for statements that start from requests
 * and filter them (the bell's «Прочитать всё»).
 *
 * Composed from `addressedToMeSql` and `unreadSql`, never re-spelled: those two are the only
 * statement of «addressed to me» and «unread for me». The cursor join sits inside the `EXISTS` here
 * because the caller has no `rd` of its own; the counter keeps its join outside, which is the same
 * rule with another place for the join. A deleted request is out, as in the counter, whatever
 * `archive` the caller's filter carries — there is nobody to answer on it.
 */
function hasUnreadAddressedToMeSql(p: Principal): SQL {
  return sql`(${serviceRequests.deletedAt} IS NULL AND EXISTS (
    SELECT 1 FROM ${serviceRequestMessages} m
      LEFT JOIN ${serviceRequestMessageReads} rd
        ON rd.request_id = m.request_id AND rd.user_id = ${p.id}
     WHERE m.request_id = ${serviceRequests.id}
       AND (${unreadSql(p)})
       AND ${addressedToMeSql(p)}
  ))`;
}

// ── Сводка для карточки и строки списка ──

/** Заявка страницы вместе с её поимёнными исполнителями: из них считаются факты разговора. */
export interface ChatSummaryInput {
  row: ChatRequestRow;
  executorIds: readonly string[];
}

interface SummaryRow extends Record<string, unknown> {
  request_id: string;
  total: number;
  last_seq: number;
  read_through_seq: number;
  unread_mine: number;
  unread_others: number;
}

/**
 * Уйдёт ли по реплике письмо хоть кому-нибудь: событие включено рубильником, почта включена и
 * канал службы настроен. Три условия, и все три — про сервер, а не про адресатов: кому именно
 * достанется письмо, решает уже таблица адресатов реплики (§ 4).
 *
 * Спрашивается вне транзакции и без блокировки: это подсказка формы, а не решение о доставке.
 * Разойдись она с настоящей отправкой на секунду — человек увидит подпись, чуть устаревшую;
 * промолчи мы вовсе — он будет уверен, что подрядчик прочитал.
 */
async function chatMessageMailEnabled(): Promise<boolean> {
  if (!config.mail.enabled) return false;
  const channel = config.mail.accounts[SERVICE_MAIL_ACCOUNT];
  if (!channel.configured) return false;
  return readServiceMailEventEnabled(db, 'service_request_comment');
}

/** Пустая сводка: у заявки, по которой ещё не сказано ни слова, курсору некуда указывать. */
function emptySummary(
  p: Principal,
  input: ChatSummaryInput,
  mail: { mailEnabled: boolean; requesterMailEnabled: boolean },
): ServiceRequestChatSummaryDto {
  const facts = chatFactsFor(p, input.row, input.executorIds);
  return {
    canWrite: canWriteChat(p, facts, input.row.status),
    participantSides: participantSidesOf(p, facts),
    total: 0,
    unreadMine: 0,
    unreadOthers: false,
    lastSeq: 0,
    readThroughSeq: 0,
    ...mail,
  };
}

/**
 * Блок `chat` сразу по всем заявкам страницы — ОДНИМ батч-запросом по их идентификаторам, рядом с
 * `itemsByRequest` и `filesByRequest` (§3.5). Не запросом на заявку: страница списка отдаёт до
 * полусотни строк, и счётчик, спрошенный поштучно, стоил бы полусотни обращений к базе на каждое
 * открытие списка.
 *
 * СЧИТАЮТСЯ СООБЩЕНИЯ, А НЕ СТРОКИ АДРЕСАТОВ, и это тот дефект, который второе ревью нашло в самом
 * плане. Человек совпадает сразу с несколькими адресатами одной реплики — `admin` это и `operator`,
 * и `it`; назначенный сисадмин — `it`, `service` и, возможно, поимённый адресат, — и соединение с
 * таблицей адресатов размножило бы такую реплику на две-три строки. `count(*)` по соединению
 * показал бы «3 новых сообщения» там, где сообщение одно. Поэтому принадлежность адресату
 * проверяется `EXISTS`-подзапросом, а счёт идёт по строкам реплик. `COUNT(DISTINCT m.id)` дал бы
 * тот же ответ, но заставил бы планировщик уникализировать соединение, тогда как `EXISTS`
 * останавливается на первом совпадении.
 *
 * `unreadOthers` показывается ТОЛЬКО участнику: блёклая точка зовёт вмешаться, а коллеге по отделу
 * вмешиваться нечем — он читает, но не пишет (§3.1). Считается она при этом у всех: отдельная ветка
 * запроса ради одного `false` в ответе стоила бы больше, чем сам счёт.
 */
export async function chatSummaryByRequest(
  p: Principal,
  inputs: readonly ChatSummaryInput[],
): Promise<Map<string, ServiceRequestChatSummaryDto>> {
  const map = new Map<string, ServiceRequestChatSummaryDto>();
  /**
   * Уходят ли письма по репликам вообще — один вопрос на всю страницу: рубильник события общий, и
   * спрашивать его по разу на заявку значило бы полсотни лишних чтений на открытие списка.
   * Подпись в окне отправки без этого обещала бы письмо, которого выкат ещё не даёт (§ 4).
   */
  /*
   * The author's letter is a second, independent delivery (ADR 0227, E9): its own switch, read
   * once per page like the service one, so the composer can name «заявитель» truthfully.
   */
  const mail = {
    mailEnabled: await chatMessageMailEnabled(),
    requesterMailEnabled: await requesterCommentMailEnabled(db),
  };
  for (const input of inputs) map.set(input.row.id, emptySummary(p, input, mail));
  if (inputs.length === 0) return map;

  const ids = sql.join(
    inputs.map((input) => sql`${input.row.id}::uuid`),
    sql`, `,
  );
  const mine = addressedToMeSql(p);
  const unread = unreadSql(p);
  const rows = await db.execute<SummaryRow>(sql`
    SELECT m.request_id AS request_id,
           count(*)::int AS total,
           max(m.seq)::int AS last_seq,
           COALESCE(max(rd.read_through_seq), 0)::int AS read_through_seq,
           count(*) FILTER (WHERE (${unread}) AND ${mine})::int AS unread_mine,
           count(*) FILTER (WHERE (${unread}) AND NOT ${mine})::int AS unread_others
      FROM ${serviceRequestMessages} m
      JOIN ${serviceRequests} ON ${serviceRequests.id} = m.request_id
      LEFT JOIN ${serviceRequestMessageReads} rd
        ON rd.request_id = m.request_id AND rd.user_id = ${p.id}
     WHERE m.request_id IN (${ids})
     GROUP BY m.request_id
  `);

  const byId = new Map(inputs.map((input) => [input.row.id, input]));
  for (const row of rows.rows) {
    const input = byId.get(row.request_id);
    if (!input) continue;
    const facts = chatFactsFor(p, input.row, input.executorIds);
    const participantSides = participantSidesOf(p, facts);
    map.set(row.request_id, {
      canWrite: canWriteChat(p, facts, input.row.status),
      participantSides,
      ...mail,
      total: Number(row.total),
      unreadMine: Number(row.unread_mine),
      unreadOthers: participantSides.length > 0 && Number(row.unread_others) > 0,
      lastSeq: Number(row.last_seq),
      readThroughSeq: Number(row.read_through_seq),
    });
  }
  return map;
}

/**
 * Сколько заявок области субъекта несёт непрочитанное, адресованное ЕМУ, — число для бейджа раздела.
 *
 * Заявок, а не реплик: бейдж ведёт в список, и «7» обязано означать семь строк, к которым надо
 * подойти. Чужая переписка (блёклая точка) в счёт не идёт вовсе — иначе у «Ведения», видящего все
 * заявки модуля, бейдж горел бы всегда.
 *
 * Область приходит предикатом того же списка (`visibility` маршрута): разойдись они, бейдж считал бы
 * заявки, которых в списке не видно, и вёл бы в пустую очередь. Архивные не в счёт — по удалённой
 * заявке отвечать нечего.
 */
export async function chatUnreadCount(p: Principal, scope: SQL | undefined): Promise<number> {
  const mine = addressedToMeSql(p);
  const unread = unreadSql(p);
  const rows = await db.execute<{ c: number }>(sql`
    SELECT count(*)::int AS c
      FROM ${serviceRequests}
      LEFT JOIN ${serviceRequestMessageReads} rd
        ON rd.request_id = ${serviceRequests.id} AND rd.user_id = ${p.id}
     WHERE ${serviceRequests.deletedAt} IS NULL
       ${scope ? sql`AND ${scope}` : sql``}
       AND EXISTS (
         SELECT 1 FROM ${serviceRequestMessages} m
          WHERE m.request_id = ${serviceRequests.id}
            AND (${unread})
            AND ${mine}
       )
  `);
  return Number(rows.rows[0]?.c ?? 0);
}

interface UnreadListRow extends Record<string, unknown> {
  request_id: string;
  num: number;
  subject: string;
  last_at: unknown;
  unread: number;
}

/**
 * The requests behind the bell: the same set the number counts (`chatUnreadCount`), as rows — newest
 * conversation first, at most `SERVICE_CHAT_UNREAD_LIST_LIMIT` (ADR 0255).
 *
 * THE PREDICATE IS NOT REWRITTEN, IT IS REUSED: `addressedToMeSql` and `unreadSql` are the only
 * statement of «addressed to me» and «unread for me». A list that spelled its own condition would
 * disagree with the badge on the first change of the sides model, and the person would click a
 * bell showing «3» into a dropdown of two rows — or of none.
 *
 * The scope is the list's `visibility` for the same reason as in the counter: a row the list does not
 * show leads into an empty card. Archived requests are out — there is nobody to answer on a deleted
 * one.
 *
 * `count(*)` here counts MESSAGES per request (the figure on the row), while the counter above counts
 * REQUESTS: «3 requests, 7 new messages» is two true answers to two questions, and each stays on its
 * own screen. The `LIMIT` is applied after the grouping and the sort, so it saves no work: the
 * measured plan is one pass over the messages and their addressees of every visible request, with
 * hash joins and no early exit, then the grouping and the sort (ADR 0255 holds the numbers).
 */
export async function chatUnreadList(
  p: Principal,
  scope: SQL | undefined,
): Promise<ServiceChatUnreadListDto> {
  const mine = addressedToMeSql(p);
  const unread = unreadSql(p);
  const rows = await db.execute<UnreadListRow>(sql`
    SELECT ${serviceRequests.id} AS request_id,
           ${serviceRequests.num} AS num,
           COALESCE(NULLIF(btrim(${serviceRequests.equipmentName}), ''),
                    left(${serviceRequests.description}, 80)) AS subject,
           max(m.created_at) AS last_at,
           count(*)::int AS unread
      FROM ${serviceRequests}
      JOIN ${serviceRequestMessages} m ON m.request_id = ${serviceRequests.id}
      LEFT JOIN ${serviceRequestMessageReads} rd
        ON rd.request_id = ${serviceRequests.id} AND rd.user_id = ${p.id}
     WHERE ${serviceRequests.deletedAt} IS NULL
       ${scope ? sql`AND ${scope}` : sql``}
       AND (${unread})
       AND ${mine}
     GROUP BY ${serviceRequests.id}
     ORDER BY max(m.created_at) DESC, ${serviceRequests.num} DESC
     LIMIT ${SERVICE_CHAT_UNREAD_LIST_LIMIT}
  `);
  return {
    items: rows.rows.map((row) => ({
      requestId: row.request_id,
      displayNumber: formatServiceRequestNumber(Number(row.num)),
      subject: row.subject,
      // `db.execute` hands a timestamptz over as the driver gave it, a string; `isoOf` takes both.
      lastMessageAt: isoOf(row.last_at) ?? new Date(0).toISOString(),
      unread: Number(row.unread),
    })),
  };
}

// ── Лента ──

interface AddresseeRow {
  messageId: string;
  side: ServiceChatSide | null;
  userId: string | null;
  fullName: string | null;
}

/** Адресаты реплик страницы — одной выборкой: их по две-три на реплику, и запрос на каждую был бы N+1. */
async function addresseesOf(messageIds: string[]): Promise<Map<string, AddresseeRow[]>> {
  const map = new Map<string, AddresseeRow[]>();
  if (messageIds.length === 0) return map;
  const rows = await db
    .select({
      messageId: serviceRequestMessageAddressees.messageId,
      side: serviceRequestMessageAddressees.side,
      userId: serviceRequestMessageAddressees.userId,
      fullName: users.fullName,
    })
    .from(serviceRequestMessageAddressees)
    .leftJoin(users, eq(serviceRequestMessageAddressees.userId, users.id))
    .where(inArray(serviceRequestMessageAddressees.messageId, messageIds));
  for (const row of rows) {
    const list = map.get(row.messageId) ?? [];
    list.push(row);
    map.set(row.messageId, list);
  }
  return map;
}

interface MessageRow {
  id: string;
  seq: number;
  authorId: string | null;
  authorName: string | null;
  origin: ServiceChatOrigin;
  mailFrom: string | null;
  body: string;
  createdAt: Date;
}

/** A file of a message as the database has it: nobody's visibility decision is applied yet. */
type ChatFileView = ServiceChatAttachmentDto;

/**
 * Files of the given messages, in the order the sender attached them — ONE query for the page, like
 * the addressees: a message carries up to ten, and a query per message would be N+1 on every poll of
 * an open window. The name goes through the shared quarantine rule (`attachedFileView`), so a file
 * locked by an incident reaches the feed as a flag without a name.
 */
export async function chatAttachmentsOf(
  messageIds: readonly string[],
  exec: Pick<typeof db, 'select'> = db,
): Promise<Map<string, ChatFileView[]>> {
  const map = new Map<string, ChatFileView[]>();
  if (messageIds.length === 0) return map;
  const rows = await exec
    .select({
      messageId: serviceRequestMessageFiles.messageId,
      audience: serviceRequestMessageFiles.audience,
      id: files.id,
      filename: files.filename,
      contentType: files.contentType,
      size: files.size,
      quarantinedAt: files.quarantinedAt,
    })
    .from(serviceRequestMessageFiles)
    .innerJoin(files, eq(serviceRequestMessageFiles.fileId, files.id))
    .where(inArray(serviceRequestMessageFiles.messageId, [...messageIds]))
    .orderBy(asc(serviceRequestMessageFiles.messageId), asc(serviceRequestMessageFiles.ordinal));
  for (const row of rows) {
    const list = map.get(row.messageId) ?? [];
    list.push({ ...attachedFileView(row), audience: row.audience });
    map.set(row.messageId, list);
  }
  return map;
}

function toMessageDto(
  row: MessageRow,
  addressees: AddresseeRow[],
  attachments: readonly ChatFileView[],
  reader: ChatAttachmentReader,
): ServiceChatMessageDto {
  const { visible, hidden } = splitChatAttachments(attachments, reader);
  return {
    id: row.id,
    seq: row.seq,
    authorId: row.authorId,
    // Пусто только у перенесённых: имени там нет и выдумывать его нечем. Как это подписать —
    // «перенесено из примечания исполнителя» — решает портал, а не сервер.
    authorName: row.authorName ?? '',
    origin: row.origin,
    mailFrom: row.mailFrom,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    addressees: {
      sides: addressees.map((a) => a.side).filter((side): side is ServiceChatSide => side !== null),
      users: addressees
        .filter((a) => a.userId !== null)
        .map((a) => ({ id: a.userId!, fullName: a.fullName ?? '' })),
    },
    attachments: visible,
    hiddenAttachments: hidden,
  };
}

/** Последний номер ленты заявки; 0 — не сказано ещё ничего. */
async function lastSeqOf(requestId: string): Promise<number> {
  const [row] = await db
    .select({ seq: sql<number>`COALESCE(max(${serviceRequestMessages.seq}), 0)::int` })
    .from(serviceRequestMessages)
    .where(eq(serviceRequestMessages.requestId, requestId));
  return Number(row?.seq ?? 0);
}

/** Докуда дочитал этот человек; строки нет — не открывал вовсе, и это ноль, а не «всё прочитано». */
async function readThroughOf(p: Principal, requestId: string): Promise<number> {
  const [row] = await db
    .select({ seq: serviceRequestMessageReads.readThroughSeq })
    .from(serviceRequestMessageReads)
    .where(
      and(
        eq(serviceRequestMessageReads.requestId, requestId),
        eq(serviceRequestMessageReads.userId, p.id),
      ),
    );
  return row?.seq ?? 0;
}

/**
 * Страница ленты. Курсорная по `seq`, а не по смещению: лента только растёт, и `OFFSET` съезжал бы
 * на каждую пришедшую реплику — человек, подгружающий историю вверх, видел бы одну и ту же строку
 * дважды.
 *
 * Порядок ответа всегда «снизу вверх» (по возрастанию `seq`), каким бы ни был запрос: лента
 * читается в одну сторону, и разворачивать её на клиенте пришлось бы по-разному в трёх случаях из
 * трёх. Сортировка по `seq`, а не по `created_at`: у времени возможны совпадения до микросекунды, и
 * порядок двух реплик одной секунды был бы неопределённым.
 *
 * `afterSeq` старше `beforeSeq`, когда пришли оба. Это не произвол: `afterSeq` — инкрементальный
 * опрос открытого окна («что нового»), и совместив его с подгрузкой истории, ручка ответила бы не
 * на тот вопрос и не на этот.
 */
export async function readChatPage(
  p: Principal,
  requestId: string,
  q: ServiceChatPageQuery,
  /**
   * Who is reading, for the attachments (`chatAttachmentReaderFor`). Required, with no default: a
   * caller that forgot the question would show a mail-born file to the requester through the feed.
   */
  reader: ChatAttachmentReader,
): Promise<ServiceChatPageDto> {
  const [lastSeq, readThroughSeq] = await Promise.all([
    lastSeqOf(requestId),
    readThroughOf(p, requestId),
  ]);

  const authors = users;
  const page = db
    .select({
      id: serviceRequestMessages.id,
      seq: serviceRequestMessages.seq,
      authorId: serviceRequestMessages.authorId,
      authorName: authors.fullName,
      origin: serviceRequestMessages.origin,
      mailFrom: serviceRequestMessages.mailFrom,
      body: serviceRequestMessages.body,
      createdAt: serviceRequestMessages.createdAt,
    })
    .from(serviceRequestMessages)
    .leftJoin(authors, eq(serviceRequestMessages.authorId, authors.id));

  // Запрашивается на одну строку больше, чем отдаётся: `hasMore` так отвечается самой выборкой, а
  // не вторым запросом `count(*)` по той же ленте — тот стоил бы прохода по всем репликам заявки
  // ради одного булева.
  const probe = q.limit + 1;
  const forward = q.afterSeq !== undefined;
  const rows = forward
    ? await page
        .where(
          and(
            eq(serviceRequestMessages.requestId, requestId),
            gt(serviceRequestMessages.seq, q.afterSeq!),
          ),
        )
        .orderBy(asc(serviceRequestMessages.seq))
        .limit(probe)
    : await page
        .where(
          and(
            eq(serviceRequestMessages.requestId, requestId),
            q.beforeSeq !== undefined ? lt(serviceRequestMessages.seq, q.beforeSeq) : undefined,
          ),
        )
        .orderBy(desc(serviceRequestMessages.seq))
        .limit(probe);

  const hasMore = rows.length > q.limit;
  const taken = hasMore ? rows.slice(0, q.limit) : rows;
  const ordered = forward ? taken : [...taken].reverse();
  const ids = ordered.map((row) => row.id);
  const [addressees, attachments] = await Promise.all([addresseesOf(ids), chatAttachmentsOf(ids)]);

  return {
    items: ordered.map((row) =>
      toMessageDto(row, addressees.get(row.id) ?? [], attachments.get(row.id) ?? [], reader),
    ),
    hasMore,
    lastSeq,
    readThroughSeq,
  };
}

// ── Отправка ──

/**
 * Кто назначен на заявку поимённо — читается под блокировкой: адресат сверяется «на момент отправки».
 * Принимает и транзакцию, и `db`: ленту читает маршрут без транзакции, и читателю вложений
 * (`chatAttachmentReaderFor`) нужен тот же список, а не второй запрос с собственным условием.
 */
export async function executorIdsOf(
  executor: Pick<typeof db, 'select'>,
  requestId: string,
): Promise<string[]> {
  const rows = await executor
    .select({ userId: serviceRequestExecutors.userId })
    .from(serviceRequestExecutors)
    .where(eq(serviceRequestExecutors.requestId, requestId));
  return rows.map((row) => row.userId);
}

/**
 * Адресаты, прошедшие серверную проверку (§3.3). Клиенту не верят ни в одном пункте: портал гасит
 * остальные пункты при выборе «Всем участникам» и предлагает только назначенных, но и то и другое —
 * поведение интерфейса, а ручка открыта напрямую.
 *
 * ПЕРВЫЕ ДВЕ ПРОВЕРКИ ДУБЛИРУЮТ СХЕМУ, и через маршрут до них дело не доходит: `sendServiceChatMessageSchema`
 * разбирается ДО обработчика, и пустой список или «Всем участникам вместе со стороной» получают
 * 400 `validation_error` с пометкой поля — то есть ответ, который портал покажет прямо в форме.
 * Здесь они стоят ради всякого, кто зовёт функцию мимо схемы (перенос, скрипт, будущая ручка): у
 * правила «`all` не сочетается ни с чем» не должно быть входа, где оно не проверяется.
 *
 * Третья — единственная, до которой маршрут доходит по-настоящему: назначение схеме неизвестно, оно
 * читается из строк заявки под блокировкой, и отказ по нему 422 — «прислано разбираемое, но
 * несовместимое с состоянием записи».
 */
function checkedAddressees(
  addressees: { sides: readonly ServiceChatSide[]; users: readonly string[] },
  executorIds: readonly string[],
): { sides: ServiceChatSide[]; users: string[] } {
  const sides = [...new Set(addressees.sides)];
  const userIds = [...new Set(addressees.users)];
  if (sides.length === 0 && userIds.length === 0) {
    throw err.unprocessable('Выберите хотя бы одного адресата');
  }
  // «Всем» и «ещё вот этому» — противоречие: `all` уже включает любого, а при подсчёте яркости
  // такая пара давала бы двойной учёт одной реплики.
  if (sides.includes('all') && (sides.length > 1 || userIds.length > 0)) {
    throw err.unprocessable('«Всем участникам» не сочетается с другими адресатами');
  }
  // Поимённо — только назначенному исполнителю ЭТОЙ заявки. Иначе через ручку можно было бы
  // адресовать реплику любому uuid из портала и зажечь метку у постороннего.
  const stranger = userIds.find((id) => !executorIds.includes(id));
  if (stranger) {
    throw err.unprocessable('Поимённо адресовать реплику можно только исполнителю этой заявки');
  }
  return { sides, users: userIds };
}

export interface PostedChatMessage {
  message: ServiceChatMessageDto;
  lastSeq: number;
}

/** The transaction type `insertServiceChatMessage` takes: always the caller's top-level one. */
export type ServiceChatTx = Tx;

/**
 * The origins this function writes: `chat` (the portal's send route) and `mail` (the reply intake,
 * ADR 0258). The narrowing is the point: the schema ties the author to the origin (`origin <> 'chat'
 * OR author_id IS NOT NULL`) and the sender address to `mail`, so a new origin is not a new string
 * but a new row of the vocabulary, of those checks and of the origin check, added in ONE migration
 * together with the value here and in `SERVICE_CHAT_ORIGINS`. `import` stays out for good: those
 * rows are written by the one-off transfer of the executor's note, with a hash this function does
 * not take.
 */
export type ServiceChatInsertOrigin = Exclude<ServiceChatOrigin, 'import'>;

/**
 * What a message carries besides its text. A union, so that a caller who attaches files MUST say
 * who may open them: a default would fail open for exactly the caller that matters (a mail intake
 * forgetting `service` would show the service's documents to the requester), and a forgotten
 * argument is not a decision. The runtime repeats the check for callers the types do not reach.
 */
type ServiceChatFilesInput =
  | { files?: undefined; fileAudience?: undefined; uploaderId?: undefined }
  | {
      /** Ids of uploaded files, in the order they are shown. At most `SERVICE_CHAT_MAX_FILES`. */
      files: readonly string[];
      /**
       * Who may open the files: `all` for a portal upload, `service` for a file that came by mail —
       * hidden from the requester audience (`isChatAttachmentVisible`). One value for the whole
       * message: the audience is a property of the message, not of a file in it.
       */
      fileAudience: ServiceChatFileAudience;
      /**
       * Whose uploads the files must be (`files.uploaded_by`).
       *
       * - omitted: the author's, which is the portal's case (so it is an error to omit it for a
       *   message with no author);
       * - a user id: that account's, for a message whose author is someone else;
       * - `null`: nobody's — the rows have `uploaded_by IS NULL` AND were inserted by this very
       *   transaction. That is the case of a message that arrives by mail from a sender with no
       *   portal account: the intake stores the attachments and the message in one transaction.
       *   The second half is what stops an author-less message from picking up another path's
       *   orphan (see `assertFilesAttachable`).
       */
      uploaderId?: string | null;
    };

export type InsertServiceChatMessageInput = {
  requestId: string;
  /**
   * `author_id` of the message. `null` is lawful only for an origin whose schema check allows it:
   * `mail`, whose sender is then named by `mailFrom` alone (the assigned company's shared mailbox
   * has no account). `chat` demands an author, and the database refuses the pair.
   */
  authorId: string | null;
  /** Required, never defaulted: the caller states where the message comes from. */
  origin: ServiceChatInsertOrigin;
  /**
   * The address a mail-born message arrived from. Required for `origin = 'mail'` and forbidden for
   * every other origin — the schema's `service_request_messages_mail_from_check` is the same pair,
   * and the function repeats it so that the failure is a named programmer error rather than a
   * constraint violation raised after the request is already locked.
   */
  mailFrom?: string;
  /**
   * The text. May be blank ONLY when `files` is not empty: the column keeps its not-empty check, so
   * the function then writes a neutral line with the NUMBER of files («Файлы: 2») — never names, the
   * body is shown to every reader, and a name belongs to the readers who may see the file.
   */
  body: string;
  /** Raw addressees; checked here, under the lock, against the request's named executors. */
  addressees: { sides: readonly ServiceChatSide[]; users: readonly string[] };
} & ServiceChatFilesInput;

export interface InsertedChatMessage {
  id: string;
  seq: number;
  createdAt: Date;
  /** The text as stored: the sender's, or the neutral line of a file-only message. */
  body: string;
  addressees: { sides: ServiceChatSide[]; users: { id: string; fullName: string }[] };
  /**
   * Every attached file in order, hidden ones included: who may see which is the reader's business
   * (`splitChatAttachments`), and this function does not know the reader.
   */
  files: ServiceChatAttachmentDto[];
}

/**
 * THE ONE PLACE A DISCUSSION MESSAGE IS WRITTEN: the portal route and the mail intake both go
 * through here, so the numbering, the addressee rules and the file rules cannot diverge between
 * them. The signature is a contract with the code that calls it from outside this module.
 *
 * WHAT THE CALLER OWES. The invariants below are not checked here, and each one has a reason:
 *
 * - `tx` is the TOP-LEVEL transaction, never a nested `tx.transaction`. The schema guards of the
 *   addressees and of the files compare the message row's `xmin` with `pg_current_xact_id()`, which
 *   is the id of the top transaction; a row inserted inside a savepoint carries the subtransaction's
 *   id, and the link rows are then refused. A caller that wants a savepoint around this call cannot
 *   have one.
 * - The right to WRITE is the caller's decision (`canWriteChat` for a portal user; for the mail
 *   intake — its own sender matching). This function writes what it is told: asking the right here
 *   would need the principal, and a message that arrives by mail has none.
 * - Letters are not queued here: who is mailed depends on the origin, and the portal route and the
 *   intake differ in exactly that.
 *
 * WHAT THE SIGNATURE FIXES FOR THE MAIL INTAKE (wave 2). `authorId` may be `null`, `origin` is
 * explicit, and `uploaderId` names whose uploads the files are — `null` meaning files with no portal
 * account behind them, written by this same transaction. Files come only with an explicit
 * `fileAudience`; there is no default, because a forgotten argument would fail open for the caller
 * that matters most (the intake's files are hidden from the requester), and the types enforce it
 * with the runtime repeating the check. A message with no author needs an origin
 * the schema allows without one (`origin <> 'chat' OR author_id IS NOT NULL`): that origin and the
 * widening of both checks are the intake's migration, and the union `ServiceChatInsertOrigin` is
 * the only line here that changes with it. An author-less `chat` message is still refused by the
 * database, and the refusal surfaces from this function as an error, not as a quiet row.
 *
 * WHAT THIS FUNCTION DOES ITSELF, under the request's row lock, which it takes (re-locking the same
 * row inside the caller's transaction is free, and relying on the caller's lock would make the
 * numbering depend on a comment): numbers the message, checks the addressees against the named
 * executors, checks and links the files — `active`, uploaded by the account the rule above names
 * (the author's by default, `null` = nobody's and written by this transaction), linked nowhere
 * else, not quarantined (`assertFilesAttachable`, `FOR UPDATE` on the file rows, the lock order of
 * every other attach path: request first, files second) — and writes the message, its addressees
 * and its file links in that order. Sending does not touch the request itself.
 */
export async function insertServiceChatMessage(
  tx: Tx,
  input: InsertServiceChatMessageInput,
): Promise<InsertedChatMessage> {
  const fileIds = [...(input.files ?? [])];
  // Programmer errors, checked before anything is locked: a plain `Error` (a 500, not a refusal the
  // portal would show) because no user input can make these true. The types forbid both, but a
  // spread or a cast gets past types, and these two omissions fail open or claim a stranger's file.
  const fileAudience = input.fileAudience;
  if (fileIds.length > 0 && fileAudience === undefined) {
    throw new Error('insertServiceChatMessage: fileAudience is required when files are attached');
  }
  if (input.origin === 'mail' && !input.mailFrom?.trim()) {
    throw new Error("insertServiceChatMessage: origin 'mail' requires mailFrom");
  }
  if (input.origin !== 'mail' && input.mailFrom !== undefined) {
    throw new Error("insertServiceChatMessage: mailFrom is only for origin 'mail'");
  }
  const uploaderId = input.uploaderId === undefined ? input.authorId : input.uploaderId;
  if (fileIds.length > 0 && input.uploaderId === undefined && input.authorId === null) {
    throw new Error(
      'insertServiceChatMessage: a message with no author must name uploaderId (null = no portal account)',
    );
  }

  const [row] = await tx
    .select({ id: serviceRequests.id, deletedAt: serviceRequests.deletedAt })
    .from(serviceRequests)
    .where(eq(serviceRequests.id, input.requestId))
    .for('update');
  if (!row || row.deletedAt) throw err.notFound('Заявка не найдена');

  const executorIds = await executorIdsOf(tx, row.id);
  const addressees = checkedAddressees(input.addressees, executorIds);

  if (fileIds.length > SERVICE_CHAT_MAX_FILES) {
    throw err.badRequest(`Не более ${SERVICE_CHAT_MAX_FILES} файлов в сообщении`);
  }
  if (new Set(fileIds).size !== fileIds.length) throw err.badRequest('Один файл приложен дважды');
  const text = input.body.trim();
  if (text === '' && fileIds.length === 0) throw err.unprocessable('Напишите текст сообщения');
  if (text.length > 2000) throw err.unprocessable('Сообщение длиннее 2000 символов');
  const body = text === '' ? `Файлы: ${fileIds.length}` : text;
  if (fileIds.length > 0) {
    await assertFilesAttachable(tx, fileIds, uploaderId, { requireActive: true });
  }

  const [seqRow] = await tx
    .select({ seq: sql<number>`COALESCE(max(${serviceRequestMessages.seq}), 0)::int` })
    .from(serviceRequestMessages)
    .where(eq(serviceRequestMessages.requestId, row.id));
  const seq = Number(seqRow?.seq ?? 0) + 1;

  // Время передаётся явно: у колонки нет `DEFAULT` — умолчание превратило бы пропущенное поле
  // перенесённой реплики в «перенесено сегодня» (§3.9).
  const createdAt = new Date();
  const [message] = await tx
    .insert(serviceRequestMessages)
    .values({
      requestId: row.id,
      seq,
      authorId: input.authorId,
      origin: input.origin,
      mailFrom: input.mailFrom?.trim() ?? null,
      importedHash: null,
      body,
      createdAt,
    })
    .returning({ id: serviceRequestMessages.id });

  await tx
    .insert(serviceRequestMessageAddressees)
    .values([
      ...addressees.sides.map((side) => ({ messageId: message!.id, side, userId: null })),
      ...addressees.users.map((userId) => ({ messageId: message!.id, side: null, userId })),
    ]);

  if (fileIds.length > 0) {
    await tx.insert(serviceRequestMessageFiles).values(
      fileIds.map((fileId, index) => ({
        messageId: message!.id,
        fileId,
        ordinal: index + 1,
        audience: fileAudience!,
      })),
    );
  }

  const names =
    addressees.users.length > 0
      ? await tx
          .select({ id: users.id, fullName: users.fullName })
          .from(users)
          .where(inArray(users.id, addressees.users))
      : [];
  const attached = (await chatAttachmentsOf([message!.id], tx)).get(message!.id) ?? [];

  return {
    id: message!.id,
    seq,
    createdAt,
    body,
    addressees: {
      sides: addressees.sides,
      users: addressees.users.map((id) => ({
        id,
        fullName: names.find((n) => n.id === id)?.fullName ?? '',
      })),
    },
    files: attached,
  };
}

/**
 * The letters of a message that has just been written: the service planner's (the service side and
 * the office mailbox, ADR 0159) and the author's (ADR 0227). ONE function for the portal's send
 * route and for the mail intake, so that «who is mailed about a message» is decided in one place:
 * a reply that came by mail is mailed by exactly the rule of one written in the portal, with the
 * sender excluded the same way (`prepared.intent.actor`).
 *
 * Queued by the SAME transaction as the message: a letter about a message that is not in the feed
 * is an answer into the void, and a message without its letter is one the contractor never sees. A
 * failure to BUILD the body is a soft outcome (`mail_failed` in the audit), a refusal of the
 * database rolls everything back, message included.
 *
 * The author's letter follows the service one and reads its recipients (E3): it is the requester
 * planner's business, with its own switch, and only a message addressed to «Заявителю» or «Всем
 * участникам» reaches it.
 */
export async function queueChatMessageMails(
  tx: Tx,
  params: {
    /** From `prepareServiceMail`, called BEFORE the transaction: it reads the process' mail config. */
    prepared: ServiceMailPreparation;
    row: typeof serviceRequests.$inferSelect;
    posted: InsertedChatMessage;
    /** Where the message came from: `chatMailTargets` mails every origin but the moved notes. */
    origin: ServiceChatInsertOrigin;
    /**
     * Who wrote it, as the letter prints him. `id` is empty for a sender that is no account (the
     * assigned company's shared mailbox): the author's letter then excludes nobody by id, which is
     * right, since the author of the request is never that sender.
     */
    author: { id: string | null; name: string };
  },
): Promise<void> {
  const { row, posted } = params;
  const addressees = {
    sides: posted.addressees.sides,
    users: posted.addressees.users.map((u) => u.id),
  };
  const mailTargets = chatMailTargets(addressees, params.origin);
  const extra = {
    message: {
      authorName: params.author.name,
      addressees: [
        ...addressees.sides.map((side) => serviceChatSideLabels[side]),
        ...posted.addressees.users.map((u) => u.fullName),
      ].join(', '),
      body: posted.body,
      // Names and audiences only: a letter never carries a file (ADR 0254), and each letter
      // decides per recipient which names it may show (`chatLetterFileLines`).
      files: posted.files.map((f) => ({ name: f.filename, audience: f.audience })),
      contractorBlind: serviceConsumablesHiddenFromContractors(row),
    },
  };
  const serviceMail = await queueServiceMailForIntent(tx, {
    prepared: params.prepared,
    side: await readServiceSide(tx, row.id),
    requestId: row.id,
    anchor: posted.id,
    comment: { targets: mailTargets.targets, userIds: mailTargets.userIds },
    extra,
  });
  if (mailTargets.targets.includes('requester')) {
    await queueRequesterMail(tx, {
      event: 'service_request_requester_comment',
      requestId: row.id,
      anchor: posted.id,
      actorId: params.author.id,
      serviceRecipients: serviceMail.recipients,
      extra,
    });
  }
}

/**
 * Отправка реплики из портала.
 *
 * ОТПРАВКА НЕ ТРОГАЕТ ЗАЯВКУ — ни `version`, ни `updated_at`, ни `updated_by`. Реплика не является
 * правкой заявки: подними она версию, всякая открытая форма получала бы конфликт на каждое чужое
 * сообщение, а «кто последним правил заявку» отвечало бы именем того, кто просто написал «ждём
 * запчасть». Блокировка строки при этом берётся — но только ради номера.
 *
 * НОМЕР ВЫДАЁТСЯ ПОД `FOR UPDATE` по строке заявки — той же, под которой идут остальные её мутации.
 * Уникальный индекс `(request_id, seq)` — страховка от гонки, а не основной механизм. Глобальная
 * `identity` для этого не годится: номер выдавался бы до коммита, и реплика с меньшим номером могла
 * бы стать видимой ПОСЛЕ большего — ровно та потеря, от которой уходит курсор чтения.
 *
 * РЕПЛИКА, АДРЕСАТЫ И ФАЙЛЫ — ОДНОЙ ВЕРХНЕУРОВНЕВОЙ ТРАНЗАКЦИЕЙ (`insertServiceChatMessage`).
 * Триггеры `..._same_xact` сверяют `xmin` строки реплики с `pg_current_xact_id()`, а тот возвращает
 * идентификатор ВЕРХНЕЙ транзакции: строка, вставленная внутри savepoint (вложенный
 * `tx.transaction`, блок с `EXCEPTION`), несёт в `xmin` идентификатор подтранзакции, и вставка
 * адресата или файла будет отбита. Проверено на dev-базе. Поэтому `db.transaction` здесь — не
 * удобство, а требование схемы.
 *
 * ФАЙЛЫ ИЗ ПОРТАЛА ВИДНЫ ВСЕМ ЧИТАТЕЛЯМ ЛЕНТЫ (`audience = 'all'`), а право их приложить — то же, что
 * право писать: `canWriteChat`, а не `serviceRequests.files` (ADR 0254). Подрядчику на заявке про
 * расходники прикладывать нечего: он не увидел бы собственный файл (Р7), и отказ ему — честнее
 * сообщения, которое он отправил и не может открыть.
 */
export async function postChatMessage(
  p: Principal,
  requestId: string,
  input: SendServiceChatMessageInput,
): Promise<PostedChatMessage> {
  /**
   * Письмо по реплике (план расширения почты, § 4): уходит тем, кому реплика АДРЕСОВАНА, а не всем,
   * кому видна заявка. Почтовые настройки процесса читаются до транзакции — упавшие внутри, они
   * откатили бы саму отправку сообщения; адресатов же считает транзакция, после блокировки заявки.
   */
  const mailPlan = await prepareServiceMail({
    event: 'service_request_comment',
    actor: { id: p.id, email: p.email, counterpartyId: p.counterpartyId },
    authorId: null,
  });

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(serviceRequests)
      .where(eq(serviceRequests.id, requestId))
      .for('update');
    if (!row || row.deletedAt) throw err.notFound('Заявка не найдена');

    const executorIds = await executorIdsOf(tx, row.id);
    const facts = chatFactsFor(p, row, executorIds);
    if (!canWriteChat(p, facts, row.status)) {
      // Условие одно — `canWriteChat`, — а кодов отказа два, и различаются они не строгостью, а
      // тем, что человеку делать дальше. «Не участник» не изменится от повторной попытки (403), а
      // «заявка закрыта» — это состояние записи, которое читатель как раз и видит на экране (409).
      if (participantSidesOf(p, facts).length === 0) {
        throw err.forbidden('В обсуждении заявки пишут её стороны и автор');
      }
      throw err.conflict(
        `Заявка в статусе «${serviceRequestStatusLabels[row.status]}» закрыта: обсуждение только читается`,
        { code: 'chat_frozen' },
      );
    }
    const reader = chatAttachmentReaderFor(p, row, executorIds);
    if (input.fileIds.length > 0 && reader.consumablesHidden) {
      throw err.forbidden('К сообщениям в этой заявке файлы не прикладываются');
    }

    const posted = await insertServiceChatMessage(tx, {
      requestId: row.id,
      authorId: p.id,
      origin: 'chat',
      body: input.body,
      addressees: input.addressees,
      files: input.fileIds,
      fileAudience: 'all',
    });
    await queueChatMessageMails(tx, {
      prepared: mailPlan,
      row,
      posted,
      origin: 'chat',
      author: { id: p.id, name: p.fullName },
    });

    const { visible, hidden } = splitChatAttachments(posted.files, reader);
    return {
      message: {
        id: posted.id,
        seq: posted.seq,
        authorId: p.id,
        authorName: p.fullName,
        origin: 'chat',
        mailFrom: null,
        body: posted.body,
        createdAt: posted.createdAt.toISOString(),
        addressees: posted.addressees,
        attachments: visible,
        hiddenAttachments: hidden,
      },
      lastSeq: posted.seq,
    };
  });
}

// ── Курсор прочтения ──

/**
 * Подтверждение прочтения. `GREATEST` — чтобы параллельная вкладка не откатила курсор назад; но он
 * спасает ТОЛЬКО от движения назад, и потому границы проверяются до него.
 *
 * `throughSeq > lastSeq` — отказ 422, а не молчаливое обрезание. Клиент, приславший миллион, погасил
 * бы весь БУДУЩИЙ разговор — сообщения, которых ещё нет, — а обрезание скрыло бы ошибку клиента,
 * из-за которой человек перестал видеть новое. Ноль законен: это «не прочитано ничего».
 */
export async function markChatRead(
  p: Principal,
  requestId: string,
  throughSeq: number,
): Promise<{ readThroughSeq: number; lastSeq: number }> {
  const lastSeq = await lastSeqOf(requestId);
  if (throughSeq > lastSeq) {
    throw err.unprocessable(
      `Отметка прочтения ${throughSeq} больше последней реплики обсуждения (${lastSeq})`,
    );
  }
  const [row] = await db
    .insert(serviceRequestMessageReads)
    .values({ requestId, userId: p.id, readThroughSeq: throughSeq, readAt: new Date() })
    .onConflictDoUpdate({
      target: [serviceRequestMessageReads.requestId, serviceRequestMessageReads.userId],
      set: {
        readThroughSeq: sql`GREATEST(${serviceRequestMessageReads.readThroughSeq}, excluded.read_through_seq)`,
        readAt: new Date(),
      },
    })
    .returning({ seq: serviceRequestMessageReads.readThroughSeq });
  return { readThroughSeq: row?.seq ?? throughSeq, lastSeq };
}

/**
 * «Отметить все прочитанными» по заявкам ТЕКУЩЕГО ОТБОРА — кнопка тулбара списка (§3.4).
 *
 * Отбор, а не «всё подряд», и это не осторожность: человеку сегодня выдали набор «Ведение», у него
 * загорелись открытые заявки, — гасить он идёт то, что видит на экране. Кнопка, гасящая невидимое,
 * однажды съела бы ровно ту заявку, ради которой её и нажали.
 *
 * Одним запросом: курсор ставится на `max(seq)` каждой заявки отбора.
 *
 * `addressedToMe` is the bell's «Прочитать всё» (ADR 0255): the cleared set shrinks from the whole
 * visible scope to the requests that carry an unread message addressed to the reader — what the
 * bell's number counts. Without it a person under a bell that said «3» would also lose the faded
 * dots and every untouched request of a module-wide account; the button must clear what the person
 * sees (§3.4), and the bell shows only the counted ones. The cursor is per request, so a counted
 * request is cleared whole, messages to other sides included.
 *
 * ПРЕДИКАТ У `DO UPDATE` — ЭТО И ЕСТЬ ОТВЕТ РУЧКИ. Возвращается число ДВИНУВШИХСЯ курсоров, и портал
 * показывает его словами «Отмечено прочитанными заявок: N», отличая нулём «непрочитанного не было»
 * от «ручка не сработала». Но `ON CONFLICT … DO UPDATE` без предиката обновляет КАЖДУЮ совпавшую
 * строку — в том числе ту, где курсор уже стоял на `lastSeq`, — и `rowCount` считал бы её тоже:
 * второе нажатие подряд снова отвечало бы «1», а ноль не наступал бы никогда. Поэтому неподвижные
 * строки отсекает `WHERE …read_through_seq < excluded.read_through_seq`, и в счёт идут только
 * вставки (первое прочтение заявки) и настоящие сдвиги.
 *
 * `GREATEST` при этом СНЯТ, и это не упрощение: монотонность держит тот же предикат — строке,
 * которой есть куда двигаться только назад, условие не даёт обновиться вовсе. Оставь мы оба, у
 * одного правила было бы две записи — предикат решал бы, обновлять ли строку, а `GREATEST` решал бы
 * то же самое ещё раз при присваивании, — и правка одной из них разошлась бы с другой молча.
 */
export async function markAllChatRead(
  p: Principal,
  scope: SQL | undefined,
  options: { addressedToMe?: boolean } = {},
): Promise<number> {
  // The bell's variant (ADR 0255): clear exactly the requests the unread counter counts, not the
  // whole visible scope. Built from the counter's own helpers, so the two cannot drift apart.
  const where = options.addressedToMe ? and(scope, hasUnreadAddressedToMeSql(p)) : scope;
  const result = await db.execute(sql`
    INSERT INTO ${serviceRequestMessageReads} (request_id, user_id, read_through_seq, read_at)
    SELECT m.request_id, ${p.id}::uuid, max(m.seq), now()
      FROM ${serviceRequestMessages} m
     WHERE m.request_id IN (
       SELECT ${serviceRequests.id} FROM ${serviceRequests}
        -- Соединение с единицей техники — не украшение: отбор списка умеет фильтровать по типу
        -- оргтехники, а колонка эта живёт в справочнике. Тот же join стоит и в счётчике страницы
        -- списка, и разойтись им нельзя: кнопка обязана гасить ровно то, что человек видит.
        --
        -- ЛЕВОЕ, как и там (Р8, ADR 0146, решение 7): заявка без аппарата (выпуск 2б) при
        -- внутреннем соединении просто не попала бы в отбор — человек нажал бы «Отметить все
        -- прочитанными», получил бы «Отмечено: 5» и оставил бы шестую заявку гореть, не понимая,
        -- почему кнопка её не берёт. Сегодня таких заявок нет, и отбор от замены не меняется.
        LEFT JOIN ${officeEquipment}
           ON ${officeEquipment.id} = ${serviceRequests.officeEquipmentId}
        ${where ? sql`WHERE ${where}` : sql``}
     )
     GROUP BY m.request_id
    ON CONFLICT (request_id, user_id) DO UPDATE
      SET read_through_seq = excluded.read_through_seq,
          read_at = now()
     WHERE ${serviceRequestMessageReads}.read_through_seq < excluded.read_through_seq
  `);
  return result.rowCount ?? 0;
}

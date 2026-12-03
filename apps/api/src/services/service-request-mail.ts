import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  DEFAULT_MAIL_ACCOUNT,
  formatServiceRequestNumber,
  isServiceRequestClosed,
  moduleMailEventLabels,
  officeEquipmentPlaceWords,
  SERVICE_REQUEST_NO_EQUIPMENT,
  serviceFileKindLabels,
  serviceRequestStatusLabels,
  splitChatAttachments,
  type ChatMailTarget,
  type ModuleMailEvent,
  type ModuleMailOutcome,
  type ServiceChatFileAudience,
  type ServiceMailTargets,
  type ServiceFileKind,
  type ServiceRequestCurrentPlaceDto,
  type ServiceRequestStatus,
} from '@technic/contracts';
import { db } from '../db/client';
import {
  constructionObjects,
  counterparties,
  departments,
  serviceRequestBulkMailItems,
  serviceRequestExecutors,
  serviceRequestFiles,
  serviceRequests,
  users,
} from '../db/schema';
import { config } from '../config';
import { logger } from '../logger';
import { writeAuditTx } from '../lib/audit';
import { renderMail, type MailContent } from './mail-templates';
import { queuePreparedMail, type MailKind } from './mail';
import { currentPlaceByRequest } from './service-request-place';
import {
  addressOf,
  collectServiceMailRecipients,
  copyRecipients,
  counterpartySideRecipients,
  isServiceMailEventEnabled,
  namedRecipients,
  sideRecipients,
  type ServiceMailActor,
  type ServiceMailAudience,
  type ServiceMailAudienceCtx,
  type ServiceMailRecipient,
  type ServiceRequestSide,
} from './service-request-mail-audience';

/** Сторона заявки на момент факта: ручки снимают её до бизнес-изменения (§5.2). */
export {
  documentMailTargets,
  readServiceSide,
  type ServiceRequestSide,
} from './service-request-mail-audience';

/**
 * Письма службе по заявке на обслуживание оргтехники (план
 * `docs/office-equipment-mail-and-history-plan.md`, Р65–Р70, Р91).
 *
 * Служба читает почту, а не портал: заявка, которая ждёт разбора, обязана дойти сама («визы» здесь
 * больше нет — она упразднена, Р10; имя события `service_request_waiting_it` оставлено прежним,
 * потому что имена в коде не переименовываются, Р17). Событие привязано не к ручке, а к **входу
 * заявки в статус** — «Новой» она бывает и при заведении, и вернувшись откатом (ADR 0096), и ждут
 * её в обоих случаях.
 *
 * Отсюда же ключ дедупликации: строка истории статуса плюс адресат. По заявке ключ был бы неверен
 * дважды — повторный цикл «отменили → вернули» не дал бы второго письма, а второй адресат не
 * получил бы ничего (уникальность очереди — `(kind, dedupe_key)`).
 *
 * Третье письмо модуля — **о назначении** (план `office-equipment-requests-rework-plan.md`, §7.3,
 * Н13) — уходит по той же механике события и того же ключа, но адресовано не службе, а назначенным
 * людям: см. `planServiceAssignmentMail`. Всё остальное у него общее с первыми двумя намеренно —
 * второй способ ставить письма по заявке разошёлся бы с первым на первой же правке.
 *
 * Оно и держится не за статус, а за **действие**: назначение перестало быть переходом (план
 * упрощения цикла, Р5), и строку истории `from = to` под него пишет сама ручка состава. Ключ
 * дедупликации от этого не пострадал — строка истории есть, — а вот условие повтора письма службе
 * статусом больше не выражается: его считает `serviceMailRepeatable` по строке заявки (Р14).
 */

/** Канал, которым уходят письма модуля: ящик службы одновременно и отправитель, и получатель. */
export const SERVICE_MAIL_ACCOUNT = 'repair';

/**
 * Какому событию соответствует вход в статус. Таблица отвечает ровно на один вопрос — «какое письмо
 * **службе** ставит общий помощник перехода», — и статуса для этого достаточно: адресаты у обоих
 * писем одни и те же, ящик канала и копии.
 *
 * **Письма о назначении здесь нет намеренно.** Назначение переходом больше не является вовсе (план
 * упрощения цикла, Р1): статус «Назначена» снят, а задание исполнителю ставит своё письмо по
 * действию — `planServiceAssignmentMail`, у которого и адресаты другие (назначенные люди и оператор
 * подрядчика, а не служба). Раньше это объяснялось тем, что вход в «Назначенную» письмо службе не
 * ставит; теперь объяснять нечего — входить некуда, — но следствие то же и держать его надо: впиши
 * назначение сюда, и письмо-задание уйдёт службе вместо исполнителей.
 *
 * **Условие ПОВТОРА эта таблица больше не задаёт.** Оно живёт в контрактах — `serviceMailRepeatable`
 * принимает СТРОКУ, а не статус (Р14): повторить письмо «Новой» можно, пока исполнителей нет. Оно
 * зовёт службу разобрать заявку, и после назначения повторять его незачем — задание уже ушло своим
 * письмом. Событие у статуса при этом остаётся: «какое письмо ставит переход» и «есть ли что
 * повторять» — два разных вопроса, и сошлись они только потому, что «Новая» означала «ещё не
 * назначена». Сервер и портал обязаны спрашивать один и тот же предикат: разойдись они, кнопка
 * вела бы в 422 либо повтор был бы недоступен там, где сервер его позволяет.
 */
const EVENT_BY_STATUS: Partial<Record<ServiceRequestStatus, ModuleMailEvent>> = {
  new: 'service_request_waiting_it',
  cancelled: 'service_request_cancelled',
  /**
   * Переходы цикла — одно событие на четыре входа (§3, № 4). Дробить его по статусам значило бы
   * четыре строки в настройке копий и вопрос «а если включены две»; какой именно переход
   * случился, письмо говорит строкой «Было → стало», а не своим именем.
   *
   * `assigned` и `estimate_review` сюда не входят: статусы мёртвые (0224), заявок в них не бывает.
   */
  in_work: 'service_request_status_changed',
  on_hold: 'service_request_status_changed',
  done: 'service_request_status_changed',
  accepted: 'service_request_status_changed',
};

/**
 * Какое письмо службе ставит вход в этот статус. Спрашивают её переходы; для повтора кнопкой этой
 * функции МАЛО — там решает `serviceMailRepeatable` по строке заявки (Р14, см. комментарий выше).
 */
export function serviceMailEventOf(status: ServiceRequestStatus): ModuleMailEvent | null {
  return EVENT_BY_STATUS[status] ?? null;
}

/**
 * Что можно послать заново кнопкой «Отправить ещё раз» (Р70) — только письма СЛУЖБЕ: «заявка ждёт
 * разбора» и «заявка отменена». Событие переходов кнопкой не повторяется: оно адресовано рабочей
 * стороне и привязано к конкретному входу в статус, а повтор из карточки взял бы последний вход и
 * второй раз объявил бы исполнителю о том, что и так случилось час назад.
 */
export function repeatableServiceMailEventOf(status: ServiceRequestStatus): ModuleMailEvent | null {
  const event = serviceMailEventOf(status);
  return event === 'service_request_status_changed' ? null : event;
}

/**
 * Кому написано письмо — **своим, назначенной организации или прежнему подрядчику** (ADR 0153).
 * Различие не косметическое: у подрядчика ответ замкнут на службу, а не на заявителя, и приписка в
 * теле обязана говорить правду именно ему — он вне портала, и обратный адрес для него единственный
 * способ ответить. Прежнему подрядчику нужно отдельное тело: это отзыв задания, а не новое
 * назначение.
 *
 * Копия из `module_mail_recipients` — четвёртая аудитория, и завелась она ровно из-за приписки. У
 * копии СВОЙ режим обратного адреса (`author`, `actor`, `fixed`, `portal`), и любое тело, которое
 * называет адрес ответа, для неё враньё: письмо обещало бы службу там, где ответ уйдёт заявителю
 * или на фиксированный ящик. Поэтому копия получает тело, которое про ответ ничего не утверждает.
 */
export type { ServiceMailAudience } from './service-request-mail-audience';

/** Получатель письма: ящик канала, назначенный исполнитель, подрядчик или заведённая копия. */
/**
 * Намерение письма: **что случилось**, а не кому писать.
 *
 * Готовый список адресатов снаружи больше не приходит (§5.2, ADR 0159, решение 5). Ручка знает
 * только факт и то, чего нет в строке заявки: при назначении — кого добавили и какую компанию
 * сменили, потому что новую запись транзакция как раз делает, а прежнюю после неё не достать.
 * Всё остальное — операторы, поимённые исполнители, их права, ящик компании и копии — читает сама
 * транзакция после блокировки заявки.
 */
/**
 * ЧТО ИМЕННО СЛУЧИЛОСЬ С ОБЪЁМОМ РАБОТ — союз из одного места, а не повторённый перечень.
 *
 * Перечень читают трое: отбор адресатов (`requiredTargetsOf`), тело письма (`ESTIMATE_ACTION_LABELS`)
 * и контекст факта (`ServiceLetterExtra`). Пока он стоял словами в каждом, новое действие
 * приходилось вписывать трижды, и забытое третье место означало бы письмо БЕЗ строки о событии —
 * самое дорогое из возможных умолчаний: у подрядчика и у службы портала может не быть вовсе.
 */
export type ServiceEstimateMailAction = 'submit' | 'approved' | 'reopened' | 'exempted';

export interface ServiceMailIntent {
  event: ModuleMailEvent;
  actor: ServiceMailActor;
  /** Автор заявки: его адрес — обратный у двух сложившихся писем службе (§5.8). */
  authorId: string | null;
  /**
   * Что случилось с объёмом работ; есть только у `service_request_estimate`. Ревизия и действие
   * задают якорь дедупликации: повторное предъявление той же ревизии письма не удваивает, а новая
   * ревизия — это новое письмо, потому что предъявили другие числа.
   *
   * `exempted` — предъявление, прошедшее МИМО подписи: исполнитель заявил «согласование не
   * требуется», и рубильник это применил (Р3 плана освобождения). Своим действием, а не признаком
   * при `submit`: адресат у письма тот же (служба), а сказать оно обязано ровно противоположное —
   * не «ждём вашего решения», а «решение принято без вас». Письмо здесь — один из четырёх
   * механизмов контроля постфактум (Р13), и других предварительных барьеров у денег нет.
   */
  estimate?: { revision: number; action: ServiceEstimateMailAction };
  /**
   * Приложенные документы; есть только у `service_request_document`. Цели считает
   * `documentMailTargets` в маршруте — там, где известна сторона приложившего под блокировкой.
   */
  document?: {
    targets: Array<'office' | 'service'>;
    kind: ServiceFileKind;
    /** Имена файлов пачки: письмо называет, что именно подшили, а не «добавлено 2». */
    names: string[];
    /** Сколько файлов у заявки стало всего — чтобы адресат понимал, полон ли комплект. */
    total: number;
    /**
     * A document of a consumables request, which the contractor does not receive
     * (`serviceConsumablesHiddenFromContractors`, workflow-fixes plan Р7): the letter names the
     * kind and the file names, and those tell exactly what is closed to him. The addressees whose
     * source is the contractor are struck, not the whole target: the `service` side includes the
     * own named executors, to whom the letter is rightly addressed.
     */
    contractorBlind?: boolean;
  };
  /**
   * Реплика обсуждения; есть только у `service_request_comment`. Цели считает `chatMailTargets` из
   * контрактов — по адресатам самой реплики, а не по правам автора (§ 4).
   */
  comment?: {
    /**
     * The contract plan as is, `requester` included (ADR 0227, E9): the table lives in one place,
     * and this planner is the one that drops the target — the author's letter is the requester
     * planner's business (`service-request-requester-mail.ts`), with its own switch.
     */
    targets: ChatMailTarget[];
    /** Поимённые адресаты: письмо получит только назначенная учётка с правом исполнителя. */
    userIds: string[];
  };
  /** Дельта назначения; есть только у `service_request_assigned`. */
  assignment?: {
    /** Добавленные поимённо — не весь состав: задание уходит тому, кому его выдали. */
    userIds: string[];
    serviceCounterpartyId: string | null;
    previousServiceCounterpartyId: string | null;
  };
}

/**
 * Подготовка письма **до** транзакции: только то, что читается из конфигурации процесса и не
 * зависит от прав и состояния заявки (§5.9). Отказ здесь — мягкий исход, и транзакция идёт дальше
 * без почтовой части.
 *
 * Обратный адрес внутреннего тела считается здесь же: у двух сложившихся писем службе это автор
 * заявки, и его email — единственное, ради чего эта функция ходит в базу.
 */
export interface ServiceMailPreparation {
  intent: ServiceMailIntent;
  ctx: ServiceMailAudienceCtx;
  /** Исход конфигурации: `null` — препятствий нет, дальше решает транзакция. */
  configOutcome: 'mail_disabled' | 'channel_missing' | null;
}

/**
 * Обратный адрес внутреннего тела по событию (§5.8).
 *
 * `waiting_it` и `cancelled` отвечают автору заявки — так сложилось и менять это незачем: письмо
 * адресовано службе, а вопросы у неё именно к заявителю. У писем цикла обратный адрес — ящик
 * службы: это рабочая переписка по заявке, и ответ обязан попасть тем, кто её ведёт.
 */
const AUTHOR_REPLY_EVENTS: ReadonlySet<ModuleMailEvent> = new Set<ModuleMailEvent>([
  'service_request_waiting_it',
  'service_request_cancelled',
]);

export async function prepareServiceMail(
  intent: ServiceMailIntent,
): Promise<ServiceMailPreparation> {
  const channel = config.mail.accounts[SERVICE_MAIL_ACCOUNT];
  const channelEmail = channel.configured ? addressOf(channel.from) : '';
  const [author] = intent.authorId
    ? await db.select({ email: users.email }).from(users).where(eq(users.id, intent.authorId))
    : [];
  const authorEmail = author?.email ?? '';
  const ctx: ServiceMailAudienceCtx = {
    channelEmail,
    internalReplyTo: AUTHOR_REPLY_EVENTS.has(intent.event)
      ? authorEmail || channelEmail
      : channelEmail,
    actor: intent.actor,
  };
  const configOutcome = !config.mail.enabled
    ? 'mail_disabled'
    : !channelEmail
      ? 'channel_missing'
      : null;
  return { intent, ctx, configOutcome };
}

/**
 * Есть ли у заявки сторона сервиса. Это НЕ «назначена ли компания»: слоя у назначения два (Н5), и
 * заявку, которую ведёт свой сисадмин поимённо, сторона сервиса тоже имеет — иначе «приняли в
 * работу», «отменена» и приложенный акт не доходили бы до того, кто её и делает.
 *
 * Один предикат на все ветки намеренно: пока их было три — объявление целей, сбор кандидатов и
 * цели документа, — они успели разойтись, и реплика «Сервисному центру» на заявке без компании
 * объявляла обязательную цель, для которой никто не собирался.
 */
function hasServiceSide(side: ServiceRequestSide): boolean {
  return side.serviceCounterpartyId !== null || side.executorUserIds.length > 0;
}

/** Кому адресовано событие: обязательные цели, по которым и считается исход (§5.10). */
type RequiredTarget = 'office' | 'service' | 'assignment' | 'withdrawal';

/**
 * Обязательные цели события. `assigned` в этой таблице нет: у него цели считаются по дельте
 * намерения — выдали задание, отозвали его, или не случилось ни того ни другого (тогда письма и не
 * требовалось, §5.10).
 */
const TARGETS_BY_EVENT: Partial<Record<ModuleMailEvent, RequiredTarget[]>> = {
  /**
   * Сторона подрядчика у «Новой» — изменение решения 3 ADR 0153 (Р3). Там откат в «Новую» ему не
   * писал: «заявка снова ждёт разбора» адресовано службе. С полным контуром это перестало быть
   * правдой — `in_work → new` исполнителя не снимает, заявка остаётся за компанией, и молчание
   * означает, что она собирает выезд по заявке, которую разбирают заново. Второй путь в «Новую»
   * (возврат отменённой) исполнителя снимает сам, и подрядчика там не окажется по устройству.
   */
  service_request_waiting_it: ['office', 'service'],
  service_request_cancelled: ['office', 'service'],
  // Переход цикла касается обеих сторон; кто его вызвал, письма о нём не получает (§5.4).
  service_request_status_changed: ['office', 'service'],
};

/** Исход каждой цели по отдельности плюс общий: смешанный результат виден целиком (§5.10). */
export interface ServiceMailResult {
  outcome: ModuleMailOutcome;
  targets: ServiceMailTargets;
  /**
   * Кому письма поставлены — снимком. Адреса показывает ручка повтора («отправить ещё раз») и
   * пишет аудит: «кому ушло» иначе восстанавливалось бы только запросом в журнал писем. Ключи и
   * аудитории нужны разбору: по ключу письмо находится в очереди, аудитория объясняет, каким телом
   * оно ушло.
   */
  recipients: ServiceMailRecipient[];
}

// ── Сменный сток: намерение строки пачки вместо письма (Р10) ──

/**
 * ЧЬЯ ЭТО СТРОКА (план `docs/office-equipment-bulk-actions-plan.md`, Р10).
 *
 * Единственное, чего построитель письма не знает сам: идёт ли операция в составе пачки и какая
 * это строка. Признак приезжает ПАРАМЕТРОМ — через `runTx` доменного шага и `applyTransition`, — а
 * не глобальной переменной и не полем модуля: сток меняет то, куда уедет письмо человеку, и
 * решение об этом обязано быть видно в сигнатуре каждой точки, через которую оно прошло.
 *
 * Одиночная ручка не передаёт его никогда, и её путь остаётся сегодняшним до строки.
 */
export interface ServiceMailBulkSink {
  /** Пачка, в чьи намерения складывается письмо; она же — половина `dedupe_key` сводки. */
  operationId: string;
  /** Позиция строки в запросе: часть первичного ключа намерения, поэтому повтор строки не удваивает. */
  rowIndex: number;
}

/**
 * Отпечаток адресата сводки — по паре «аудитория + адрес», а НЕ по одному адресу.
 *
 * Из него собирается `dedupe_key = bulk:<operationId>:<recipientHash>`, а сводка ставится одна на
 * пару «адресат + аудитория» (Р10). Хешируй мы один адрес — два письма одному человеку, попавшему
 * в пачке и во внутреннюю аудиторию, и в копию, получили бы ОДИН ключ, и второе молча подавилось
 * бы уникальностью очереди `(kind, dedupe_key)`: адресат недосчитался бы письма, и следа об этом
 * не осталось бы нигде.
 *
 * Адрес сюда приходит уже нормализованным (`collectServiceMailRecipients`): группировка сводки не
 * должна зависеть от регистра.
 */
export function bulkMailRecipientHash(audience: ServiceMailAudience, email: string): string {
  return createHash('sha256').update(`${audience}|${email}`).digest('hex');
}

/**
 * Намерение строки — в таблицу пачки, той же транзакцией, что и сама мутация.
 *
 * `ON CONFLICT DO NOTHING` по пятёрке «операция + строка + адресат + аудитория + событие»: строка,
 * повторённая после takeover, не должна удвоить намерение — она либо не была зафиксирована вовсе
 * (тогда намерения нет), либо была вместе с ним (тогда его и не пишут заново).
 *
 * `projected_payload` хранит УЖЕ спроецированное тело: восстановить проекцию аудитории на
 * финализации из полной заявки нельзя — деньги, контакты и место видит не всякий читатель, а
 * финализатор о заявке не знает ничего.
 */
export async function putBulkMailItem(
  tx: Tx,
  params: {
    sink: ServiceMailBulkSink;
    recipient: ServiceMailRecipient;
    event: ModuleMailEvent;
    /** Готовая строка сводки для читателя ЭТОЙ аудитории — тема его же письма. */
    line: string;
    displayNumber: string;
  },
): Promise<void> {
  await tx
    .insert(serviceRequestBulkMailItems)
    .values({
      operationId: params.sink.operationId,
      rowIndex: params.sink.rowIndex,
      recipientHash: bulkMailRecipientHash(params.recipient.audience, params.recipient.email),
      recipientEmail: params.recipient.email,
      audience: params.recipient.audience,
      event: params.event,
      projectedPayload: { line: params.line, displayNumber: params.displayNumber },
    })
    .onConflictDoNothing();
}

// ── Потолок частоты и сводка окна (§5.11) ──

/** Вид письма-сводки: не бизнес-событие, поэтому в реестре событий и в админке его нет. */
const ACTIVITY_SUMMARY_KIND = 'service_request_activity_summary' as const;

/**
 * Сколько обычных писем модуля уже ушло на этот адрес по этой заявке в текущем UTC-часе.
 *
 * Считается ПОД `pg_advisory_xact_lock` по тройке «заявка + адрес + час»: два одновременных
 * события иначе прочитали бы один и тот же счёт и оба решили бы, что место ещё есть. Замок
 * транзакционный — он снимается вместе с коммитом, и держать его дольше самой вставки не нужно.
 *
 * Сводки в счёт не входят: иначе одно окно душило бы следующее.
 */
export async function windowCount(
  tx: Tx,
  requestId: string,
  email: string,
  hour: string,
): Promise<number> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${requestId}:${email}:${hour}`}))`);
  const rows = await tx.execute<{ count: string }>(sql`
    SELECT count(*)::text AS count FROM mail_messages
     WHERE entity_type = 'serviceRequest' AND entity_id = ${requestId}
       AND to_email = ${email}
       AND NOT is_test
       AND kind <> ${ACTIVITY_SUMMARY_KIND}
       AND created_at >= date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`);
  return Number(rows.rows[0]?.count ?? 0);
}

/** Текущее окно: час в UTC. Ключ сводки строится по нему, и он же ограничивает счёт. */
/**
 * Текущее окно — час по часам БАЗЫ, а не процесса.
 *
 * Счёт писем окна берёт границу от `now()` транзакции; возьми ключ сводки время из `new Date()` — и
 * при расхождении часов приложения с Postgres (или на транзакции, пересёкшей границу часа) ключ
 * уехал бы в соседнее окно. Следствие видно не сразу и хуже потока: сводка, записанная ключом
 * следующего часа, подавит сводку САМОГО следующего часа, и адресат останется без единого письма.
 */
export async function currentHour(tx: Tx): Promise<string> {
  const rows = await tx.execute<{ hour: string }>(
    sql`SELECT to_char(date_trunc('hour', now() AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24') AS hour`,
  );
  return rows.rows[0]!.hour;
}

/**
 * The summary instead of the next letter: "the request is busy, no letter per step until the end
 * of the hour". ONE per window — the key carries no event, so simultaneous events of different
 * kinds do not create two summaries; `onConflictDoNothing` suppresses every later one.
 *
 * The link follows the audience fields map (`portalLink`), not a check for `internal` (ADR 0227,
 * E6): the request author has a portal and keeps the link, an outside reader is told to call the
 * service instead. Reply-To is the recipient's own — for the author that is the `repair` address
 * (ADR 0258), the same as in the author's single letters, so the summary must carry it explicitly.
 */
export async function queueActivitySummary(
  tx: Tx,
  params: {
    requestId: string;
    recipient: ServiceMailRecipient;
    hour: string;
    data: ServiceLetterData;
  },
): Promise<'queued' | 'mail_failed'> {
  /**
   * Сводка окна могла быть поставлена раньше и умереть в dead-letter. Тогда `onConflictDoNothing`
   * ниже промолчит, и цель считалась бы достигнутой: портал ответил бы «письмо ушло», а адресат
   * не получил бы за час ничего. Поэтому состояние существующей сводки спрашивается прямо (§5.11).
   */
  const existing = await tx.execute<{ status: string }>(sql`
    SELECT status::text AS status FROM mail_messages
     WHERE kind = ${ACTIVITY_SUMMARY_KIND}
       AND dedupe_key = ${`${params.requestId}:${params.recipient.email}:${params.hour}`}`);
  const status = existing.rows[0]?.status;
  if (status === 'failed') return 'mail_failed';
  if (status) return 'queued';
  const number = formatServiceRequestNumber(params.data.num);
  const withLink = SERVICE_MAIL_AUDIENCE_FIELDS[params.recipient.audience].portalLink;
  const requester = params.recipient.audience === 'requester';
  const content: MailContent = {
    title: `${number} — по заявке идёт работа`,
    blocks: [
      {
        kind: 'paragraph',
        text:
          `По заявке ${number} сегодня много событий, и письма по каждому шагу до конца часа ` +
          'отправляться не будут.',
      },
      ...(withLink
        ? [
            {
              kind: 'link' as const,
              href: `${config.publicOrigin}/office-equipment?tab=requests&open=${params.requestId}`,
              label: 'Открыть заявку в портале',
            },
          ]
        : [
            {
              kind: 'paragraph' as const,
              text: 'Чтобы узнать подробности, свяжитесь со службой оргтехники.',
            },
          ]),
      ...(requester
        ? [
            {
              kind: 'note' as const,
              text: requesterLetterFooter(isServiceRequestClosed(params.data.status)),
            },
          ]
        : []),
    ],
  };
  const rendered = renderMail(content);
  await queuePreparedMail(
    {
      kind: ACTIVITY_SUMMARY_KIND,
      dedupeKey: `${params.requestId}:${params.recipient.email}:${params.hour}`,
      to: params.recipient.email,
      account: SERVICE_MAIL_ACCOUNT,
      replyTo: params.recipient.replyTo,
      subject: `${number} — по заявке идёт работа`,
      text: rendered.text,
      html: rendered.html,
      entityType: 'serviceRequest',
      entityId: params.requestId,
    },
    { tx },
  );
  return 'queued';
}

/**
 * Ставит письма события внутри уже открытой транзакции заявки (§5.2).
 *
 * Порядок шагов обязателен и объяснён в §5.10: рубильник спрашивается ПЕРВЫМ и переопределяет уже
 * вычисленный исход конфигурации — если писать не велено, состояние сервера к делу не относится;
 * затем «а требовалось ли письмо вообще»; и только потом почта, канал и адресаты.
 *
 * Сторона заявки снимается ДО бизнес-изменения самой ручкой и приезжает параметром: отмена
 * сбрасывает исполнителя тем же переходом, и строка, перечитанная после него, о подрядчике уже не
 * помнит — письмо «выезд не требуется» ушло бы одной службе.
 */
export async function queueServiceMailForIntent(
  tx: Tx,
  params: {
    prepared: ServiceMailPreparation;
    side: ServiceRequestSide;
    requestId: string;
    /**
     * Якорь ключа дедупликации: строка истории статуса у переходов, свой у прочих событий.
     *
     * **Двоеточий в якоре быть не должно.** Ключ собран как `событие:якорь:адресат`, и разбор его
     * полей — не теория: по третьему полю письма отбирают тесты и разбор очереди. Якорь с
     * двоеточиями («…:rev1:submit») сдвигает адресата на пятое место, и письмо перестаёт находиться
     * там, где его ищут. Поэтому составной якорь склеивается дефисами.
     */
    anchor: string;
    /** Отличает осознанный повтор кнопкой от дубля (Р70). */
    idempotencyKey?: string;
    /** Контекст факта: прежний статус, причина перехода, действие с объёмом работ. */
    extra?: ServiceLetterExtra;
    /**
     * Документы пачки — вместе с целями, посчитанными по стороне приложившего. Приезжают сюда, а
     * не в намерение, потому что сторона известна только под блокировкой заявки: до транзакции
     * назначение ещё могли сменить.
     */
    document?: NonNullable<ServiceMailIntent['document']>;
    /** Адресаты реплики — по той же причине, что и документы: их считает транзакция отправки. */
    comment?: NonNullable<ServiceMailIntent['comment']>;
    /**
     * СМЕННЫЙ СТОК (Р10 плана `docs/office-equipment-bulk-actions-plan.md`). `null`/отсутствие —
     * обычный путь: строка `mail_messages` и задача отправки, ровно как сегодня. Заполненный —
     * операция идёт в составе пачки, и готовое намерение кладётся в
     * `service_request_bulk_mail_items`, откуда его заберёт один digest на пару «адресат +
     * аудитория».
     *
     * Меняется ТОЛЬКО последний шаг — доставка. Рубильник события, обязательные цели, конфигурация,
     * сбор адресатов, их аудитории и сборка тела остаются те же и в том же порядке: пачка не имеет
     * права решать «кому и что можно сообщить» иначе, чем одиночная ручка.
     */
    bulk?: ServiceMailBulkSink | null;
  },
): Promise<ServiceMailResult> {
  const { ctx } = params.prepared;
  // Документы дополняют намерение уже внутри транзакции — см. `params.document`.
  const intent: ServiceMailIntent = {
    ...params.prepared.intent,
    ...(params.document ? { document: params.document } : {}),
    ...(params.comment ? { comment: params.comment } : {}),
  };
  const targets: ServiceMailTargets = {};

  /**
   * Единственный выход из функции, и он же — единственное место записи следа. След обязан
   * оставаться на КАЖДОМ исходе, а не только на успешном: «письма не было» разбирают через месяц,
   * и `event_off` (администратор выключил) от `no_recipients` (писать некуда) отличает как раз эта
   * запись. У `queued` строки очереди есть и без неё, у остальных исходов — нет ничего.
   */
  const finish = async (
    outcome: ModuleMailOutcome,
    recipients: ServiceMailRecipient[] = [],
  ): Promise<ServiceMailResult> => {
    await writeAuditTx(tx, {
      // Empty for an actor that is no account: a reply that came by mail from the assigned
      // company's shared mailbox (ADR 0258). The column is a foreign key to users, and a blank
      // string is not a user; the sender's address is in the log of the incoming letter.
      actorUserId: intent.actor.id || null,
      action: 'serviceRequest.mailPlanned',
      entityType: 'serviceRequest',
      entityId: params.requestId,
      // Адреса — в журнал, а не в лог: у аудита есть право доступа, у логов его нет.
      metadata: {
        event: intent.event,
        outcome,
        targets,
        recipients: recipients.map((r) => r.email),
        sources: recipients.map((r) => r.source),
        /*
         * Чьей пачкой сделана строка (план массовых действий, Р8 и К5). Исход
         * `batched_for_summary` честно говорит, что письма по строке не было, — но без этого поля
         * не ответить, КАКАЯ пачка забрала его в сводку, а разбирают такое через месяц и по
         * журналу. Вне пачки ключа нет вовсе: `null` читался бы и как «не пачкой», и как «запись
         * сделана до этой правки».
         */
        ...(params.bulk
          ? { bulkOperationId: params.bulk.operationId, bulkRowIndex: params.bulk.rowIndex }
          : {}),
      },
    });
    logger.info(
      { requestId: params.requestId, event: intent.event, outcome, recipients: recipients.length },
      'письмо модуля: итог планирования',
    );
    return { outcome, targets, recipients };
  };

  if (!(await isServiceMailEventEnabled(tx, intent.event))) return finish('event_off');

  let required = requiredTargetsOf(intent, params.side);
  if (required.length === 0) return finish('not_needed');

  if (params.prepared.configOutcome) return finish(params.prepared.configOutcome);

  let candidates = await candidatesOf(tx, intent, params.side, ctx);
  if (intent.event === 'service_request_document' && intent.document?.contractorBlind) {
    ({ candidates, required } = withholdFromContractor(candidates, required));
    // Every target was withheld and nobody else is left (not even a copy): the letter is not owed
    // to anyone, which is `not_needed` and not the red «no recipients» of a missing address.
    if (required.length === 0 && candidates.length === 0) return finish('not_needed');
  }
  const recipients = collectServiceMailRecipients(candidates, ctx.actor);
  /** Хоть одна сводка окна мертва: исход события обязан это назвать, а не отчитаться «ушло». */
  let deadSummary = false;

  /**
   * Данные письма — своей же строкой в той же транзакции. Отказать по данным это чтение не может:
   * заявки нет только если нет и транзакции. Ошибка **сборки тела** ловится вызывающим и даёт
   * мягкий исход `mail_failed` — заявка есть, письма нет.
   */
  if (recipients.length > 0) {
    const data = await loadServiceLetterData(tx, params.requestId);
    /**
     * Ошибка **сборки тела** — обычное исключение приложения: оно ловится до следующей SQL-команды
     * и даёт мягкий исход `mail_failed` (заявка есть, письма нет). Отказ же самой базы — чтения
     * адресатов или вставки строки очереди — сюда не попадает и летит наружу, откатывая всё:
     * прятать потерю атомарного outbox под мягким исходом нельзя (§5.9).
     */
    /**
     * Тела собираются ТОЛЬКО тех аудиторий, которые есть среди адресатов, а не все четыре разом.
     * Разница не в экономии: письмо о назначении без назначенных — законный случай (компанию сняли,
     * поимённых нет, уходит один отзыв), а тело `internal` на нём обязано падать — исполнителей
     * действительно нет. Рендери мы всё подряд, этот отзыв отвечал бы `mail_failed` и не уходил
     * бы вовсе.
     */
    let letters: Partial<ServiceLetters>;
    try {
      letters = renderServiceLettersFor(
        intent.event,
        data,
        new Set(recipients.map((r) => r.audience)),
        params.extra,
      );
    } catch (e) {
      logServiceMailFailure(params.requestId, e);
      return finish('mail_failed');
    }
    /**
     * СМЕННЫЙ СТОК ПАЧКИ (Р10) — здесь, ПОСЛЕ всех решений и вместо одной лишь доставки.
     *
     * Выше уже спрошены рубильник события, обязательные цели, конфигурация, адресаты, их аудитории
     * и собрано тело: «кому и что можно сообщить» пачка решает тем же кодом, что одиночная ручка, —
     * иначе массовый режим стал бы вторым, более щедрым набором правил.
     *
     * Потолка частоты здесь нет намеренно: он считается по тройке «заявка + адрес + час» и от пачки
     * по РАЗНЫМ заявкам не спасает вовсе (§2.4). Его место занимает сама сводка — одно письмо на
     * пару «адресат + аудитория» на всю операцию.
     *
     * Строкой сводки становится ТЕМА письма этой аудитории: она собрана тем же построителем и
     * содержит номер, срочность и событие — то есть ровно то, что разрешено даже копии. Своей
     * проекции сток не изобретает: второй набор правил доступа разошёлся бы с первым на первой же
     * правке.
     */
    if (params.bulk) {
      const displayNumber = formatServiceRequestNumber(data.num);
      for (const recipient of recipients) {
        await putBulkMailItem(tx, {
          sink: params.bulk,
          recipient,
          event: intent.event,
          line: letters[recipient.audience]!.subject,
          displayNumber,
        });
      }
      /*
       * Исход считается ТЕМ ЖЕ разбором обязательных целей, что у одиночного письма, и только
       * потом «поставлено в очередь» заменяется на «сложено в сводку»: пачка не имеет права
       * проглотить `no_recipients`. Строка, у которой обязательному адресату писать некуда,
       * обязана сказать это своим исходом — сводка ей не поможет, письма всё равно не будет.
       *
       * И `batched_for_summary` вместо `queued` не косметика: письма в очереди ещё нет, и аудит,
       * сказавший «ушло», врал бы разбору «почему адресат ничего не получил».
       */
      const outcome = outcomeOf(required, recipients, targets);
      for (const key of Object.keys(targets) as (keyof ServiceMailTargets)[]) {
        if (targets[key] === 'queued') targets[key] = 'batched_for_summary';
      }
      return finish(outcome === 'queued' ? 'batched_for_summary' : outcome, recipients);
    }

    const limit = config.serviceRequests.mailMaxPerRequestHour;
    const hour = await currentHour(tx);
    for (const recipient of recipients) {
      /**
       * Потолок считается на КАЖДЫЙ адрес отдельно: активная заявка шумит не всем сразу — служба
       * ведёт десяток заявок, а подрядчик читает одну. Ноль снимает потолок совсем.
       */
      if (limit > 0 && (await windowCount(tx, params.requestId, recipient.email, hour)) >= limit) {
        const summary = await queueActivitySummary(tx, {
          requestId: params.requestId,
          recipient,
          hour,
          data,
        });
        // Сводка окна умерла — значит адресат за этот час не получит ничего, и «ушло» было бы
        // ложью ровно про того, ради кого письмо и существует.
        if (summary === 'mail_failed') deadSummary = true;
        continue;
      }
      await queuePreparedMail(
        {
          kind: intent.event as MailKind,
          dedupeKey: `${intent.event}:${params.anchor}:${recipient.key}${
            params.idempotencyKey ? `:${params.idempotencyKey}` : ''
          }`,
          to: recipient.email,
          account: SERVICE_MAIL_ACCOUNT,
          replyTo: recipient.replyTo,
          subject: letters[recipient.audience]!.subject,
          text: letters[recipient.audience]!.text,
          html: letters[recipient.audience]!.html,
          entityType: 'serviceRequest',
          entityId: params.requestId,
        },
        { tx },
      );
    }
  }

  if (deadSummary) return finish('mail_failed', recipients);
  return finish(outcomeOf(required, recipients, targets), recipients);
}

/**
 * The document letter of a consumables request, without the contractor's side (workflow-fixes plan
 * Р7): the addressees whose source is the contractor — his live operators and the company mailbox —
 * are struck, those of the own side stay.
 *
 * The `service` target counts as served if a named in-house executor is left. If none is, the
 * target itself is withdrawn from the required ones, and not left to fail: its only addressees were
 * removed by the visibility policy, not by a missing address, and the outcome must say «not owed»
 * (`not_needed`) instead of «no recipients», which sends the administrator to fix a mailbox that
 * does not need fixing. A target that had no addressee before the policy is NOT withdrawn — there the
 * missing address is the real story.
 */
function withholdFromContractor(
  candidates: ServiceMailRecipient[],
  required: RequiredTarget[],
): { candidates: ServiceMailRecipient[]; required: RequiredTarget[] } {
  const kept = candidates.filter(
    (candidate) => candidate.source !== 'contractor' && candidate.source !== 'contractor_withdrawn',
  );
  const struck = kept.length !== candidates.length;
  const served = kept.some((candidate) => candidate.source === 'internal_user');
  return {
    candidates: kept,
    required: struck && !served ? required.filter((target) => target !== 'service') : required,
  };
}

/**
 * The chat targets this planner serves. `requester` is dropped here and only here (ADR 0227, E9):
 * mapped like the others it would fall into `service` and demand a contractor letter for a message
 * written to the author.
 */
function serviceChatTargets(targets: readonly ChatMailTarget[]): Array<'office' | 'service'> {
  return targets.filter((t): t is 'office' | 'service' => t !== 'requester');
}

/**
 * Что это письмо обязано доставить. Пустой список означает «письма не требовалось» — исход
 * `not_needed`, по которому портал молчит: правка состава, никого не назначившая, не повод звать
 * заводить ящик (ADR 0153, §4а).
 */
function requiredTargetsOf(intent: ServiceMailIntent, side: ServiceRequestSide): RequiredTarget[] {
  if (intent.event === 'service_request_comment') {
    const plan = intent.comment;
    if (!plan) return [];
    const targets: RequiredTarget[] = serviceChatTargets(plan.targets)
      .filter((t) => t !== 'service' || hasServiceSide(side))
      .map((t) => (t === 'office' ? 'office' : 'service'));
    // Поимённый адресат — тоже обязательство: реплика написана конкретному человеку, и «письма
    // нет» здесь означает, что он о ней не узнает.
    if (plan.userIds.length > 0 && !targets.includes('service')) targets.push('service');
    return targets;
  }
  if (intent.event === 'service_request_document') {
    // Цели посчитаны маршрутом по стороне приложившего: здесь их только фильтрует наличие стороны.
    return (intent.document?.targets ?? []).filter((t) => t !== 'service' || hasServiceSide(side));
  }
  if (intent.event === 'service_request_estimate') {
    /**
     * Направление письма у объёма работ зависит от действия, а не от события: предъявление адресуют
     * тому, кто отвечает (служба), а решение и возврат в правку — тому, кто работал (сервис).
     * Одна цель на оба случая означала бы, что исполнитель читает собственное предъявление, а
     * служба — собственный отказ.
     */
    if (intent.estimate?.action === 'submit' || intent.estimate?.action === 'exempted') {
      return ['office'];
    }
    return hasServiceSide(side) ? ['service'] : [];
  }
  if (intent.event === 'service_request_assigned') {
    const a = intent.assignment;
    if (!a) return [];
    const list: RequiredTarget[] = [];
    if (a.userIds.length > 0 || a.serviceCounterpartyId !== null) list.push('assignment');
    if (a.previousServiceCounterpartyId) list.push('withdrawal');
    return list;
  }
  const declared = TARGETS_BY_EVENT[intent.event] ?? [];
  // Сторона подрядчика — цель только там, где заявка за ним: у нераспределённой её нет вовсе, и
  // требовать доставки некому.
  return declared.filter((t) => t !== 'service' || hasServiceSide(side));
}

/** Кандидаты в адресаты по событию: сторонами, а не перечнем ящиков (§5.2). */
async function candidatesOf(
  tx: Tx,
  intent: ServiceMailIntent,
  side: ServiceRequestSide,
  ctx: ServiceMailAudienceCtx,
): Promise<ServiceMailRecipient[]> {
  const list: ServiceMailRecipient[] = [];

  if (intent.event === 'service_request_assigned') {
    const a = intent.assignment;
    /**
     * Ящика канала здесь нет намеренно: назначение сделала служба, и второе письмо об этом ей ни о
     * чём не сообщает. Впиши его сюда — и задание исполнителю подменилось бы уведомлением службе.
     */
    if (a) {
      list.push(...(await namedRecipients(tx, a.userIds, ctx)));
      if (a.serviceCounterpartyId) {
        list.push(
          ...(await counterpartySideRecipients(tx, a.serviceCounterpartyId, 'assigned', ctx)),
        );
      }
      if (a.previousServiceCounterpartyId) {
        list.push(
          ...(await counterpartySideRecipients(
            tx,
            a.previousServiceCounterpartyId,
            'withdrawn',
            ctx,
          )),
        );
      }
    }
  } else if (intent.event === 'service_request_comment') {
    for (const target of serviceChatTargets(intent.comment?.targets ?? [])) {
      if (target === 'office') list.push(...(await sideRecipients(tx, side, 'office', ctx)));
      if (target === 'service' && hasServiceSide(side)) {
        /**
         * Сторона сервиса у реплики — такая же, как у остальных событий, включая общий ящик
         * компании (уточнение заказчика 04.09.2026). Ящик подрядчика получает письма по ТЕМ
         * заявкам, которые ему назначены, — и обсуждение по ним такое же его дело, как задание и
         * бумаги: у компании без учёток в портале это единственный способ прочитать реплику.
         *
         * Отбор «только свои заявки» держится сам собой: сторона считается по
         * `serviceCounterpartyId` заявки, и в письма чужой заявки этот ящик не попадает никогда.
         */
        list.push(...(await sideRecipients(tx, side, 'service', ctx)));
      }
    }
    for (const userId of intent.comment?.userIds ?? []) {
      list.push(...(await sideRecipients(tx, side, { userId }, ctx)));
    }
  } else if (
    intent.event === 'service_request_estimate' ||
    intent.event === 'service_request_document'
  ) {
    for (const target of requiredTargetsOf(intent, side)) {
      if (target === 'office') list.push(...(await sideRecipients(tx, side, 'office', ctx)));
      if (target === 'service') list.push(...(await sideRecipients(tx, side, 'service', ctx)));
    }
  } else {
    for (const target of TARGETS_BY_EVENT[intent.event] ?? []) {
      if (target === 'office') list.push(...(await sideRecipients(tx, side, 'office', ctx)));
      if (target === 'service' && hasServiceSide(side)) {
        list.push(...(await sideRecipients(tx, side, 'service', ctx)));
      }
    }
  }

  // Копии — последними: первый источник побеждает, и доверенное тело не подменяется наблюдательским.
  list.push(...(await copyRecipients(tx, intent.event, ctx)));
  return list;
}

/**
 * Общий исход по обязательным целям (§5.10). Копия на него не влияет: она наблюдатель, и её письмо
 * не отменяет того, что задание никуда не ушло.
 *
 * `no_recipients` побеждает частичный успех намеренно: письмо в ящик службы правда про службу и
 * ложь про того, кто собрался выезжать (ADR 0153, §4а). Кто именно остался без письма, видно в
 * `targets`.
 */
function outcomeOf(
  required: RequiredTarget[],
  recipients: ServiceMailRecipient[],
  targets: ServiceMailTargets,
): ModuleMailOutcome {
  const reached: Record<RequiredTarget, boolean> = {
    office: recipients.some((r) => r.source === 'channel'),
    service: recipients.some((r) => r.source === 'contractor' || r.source === 'internal_user'),
    assignment: recipients.some((r) => r.source === 'contractor' || r.source === 'internal_user'),
    withdrawal: recipients.some((r) => r.source === 'contractor_withdrawn'),
  };
  let outcome: ModuleMailOutcome = 'queued';
  for (const target of required) {
    const ok = reached[target];
    /**
     * У каждой цели своя ячейка: назначение и отзыв — два разных обязательства одного письма, и
     * записанные в одно поле они затирали бы друг друга. Смешанный результат («задание ушло, отзыв
     * некому») читается только по раздельным ячейкам.
     */
    const outcomeOfTarget: ModuleMailOutcome = ok ? 'queued' : 'no_recipients';
    if (target === 'office') targets.office = outcomeOfTarget;
    else if (target === 'withdrawal') targets.withdrawal = outcomeOfTarget;
    else targets.service = outcomeOfTarget;
    if (!ok) outcome = 'no_recipients';
  }
  // Поимённый адресат реплики виден отдельно: «написали инженеру, а письма ему нет» — не то же
  // самое, что «стороне сервиса писать некуда».
  const named = recipients.filter((r) => r.source === 'internal_user');
  if (named.length > 0) targets.user = 'queued';
  if (recipients.some((r) => r.source === 'copy')) targets.copies = 'queued';
  return outcome;
}

/** Что письмо рассказывает о заявке. Собирается одним запросом по её же строке. */
export interface ServiceLetterData {
  requestId: string;
  num: number;
  status: ServiceRequestStatus;
  isUrgent: boolean;
  urgencyReason: string;
  description: string;
  responsibleName: string;
  responsiblePhone: string;
  /**
   * Аппарат заявки: `null` — заявки без аппарата (Р8, ADR 0146, решение 7). Признак стоит отдельным
   * полем, а не выводится из пустых реквизитов: пустое наименование бывает и у испорченной карточки,
   * а письмо обязано различать «аппарата нет» и «аппарат есть, но мы про него ничего не написали».
   */
  officeEquipmentId: string | null;
  equipmentName: string;
  equipmentSerialNumber: string;
  equipmentInventoryNumber: string;
  equipmentLocation: string;
  /**
   * Площадка предмета. Пустеет вместе с аппаратом — снимок места у заявки «от отдела» брать
   * неоткуда, — и приезжает из ЛЕВОГО соединения: внутреннее уронило бы сборку письма целиком
   * («Заявка … не найдена при сборке письма»), то есть заведение такой заявки отвечало бы
   * `mail_failed` на ровном месте.
   */
  objectCode: string | null;
  objectName: string | null;
  /**
   * Where the unit stands now, when it moved after filing (ADR 0215). Contractors often read only
   * the letter, so the letter must not keep sending them to the declared site after IT recorded
   * where the unit really is.
   */
  currentPlace: ServiceRequestCurrentPlaceDto | null;
  departmentName: string | null;
  attachments: number;
  authorName: string | null;
  /**
   * Кого назначили — готовой строкой, потому что письмо её только печатает: «Иванов И. И.,
   * Петров П. П.». Пусто — поимённых исполнителей нет; у заявки, отданной одному лишь подрядчику,
   * это нормальное состояние (§4.2).
   */
  executorNames: string;
  /** Сервисная компания, если заявка назначена ей; `null` — своими силами. */
  serviceName: string | null;
  /** Предъявленная сумма объёма работ; `null` — не предъявляли. Копии не показывается (§5.6). */
  estimatedTotalAmount: string | null;
}

/** Транзакция drizzle: письмо ставится вместе с тем, ради чего оно отправляется. */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Данные письма — одним запросом по строке самой заявки, внутри той же транзакции. Чтение
 * собственной только что записанной строки отказать по данным не может: её нет только если нет и
 * транзакции. Собирать те же поля дважды — в ручке заведения и в ручке перехода — значило бы
 * завести два письма, расходящихся с первой правки.
 */
export async function loadServiceLetterData(tx: Tx, requestId: string): Promise<ServiceLetterData> {
  const [row] = await tx
    .select({
      r: serviceRequests,
      objectCode: constructionObjects.code,
      objectName: constructionObjects.name,
      departmentName: departments.name,
      authorName: users.fullName,
      serviceName: counterparties.name,
      attachments: sql<number>`(
        SELECT count(*)::int FROM ${serviceRequestFiles}
         WHERE ${serviceRequestFiles.requestId} = ${serviceRequests.id}
      )`,
      /**
       * Исполнители подзапросом с псевдонимом, а не соединением: строк на заявку несколько, и
       * соединение размножило бы саму заявку — вложения посчитались бы по разу на исполнителя.
       * Псевдоним `ex_user` обязателен: `users` уже стоит в этом запросе автором заявки.
       */
      executorNames: sql<string>`(
        SELECT coalesce(string_agg(ex_user.full_name, ', ' ORDER BY ex_user.full_name), '')
          FROM ${serviceRequestExecutors} ex
          JOIN ${users} ex_user ON ex_user.id = ex.user_id
         WHERE ex.request_id = ${serviceRequests.id}
      )`,
    })
    .from(serviceRequests)
    .leftJoin(constructionObjects, eq(serviceRequests.equipmentObjectId, constructionObjects.id))
    .leftJoin(departments, eq(serviceRequests.customerDepartmentId, departments.id))
    .leftJoin(users, eq(serviceRequests.createdBy, users.id))
    .leftJoin(counterparties, eq(serviceRequests.serviceCounterpartyId, counterparties.id))
    .where(eq(serviceRequests.id, requestId));
  if (!row) throw new Error(`Заявка ${requestId} не найдена при сборке письма`);
  const currentPlace = await currentPlaceByRequest([row.r], tx);

  return {
    requestId,
    num: row.r.num,
    status: row.r.status,
    isUrgent: row.r.isUrgent,
    urgencyReason: row.r.urgencyReason,
    description: row.r.description,
    responsibleName: row.r.responsibleName,
    responsiblePhone: row.r.responsiblePhone,
    // Колонка ещё `NOT NULL` (снимает выпуск 2б) — расширение до `string | null` записано в типе
    // поля, а не здесь: значение придёт пустым позже, чем ветка «аппарата нет» понадобится.
    officeEquipmentId: row.r.officeEquipmentId,
    equipmentName: row.r.equipmentName,
    equipmentSerialNumber: row.r.equipmentSerialNumber,
    equipmentInventoryNumber: row.r.equipmentInventoryNumber,
    equipmentLocation: row.r.equipmentLocation,
    objectCode: row.objectCode,
    objectName: row.objectName,
    currentPlace: currentPlace.get(requestId) ?? null,
    departmentName: row.departmentName,
    attachments: row.attachments,
    authorName: row.authorName,
    executorNames: row.executorNames,
    serviceName: row.serviceName,
    estimatedTotalAmount: row.r.estimatedTotalAmount,
  };
}

/**
 * "Where it stands" lines (ADR 0215). After a move the letter names the current place first and
 * keeps the request's own site as a second line only when the site differs — the reader must know
 * both where to go and why the request still says otherwise.
 */
function placeLinesOf(data: ServiceLetterData): string[] {
  // The site by name only (ADR 0253), like every other place wording of the module.
  const filed = `${data.objectName ?? ''}${data.equipmentLocation ? `, ${data.equipmentLocation}` : ''}`;
  const now = data.currentPlace;
  if (!now) return [`Где стоит: ${filed}`];
  const words = officeEquipmentPlaceWords({
    objectName: now.object.name,
    location: now.location,
    state: now.state,
    stateNote: now.stateNote,
  });
  return [
    `Где стоит сейчас: ${words} (перемещён ${dayOf(now.movedOn)})`,
    ...(now.object.code !== data.objectCode ? [`В заявке указано: ${filed}`] : []),
  ];
}

/** "2026-09-29" → "29.09.2026": letters are read outside the portal, in Russian day order. */
function dayOf(iso: string): string {
  const [yyyy, mm, dd] = iso.split('-');
  return `${dd}.${mm}.${yyyy}`;
}

/** Unit identifiers on one line: the serial is printed by the maker, the inventory tag by finance. */
function numbersOf(data: ServiceLetterData): string {
  // A request without a unit has no identifiers at all, so its empty snapshot adds nothing.
  if (data.officeEquipmentId === null) return '';
  const parts = [
    data.equipmentInventoryNumber ? `инв. ${data.equipmentInventoryNumber}` : '',
    data.equipmentSerialNumber ? `SN ${data.equipmentSerialNumber}` : '',
  ].filter(Boolean);
  return parts.join(', ');
}

/** Кому отдали заявку — одной строкой: свои сотрудники и подрядчик перечисляются подряд (§4.2). */
export function assigneesOf(data: ServiceLetterData): string {
  return [data.executorNames, data.serviceName ?? ''].filter(Boolean).join(', ');
}

/**
 * The message of a chat letter. Files travel as NAMES with their audience, never as attachments
 * (ADR 0254, «Files in letters»): a letter is mail, and a file that mail delivered must not go back
 * out by mail to readers who may not open it. Each letter decides per recipient what it may show
 * (`chatLetterFileLines`).
 */
export interface ServiceLetterMessage {
  authorName: string;
  addressees: string;
  body: string;
  files?: { name: string; audience: ServiceChatFileAudience }[];
  /**
   * The request is a consumables one and the contractor's side is cut off from its nomenclature
   * (`serviceConsumablesHiddenFromContractors`, Р7): his letter says nothing about the files, not
   * even their number. The message text stays — the same text is in his feed.
   */
  contractorBlind?: boolean;
}

/**
 * The file lines of a chat letter for ONE audience: names for the readers who may open the files,
 * and for the requester a count of the ones that are «доступны службе». The rule is not repeated
 * here: it is `splitChatAttachments`, the function behind the feed, the history and the download.
 *
 * `copy` gets nothing — it does not get the message either (`description` is closed to it). The
 * line says where to find the files: the portal for those who have it, a reply to the letter for the
 * contractor, who has no account and writes to the service by mail.
 */
export function chatLetterFileLines(
  message: ServiceLetterMessage,
  audience: ServiceMailAudience,
): string[] {
  const files = message.files ?? [];
  if (files.length === 0 || audience === 'copy') return [];
  const contractor = audience === 'contractor' || audience === 'contractor_withdrawn';
  const { visible, hidden } = splitChatAttachments(files, {
    audience: audience === 'requester' ? 'requester' : 'finance',
    consumablesHidden: contractor && message.contractorBlind === true,
  });
  const lines: string[] = [];
  if (visible.length > 0) {
    const names = visible.map((file) => file.name).filter((name) => name !== '');
    lines.push(
      `Вложения: ${names.length > 0 ? names.join(', ') : visible.length} ${
        contractor ? '(запросите их ответом на письмо)' : '(см. в портале)'
      }`,
    );
  }
  if (hidden > 0) lines.push(`Вложения, доступные службе: ${hidden}`);
  return lines;
}

/**
 * Контекст факта: то, чего в строке заявки уже нет к моменту письма.
 *
 * Прежний статус после перехода не прочитать ниоткуда, кроме истории, а письмо о переходе без «было»
 * отвечает на половину вопроса: «Отложена» без «из работы» читается как заведение отложенной
 * заявки. С объёмом работ то же: строка помнит текущую ревизию, но не то, что с ней сейчас сделали.
 */
export interface ServiceLetterExtra {
  fromStatus?: ServiceRequestStatus | null;
  comment?: string;
  estimate?: { revision: number; action: ServiceEstimateMailAction };
  document?: { kind: ServiceFileKind; names: string[]; total: number };
  /**
   * Реплика целиком: у подрядчика без учётки письмо — единственный носитель, и «вам написали» без
   * текста заставило бы его звонить, чтобы узнать что.
   */
  message?: ServiceLetterMessage;
  /**
   * The status the request entered. Production letters are built after the transition, so it
   * equals `data.status`; it travels explicitly because the requester letter's wording depends on
   * it, and the debug send renders a sample state the sample request is not in (ADR 0227).
   */
  toStatus?: ServiceRequestStatus;
  /** The portal made the transition itself (auto-close): the author reads «…автоматически». */
  automatic?: boolean;
}

/** Что произошло с объёмом работ — словами, которыми это называют в портале. */
const ESTIMATE_ACTION_LABELS: Record<ServiceEstimateMailAction, string> = {
  submit: 'предъявлен',
  approved: 'согласован',
  reopened: 'возвращён в правку',
  // Не «предъявлен», и не «согласован»: подписи под этой суммой не будет вовсе, и письмо обязано
  // сказать это первым же словом — именно оно и есть повод прочитать письмо (Р13).
  exempted: 'предъявлен и принят без согласования: заявил оператор сервисной компании',
};

/**
 * Сумма письмом: рубли с копейками, как в карточке. `numeric` приезжает строкой, и печатать его
 * как есть («14300.00») в письме нельзя — это цена, её читает человек.
 */
function formatEstimateAmount(amount: string): string {
  const value = Number(amount);
  return Number.isFinite(value)
    ? `${value.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽`
    : amount;
}

/**
 * Что аудитории **разрешено видеть в теле** (§5.6, ADR 0159, решение 7).
 *
 * Карта, а не россыпь `if` по телу письма: состав полей — это правило доступа, и оно обязано
 * читаться одним куском. Закрыта `satisfies Record<ServiceMailAudience, …>` — новая аудитория не
 * проедет молча, ей придётся ответить на каждый вопрос.
 *
 * **Копия урезана намеренно.** `module_mail_recipients` хранит произвольный email, а не субъекта с
 * проверяемым правом: раскрывать ему описание поломки, телефон ответственного, состав документов и
 * (со следующими событиями) суммы объёма работ не на основании чего. Копии остаётся то, ради чего
 * её заводят, — «по этой заявке произошло вот это»: номер, статус, событие, срочность и обозначение
 * техники. Понадобится полное тело — настройка должна ссылаться на живую учётку с
 * `serviceRequests.finance`, а не на строку с адресом.
 *
 * Ссылка в портал у копии снята по той же причине: произвольный адрес не доказывает доступа, и
 * приглашение «откройте заявку» ведёт такого читателя на форму входа.
 */
export interface ServiceLetterFields {
  /** Кого назначили — состав исполнителей. */
  assignees: boolean;
  /** Где стоит аппарат: площадка и место установки. */
  place: boolean;
  department: boolean;
  /** Ответственный и его телефон. */
  contact: boolean;
  author: boolean;
  /** Число вложений в заявке. */
  attachments: boolean;
  /** Текст «Описание» — то, что написал заявитель. */
  description: boolean;
  /** Ссылка «Открыть заявку в портале». */
  portalLink: boolean;
  /**
   * Деньги: предъявленная сумма объёма работ. У копии запрещены отдельным полем, а не заодно с
   * описанием: адрес из настройки — не субъект с правом `serviceRequests.finance`, и раскрывать
   * ему цену ремонта не на основании чего.
   */
  finance: boolean;
}

export const SERVICE_MAIL_AUDIENCE_FIELDS = {
  internal: {
    finance: true,
    assignees: true,
    place: true,
    department: true,
    contact: true,
    author: true,
    attachments: true,
    description: true,
    portalLink: true,
  },
  contractor: {
    finance: true,
    assignees: true,
    place: true,
    department: true,
    contact: true,
    author: true,
    attachments: true,
    description: true,
    // Учётки у подрядчика может не быть вовсе, и ссылка привела бы его на форму входа.
    portalLink: false,
  },
  contractor_withdrawn: {
    finance: true,
    // Новый состав отзыв не раскрывает: у прежней компании заявку забрали, и кто её ведёт теперь —
    // уже чужая работа.
    assignees: false,
    place: true,
    department: true,
    contact: true,
    author: true,
    attachments: true,
    description: true,
    portalLink: false,
  },
  copy: {
    finance: false,
    assignees: false,
    place: false,
    department: false,
    contact: false,
    author: false,
    attachments: false,
    description: false,
    portalLink: false,
  },
  /**
   * The request author (ADR 0227, E4) — the requester card projection
   * (`SERVICE_REQUEST_FIELD_AUDIENCE`, ADR 0160), not the service's body. No money: the card hides
   * the estimate sum from the requester. Assignees and the service company: yes, the card shows
   * them. Place, department and contact: yes, they are his own data. Author: no, he is the reader.
   * Attachments count: no — the card hides acts and invoices from him, and a count would leak that
   * they exist. Description: yes — it is the author's own text, and it also gates the hold/cancel
   * reason and the message text. Portal link: yes, he has an account (`&chat=1` for messages).
   */
  requester: {
    finance: false,
    assignees: true,
    place: true,
    department: true,
    contact: true,
    author: false,
    attachments: false,
    description: true,
    portalLink: true,
  },
} satisfies Record<ServiceMailAudience, ServiceLetterFields>;

/**
 * The footer of every letter to the request author (ADR 0227, E4; the reply address changed by
 * ADR 0258). Reply-To of these letters is the `repair` address, so a reply reaches the
 * office-equipment service — and the first sentence says exactly that and nothing more. It must
 * not promise that the reply appears in the portal discussion: it does only when the mail intake
 * (ADR 0258) is switched on and matches the letter, and the text has to be true on both sides of
 * that switch, as an author who counted on the discussion would otherwise wait for an answer that
 * nobody saw.
 *
 * The second sentence invites the author to write in the portal discussion, which is true only
 * while the request is open: a closed («Закрыта») or cancelled request freezes the discussion
 * (`canWriteChat`), so the letters about that very closing carry the first sentence alone. Both
 * texts are built here from the same two pieces; a caller says whether the discussion is frozen
 * and never repeats a sentence.
 */
const REQUESTER_REPLY_FOOTER = 'Ответ на это письмо уйдёт в службу оргтехники.';
export function requesterLetterFooter(discussionFrozen: boolean): string {
  return discussionFrozen
    ? REQUESTER_REPLY_FOOTER
    : `${REQUESTER_REPLY_FOOTER} Написать по заявке можно и в её обсуждении в портале.`;
}

/**
 * The request's own lines shared by every body: the unit, where it stands, the department, the
 * contact, who filed it and how many attachments it has — each behind its audience field. One
 * helper for the service bodies and the requester body (ADR 0227): a second copy of these lines
 * would answer the access question for a new field in one body and forget it in the other.
 */
export function requestDetailLines(
  data: ServiceLetterData,
  fields: ServiceLetterFields,
  audience: ServiceMailAudience,
): string[] {
  return [
    /**
     * The subject of the request. A request without a unit (R8) keeps the line and says so in
     * words: a contractor without a portal reads the letter, and a missing line would read as lost
     * data rather than a legitimate state.
     */
    `Техника: ${data.officeEquipmentId === null ? SERVICE_REQUEST_NO_EQUIPMENT : `${data.equipmentName}${numbersOf(data) ? ` · ${numbersOf(data)}` : ''}`}`,
    /**
     * «Где стоит» without a site goes entirely, and that is not the same: a request without a unit
     * has no place in any form, and «Где стоит: —» would answer a question nobody asked. Where the
     * request comes from reads in the «Отдел» line below.
     */
    ...(fields.place && (data.objectCode !== null || data.objectName !== null)
      ? placeLinesOf(data)
      : []),
    ...(fields.department && data.departmentName ? [`Отдел: ${data.departmentName}`] : []),
    ...(fields.contact && (data.responsibleName || data.responsiblePhone)
      ? [`Заявитель: ${[data.responsibleName, data.responsiblePhone].filter(Boolean).join(', ')}`]
      : []),
    ...(fields.author && data.authorName ? [`Заявку завёл: ${data.authorName}`] : []),
    ...(fields.attachments && data.attachments > 0
      ? [
          // «См. в портале» only to those who have the portal.
          audience === 'internal'
            ? `Вложений в заявке: ${data.attachments} (см. в портале)`
            : `Вложений в заявке: ${data.attachments} (запросите их ответом на письмо)`,
        ]
      : []),
  ];
}

/**
 * Тело письма — самодостаточное: у службы учётки в портале может не быть вовсе, и ссылка ей ничего
 * не откроет. Вложения не прикладываются (контур их не носит), но их число названо — иначе о
 * фотографиях поломки никто не узнает.
 *
 * Письмо о назначении отличается списком назначенных и припиской: своему исполнителю оно предлагает
 * открыть портал, внешнему — подтвердить получение ответом. Отзыв прежней компании не раскрывает
 * новый состав и прямо говорит, что выезд не требуется.
 */
function buildServiceLetter(
  event: ModuleMailEvent,
  data: ServiceLetterData,
  audience: ServiceMailAudience,
  extra?: ServiceLetterExtra,
): { subject: string; content: MailContent } {
  /*
   * The author's body is a different letter — its own subject, status line, link and footer — and
   * it is built by the requester planner's module from the same detail lines (ADR 0227). Reaching
   * here with that audience means a requester recipient leaked into the service planner, and a
   * service body sent to the author would carry the service's Reply-To and wording: refuse loudly
   * (the caller turns it into `mail_failed`) instead.
   */
  if (audience === 'requester') {
    throw new Error('Тело письма заявителю собирает service-request-requester-mail.ts');
  }
  const number = formatServiceRequestNumber(data.num);
  const urgent = data.isUrgent ? 'СРОЧНО · ' : '';
  const withdrawn = audience === 'contractor_withdrawn';
  const eventLabel = withdrawn
    ? 'Назначение сервисной компании отозвано'
    : moduleMailEventLabels[event];
  const subject = `${urgent}${number} · ${eventLabel}`;
  const assignment = event === 'service_request_assigned';

  /**
   * Письмо о назначении без назначенных — не пустая строка, а признак того, что исполнителей
   * записали **после** перехода: данные письма читаются той же транзакцией, что их пишет. Молчать
   * тут нельзя — отказ ловит вызывающий и отвечает `mail_failed`, то есть «письма нет» будет
   * сказано вслух, а не показано пробелом в теле.
   */
  if (assignment && !withdrawn && !assigneesOf(data)) {
    throw new Error(
      `Заявка ${number}: письмо о назначении собирается, а исполнителей у заявки нет — ` +
        'строки исполнителей пишутся до перехода статуса',
    );
  }

  const fields = SERVICE_MAIL_AUDIENCE_FIELDS[audience];

  const lines = [
    extra?.fromStatus && extra.fromStatus !== data.status
      ? `Было: «${serviceRequestStatusLabels[extra.fromStatus]}» → стало «${serviceRequestStatusLabels[data.status]}»`
      : `Статус: ${serviceRequestStatusLabels[data.status]}`,
    /**
     * Причина перехода — то, ради чего письмо и читают: у возврата на доработку и заморозки она
     * обязательна по схеме, и без неё адресат узнает факт, но не узнает, что делать.
     *
     * Свободный текст человека, поэтому спрашивается `fields.description`: у копии за адресом нет
     * субъекта с правом, и «этих тянуть не будем, счёт завышен» ей знать неоткуда.
     */
    ...(fields.description && extra?.comment ? [`Причина: ${extra.comment}`] : []),
    // Автор и адресаты реплики — те же данные переписки, что и её текст: копии их не показываем.
    ...(fields.description && extra?.message
      ? [
          `Написал: ${extra.message.authorName}`,
          `Кому: ${extra.message.addressees}`,
          ...chatLetterFileLines(extra.message, audience),
        ]
      : []),
    /**
     * Документы: вид и имена файлов — только тем, кому разрешены вложения. Копия видит сам факт
     * («добавлены документы: N»), но не то, ЧТО подшили: имя «schet-4412.pdf» рассказывает о
     * заявке ровно то, что от копии закрыто (§5.6).
     */
    ...(extra?.document
      ? [
          fields.attachments
            ? `Приложены документы (${serviceFileKindLabels[extra.document.kind]}): ${extra.document.names.join(', ')} — файлов в заявке: ${extra.document.total}`
            : `Добавлены документы: ${extra.document.names.length}`,
        ]
      : []),
    ...(extra?.estimate
      ? [
          `Объём работ: ${ESTIMATE_ACTION_LABELS[extra.estimate.action]}, ревизия ${extra.estimate.revision}${
            fields.finance && data.estimatedTotalAmount
              ? `, ${formatEstimateAmount(data.estimatedTotalAmount)}`
              : ''
          }`,
        ]
      : []),
    ...(assignment && !withdrawn && fields.assignees ? [`Назначены: ${assigneesOf(data)}`] : []),
    ...requestDetailLines(data, fields, audience),
  ];

  const content: MailContent = {
    title: `${number} — ${eventLabel}`,
    blocks: [
      // Срочность первой строкой тела, а не только пометкой в теме: причину читают до того, как
      // решают, ехать ли сегодня.
      ...(data.isUrgent && data.urgencyReason
        ? [{ kind: 'paragraph' as const, text: `Срочно: ${data.urgencyReason}` }]
        : []),
      { kind: 'lines' as const, lines },
      // Заголовок блока совпадает с подписью поля в портале (Р2, просьба 7): письмо и карточка
      // называют одно и то же одинаково, а на заявке про расходники «Что случилось» было мимо.
      ...(fields.description && extra?.message
        ? [
            { kind: 'heading' as const, text: 'Сообщение' },
            { kind: 'paragraph' as const, text: extra.message.body },
          ]
        : []),
      ...(fields.description
        ? [
            { kind: 'heading' as const, text: 'Описание' },
            { kind: 'paragraph' as const, text: data.description },
          ]
        : []),
      ...(fields.portalLink
        ? [
            {
              kind: 'link' as const,
              // `open`, а не `id`: карточку открывает именно этот параметр
              // (`shared/lib/useOpenedRecord.ts`), и письмо с `id` приводило человека на список,
              // где заявку искали глазами (§5.7).
              href: `${config.publicOrigin}/office-equipment?tab=requests&open=${data.requestId}`,
              label: 'Открыть заявку в портале',
            },
          ]
        : []),
      {
        kind: 'note' as const,
        /**
         * The footer must tell the truth about the reply address and about portal access, or an
         * outside reader gets an instruction he cannot follow (ADR 0153). Five branches:
         *
         * 1. A copy says the reply goes to the service: since ADR 0159 decision 8 its Reply-To is
         *    the `repair` address whatever the settings row says, so the sentence is true for
         *    every row (the old "a copy asserts nothing" held while the row chose the address).
         * 2. An own executor is told to open the portal for an assignment.
         * 3. An outside contractor is asked to confirm receipt by replying — the reply goes to the
         *    service.
         * 4. A previous contractor is told the job is withdrawn and no visit is needed.
         * 5. A contractor otherwise: the reply goes to the service, and for a cancellation the
         *    main point is added: do not drive out. The text names the events instead of writing
         *    «cancelled» for every contractor case: a third event for this audience would make the
         *    footer lie silently. The internal body, for EVERY internal addressee — the service
         *    mailbox and the named own executors alike — says «заявителю» exactly for the two
         *    events of `AUTHOR_REPLY_EVENTS` (`waiting_it`, `cancelled`): the service's questions
         *    are for the author, and every internal Reply-To for those events is the author's
         *    (`internalReplyTo`, also for named executors in `namedRecipientOf`).
         *
         * NONE OF THE BRANCHES PROMISES THAT A REPLY APPEARS IN THE PORTAL (ADR 0258). It lands in
         * the `repair` mailbox (the author's own for the two author-reply events); whether the
         * mail intake also turns it into a discussion message depends on that intake being
         * switched on and on matching the letter. The footers have to stay true on both sides of
         * the switch — a reply that "goes to the service" or "to the requester" does.
         */
        text:
          audience === 'copy'
            ? 'Это копия письма по заявке — без подробностей: их читают в портале. Ответ на это ' +
              'письмо уйдёт в службу оргтехники.'
            : withdrawn
              ? 'Заявка больше не назначена вашей компании — выезд не требуется. Ответ на это ' +
                'письмо уйдёт в службу оргтехники.'
              : assignment
                ? audience === 'contractor'
                  ? 'Заявка назначена вашей компании. Подтвердите получение ответом на это ' +
                    'письмо — ответ уйдёт в службу оргтехники.'
                  : 'Заявка назначена вам — примите её в работу в портале. Ответ на это письмо ' +
                    'уйдёт в службу оргтехники.'
                : audience === 'contractor'
                  ? `${event === 'service_request_cancelled' ? 'Заявка отменена — выезд не требуется. ' : ''}Ответ на это письмо уйдёт в службу оргтехники.`
                  : /**
                     * Своим приписка обязана называть ТОТ адрес, который стоит в заголовке
                     * (§5.8): у двух сложившихся писем службе это автор заявки, у писем цикла —
                     * ящик службы. Одна фраза на все события обещала бы заявителя там, где ответ
                     * уйдёт в службу, — то есть врала бы ровно тому, кто ей поверит.
                     */
                    `Ссылка работает у тех, у кого есть доступ в портал. Ответ на это письмо уйдёт ${
                      AUTHOR_REPLY_EVENTS.has(event) ? 'заявителю' : 'в службу оргтехники'
                    }.`,
      },
    ],
  };

  return { subject, content };
}

/** Готовое письмо: тема и отрисованное тело — то, что уходит в очередь. */
export function renderServiceLetter(
  event: ModuleMailEvent,
  data: ServiceLetterData,
  audience: ServiceMailAudience = 'internal',
  extra?: ServiceLetterExtra,
): { subject: string; text: string; html: string } {
  const letter = buildServiceLetter(event, data, audience, extra);
  const rendered = renderMail(letter.content);
  return { subject: letter.subject, text: rendered.text, html: rendered.html };
}

/**
 * То же письмо, но **до** отрисовки — темой и `MailContent`.
 *
 * Нужна отладочной отправке (`POST /admin/mail/test`): она помечает письмо словом «ТЕСТ», а
 * помечать умеет только `MailContent`. Собирать образец вторым кодом нельзя — проверка вёрстки
 * проверяла бы не то письмо, что уходит людям; поэтому `renderServiceLetter` и эта функция ходят
 * по одному пути, и разойтись им негде.
 */
export function serviceLetterContent(
  event: ModuleMailEvent,
  data: ServiceLetterData,
  audience: ServiceMailAudience = 'internal',
  extra?: ServiceLetterExtra,
): { subject: string; content: MailContent } {
  return buildServiceLetter(event, data, audience, extra);
}

/** Готовое тело письма на каждую аудиторию: адресат выбирает своё по `Recipient.audience`. */
export type ServiceLetters = Record<
  ServiceMailAudience,
  { subject: string; text: string; html: string }
>;

/**
 * Тела письма для перечисленных аудиторий. Аудитория, которой в письме нет, не собирается: сборка
 * тела бывает законно невозможной (см. выше про отзыв без назначенных), и падать из-за письма,
 * которое никому не адресовано, нельзя.
 */
export function renderServiceLettersFor(
  event: ModuleMailEvent,
  data: ServiceLetterData,
  audiences: ReadonlySet<ServiceMailAudience>,
  extra?: ServiceLetterExtra,
): Partial<ServiceLetters> {
  const letters: Partial<ServiceLetters> = {};
  for (const audience of audiences) {
    letters[audience] = renderServiceLetter(event, data, audience, extra);
  }
  return letters;
}

/**
 * Неудача сборки письма: заявка сохранена, письма нет. Пишется **после** фиксации транзакции —
 * `writeAudit` ходит мимо неё, и запись, сделанная внутри, пережила бы откат.
 */
export function logServiceMailFailure(requestId: string, error: unknown): void {
  logger.error({ err: error, requestId }, 'Письмо по заявке на обслуживание не собралось');
}

/**
 * Каким исходом закончилась почтовая часть. Значение возвращается ответом ручки и показывается в
 * портале: «заявка заведена, но служба не оповещена» — это то, что человек обязан узнать сразу.
 */
export type ServiceMailOutcome = ModuleMailOutcome;

export const DEFAULT_SERVICE_MAIL_ACCOUNT = DEFAULT_MAIL_ACCOUNT;

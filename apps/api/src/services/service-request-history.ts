import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  officeEquipmentStateLabels,
  projectHistoryForAudience,
  projectHistoryForConsumablesReader,
  serviceChatSideLabels,
  splitChatAttachments,
  type ChatAttachmentReader,
  type RequestChangeDto,
  type RequestHistoryEntryDto,
  type RequestHistoryKind,
  type ServiceChatSide,
  type ServiceRequestAudience,
  type ServiceRequestStatus,
} from '@technic/contracts';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db/client';
import {
  constructionObjects,
  departments,
  officeEquipment,
  officeEquipmentMovements,
  serviceReplyMailLetters,
  serviceRequestMessageAddressees,
  serviceRequestMessages,
  serviceRequestStatusHistory,
  users,
} from '../db/schema';
import {
  applyFileNameRule,
  fileEntriesOf,
  HISTORY_LIMIT,
  loadAuditEvents,
} from './request-history';
import { short } from './request-diff';
import { chatAttachmentsOf } from './service-request-chat';

// История заявки на обслуживание оргтехники (ADR 0012, ADR 0085). Источников четыре, и все они уже
// пишутся своими таблицами: переходы статусов (там есть переход, причина и ревизия сметы), общий
// аудит (что именно изменила правка — снимком в metadata) и лента обсуждения (ADR 0141). Своей
// таблицы у истории нет по той же причине, что у двух действующих модулей: она была бы ещё одной
// точкой правды о тех же событиях.
//
// Реплику аудит не пишет и писать не должен: событие уже хранится таблицей ленты — с автором,
// временем и текстом, — и вторая его копия расходилась бы с первой ровно тогда, когда на переписку
// сошлются в споре.

/**
 * Событие истории этого модуля.
 *
 * Свой тип, а не общий `RequestHistoryEntryDto`, по двум причинам, и обе — про содержание, а не
 * про удобство. У модуля собственный перечень статусов (ADR 0085 §5), тогда как в общем типе они
 * объявлены статусами «Вывоза мусора» и «Заказа ТС». И у события есть ревизия сметы: по истории
 * должно читаться, что именно согласовали, — без неё два согласования подряд выглядят одинаково.
 */
export interface ServiceRequestHistoryEntryDto extends Omit<
  RequestHistoryEntryDto,
  'fromStatus' | 'toStatus'
> {
  fromStatus: ServiceRequestStatus | null;
  toStatus: ServiceRequestStatus | null;
  /** Ревизия сметы на момент события; `null` — событие не про смету. */
  estimateRevision: number | null;
}

/**
 * События аудита, попадающие в историю. Смены статусов сюда не входят: они берутся из своей
 * таблицы, а запись «статус изменён» их бы только продублировала.
 *
 * Свои у модуля те события, за которыми стоит решение или содержание: кого позвали чинить и кого
 * позвали вместо него, почему исполнитель отказался, какую ревизию сметы предъявили и какую
 * согласовали, что в итоге не поставили и какие бумаги подшили. Переход отвечает «что с заявкой»,
 * эти события — «что именно решили и на каких цифрах».
 *
 * Взятия в диагностику здесь нет намеренно: у него нет содержания сверх самого перехода, и строка
 * в аудите повторила бы строку истории статусов слово в слово.
 */
/**
 * Как подписан автор у события, которое сделал сам портал (ADR 0133, автозакрытие по молчанию).
 * Словом, а не пустотой и не служебной учёткой: пустота читается как потеря, а учётка — как человек.
 */
const SYSTEM_ACTOR_NAME = 'Портал';

const AUDIT_ACTIONS = [
  'serviceRequest.update',
  'serviceRequest.estimate_update',
  /**
   * Раскладка свободной записи по графам (план свободного объёма работ, Р2). В перечне обязана
   * быть: лента читает журнал по этому закрытому списку, и без строки самое заметное изменение
   * сметы — перечень позиций вместо одной строки — не появилось бы в истории вовсе. У заявки,
   * которую после раскладки отправили на повторное согласование, читатель не нашёл бы, почему
   * подпись пропала.
   */
  'serviceRequest.estimate_breakdown',
  'serviceRequest.it_approve',
  'serviceRequest.it_reject',
  'serviceRequest.assign',
  'serviceRequest.reassign',
  'serviceRequest.decline',
  'serviceRequest.estimate_submit',
  'serviceRequest.estimate_approve',
  'serviceRequest.estimate_reject',
  'serviceRequest.estimate_reopen',
  'serviceRequest.consumables_update',
  'serviceRequest.consumables_issued',
  'serviceRequest.complete',
  'serviceRequest.accept',
  'serviceRequest.rework',
  // Written by no route since ADR 0141 release B removed the executor note; kept forever to read
  // the audit rows already in the database. Dropping it would erase the event from old requests.
  'serviceRequest.service_comment',
  'serviceRequest.urgency',
  'serviceRequest.files_attach',
  'serviceRequest.files_detach',
  /**
   * Решение по сообщению об отсутствующей технике (план `docs/office-equipment-candidate-plan.md`,
   * Р6, Р16). Три действия, потому что исходов три, и словами они разные.
   *
   * ЗАЧЕМ ЭТИ СТРОКИ ВООБЩЕ ЕСТЬ. Само решение пишется строгим аудитом на СВОИ сущности —
   * `officeEquipmentCandidate` и `officeEquipment`, — а лента заявки читает журнал по паре
   * `entity_type = 'serviceRequest'` и этому закрытому перечню. То есть событие, которое меняет
   * предмет чужой заявки, в её собственной истории не появилось бы вовсе: заявитель увидел бы, что
   * у заявки вдруг стал аппарат, и не нашёл бы, откуда он взялся, — а при отказе не увидел бы
   * ничего и ждал бы решения, которое уже принято.
   *
   * ТРЕТЬЕЙ СТРОКОЙ ЖУРНАЛА, А НЕ ЧТЕНИЕМ КАНДИДАТА ПРИ СБОРКЕ ЛЕНТЫ. Второй вариант выглядит
   * дешевле — пары «кандидат ↔ заявка» лежат рядом, — но он завёл бы у ленты ЧЕТВЁРТЫЙ источник со
   * своим `limit`, своей сортировкой и своим соединением, а главное — источник, у которого нет
   * СОБЫТИЯ: строка кандидата помнит только последнее состояние, и время решения пришлось бы
   * брать из `decided_at`, то есть достраивать событие из полей. Здесь же событие уже есть, оно
   * атомарно решению (`writeAuditTx` в той же транзакции) и приезжает в ленту тем же путём, что и
   * два десятка соседних.
   */
  'serviceRequest.candidate_confirm',
  'serviceRequest.candidate_merge',
  'serviceRequest.candidate_reject',
  'serviceRequest.soft_delete',
  'serviceRequest.restore',
] as const;

const AUDIT_KINDS: Record<string, RequestHistoryKind> = {
  'serviceRequest.update': 'updated',
  // Правка сметы — тоже правка, но своя: её ведёт исполнитель, а заявку правит заказчик.
  // Различает их не вид события, а перечень изменений (`diffServiceEstimate`).
  'serviceRequest.estimate_update': 'updated',
  // Раскладка по графам — тоже правка состава, и вид у неё тот же: содержание события несёт
  // перечень изменений (`diffServiceEstimate` в `metadata.changes`), а не тег. Своего вида в
  // контрактах она не заводит намеренно — читателю ленты важно, ЧТО стало со строками, а «кто
  // именно правил» уже сказано автором события.
  'serviceRequest.estimate_breakdown': 'updated',
  // Виза ИТ (Р51): согласие и отказ читаются разными событиями — «решение ИТ» одним словом не
  // отвечает, чем кончилось.
  'serviceRequest.it_approve': 'itApproved',
  'serviceRequest.it_reject': 'itRejected',
  'serviceRequest.assign': 'serviceAssigned',
  'serviceRequest.reassign': 'serviceReassigned',
  'serviceRequest.decline': 'serviceDeclined',
  'serviceRequest.estimate_submit': 'estimateSubmitted',
  'serviceRequest.estimate_approve': 'estimateApproved',
  'serviceRequest.estimate_reject': 'estimateRejected',
  'serviceRequest.estimate_reopen': 'estimateReopened',
  // Правка состава номенклатуры — обычная правка заявки: до первой выдачи это ещё список
  // пожеланий, и своего вида события он не заслуживает. А вот содержание у него своё, и берётся
  // оно не из `changes` (их у этого действия нет), а из снимков состава — см. `changesOf`.
  'serviceRequest.consumables_update': 'updated',
  // Отметка факта выдачи — своё событие: с него заявка перестаёт быть просьбой и становится
  // основанием записи на складе. «Правка» в этом месте истории умолчала бы о том, что со склада
  // ушли картриджи.
  'serviceRequest.consumables_issued': 'consumablesIssued',
  'serviceRequest.complete': 'completed',
  'serviceRequest.accept': 'accepted',
  'serviceRequest.rework': 'returnedToWork',
  'serviceRequest.service_comment': 'updated',
  // Срочность — своё событие, а не правка: её ставят и снимают тогда, когда сама заявка уже не
  // правится, и «Правка» в этом месте истории читалась бы как смена предмета заявки у сервиса.
  'serviceRequest.urgency': 'urgencyChanged',
  'serviceRequest.files_attach': 'documentAttached',
  /*
   * Три исхода решения — ОДИН вид события: чем кончилось, говорит сама строка («Предмет
   * подтверждён: „…“», «Сообщение о технике отклонено: …»), а не тег. Довод целиком — при виде
   * события в контрактах; тот же он у `consumablesIssued`, одного на выдачу и на возврат.
   */
  'serviceRequest.candidate_confirm': 'equipmentCandidateDecided',
  'serviceRequest.candidate_merge': 'equipmentCandidateDecided',
  'serviceRequest.candidate_reject': 'equipmentCandidateDecided',
  // Снятие документа — не подшивка: вид события у него общий («изменено»), а что именно сняли,
  // видно в перечне изменений.
  'serviceRequest.files_detach': 'updated',
  'serviceRequest.soft_delete': 'deleted',
  'serviceRequest.restore': 'restored',
};

/** Изменения из metadata аудита. Записи, сделанные до появления истории, деталей не несут. */
function fieldChangesOf(metadata: unknown): RequestChangeDto[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const raw = (metadata as { changes?: unknown }).changes;
  if (!Array.isArray(raw)) return [];
  return (
    raw
      .filter(
        (c): c is RequestChangeDto =>
          !!c && typeof c === 'object' && typeof (c as RequestChangeDto).field === 'string',
      )
      /*
       * ПАРЫ «ИДЕНТИФИКАТОР → ИМЯ» ОБЯЗАНЫ ДОЙТИ ДО ЧИТАТЕЛЯ (план освобождения от подписи, Р6 п. 4):
       * без них правило карантина не знает, о каком файле речь, и имя запертого документа осталось бы
       * в истории. Записи СТАРОГО образца пар не несут — они писались до этой волны, и журнал заявки
       * не переписывают: такая запись читается как прежде, а имя в ней остаётся видимым. Это осознанная
       * граница, а не пропуск: карантин закрывает содержимое и будущие упоминания, а прошлую строку
       * журнала может закрыть только карантин самой записи, которого в модели нет.
       *
       * РАЗБИРАЕТСЯ `c.files`, А НЕ САМА ЗАПИСЬ: `fileEntriesOf` ждёт МАССИВ пар, и переданный ему
       * объект изменения проваливает первую же проверку `Array.isArray` — молча, ответом
       * `undefined`. Правило имени тогда не получает ни одного идентификатора и гасить ему нечего:
       * имя запертого документа уходит в ленту истории заявки целым. Ошибка не отзывается ни типом
       * (вход объявлен `unknown` — иначе общий разбор чужого JSON не написать), ни падением, и
       * ловит её только сцена оргтехники в `file-quarantine-history.db.test.ts`.
       */
      .map((c) => {
        const files = fileEntriesOf(c.files);
        // Без пар запись отдаётся как лежит, с парами — уже очищенными: ровно то же, что делает
        // `changesOf` общей ленты, и разойтись этим двум разборам нельзя.
        return files ? { ...c, files } : { field: c.field, from: c.from, to: c.to };
      })
  );
}

/** Позиция с количеством — так её читают и в движении склада, и в снимке состава заявки. */
function position(name: unknown, quantity: unknown): string | null {
  if (typeof name !== 'string' || typeof quantity !== 'number') return null;
  return `${name} — ${quantity} шт`;
}

function arrayOf(metadata: unknown, key: string): unknown[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const raw = (metadata as Record<string, unknown>)[key];
  return Array.isArray(raw) ? raw : [];
}

/**
 * Движение склада строками истории: «Списано со склада: Тонер Ricoh 201 — 2 шт» (Р10).
 *
 * Отдельно от `changes`, потому что это и есть отдельная вещь: `changes` отвечают «какие поля
 * заявки поменялись», а склад двигает не поле, а отметка факта выдачи, и пишут её два действия —
 * правка факта и закрытие работ. Из аудита они приезжают полем `movements`, и оба разбираются
 * здесь одной функцией: два разбора одного снимка разошлись бы на первой же правке формата.
 *
 * Возврат — своей подписью, а не отрицательным числом: «−2» в ленте истории читается как опечатка,
 * а «Возвращено на склад» отвечает на вопрос, ради которого строку и ищут.
 *
 * Записи, сделанные до этого выпуска, поля не несут вовсе — тогда движений просто нет, и событие
 * остаётся в истории самим собой.
 */
function movementChangesOf(metadata: unknown): RequestChangeDto[] {
  const changes: RequestChangeDto[] = [];
  for (const raw of arrayOf(metadata, 'movements')) {
    if (!raw || typeof raw !== 'object') continue;
    const movement = raw as Record<string, unknown>;
    const text = position(movement.name, movement.quantity);
    if (!text) continue;
    changes.push({
      field: movement.entryKind === 'return' ? 'consumablesReturned' : 'consumablesIssued',
      // «Было» у движения нет: событие не меняет значение поля, а называет случившийся факт —
      // стрелка из пустоты в такой строке только мешает (`ChangeLines` на портале).
      from: null,
      to: text,
    });
  }
  return changes;
}

/**
 * Правка состава номенклатуры — одной строкой «было → стало», а не перечнем добавленных и убранных.
 *
 * Состав заменяется целиком одной ручкой (`PUT /:id/consumables`), и аудит хранит два снимка, а не
 * разницу: спорят здесь не о том, какую строку тронули, а о том, что именно просили и в каком
 * количестве. Собрать разницу из снимков можно, но читалась бы она хуже — «убрали 2, добавили 3»
 * вместо самого списка.
 */
function compositionChangesOf(metadata: unknown): RequestChangeDto[] {
  const listOf = (key: string): string | null => {
    const rows = arrayOf(metadata, key);
    if (rows.length === 0) return null;
    const texts = rows
      .map((row) =>
        row && typeof row === 'object'
          ? position(
              (row as Record<string, unknown>).name,
              (row as Record<string, unknown>).requestedQuantity,
            )
          : null,
      )
      .filter((text): text is string => text !== null);
    return texts.length > 0 ? texts.join('; ') : null;
  };
  const before = listOf('before');
  const after = listOf('after');
  // Пустая заявка с обеих сторон — это не правка состава, а запись, у которой снимков не оказалось
  // (аудит прошлых выпусков): строка «— → —» не сказала бы читателю ничего.
  if (before === null && after === null) return [];
  return [{ field: 'consumables', from: before ?? '—', to: after ?? '—' }];
}

/**
 * Всё содержание события одним списком: поля заявки, движение склада и состав номенклатуры.
 *
 * Собрано в одном месте намеренно: перечень изменений показывается человеку одной колонкой, и
 * решать, что в неё попадёт, обязана одна функция, а не три вызова, разложенные по веткам.
 *
 * Состав спрашивается **по действию**, а не по наличию полей: `before`/`after` — имена настолько
 * общие, что первое же чужое событие с такой парой снимков молча приехало бы в историю подписью
 * «Состав номенклатуры». Движения так не гадают: поле `movements` пишут два действия, и оба —
 * ровно про склад.
 */
function changesOf(action: string, metadata: unknown): RequestChangeDto[] {
  return [
    ...fieldChangesOf(metadata),
    ...movementChangesOf(metadata),
    ...(action === 'serviceRequest.consumables_update' ? compositionChangesOf(metadata) : []),
  ];
}

/** Строковое поле metadata: журнал хранит его `unknown`, и читается оно как словарь с промахом. */
function textOf(metadata: unknown, key: string): string {
  if (!metadata || typeof metadata !== 'object') return '';
  const raw = (metadata as Record<string, unknown>)[key];
  return typeof raw === 'string' ? raw : '';
}

/**
 * Исход решения по сообщению о технике — ОДНОЙ ФРАЗОЙ (план кандидата, Р6, Р16).
 *
 * ТЕКСТОМ СОБЫТИЯ, А НЕ ПАРОЙ «БЫЛО → СТАЛО». У решения нет «было»: предмета у заявки не было
 * вовсе, а у отказа не появилось и «стало». Пара `changes` нарисовала бы в ленте строку с
 * прочерком слева и подписью поля, которая ничего не добавляет, — тот же довод, по которому в
 * `comment` едет реплика обсуждения: событие само и есть своё содержание.
 *
 * ФРАЗА СОБИРАЕТСЯ ЗДЕСЬ, А В ЖУРНАЛЕ ЛЕЖАТ ФАКТЫ — подпись карточки и причина отказа. Готовый
 * текст, записанный в metadata, был бы вмороженной формулировкой: правка слов не достала бы
 * записи прошлых месяцев, и лента показывала бы две редакции одного события. Снимок ПОДПИСИ при
 * этом именно снимок, и это не противоречие: карточку через полгода переименуют, а решение
 * читается тем именем, под которым его принимали (тем же приёмом снята подпись цели в журнале
 * самого решения).
 *
 * ПРИЧИНА ОТКАЗА — ДОСЛОВНО, без `short`, которым режется реплика обсуждения (В5 плана): у реплики
 * длина не ограничена ничем, а причина отказа ограничена схемой в 1000 знаков и адресована ЛИЧНО
 * заявителю. Обрезанное многоточием объяснение отправило бы его искать остаток — то есть ровно за
 * тем вторым действием, ради отмены которого причину и сделали обязательной.
 *
 * Пустая подпись у положительных исходов законна: записи, сделанные до этого выпуска, полей не
 * несут вовсе. Фраза тогда остаётся без имени карточки, а не пропадает целиком — «предмет
 * подтверждён» без имени всё ещё отвечает на вопрос читателя.
 */
function candidateDecisionComment(action: string, metadata: unknown): string {
  const title = textOf(metadata, 'title');
  const reason = textOf(metadata, 'reason');
  switch (action) {
    case 'serviceRequest.candidate_confirm':
      return title ? `Предмет подтверждён: «${title}»` : 'Предмет подтверждён';
    case 'serviceRequest.candidate_merge':
      return title
        ? `Предмет объединён с карточкой «${title}»`
        : 'Предмет объединён с существующей карточкой';
    case 'serviceRequest.candidate_reject':
      return reason ? `Сообщение о технике отклонено: ${reason}` : 'Сообщение о технике отклонено';
    default:
      return '';
  }
}

/** Ревизия сметы из metadata: её кладут события сметы — предъявление, согласование, отклонение. */
function revisionOf(metadata: unknown): number | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = (metadata as { revision?: unknown }).revision;
  return typeof raw === 'number' ? raw : null;
}

/**
 * The attachments of a message as a tail of its history line: the names the reader may open, and for
 * the requester a count of the ones «доступны службе». The names are shown by the rule of the feed
 * (`splitChatAttachments`) — the history is a second door to the same files, and the file name of a
 * mail-born document tells the requester exactly what the feed hides from him.
 *
 * A quarantined file arrives with an empty name (`attachedFileView`) and is counted without one.
 */
function attachmentsNote(
  files: readonly { filename: string; audience: 'all' | 'service' }[],
  reader: ChatAttachmentReader,
): string {
  if (files.length === 0) return '';
  const { visible, hidden } = splitChatAttachments(files, reader);
  const parts: string[] = [];
  if (visible.length > 0) {
    const names = visible.map((file) => file.filename).filter((name) => name !== '');
    parts.push(`вложения: ${names.length > 0 ? names.join(', ') : visible.length}`);
  }
  if (hidden > 0) parts.push(`вложений, доступных службе: ${hidden}`);
  return parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
}

/**
 * Who attached a mail message BY HAND (ADR 0258, the list of unmatched letters): the operator's name
 * by the id of the message the letter became. A message the intake matched by itself has no entry,
 * and so says nothing — the history names a person only where a person acted.
 *
 * Asked about the mail messages of the page only, and through the letter's own index
 * (`chat_message_id`): an ordinary request has none, and the history must not pay for a feature the
 * request never used. An operator whose account was deleted since is an entry with an empty name,
 * and the line says «оператор» — the fact of a hand's decision outlives the account.
 */
async function attachedByOperatorOf(messageIds: string[]): Promise<Map<string, string>> {
  if (messageIds.length === 0) return new Map();
  const rows = await db
    .select({ messageId: serviceReplyMailLetters.chatMessageId, name: users.fullName })
    .from(serviceReplyMailLetters)
    .leftJoin(users, eq(serviceReplyMailLetters.handledBy, users.id))
    .where(
      and(
        inArray(serviceReplyMailLetters.chatMessageId, messageIds),
        eq(serviceReplyMailLetters.reason, 'attached'),
      ),
    );
  return new Map(rows.map((row) => [row.messageId!, row.name ?? '']));
}

/**
 * Реплики обсуждения — третий источник истории (ADR 0141, §3.8).
 *
 * Живёт по правилам первых двух: свой `.limit(HISTORY_LIMIT)`, и только потом общий список
 * сортируется и режется тем же числом. Без этого длинная переписка вернула бы историю к
 * неограниченной выдаче — той самой болезни, от которой саму ленту лечит постраничность.
 *
 * Берутся ПОСЛЕДНИЕ реплики (`desc` плюс лимит), а не первые: история отвечает на вопрос «что
 * происходило недавно», и обрезать её с конца значило бы показывать самое старое.
 *
 * Сортировка по `created_at`, а не по `seq`, — и индекс `(request_id, created_at)` заведён ровно под
 * это. Порядок по номеру здесь не годится: у перенесённых реплик время приблизительное (§3.9) и с
 * номером не согласовано, а общий список всё равно сшивается по времени с двумя другими
 * источниками.
 */
async function loadChatEvents(
  requestId: string,
  reader: ChatAttachmentReader,
): Promise<ServiceRequestHistoryEntryDto[]> {
  const rows = await db
    .select({
      id: serviceRequestMessages.id,
      body: serviceRequestMessages.body,
      at: serviceRequestMessages.createdAt,
      actorId: serviceRequestMessages.authorId,
      actorName: users.fullName,
      origin: serviceRequestMessages.origin,
      mailFrom: serviceRequestMessages.mailFrom,
    })
    .from(serviceRequestMessages)
    .leftJoin(users, eq(serviceRequestMessages.authorId, users.id))
    .where(eq(serviceRequestMessages.requestId, requestId))
    .orderBy(desc(serviceRequestMessages.createdAt))
    .limit(HISTORY_LIMIT);
  if (rows.length === 0) return [];

  // Адресаты — второй выборкой по идентификаторам уже отобранных реплик: соединением они размножили
  // бы строку события на две-три (у реплики адресатов несколько), и история показала бы одно
  // сообщение трижды.
  const addressees = await db
    .select({
      messageId: serviceRequestMessageAddressees.messageId,
      side: serviceRequestMessageAddressees.side,
      fullName: users.fullName,
    })
    .from(serviceRequestMessageAddressees)
    .leftJoin(users, eq(serviceRequestMessageAddressees.userId, users.id))
    .where(
      inArray(
        serviceRequestMessageAddressees.messageId,
        rows.map((row) => row.id),
      ),
    );
  const attachments = await chatAttachmentsOf(rows.map((row) => row.id));
  const attachedBy = await attachedByOperatorOf(
    rows.filter((row) => row.origin === 'mail').map((row) => row.id),
  );
  const targets = new Map<string, string[]>();
  for (const row of addressees) {
    const list = targets.get(row.messageId) ?? [];
    // Поимённый адресат — с пометкой «лично» и ИМЕНЕМ КАК ЕСТЬ, без склонения: у сторон ярлык
    // словарный и уже в дательном падеже, а фамилию портал склонять не умеет — и не должен.
    // Неправильно просклонённая фамилия в истории, на которую ссылаются в споре, хуже именительной.
    list.push(row.side ? sideTarget(row.side) : `лично ${row.fullName ?? ''}`);
    targets.set(row.messageId, list);
  }

  return rows.map((row) => ({
    id: row.id,
    kind: 'chatMessage' as RequestHistoryKind,
    at: row.at.toISOString(),
    actorId: row.actorId,
    // Empty for a note moved from the executor's field: its author cannot be recovered, and naming
    // somebody would be worse than silence. A reply by mail from the assigned company's shared
    // mailbox has no account either, but its sender is known — the address of the letter (ADR 0258).
    actorName: row.actorName ?? (row.origin === 'mail' ? row.mailFrom : null),
    fromStatus: null,
    toStatus: null,
    estimateRevision: null,
    // Строка события целиком: «сообщение сервисному центру: „ждём запчасть“». Кому и что — вместе,
    // потому что вместе они и читаются; `changes` тут нечем заполнить — у реплики нет «было».
    comment: `сообщение${row.origin === 'mail' ? ' по почте' : ''} ${(targets.get(row.id) ?? []).join(', ') || 'без адресата'}: «${short(
      row.body,
    )}»${attachmentsNote(attachments.get(row.id) ?? [], reader)}${
      attachedBy.has(row.id) ? ` · привязано вручную: ${attachedBy.get(row.id) || 'оператор'}` : ''
    }`,
    changes: [],
  }));
}

const fromObjects = alias(constructionObjects, 'history_move_from_objects');
const toObjects = alias(constructionObjects, 'history_move_to_objects');
const fromDepartments = alias(departments, 'history_move_from_departments');
const toDepartments = alias(departments, 'history_move_to_departments');

/**
 * Перемещения техники, записанные ПО ЭТОЙ ЗАЯВКЕ (план перемещения из карточки заявки, Р12).
 *
 * Четвёртый источник истории — и назван он явно, а не подмешан через аудит. Аудит перемещения
 * пишется на сущность `officeEquipment`, и разреши мы истории заявки читать чужой `entity_type`,
 * в неё однажды приедет и всё остальное про аппарат: правки карточки, её архивирование, гарантии
 * поставщика. Источник со своим запросом отвечает ровно на один вопрос — «что по этой заявке
 * сделали с техникой».
 *
 * Стороны переезда показываются парами «было → стало» в общем формате изменений, а не фразой:
 * человек читает историю глазами, и «Объект: ЖК Северный → ЖК Южный» рядом с «Место: каб. 214 →
 * каб. 310» складывается в переезд без единого слова. Причина уходит в комментарий события — там
 * же, где живут причины отмены и заморозки.
 */
async function loadMovementEvents(requestId: string): Promise<ServiceRequestHistoryEntryDto[]> {
  const rows = await db
    .select({
      id: officeEquipmentMovements.id,
      movedOn: officeEquipmentMovements.movedOn,
      createdAt: officeEquipmentMovements.createdAt,
      reason: officeEquipmentMovements.reason,
      comment: officeEquipmentMovements.comment,
      confirms: officeEquipmentMovements.confirmsDeclaredPlace,
      fromLocation: officeEquipmentMovements.fromLocation,
      toLocation: officeEquipmentMovements.toLocation,
      fromState: officeEquipmentMovements.fromState,
      toState: officeEquipmentMovements.toState,
      fromStateNote: officeEquipmentMovements.fromStateNote,
      toStateNote: officeEquipmentMovements.toStateNote,
      fromObjectId: officeEquipmentMovements.fromObjectId,
      toObjectId: officeEquipmentMovements.toObjectId,
      fromObjectName: fromObjects.name,
      toObjectName: toObjects.name,
      fromDepartment: fromDepartments.name,
      toDepartment: toDepartments.name,
      equipmentName: officeEquipment.name,
      actorId: officeEquipmentMovements.movedBy,
      actorName: users.fullName,
    })
    .from(officeEquipmentMovements)
    .innerJoin(fromObjects, eq(officeEquipmentMovements.fromObjectId, fromObjects.id))
    .innerJoin(toObjects, eq(officeEquipmentMovements.toObjectId, toObjects.id))
    .leftJoin(fromDepartments, eq(officeEquipmentMovements.fromDepartmentId, fromDepartments.id))
    .leftJoin(toDepartments, eq(officeEquipmentMovements.toDepartmentId, toDepartments.id))
    .innerJoin(officeEquipment, eq(officeEquipmentMovements.equipmentId, officeEquipment.id))
    // Автор перемещения объявлен `restrict`, но соединение левое: строку журнала читают и после
    // того, как учётку выключат, а «кто перевёз» тогда честнее показать пустым, чем потерять
    // событие целиком — тем же приёмом, что и у переходов выше.
    .leftJoin(users, eq(officeEquipmentMovements.movedBy, users.id))
    .where(eq(officeEquipmentMovements.serviceRequestId, requestId))
    .orderBy(desc(officeEquipmentMovements.createdAt))
    .limit(HISTORY_LIMIT);

  return rows.map((row) => {
    const changes: RequestChangeDto[] = [];
    const place = (state: string, note: string): string =>
      note
        ? `${officeEquipmentStateLabels[state as keyof typeof officeEquipmentStateLabels]} (${note})`
        : officeEquipmentStateLabels[state as keyof typeof officeEquipmentStateLabels];
    // Compared by id, shown by name: object names repeat («Склад»), so two different sites can
    // share a name and still be a real move; comparing the shown names would drop that entry.
    if (row.fromObjectId !== row.toObjectId) {
      changes.push({ field: 'moveObject', from: row.fromObjectName, to: row.toObjectName });
    }
    if (row.fromLocation !== row.toLocation) {
      changes.push({
        field: 'moveLocation',
        from: row.fromLocation || '—',
        to: row.toLocation || '—',
      });
    }
    if ((row.fromDepartment ?? null) !== (row.toDepartment ?? null)) {
      changes.push({
        field: 'moveDepartment',
        from: row.fromDepartment ?? 'не закреплена',
        to: row.toDepartment ?? 'не закреплена',
      });
    }
    if (row.fromState !== row.toState || row.fromStateNote !== row.toStateNote) {
      changes.push({
        field: 'moveState',
        from: place(row.fromState, row.fromStateNote),
        to: place(row.toState, row.toStateNote),
      });
    }
    return {
      id: row.id,
      kind: 'equipmentMoved' as RequestHistoryKind,
      // Датируется МОМЕНТОМ ЗАПИСИ, а не днём переезда: история заявки хронологична, и событие,
      // датированное пятницей, встало бы посреди понедельничных строк. День переезда при этом не
      // теряется — он назван в комментарии события.
      at: row.createdAt.toISOString(),
      actorId: row.actorId,
      actorName: row.actorName ?? SYSTEM_ACTOR_NAME,
      fromStatus: null,
      toStatus: null,
      estimateRevision: null,
      comment: [
        `${row.equipmentName}: ${row.reason}`,
        `переезд ${row.movedOn}`,
        row.confirms ? 'подтверждено заявленное место' : '',
        row.comment,
      ]
        .filter(Boolean)
        .join('; '),
      changes,
    };
  });
}

/** Ярлык стороны в дательном падеже — тот же, что рисует лента: «Сервисному центру» → строчными. */
function sideTarget(side: ServiceChatSide): string {
  const label = serviceChatSideLabels[side];
  return label.charAt(0).toLowerCase() + label.slice(1);
}

/**
 * История заявки в хронологическом порядке. `created` — запасной вариант для заведения заявки:
 * обычно оно есть в истории статусов (переход «— → Новая»), но у записей, заведённых в БД помимо
 * приложения, его может не быть.
 */
export async function loadServiceRequestHistory(
  requestId: string,
  created: { at: Date; actorId: string; actorName: string },
  audience: ServiceRequestAudience,
  /**
   * The nomenclature of this request is hidden from the reader (`serviceConsumablesHiddenFrom`,
   * workflow-fixes plan Р7). Required, with no default: a caller that forgot the question would
   * hand the contractor the composition of a consumables request through the feed.
   */
  nomenclatureHidden: boolean,
): Promise<ServiceRequestHistoryEntryDto[]> {
  const [statusRows, auditRows, chatRows, movementRows] = await Promise.all([
    db
      .select({
        id: serviceRequestStatusHistory.id,
        fromStatus: serviceRequestStatusHistory.fromStatus,
        toStatus: serviceRequestStatusHistory.toStatus,
        estimateRevision: serviceRequestStatusHistory.estimateRevision,
        comment: serviceRequestStatusHistory.comment,
        at: serviceRequestStatusHistory.changedAt,
        actorId: serviceRequestStatusHistory.changedBy,
        actorName: users.fullName,
      })
      .from(serviceRequestStatusHistory)
      /*
       * ЛЕВЫМ соединением, а не внутренним (находка Н6 плана истории тремя блоками; чинится здесь,
       * потому что здесь же трогают эту функцию ради перемещений ниже).
       *
       * Автозакрытие пишет строку перехода БЕЗ автора: `changed_by` пуст, `actor_source = 'system'`
       * (ADR 0133). Внутреннее соединение выбрасывало такую строку целиком — «портал закрыл заявку
       * сам» не читалось в истории вовсе, хотя в ленте единицы это событие видно. Лента с самого
       * начала соединяет левым, и расхождение двух экранов было тем более странным, что источник у
       * них один.
       */
      .leftJoin(users, eq(serviceRequestStatusHistory.changedBy, users.id))
      .where(eq(serviceRequestStatusHistory.requestId, requestId))
      .orderBy(desc(serviceRequestStatusHistory.changedAt))
      .limit(HISTORY_LIMIT),
    loadAuditEvents('serviceRequest', requestId, AUDIT_ACTIONS),
    loadChatEvents(requestId, { audience, consumablesHidden: nomenclatureHidden }),
    loadMovementEvents(requestId),
  ]);

  const entries: ServiceRequestHistoryEntryDto[] = [
    ...statusRows.map((row) => ({
      id: row.id,
      // Переход «ниоткуда» — это и есть заведение заявки.
      kind: (row.fromStatus === null ? 'created' : 'status') as RequestHistoryKind,
      at: row.at.toISOString(),
      actorId: row.actorId,
      /*
       * Пустой автор означает ровно одно — «сделал портал» (`actor_source = 'system'`), и подпись
       * обязана это говорить: пустое место в столбце «Кто» читается как потерянные данные, а
       * служебная учётная запись вместо него была бы хуже пустоты — она стояла бы в журнале
       * наравне с людьми.
       */
      actorName: row.actorName ?? SYSTEM_ACTOR_NAME,
      fromStatus: row.fromStatus,
      toStatus: row.toStatus,
      estimateRevision: row.estimateRevision,
      comment: row.comment,
      changes: [],
    })),
    ...auditRows.map((row) => ({
      id: row.id,
      kind: AUDIT_KINDS[row.action] ?? 'updated',
      at: row.at.toISOString(),
      actorId: row.actorId,
      actorName: row.actorName,
      fromStatus: null,
      toStatus: null,
      estimateRevision: revisionOf(row.metadata),
      /*
       * У событий аудита комментария нет — их содержание живёт в перечне изменений. Исключение
       * одно, и оно названо: решение по сообщению о технике говорит фразой, а не парой «было →
       * стало» (`candidateDecisionComment`). Остальным действиям функция отвечает пустой строкой,
       * то есть ровно тем же, что стояло здесь раньше.
       */
      comment: candidateDecisionComment(row.action, row.metadata),
      changes: changesOf(row.action, row.metadata),
    })),
    ...chatRows,
    ...movementRows,
  ];

  // Обрезанную историю дополнять заведением нельзя: его запись просто не попала в выборку.
  if (statusRows.length < HISTORY_LIMIT && !entries.some((e) => e.kind === 'created')) {
    entries.push({
      id: `created:${requestId}`,
      kind: 'created',
      at: created.at.toISOString(),
      actorId: created.actorId,
      actorName: created.actorName,
      fromStatus: null,
      toStatus: null,
      estimateRevision: null,
      comment: '',
      changes: [],
    });
  }

  /*
   * Аудитория применяется ПОСЛЕДНИМ шагом, после отбора и сортировки, и порядок здесь имеет
   * значение. Фильтр вычищает значения изменений, но не выбрасывает события (Р10), — значит на
   * состав страницы он не влияет и обрезать `HISTORY_LIMIT` по уже отфильтрованному не пришлось бы.
   * Обратный порядок был бы хуже другим: фильтруя до отбора, мы платили бы за события, которые
   * всё равно не покажем.
   *
   * Правило живёт в контрактах (`projectHistoryForAudience`), а не здесь: тот же вопрос — «какие
   * значения этому читателю положены» — задаёт карточка, и второй ответ на него разошёлся бы с
   * первым молча (Р3).
   */
  const page = entries
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, HISTORY_LIMIT)
    .reverse();
  /*
   * ПРАВИЛО ИМЕНИ — ДО АУДИТОРНОГО ФИЛЬТРА, и порядок здесь не вкусовой. Фильтр режет строку
   * события `to`, и применённый первым, он резал бы строку, собранную из НЕЗАМАСКИРОВАННЫХ имён:
   * запертое имя уехало бы к читателю внутри урезанного текста. Правило спрашивается общее — то же,
   * которым живут сборщики вложений и история прочих модулей (`applyFileNameRule`), своей копии
   * условия «если карантин» здесь нет.
   */
  await applyFileNameRule(page);
  /*
   * The reader cut goes after the audience one and on the same page: the audience cut is keyed by a
   * two-value audience and the contractor is on the `finance` side of it, so it leaves him the
   * composition, the issue marks and the document names that this second cut removes.
   */
  return projectHistoryForConsumablesReader(
    projectHistoryForAudience(page, audience),
    nomenclatureHidden,
  );
}

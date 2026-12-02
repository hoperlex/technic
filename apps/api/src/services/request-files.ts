import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../db/client';
import { files, jobs } from '../db/schema';
import { err } from '../lib/errors';
import { JOB_DELETE_S3_OBJECT } from '../lib/jobs';

// Общий файловый сервис для всех модулей заявок («Вывоз мусора», «Заказ ТС», «Обслуживание
// оргтехники», фотографии показаний техники). Гарантирует кросс-модульную уникальность привязки
// (файл — максимум в одном месте) и единые правила удаления из S3 через outbox-задачи.
//
// Перечня таблиц привязки здесь больше нет: он живёт в функции БД `file_is_linked(uuid)`
// (миграция 0133). Обе функции ниже — `linkedFileIds` (пакетно, «можно ли привязать») и
// `isFileLinked` (поштучно, «привязан ли уже») — зовут её, а не перечисляют таблицы сами.
//
// Причина переезда — третий читатель того же перечня: уборка файлов в воркере, которая ставит
// задачу на физическое удаление объекта из S3. Пока копий было две, забытая таблица стоила лишнего
// доступа (так и случилось с `waybill_files`); с появлением уборки та же забытая строка означает
// удалённый документ. Новая связь заводится в одном месте — в миграции, рядом с самой таблицей.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const S3_DELETE_DELAY_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * fileId, уже куда-то привязанные: вложение или талон заявки вывоза (request_files, ADR 0024),
 * вложение заявки на технику, скан, подшитый к путевому листу (миграция 0087), документ заявки на
 * обслуживание оргтехники (service_request_files, миграция 0105) либо фотография показаний
 * (vehicle_reading_files). Перечень — в `file_is_linked(uuid)` (миграция 0133).
 *
 * Список таблиц обязан быть полным. Файл, прошедший мимо этой проверки, оказался бы привязан
 * дважды — и удаление одной из записей унесло бы его у второй: скан заполненного бланка исчез бы
 * из журнала строгой отчётности вместе с чужой заявкой, а акт выполненных работ — вместе с
 * удалённой заявкой вывоза.
 *
 * Запрос идёт от `files`, а не от таблиц связи: так функция БД зовётся один раз на файл, а не по
 * разу на модуль, и добавление следующего модуля не меняет здесь ни строки.
 */
async function linkedFileIds(tx: Tx, fileIds: string[]): Promise<Set<string>> {
  if (fileIds.length === 0) return new Set();
  const rows = await tx
    .select({ fileId: files.id })
    .from(files)
    .where(and(inArray(files.id, fileIds), sql`file_is_linked(${files.id})`));
  return new Set(rows.map((r) => r.fileId));
}

/**
 * Валидирует пригодность файлов к привязке: принадлежат загрузившему, не удалены,
 * не превышен лимит батча и файлы ещё не прикреплены ни к одной заявке (мусор/ТС/оргтехника),
 * ни к одному путевому листу и ни к одному показанию.
 * `FOR UPDATE` сериализует конкурентные попытки привязать один и тот же файл — и он же
 * сериализует привязку с уборкой в воркере, которая берёт кандидатов той же блокировкой.
 *
 * `requireActive` — про статус загрузки, а не про права. По умолчанию (заявки) проверки статуса
 * нет исторически: форма заявки грузит файл и сохраняет заявку одним движением, и `pending`
 * означал «загрузка вот-вот завершится». Показаниям этого мало: фотографии приезжают вместе с
 * числами при отправке отчёта, а `pending` — это файл, объекта которого в хранилище может не быть
 * вовсе (загрузку оборвали) и который через сутки заберёт уборка. Отчёт со ссылкой на
 * несуществующий объект внешне неотличим от отчёта с фотографией — до дня, когда её попробуют
 * открыть.
 */
export async function assertFilesAttachable(
  tx: Tx,
  fileIds: string[],
  /**
   * The account whose uploads the files must be (`files.uploaded_by`). `null` is the one other
   * lawful answer: the files have NO portal account behind them (a mail intake stores what a
   * stranger sent), and then the rule is "uploaded_by IS NULL AND the row was written by THIS
   * transaction" — the row's own `xmin` against `pg_current_xact_id()`, the idiom of the
   * schema guards of the discussion. The second half is what keeps an author-less message from
   * claiming a stranger's orphan: without it any older file with no uploader, a leftover of
   * another path, would satisfy "no uploader" and could be attached by whoever knows its id. The
   * limit of the idiom is theirs too: the file rows must be inserted at the TOP level of the
   * transaction, not inside a savepoint (a subtransaction's rows carry its own id).
   */
  uploaderId: string | null,
  options: {
    requireActive?: boolean;
    /**
     * The file must be `active` AND carry the mark of `POST /files/:id/complete`, which saw the
     * object in the storage (`files.storage_verified_at`, migration 0428). Ticket paper asks for
     * it: a ticket is the proof that a request was closed, and `active` alone may come from an
     * attachment that promoted a pending upload without asking the storage — an upload interrupted
     * there would close a request with paper that never reached the storage.
     */
    requireStorageVerified?: boolean;
  } = {},
): Promise<void> {
  if (fileIds.length === 0) return;
  if (fileIds.length > config.files.maxPerRequest) {
    throw err.badRequest(`Не более ${config.files.maxPerRequest} файлов`);
  }
  const rows = await tx
    .select({
      id: files.id,
      status: files.status,
      quarantinedAt: files.quarantinedAt,
      storageVerifiedAt: files.storageVerifiedAt,
    })
    .from(files)
    .where(
      and(
        inArray(files.id, fileIds),
        uploaderId === null
          ? and(isNull(files.uploadedBy), sql`${files}.xmin = pg_current_xact_id()::xid`)
          : eq(files.uploadedBy, uploaderId),
        isNull(files.deletedAt),
      ),
    )
    .for('update');
  if (rows.length !== fileIds.length) {
    throw err.badRequest('Некоторые файлы недоступны или не принадлежат вам');
  }
  if (options.requireActive && rows.some((r) => r.status !== 'active')) {
    throw err.badRequest('Загрузка файла не завершена — дождитесь окончания и повторите');
  }
  if (
    options.requireStorageVerified &&
    rows.some((r) => r.status !== 'active' || !r.storageVerifiedAt)
  ) {
    throw err.badRequest(
      'Загрузка талона не завершена — дождитесь окончания загрузки и повторите',
      { ticketFileIds: 'Загрузка не завершена' },
    );
  }
  /*
   * КАРАНТИННЫЙ ФАЙЛ НЕ ПОДШИВАЕТСЯ НИКУДА — ни в ту заявку, из которой его заперли, ни в новую
   * (план `docs/office-equipment-on-site-and-invoice-estimate-plan.md`, Р6, п. 4).
   *
   * Карантин закрывает СОДЕРЖИМОЕ, но новая подшивка раздаёт ИМЯ: оно попадает в список вложений
   * карточки и уезжает письмом о подшивке всем, кому видна заявка-получатель, — а имя файла само
   * бывает персональными данными («Паспорт_Иванова.pdf»), ровно теми, из-за которых карантин и
   * поставили. Расширять аудиторию запертого документа нельзя даже без доступа к содержимому.
   *
   * Отказ здесь, в общей проверке пригодности, а не в каждом модуле: её спрашивают все подшивки
   * портала (вывоз, техника, оргтехника, путевые листы, показания), и копия правила в каждой
   * разошлась бы на первой же новой.
   *
   * `422`, а не `404`: запертый файл — собственный файл того, кто его подшивает, и он должен
   * прочитать, почему отказ, а не искать пропавшую загрузку. Оракула здесь нет — идентификатор
   * своего файла спрашивающий и так знает.
   */
  if (rows.some((r) => r.quarantinedAt)) {
    throw err.unprocessable(
      'Файл в карантине — подшить его нельзя, обратитесь к разбору инцидента',
    );
  }
  const linked = await linkedFileIds(tx, fileIds);
  if (linked.size > 0) throw err.badRequest('Файл уже прикреплён к заявке');
}

/** Проверка суммарного лимита файлов на заявку. */
export function assertTotalWithinLimit(existingCount: number, addCount: number): void {
  if (existingCount + addCount > config.files.maxPerRequest) {
    throw err.badRequest(`Не более ${config.files.maxPerRequest} файлов на заявку`);
  }
}

/** Помечает файлы активными (после успешной привязки). */
export async function markFilesActive(tx: Tx, fileIds: string[]): Promise<void> {
  if (fileIds.length === 0) return;
  await tx.update(files).set({ status: 'active' }).where(inArray(files.id, fileIds));
}

/**
 * Признак существования файла в связях. Возвращает true, если файл прикреплён хоть к чему-нибудь:
 * заявке любого модуля, путевому листу или показанию.
 *
 * Поштучный вариант того же вопроса, на который отвечает `linkedFileIds`, — и раньше это были два
 * независимых перечня таблиц, из-за чего пропуск модуля в одном из них не выглядел поломкой:
 * привязка работает, вложение видно, — но два правила портала переставали действовать разом.
 *
 * Первое: ветка авторства в `decideFileAccess` (routes/files.ts) открывает файл загрузившему,
 * пока он «ещё никуда не привязан», и это самое «не привязан» узнаётся отсюда. Забытая таблица
 * означает, что автор загрузки скачивает вложение по прямой ссылке вечно — в том числе после
 * того, как сама заявка перестала быть ему видна (сменились роль, объект, отдел, контрагент).
 *
 * Второе: `DELETE /files/:id` отказывает в удалении прикреплённого файла. Забытая таблица
 * означает, что автор загрузки в обход заявки уносит из неё документ.
 *
 * Теперь оба варианта спрашивают одну функцию БД, и разъехаться им негде.
 */
export async function isFileLinked(
  fileId: string,
  /** The caller's transaction, when the answer must be read under a lock it already holds. */
  executor: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  const rows = await executor
    .select({ id: files.id })
    .from(files)
    .where(and(eq(files.id, fileId), sql`file_is_linked(${files.id})`))
    .limit(1);
  return rows.length > 0;
}

/**
 * Помечает файлы удалёнными (status='deleted') и ставит задачу удаления из S3.
 * immediate=false — отложенно (+30 дней, при отвязке); true — немедленно.
 *
 * Основную связь вызывающий к этому моменту уже снял, но это не доказывает, что файл свободен:
 * тот же объект может удерживать журнал качества распознавания или другой модуль. Повторная
 * проверка здесь — последняя граница перед необратимым заданием. Задачи ставятся только по строкам,
 * которые действительно обновились, иначе связанный файл остался бы активным в БД, но всё равно
 * уехал из S3.
 *
 * ТЕМ ЖЕ УСЛОВИЕМ ЗАПИРАЕТСЯ КАРАНТИН (план
 * `docs/office-equipment-on-site-and-invoice-estimate-plan.md`, Р6, п. 4). Карантин ставят по
 * инциденту — в карточку попал секретный или чужой документ, — и предмет разбора обязан дожить до
 * конца разбора: `DELETE /files/:id` запертый файл уже не отдаёт, но ШТАТНОЕ снятие вложения идёт
 * мимо той ручки и приходит сюда, то есть улику уносил бы ровно тот, кто её и загрузил. Пометка
 * `deleted` вместе с задачей на снос объекта через тридцать суток уничтожает и содержимое, и хеш,
 * которым оно доказано, — «доказательство скрыто по обращению» превратилось бы в «доказательства
 * не было».
 *
 * Правило живёт ЗДЕСЬ, а не в ручках снятия вложения, по той же причине, по которой здесь живёт
 * перепроверка связей: ручек снятия вложения в репозитории много (вывоз, техника, оргтехника,
 * путевые листы, показания), все они сходятся в этих двух функциях, и копия запрета в каждой
 * разошлась бы на первой же новой. Условие стоит в САМОМ обновляющем запросе, а не отдельной
 * проверкой до него: между чтением и записью помещается постановка карантина, и отдельная проверка
 * пропустила бы файл, запертый в эту же секунду.
 *
 * Вызывающий при этом считает вложение снятым, и это верно: связь он уже убрал, карточка запертого
 * документа больше не показывает. Файл остаётся ничейным и запертым — уборка воркера его тоже не
 * берёт (`cleanupUnlinkedFiles`), — и уйдёт он обычным путём после снятия карантина.
 */
export async function scheduleFilesDeletion(
  tx: Tx,
  fileRows: { id: string; objectKey: string }[],
  immediate = false,
): Promise<void> {
  if (fileRows.length === 0) return;
  const ids = fileRows.map((f) => f.id);
  const deletable = await tx
    .update(files)
    .set({ status: 'deleted', deletedAt: new Date() })
    .where(
      and(
        inArray(files.id, ids),
        sql`NOT file_is_linked(${files.id})`,
        isNull(files.quarantinedAt),
      ),
    )
    .returning({ id: files.id, objectKey: files.objectKey });
  const runAt = immediate ? new Date() : new Date(Date.now() + S3_DELETE_DELAY_MS);
  for (const f of deletable) {
    await tx.insert(jobs).values({
      type: JOB_DELETE_S3_OBJECT,
      payload: { objectKey: f.objectKey },
      nextRunAt: runAt,
    });
  }
}

/**
 * Снимает отложенную задачу сноса объекта из хранилища и отвечает, была ли она ещё жива (план
 * `docs/office-equipment-on-site-and-invoice-estimate-plan.md`, Р6, п. 4).
 *
 * ЗАЧЕМ. Карантин ставят и по УЖЕ СНЯТОМУ вложению — обычный порядок событий такой и есть: файл
 * сняли с заявки, инцидент заметили через неделю. Связи у него нет, строка помечена `deleted`, а
 * объект живёт ещё тридцать суток, и единственное, что его уносит, — вот эта задача. Не сними её,
 * и карантин оказался бы поставлен на предмет, который всё равно уедет по календарю: «доказательство
 * скрыто по обращению» молча превратилось бы в «доказательства не было».
 *
 * ОТВЕТ ЭТОЙ ФУНКЦИИ — ЕДИНСТВЕННЫЙ ПРИЗНАК «объект ещё жив», которым система располагает, и
 * спрашивается он у СОБСТВЕННОЙ записи, а не у хранилища. Хранилище спросить заманчиво (`headObject`),
 * но тогда недоступность S3 читалась бы как «файла нет» — а карантин ставят по инциденту с
 * персональными данными, где ждать, пока починят сеть, нельзя (та же причина, по которой хеш
 * считается ПОСЛЕ закрытия доступа, см. комментарий колонки `content_hash` в `db/schema.ts`).
 * Живая задача означает, что снос ещё не выполнялся; выполненная (`done`) — что объекта уже нет.
 *
 * Задача УДАЛЯЕТСЯ, а не переводится в конечный статус: следом за снятием придёт снятие карантина,
 * которое ставит её заново, и вереница отменённых строк в очереди отвечала бы на вопрос «что
 * сносить» вместо «что сносили». След остаётся в журнале карантина — там же, где причина.
 *
 * `running` считается живой наравне с `pending`: это доли секунды между захватом задачи воркером и
 * самим удалением объекта, и отказать в карантине из-за такого попадания хуже, чем поставить его на
 * объект, который в эту же секунду унесли. Что содержимое действительно уцелело, доказывает не
 * строка очереди, а хеш: не посчитался — разбор видит «посчитать не удалось» (Р6).
 *
 * Полнотекстового отбора по нагрузке здесь не бояться: ключ объекта уникален (`files_object_key_unique`),
 * задач сноса в очереди единицы, а зовут эту функцию по инциденту, а не в потоке.
 */
export async function cancelScheduledObjectDeletion(tx: Tx, objectKey: string): Promise<boolean> {
  const cancelled = await tx
    .delete(jobs)
    .where(
      and(
        eq(jobs.type, JOB_DELETE_S3_OBJECT),
        sql`${jobs.payload}->>'objectKey' = ${objectKey}`,
        inArray(jobs.status, ['pending', 'running', 'failed']),
      ),
    )
    .returning({ id: jobs.id });
  return cancelled.length > 0;
}

/**
 * Ставит задачу сноса объекта заново — при снятии карантина со снятого вложения (Р6, п. 4).
 *
 * СРОК СЧИТАЕТСЯ ОТ МОМЕНТА СНЯТИЯ КАРАНТИНА, а не доживает прежний. Тридцать суток заведены не как
 * срок хранения мусора, а как окно, в которое ошибочно снятое вложение можно вернуть: человек
 * замечает пропажу документа, приходит и просит восстановить. Разбор инцидента этого окна не тратит
 * — он занимает ровно столько, сколько занимает, и на возврат ошибочно снятого не отвечает ничем.
 * Доживай прежний срок, файл, пролежавший в карантине месяц, уехал бы из хранилища в ту же минуту,
 * когда карантин сняли, — и снятие доступа кончалось бы уничтожением.
 *
 * Возвращает момент сноса: он уходит в журнал снятия — иначе «когда теперь уедет» не отвечает никто.
 */
export async function scheduleObjectDeletion(tx: Tx, objectKey: string): Promise<Date> {
  const runAt = new Date(Date.now() + S3_DELETE_DELAY_MS);
  await tx.insert(jobs).values({
    type: JOB_DELETE_S3_OBJECT,
    payload: { objectKey },
    nextRunAt: runAt,
  });
  return runAt;
}

/**
 * Физически удаляет строки files (при hard-delete заявки, когда связи уже сняты каскадом)
 * и ставит немедленную задачу удаления из S3.
 *
 * Как и отложенная ветка, повторно спрашивает единый реестр связей в самом удаляющем запросе.
 * `RETURNING` связывает outbox с фактом удаления: файл, который удержала хотя бы одна связь, не
 * получает задачу на снос объекта.
 *
 * Карантин держит строку и здесь, и здесь это важнее: жёсткое удаление заявки сносит запись файла
 * СРАЗУ, без тридцати суток отсрочки, — то есть вместе с заявкой исчезли бы и содержимое, и хеш, и
 * сама возможность сослаться на предмет разбора из журнала. Запертый файл остаётся ничейной строкой
 * до снятия карантина; это и есть цена разбора, выбранная в Р6 сознательно.
 */
export async function hardDeleteFiles(
  tx: Tx,
  fileRows: { id: string; objectKey: string }[],
): Promise<void> {
  if (fileRows.length === 0) return;
  const deleted = await tx
    .delete(files)
    .where(
      and(
        inArray(
          files.id,
          fileRows.map((f) => f.id),
        ),
        sql`NOT file_is_linked(${files.id})`,
        isNull(files.quarantinedAt),
      ),
    )
    .returning({ id: files.id, objectKey: files.objectKey });
  for (const f of deleted) {
    await tx.insert(jobs).values({
      type: JOB_DELETE_S3_OBJECT,
      payload: { objectKey: f.objectKey },
      nextRunAt: new Date(),
    });
  }
}

/**
 * Name and quarantine of the given files as they are NOW, by id. A frozen response re-reads these
 * two columns before it is emitted (snow-removal plan, §3.2): the receipt saved its attachment ids,
 * and asking the request for a fresh attachment list instead would replace what was frozen.
 */
export async function loadFileNameRows(
  exec: Tx | typeof db,
  fileIds: readonly string[],
): Promise<Map<string, { filename: string; quarantinedAt: Date | null }>> {
  if (fileIds.length === 0) return new Map();
  const rows = await exec
    .select({ id: files.id, filename: files.filename, quarantinedAt: files.quarantinedAt })
    .from(files)
    .where(inArray(files.id, [...new Set(fileIds)]));
  return new Map(rows.map((r) => [r.id, { filename: r.filename, quarantinedAt: r.quarantinedAt }]));
}

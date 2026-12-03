import { and, count, desc, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  SERVICE_REPLY_MAIL_LETTER_CODES,
  formatServiceRequestNumber,
  isServiceRequestClosed,
  serviceConsumablesHiddenFromContractors,
  serviceRequestStatusLabels,
  type ServiceReplyMailAttachResultDto,
  type ServiceReplyMailAttachmentDto,
  type ServiceReplyMailLetterDto,
  type ServiceReplyMailLetterPageDto,
  type ServiceReplyMailLetterRowDto,
  type ServiceReplyMailRequestHintDto,
  type ServiceReplyMailSummaryDto,
  type ServiceRequestStatus,
} from '@technic/contracts';
import type { Principal } from '../../auth/principal';
import { db } from '../../db/client';
import {
  serviceReplyMailLetters,
  serviceRequests,
  type ServiceReplyMailAttachment,
} from '../../db/schema';
import { serviceRequestVisibilityWhere } from '../../lib/access';
import { writeAudit } from '../../lib/audit';
import { AppError, err } from '../../lib/errors';
import { prepareServiceMail } from '../service-request-mail';
import {
  ReplyMailPauseError,
  createObjectWriter,
  planAttachments,
  postMailMessage,
  withSavedFiles,
  type StoredMailFile,
} from './intake';
import { parseReplyLetter, type ParsedLetter } from './parse';
import {
  ReplyMailStorageError,
  buildReplyMailFileKey,
  discardReplyMailObjects,
  getReplyMailRaw,
} from './storage';

/**
 * The list of unmatched letters (ADR 0258, the list section): what the administrator and the holder
 * of «Ведение» see, attach to a request or throw away.
 *
 * THE RIGHT IS NOT HERE. The routes ask `canHandleUnmatchedServiceMail` before calling anything in
 * this file: a second copy of that question here would diverge from the first silently. But the
 * right is only the gate — «Ведение» keeps the AREA of its role (ADR 0258, L1), so every function
 * takes the acting `Principal` and reads letters through `visibleLetterWhere`.
 *
 * WHAT ATTACHING MEANS. The letter becomes a message of the request the operator names, written by
 * `postMailMessage` — the very function the intake ends in — from the raw letter read back from the
 * storage. So the files are the service's (`audience = 'service'`), the message is a `mail` one
 * addressed to the operator side, the office is mailed by the common rule, and the contractor's
 * files on a consumables request are refused the same way. What differs is only WHO decided: the
 * letter row says so (`handled_by`, `handled_at`, `handled_note`) and the history of the request
 * says «привязано вручную» with the operator's name.
 *
 * THE MESSAGE HAS NO AUTHOR, whoever the sender is. The intake gives a message the sender's account
 * as its author because it matched the address to the request's own party; an operator attaching a
 * letter vouches for WHERE it belongs and nothing about who wrote it, and printing the account's
 * name as the author would repeat the unverified `From` with the operator's signature under it. The
 * sender is named by the address on the message, as a company's mailbox is.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const PREVIEW_LENGTH = 240;

/** The storage refused: the letter stays on the list and nothing was written. */
const STORAGE_DOWN_TEXT = 'Хранилище недоступно: письмо остаётся в списке, повторите позже';

/** `handled`: somebody else decided the letter first, or it was never one for a person. */
function handledRefusal() {
  return err.conflict('Письмо уже разобрано — обновите список', {
    code: SERVICE_REPLY_MAIL_LETTER_CODES.handled,
  });
}

function rawGoneRefusal() {
  return err.conflict(
    'Исходное письмо уже не хранится, вложения взять неоткуда: его можно только отбросить',
    { code: SERVICE_REPLY_MAIL_LETTER_CODES.rawGone },
  );
}

function unreadableRefusal() {
  return err.conflict('Письмо не удалось прочитать: его можно только отбросить', {
    code: SERVICE_REPLY_MAIL_LETTER_CODES.unreadable,
  });
}

/** The raw letter is readable until its retention date; after it the delayed job may have run. */
function rawIsAvailable(row: { rawObjectKey: string | null; rawExpiresAt: Date | null }): boolean {
  return (
    row.rawObjectKey !== null &&
    row.rawExpiresAt !== null &&
    row.rawExpiresAt.getTime() > Date.now()
  );
}

/**
 * Whether the attach can work at all: the raw letter is there, and it was read once. A `parse_failed`
 * letter has a raw copy and no text — the attach refuses it (`unreadable`), so the screen must not
 * offer it.
 */
function isAttachable(row: {
  reason: string;
  rawObjectKey: string | null;
  rawExpiresAt: Date | null;
}): boolean {
  return row.reason !== 'parse_failed' && rawIsAvailable(row);
}

/**
 * THE AREA RULE OF THE LIST, in one place. «Ведение» is a set on top of a role and keeps the role's
 * area (a site, a department); a letter that names a request outside it would show that request's
 * number, its sender and its whole text to a person who may not open the request. So a letter is
 * visible to a principal when it names no request (`request_id IS NULL`: no number, two numbers, an
 * unknown number — it has no area to check, and every holder of the right sees it) or when the
 * request it names is visible to him by the module's own visibility, the very predicate the list of
 * requests uses. The administrator's visibility is unrestricted (`undefined`), and so is his list.
 *
 * It is a condition over a JOIN with `service_requests` and never a correlated subquery: the
 * visibility predicate is written in columns of `service_requests`, and a correlation inside a
 * select of one table loses its qualifications silently (the drizzle trap noted next to the
 * requests' own SQL). Every read of a letter here goes through `visibleLetters`, which carries both.
 */
function visibleLetterWhere(p: Principal): SQL | undefined {
  const visible = serviceRequestVisibilityWhere(p);
  if (visible === undefined) return undefined;
  return or(isNull(serviceReplyMailLetters.requestId), visible);
}

/** The letters and the request each names, joined once so that the area rule has its columns. */
const lettersWithRequest = () =>
  db
    .select()
    .from(serviceReplyMailLetters)
    .leftJoin(serviceRequests, eq(serviceReplyMailLetters.requestId, serviceRequests.id))
    .$dynamic();

/**
 * One letter through the area rule, or the 404 that says it does not exist for this reader. The
 * same answer for a letter that is missing and for one outside his area: telling them apart would
 * confirm the existence of a request he may not see. Asked FIRST by the one-letter view, the
 * discard and the attach, before any other refusal.
 */
async function loadVisibleLetter(p: Principal, id: string) {
  const [row] = await lettersWithRequest().where(
    and(eq(serviceReplyMailLetters.id, id), visibleLetterWhere(p)),
  );
  if (!row) throw err.notFound('Письмо не найдено');
  return row.service_reply_mail_letters;
}

// ── The summary: the badge and whether the tab exists ──

/**
 * The badge and the tab's existence. How many letters wait FOR THIS READER (the area rule: a letter
 * about a request outside his area is not counted, or the badge would announce what the list will not
 * show), and whether the intake has ever left a trace.
 *
 * `intakeSeen` is global on purpose: it says nothing about any letter's content, only that the
 * mailbox was read at least once. The intake ships switched off, and a tab named «Нераспознанные
 * письма» that sits empty for weeks in a portal where nothing can arrive is a question, not a
 * feature. A trace is a letter of ANY status (an ignored one proves the mailbox was read) or a cursor
 * row (the worker visited, even if the mailbox was empty or unreadable), and the portal shows the tab
 * only after one of them exists.
 */
export async function loadReplyMailSummary(p: Principal): Promise<ServiceReplyMailSummaryDto> {
  const [waiting] = await db
    .select({ n: count() })
    .from(serviceReplyMailLetters)
    .leftJoin(serviceRequests, eq(serviceReplyMailLetters.requestId, serviceRequests.id))
    .where(and(eq(serviceReplyMailLetters.status, 'unmatched'), visibleLetterWhere(p)));
  const seen = await db.execute<{ seen: boolean }>(sql`
    SELECT (EXISTS (SELECT 1 FROM service_reply_mail_letters)
        OR EXISTS (SELECT 1 FROM service_reply_mail_mailboxes)) AS seen`);
  return { count: Number(waiting?.n ?? 0), intakeSeen: seen.rows[0]?.seen === true };
}

// ── The list and one letter ──

const attachmentDtoOf = (a: ServiceReplyMailAttachment): ServiceReplyMailAttachmentDto => ({
  name: a.name,
  size: a.size,
  contentType: a.contentType,
  state: a.state,
  reason: a.reason ?? null,
});

/**
 * Newest first — the opposite of the device mailbox's queue, and on purpose: a letter here is a
 * reply somebody is waiting for, and the question of the person opening the tab is «what came in»,
 * not «whose turn». The partial index of the table (`status = 'unmatched'`, `received_at DESC`) is
 * built for exactly this order.
 */
export async function listUnmatchedLetters(
  p: Principal,
  query: { page: number; pageSize: number },
): Promise<ServiceReplyMailLetterPageDto> {
  const where = and(eq(serviceReplyMailLetters.status, 'unmatched'), visibleLetterWhere(p));
  const [total] = await db
    .select({ n: count() })
    .from(serviceReplyMailLetters)
    .leftJoin(serviceRequests, eq(serviceReplyMailLetters.requestId, serviceRequests.id))
    .where(where);
  const rows = await db
    .select({
      id: serviceReplyMailLetters.id,
      receivedAt: serviceReplyMailLetters.receivedAt,
      fromAddress: serviceReplyMailLetters.fromAddress,
      fromName: serviceReplyMailLetters.fromName,
      subject: serviceReplyMailLetters.subject,
      reason: serviceReplyMailLetters.reason,
      preview: sql<string>`left(${serviceReplyMailLetters.bodyText}, ${PREVIEW_LENGTH})`,
      attachmentCount: sql<number>`jsonb_array_length(${serviceReplyMailLetters.attachments})::int`,
      rawObjectKey: serviceReplyMailLetters.rawObjectKey,
      rawExpiresAt: serviceReplyMailLetters.rawExpiresAt,
    })
    .from(serviceReplyMailLetters)
    .leftJoin(serviceRequests, eq(serviceReplyMailLetters.requestId, serviceRequests.id))
    .where(where)
    .orderBy(desc(serviceReplyMailLetters.receivedAt), desc(serviceReplyMailLetters.id))
    .limit(query.pageSize)
    .offset((query.page - 1) * query.pageSize);
  const items: ServiceReplyMailLetterRowDto[] = rows.map((row) => ({
    id: row.id,
    receivedAt: row.receivedAt.toISOString(),
    fromAddress: row.fromAddress,
    fromName: row.fromName,
    subject: row.subject,
    reason: row.reason,
    preview: row.preview,
    attachmentCount: Number(row.attachmentCount),
    rawAvailable: rawIsAvailable(row),
    attachable: isAttachable(row),
  }));
  return { items, total: Number(total?.n ?? 0), page: query.page, pageSize: query.pageSize };
}

/**
 * The request the letter's subject named, when it is one the reader may see: the operator's
 * suggestion for where to attach, and no leak of a request outside his scope.
 */
async function requestHintOf(
  p: Principal,
  requestId: string | null,
): Promise<ServiceReplyMailRequestHintDto | null> {
  if (!requestId) return null;
  const [row] = await db
    .select({ id: serviceRequests.id, num: serviceRequests.num, status: serviceRequests.status })
    .from(serviceRequests)
    .where(
      and(
        eq(serviceRequests.id, requestId),
        isNull(serviceRequests.deletedAt),
        serviceRequestVisibilityWhere(p),
      ),
    );
  if (!row) return null;
  return {
    id: row.id,
    number: formatServiceRequestNumber(row.num!),
    status: row.status,
    closed: isServiceRequestClosed(row.status),
  };
}

export async function loadUnmatchedLetter(
  p: Principal,
  id: string,
): Promise<ServiceReplyMailLetterDto> {
  const row = await loadVisibleLetter(p, id);
  // A letter the intake took or a person decided is not on the list: the list is its only door.
  if (row.status !== 'unmatched') throw handledRefusal();
  return {
    id: row.id,
    receivedAt: row.receivedAt.toISOString(),
    sentAt: row.sentAt?.toISOString() ?? null,
    fromAddress: row.fromAddress,
    fromName: row.fromName,
    subject: row.subject,
    reason: row.reason,
    sizeBytes: row.sizeBytes,
    text: row.bodyText,
    attachments: row.attachments.map(attachmentDtoOf),
    attachmentCount: row.attachments.length,
    rawAvailable: rawIsAvailable(row),
    attachable: isAttachable(row),
    request: await requestHintOf(p, row.requestId),
  };
}

// ── Discard ──

/**
 * Throw a letter away: `ignored / discarded`, the operator and the moment on the row. The letter
 * stays in the log (the answer to «why was my reply not in the portal» a month later); only the
 * list forgets it. The raw letter is NOT deleted here — its retention job is the one mechanism that
 * deletes it, and nobody asked for an earlier one.
 *
 * Under the letter's row lock, so that a discard and an attach of the same letter cannot both win.
 */
export async function discardUnmatchedLetter(
  p: Principal,
  id: string,
  note: string,
): Promise<{ id: string }> {
  // The area rule first, on a plain read: the transaction below locks the letter's row alone, and a
  // join under `FOR UPDATE` would lock the request's row too — in the opposite order to an attach.
  await loadVisibleLetter(p, id);
  const reason = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ status: serviceReplyMailLetters.status, reason: serviceReplyMailLetters.reason })
      .from(serviceReplyMailLetters)
      .where(eq(serviceReplyMailLetters.id, id))
      .for('update');
    if (!row) throw err.notFound('Письмо не найдено');
    if (row.status !== 'unmatched') throw handledRefusal();
    await tx
      .update(serviceReplyMailLetters)
      .set({
        status: 'ignored',
        reason: 'discarded',
        handledBy: p.id,
        handledAt: new Date(),
        handledNote: note,
      })
      .where(eq(serviceReplyMailLetters.id, id));
    return row.reason;
  });
  await writeAudit({
    actorUserId: p.id,
    action: 'serviceReplyMail.discard',
    entityType: 'serviceReplyMailLetter',
    entityId: id,
    metadata: { was: reason, note },
  });
  return { id };
}

// ── Attach ──

/** What the operator's number names, or the refusal that says why it names nothing. */
async function resolveTargetRequest(p: Principal, num: number) {
  const [request] = await db
    .select()
    .from(serviceRequests)
    .where(and(eq(serviceRequests.num, num), isNull(serviceRequests.deletedAt)));
  if (!request) throw err.notFound(`Заявки ${formatServiceRequestNumber(num)} нет`);
  const [visible] = await db
    .select({ id: serviceRequests.id })
    .from(serviceRequests)
    .where(and(eq(serviceRequests.id, request.id), serviceRequestVisibilityWhere(p)));
  if (!visible) throw err.forbidden('Эта заявка вне вашей области');
  return request;
}

/** The send route's own refusal for a closed request, with its code: one story on both doors. */
function closedRefusal(status: ServiceRequestStatus) {
  return err.conflict(
    `Заявка в статусе «${serviceRequestStatusLabels[status]}» закрыта: обсуждение только читается`,
    { code: 'chat_frozen' },
  );
}

/**
 * Attach an unmatched letter to the request the operator names.
 *
 * THE ORDER OF THE REFUSALS is the order of what the operator can still fix: the letter first (taken
 * by somebody, past its retention, unreadable), then the request (no such number, outside the scope,
 * closed), then the letter's content. Everything that costs something — the raw letter read back,
 * the files written to the storage — comes after the cheap refusals, and the objects are taken back
 * if the transaction fails (the same rule as the intake's, statement 3 of `intake.ts`).
 *
 * THE LOCKS: the request row first, the letter row second — the order of every writer of a message
 * (request, then the rows it touches). Two operators attaching the same letter meet at the letter's
 * lock, and the second finds it already `matched` (409 `handled`); the request is re-read under its
 * lock, because it may have been closed while the raw letter was being parsed.
 */
export async function attachUnmatchedLetter(
  p: Principal,
  id: string,
  input: { requestNumber: number; note: string },
): Promise<ServiceReplyMailAttachResultDto> {
  // The area rule before anything else: a letter outside the operator's area does not exist for him.
  const letter = await loadVisibleLetter(p, id);
  if (letter.status !== 'unmatched') throw handledRefusal();
  if (letter.reason === 'parse_failed') throw unreadableRefusal();
  if (!rawIsAvailable(letter)) throw rawGoneRefusal();
  if (letter.fromAddress === '') {
    // A message of origin `mail` names its sender by address; a letter without one cannot be
    // anybody's reply, and the schema refuses an empty address.
    throw err.unprocessable('В письме нет адреса отправителя: прикрепить его нельзя');
  }

  const request = await resolveTargetRequest(p, input.requestNumber);
  if (isServiceRequestClosed(request.status)) throw closedRefusal(request.status);

  let parsed: ParsedLetter;
  try {
    const raw = await getReplyMailRaw(letter.rawObjectKey!);
    if (raw === null) throw rawGoneRefusal();
    try {
      parsed = await parseReplyLetter(raw);
    } catch {
      throw unreadableRefusal();
    }
  } catch (e) {
    if (e instanceof ReplyMailStorageError) {
      throw new ReplyMailPauseError(STORAGE_DOWN_TEXT, e);
    }
    throw e;
  }

  // The files that will really be attached. A contractor's files on a consumables request are not
  // (ADR 0254, Р7): the sender of a letter attached by hand is not vouched for as an account, so the
  // request half of the rule is the whole question, as it is for a company's mailbox in the intake.
  const plan = planAttachments(parsed);
  const filesBlocked = serviceConsumablesHiddenFromContractors(request);
  const toStore = filesBlocked ? [] : plan.keep;
  const entries: ServiceReplyMailAttachment[] = filesBlocked
    ? plan.entries.map((entry) =>
        entry.state === 'held'
          ? { ...entry, state: 'skipped', reason: 'contractor_consumables' }
          : entry,
      )
    : plan.entries;
  const text = letter.bodyText;
  if (text.trim() === '' && toStore.length === 0) {
    throw new AppError(
      422,
      SERVICE_REPLY_MAIL_LETTER_CODES.empty,
      'В письме нет ни текста, ни вложений, которые можно приложить',
    );
  }

  const writer = createObjectWriter(STORAGE_DOWN_TEXT);
  try {
    const receivedAt = new Date();
    const stored: StoredMailFile[] = [];
    for (const item of toStore) {
      const key = buildReplyMailFileKey(item.filename, receivedAt);
      await writer.put(key, item.content, item.contentType);
      stored.push({ ...item, objectKey: key });
    }

    // Planned BEFORE the transaction, from the process' configuration, as the portal does for its own
    // messages: a failure inside it would roll the message back. The sender is excluded from the
    // letters by the address on the message; he is no account of the request, so no id.
    const mailPlan = await prepareServiceMail({
      event: 'service_request_comment',
      actor: { id: '', email: letter.fromAddress, counterpartyId: null },
      authorId: null,
    });

    const result = await db.transaction(async (tx: Tx) => {
      const [locked] = await tx
        .select()
        .from(serviceRequests)
        .where(eq(serviceRequests.id, request.id))
        .for('update');
      if (!locked || locked.deletedAt) throw err.notFound('Заявка не найдена');
      if (isServiceRequestClosed(locked.status)) throw closedRefusal(locked.status);

      const [current] = await tx
        .select({ status: serviceReplyMailLetters.status })
        .from(serviceReplyMailLetters)
        .where(eq(serviceReplyMailLetters.id, id))
        .for('update');
      if (!current || current.status !== 'unmatched') throw handledRefusal();

      const { posted, fileIds } = await postMailMessage(tx, {
        request: locked,
        authorId: null,
        mailFrom: letter.fromAddress,
        text,
        files: stored,
        mailPlan,
        mailAuthor: { id: null, name: letter.fromName || letter.fromAddress },
      });

      await tx
        .update(serviceReplyMailLetters)
        .set({
          status: 'matched',
          reason: 'attached',
          requestId: locked.id,
          chatMessageId: posted.id,
          attachments: withSavedFiles(entries, stored, fileIds),
          handledBy: p.id,
          handledAt: new Date(),
          handledNote: input.note,
        })
        .where(eq(serviceReplyMailLetters.id, id));
      return { chatMessageId: posted.id, filesAttached: fileIds.length };
    });

    await writeAudit({
      actorUserId: p.id,
      action: 'serviceReplyMail.attach',
      entityType: 'serviceReplyMailLetter',
      entityId: id,
      metadata: {
        requestId: request.id,
        requestNumber: request.num,
        chatMessageId: result.chatMessageId,
        was: letter.reason,
        note: input.note,
      },
    });
    return {
      requestId: request.id,
      requestNumber: formatServiceRequestNumber(request.num!),
      chatMessageId: result.chatMessageId,
      filesAttached: result.filesAttached,
      filesSkipped: entries.filter((entry) => entry.state === 'skipped').length,
    };
  } catch (e) {
    await discardReplyMailObjects(writer.keys);
    throw e;
  }
}

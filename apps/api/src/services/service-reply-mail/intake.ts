import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  SERVICE_CHAT_MAX_FILES,
  SERVICE_REPLY_MAIL_PAUSE_CODE,
  SERVICE_REPLY_MAIL_STUCK_ATTEMPTS,
  can,
  canWriteChat,
  canServiceMailboxWriteChat,
  isAssignedServiceMailbox,
  normalizeMailAddress,
  participantSidesOf,
  serviceConsumablesHiddenFromContractors,
  serviceRequestNumbersInSubject,
  type ServiceReplyMailReason,
  type ServiceReplyMailReasonOf,
  type ServiceReplyMailStatus,
} from '@technic/contracts';
import { loadPrincipal, type Principal } from '../../auth/principal';
import { config } from '../../config';
import { db } from '../../db/client';
import {
  files,
  serviceReplyMailLetters,
  serviceReplyMailMailboxes,
  serviceRequests,
  users,
  type ServiceReplyMailAttachment,
} from '../../db/schema';
import { serviceRequestVisibilityWhere } from '../../lib/access';
import { AppError, err } from '../../lib/errors';
import { pgErrorOf } from '../../lib/pg-error';
import { logger } from '../../logger';
import {
  chatAttachmentReaderFor,
  chatFactsFor,
  executorIdsOf,
  insertServiceChatMessage,
  queueChatMessageMails,
  type InsertedChatMessage,
} from '../service-request-chat';
import { prepareServiceMail, type ServiceMailPreparation } from '../service-request-mail';
import { addressOf, counterpartyMailbox } from '../service-request-mail-audience';
import { detectMachineLetter } from './guards';
import { letterKey, normalizeMessageId, parseReplyLetter, type ParsedLetter } from './parse';
import { stripQuotedReply } from './quotes';
import {
  ReplyMailStorageError,
  buildReplyMailFileKey,
  buildReplyMailRawKey,
  discardReplyMailObjects,
  putReplyMailObject,
  REPLY_MAIL_RAW_CONTENT_TYPE,
  scheduleReplyMailRawCleanup,
} from './storage';

/**
 * The intake of reply letters (ADR 0258): a letter the worker took from the mailbox becomes a
 * message of the request's discussion, a row on the administrator's list, or a line of the log that
 * says why it is neither.
 *
 * FOUR STATEMENTS THE REST FOLLOWS FROM.
 *
 * 1. **Every letter leaves a row.** Matched, unmatched or ignored, the log says what the portal
 *    did with it. The cursor moves in the SAME transaction that writes the row, so a letter is
 *    either accounted for and passed, or neither — the mailbox never moves past a letter the portal
 *    has no trace of.
 * 2. **The decision is made before anything is written, and checked again under the lock.** Who the
 *    sender is and whether he may write take several reads, and none of them holds the request. The
 *    write then locks the request and compares the two facts the decision stands on (the status
 *    and the assigned company); if they moved, the letter is decided again. The remaining window
 *    is the milliseconds between that check and the commit, in which a request closing at the same
 *    instant gets one last message — the same as a person sending one while another presses «Принять».
 * 3. **Objects are stored BEFORE the transaction and taken back when it fails.** The raw letter and
 *    the files are written to the storage first, so the rows never point at an object that is not
 *    there; if the transaction fails the objects are deleted, and if the process dies in between
 *    they are strays under `service-reply-mail/`, found by their prefix. The other order would
 *    leave rows pointing at nothing, which is worse.
 * 4. **A refusal of the storage is a pause, not a verdict on the letter.** It is answered with the
 *    pause code: the worker keeps the letter in the mailbox, the cursor stays, and the stuck
 *    counter is not touched.
 *
 * WHAT THIS DOES NOT DO: it does not trust the `From` header. The address is a claim; the portal
 * acts on it because the owner chose minimal matching (ADR 0258), and the exposure is named there.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type RequestRow = typeof serviceRequests.$inferSelect;

/** What the discussion's message says when the letter's text is longer than the column allows. */
const MESSAGE_BODY_LIMIT = 2000;
const TRUNCATION_MARK = '…';
/** What the log keeps of a text: far below its check, above any human reply. */
const STORED_TEXT_LIMIT = 50_000;

/**
 * «The portal does not take letters right now»: the storage is down. Its own class for the same
 * reason the device mailbox has one — the route's error hook must tell it from a failure of the
 * letter itself.
 */
export class ReplyMailPauseError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(503, SERVICE_REPLY_MAIL_PAUSE_CODE, message);
    this.name = 'ReplyMailPauseError';
    if (cause !== undefined) this.cause = cause;
  }
}

export function isReplyMailPause(error: unknown): error is ReplyMailPauseError {
  return error instanceof ReplyMailPauseError;
}

// ── The cursor of the mailbox ──

export interface ReplyMailCursor {
  account: string;
  uidValidity: bigint;
  lastUid: bigint;
  stuckUidValidity: bigint | null;
  stuckUid: bigint | null;
  stuckAttempts: number;
  lastError: string;
}

const CURSOR_COLUMNS = {
  account: serviceReplyMailMailboxes.account,
  uidValidity: serviceReplyMailMailboxes.uidValidity,
  lastUid: serviceReplyMailMailboxes.lastUid,
  stuckUidValidity: serviceReplyMailMailboxes.stuckUidValidity,
  stuckUid: serviceReplyMailMailboxes.stuckUid,
  stuckAttempts: serviceReplyMailMailboxes.stuckAttempts,
  lastError: serviceReplyMailMailboxes.lastError,
};

/**
 * The row of a mailbox, created with zeros on first contact: the name comes from the environment
 * (`SERVICE_REPLY_MAIL_ACCOUNT`), which a migration cannot know, and the log's rows refer to it.
 */
export async function ensureReplyMailMailbox(
  reader: Tx | typeof db,
  account: string,
): Promise<ReplyMailCursor> {
  await reader.insert(serviceReplyMailMailboxes).values({ account }).onConflictDoNothing();
  const [row] = await reader
    .select(CURSOR_COLUMNS)
    .from(serviceReplyMailMailboxes)
    .where(eq(serviceReplyMailMailboxes.account, account));
  return row!;
}

/**
 * The cursor the worker asks for before every visit, plus a mark of life and the reason the last
 * visit could not read the mailbox.
 *
 * THE REASON TRAVELS WITH THIS REQUEST AND IS THE ONLY DOOR FOR IT. A mailbox that cannot be read at
 * all (a wrong password, a folder that was never created) leaves no letter and so no row; the
 * worker names the reason once, with its next cursor request, and forgets it. An empty value
 * changes nothing: yesterday's trouble must not be written over today's work, and it is cleared by
 * the first letter accepted after it (`advanceCursor`).
 */
export async function readReplyMailCursor(
  account: string,
  mailboxError?: string,
): Promise<ReplyMailCursor> {
  const state = await ensureReplyMailMailbox(db, account);
  const reason = (mailboxError ?? '').trim();
  await db
    .update(serviceReplyMailMailboxes)
    .set({
      lastPollAt: new Date(),
      ...(reason === '' ? {} : { lastError: reason.slice(0, 500), updatedAt: new Date() }),
    })
    .where(eq(serviceReplyMailMailboxes.account, account));
  return reason === '' ? state : { ...state, lastError: reason.slice(0, 500) };
}

/**
 * Count one failed attempt on a letter. Written by the route's error hook in a transaction of its
 * own, because the failed one rolled back and takes the counter with it.
 *
 * The pair «epoch + UID» is kept whole: a bare UID after an epoch change names another letter of
 * the new mailbox, which would inherit «one attempt left».
 */
export async function bumpReplyMailStuck(
  account: string,
  uidValidity: bigint,
  uid: bigint,
  reason: string,
): Promise<void> {
  await ensureReplyMailMailbox(db, account);
  await db
    .update(serviceReplyMailMailboxes)
    .set({
      stuckAttempts: sql`CASE
        WHEN ${serviceReplyMailMailboxes.stuckUidValidity} = ${uidValidity.toString()}::bigint
         AND ${serviceReplyMailMailboxes.stuckUid} = ${uid.toString()}::bigint
        THEN ${serviceReplyMailMailboxes.stuckAttempts} + 1 ELSE 1 END`,
      stuckUidValidity: uidValidity,
      stuckUid: uid,
      lastError: reason.slice(0, 500),
      updatedAt: new Date(),
    })
    .where(eq(serviceReplyMailMailboxes.account, account));
}

/**
 * The mailbox's epoch. Equal — nothing happens; larger — the mailbox was recreated, the cursor is
 * reset and the mailbox is read from the start (the letters of the old epoch come again and are
 * dropped by their Message-ID); smaller — a late visit of an old container, whose letters are taken
 * but whose position must not move today's cursor back.
 */
async function syncEpoch(state: ReplyMailCursor, uidValidity: bigint): Promise<ReplyMailCursor> {
  if (state.uidValidity === uidValidity || uidValidity < state.uidValidity) return state;
  const [row] = await db
    .update(serviceReplyMailMailboxes)
    .set({
      uidValidity,
      lastUid: 0n,
      // Attempts counted in the old epoch belong to another letter.
      stuckUidValidity: null,
      stuckUid: null,
      stuckAttempts: 0,
      lastError: '',
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(serviceReplyMailMailboxes.account, state.account),
        sql`${serviceReplyMailMailboxes.uidValidity} < ${uidValidity.toString()}::bigint`,
      ),
    )
    .returning(CURSOR_COLUMNS);
  return row ?? { ...state, uidValidity, lastUid: 0n, lastError: '' };
}

/**
 * Move the cursor with `GREATEST`, never by assignment: two visits that overlap (a release, a batch
 * of heavy letters longer than the period) must not take it back. A successful letter clears the
 * stuck counter and the old trouble. The epoch is compared in the condition: a letter of a past
 * epoch does not move today's cursor, and a silent miss is more honest than a branch that says the
 * same.
 */
async function advanceCursor(
  tx: Tx,
  state: ReplyMailCursor,
  uidValidity: bigint,
  uid: bigint,
): Promise<bigint> {
  const [row] = await tx
    .update(serviceReplyMailMailboxes)
    .set({
      lastUid: sql`GREATEST(${serviceReplyMailMailboxes.lastUid}, ${uid.toString()}::bigint)`,
      lastError: '',
      stuckUidValidity: null,
      stuckUid: null,
      stuckAttempts: 0,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(serviceReplyMailMailboxes.account, state.account),
        eq(serviceReplyMailMailboxes.uidValidity, uidValidity),
      ),
    )
    .returning({ lastUid: serviceReplyMailMailboxes.lastUid });
  return row?.lastUid ?? state.lastUid;
}

// ── The decision ──

type UnmatchedReason = ServiceReplyMailReasonOf<'unmatched'>;

/** Who the portal took the sender for. At most one of the two ids is set. */
interface SenderIds {
  userId: string | null;
  counterpartyId: string | null;
}

type Decision =
  | {
      status: 'unmatched';
      reason: UnmatchedReason;
      /** The request the subject named, when it named one: the administrator's list suggests it. */
      request: RequestRow | null;
      sender: SenderIds;
    }
  | {
      status: 'matched';
      request: RequestRow;
      sender: { kind: 'user'; principal: Principal } | { kind: 'mailbox'; counterpartyId: string };
      /** The new text, quotes and signature cut, in full. */
      text: string;
      /**
       * The files of the letter are NOT attached: the portal refuses a contractor's attachments on a
       * consumables request, and the intake follows it (see `decideLetter`).
       */
      filesBlocked: boolean;
    };

/** Every address the portal itself sends from: a letter FROM one of them is never a reply. */
export function ownMailAddresses(): string[] {
  return Object.values(config.mail.accounts)
    .filter((account) => account.configured && account.from !== '')
    .map((account) => normalizeMailAddress(addressOf(account.from)));
}

/**
 * The requests the letter's thread points at: the portal's own letters whose Message-ID the reply
 * names in `In-Reply-To` / `References`. A reply to a letter about request 12 carrying «СО-13» in
 * its subject is a typo, or an attempt to put words into another request's discussion; either way
 * the intake does not pick.
 *
 * Read from the outgoing queue (`mail_messages.provider_id` is the Message-ID the SMTP server gave
 * the letter). The column is not indexed, and the question is asked once per letter that HAS a
 * thread; the queue grows by hundreds of rows a day, and a scan of it is milliseconds. An index
 * would be a migration on a hot table for a question this small.
 */
async function threadRequestIds(threadIds: readonly string[]): Promise<Set<string>> {
  if (threadIds.length === 0) return new Set();
  const rows = await db.execute<{ entity_id: string }>(sql`
    SELECT DISTINCT entity_id FROM mail_messages
     WHERE entity_type = 'serviceRequest'
       AND entity_id IS NOT NULL
       AND provider_id <> ''
       AND lower(btrim(provider_id, '<> ')) IN (${sql.join(
         threadIds.map((id) => sql`${id}`),
         sql`, `,
       )})`);
  return new Set(rows.rows.map((row) => row.entity_id));
}

/**
 * May this ACCOUNT write into the discussion of this request by mail: the same question the
 * portal's own send route asks — the module's read right, the request's visibility, and
 * `canWriteChat` — split into the three answers the log tells apart. `closed` is the one that is
 * about the request and not about the person.
 */
async function accountVerdict(
  p: Principal,
  row: RequestRow,
  executorIds: readonly string[],
): Promise<'ok' | 'not_allowed' | 'closed'> {
  if (!can(p, 'serviceRequests.read')) return 'not_allowed';
  const [visible] = await db
    .select({ id: serviceRequests.id })
    .from(serviceRequests)
    .where(and(eq(serviceRequests.id, row.id), serviceRequestVisibilityWhere(p)));
  if (!visible) return 'not_allowed';
  const facts = chatFactsFor(p, row, executorIds);
  if (canWriteChat(p, facts, row.status)) return 'ok';
  return participantSidesOf(p, facts).length === 0 ? 'not_allowed' : 'closed';
}

/** Cut a text to what a message may hold, on a character boundary, with a mark that it was cut. */
export function truncateForMessage(text: string): string {
  if (text.length <= MESSAGE_BODY_LIMIT) return text;
  let end = MESSAGE_BODY_LIMIT - TRUNCATION_MARK.length;
  // Never between the two halves of a surrogate pair: a lone half is not a character.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end).trimEnd()}${TRUNCATION_MARK}`;
}

/**
 * Decide what a parsed letter becomes. READS ONLY: nothing is written, so the decision can be
 * repeated after the lock finds the facts moved. The order of the refusals is the order of what a
 * reader of the list wants to learn first (is there a request, is it the right one, who is this),
 * and the closed corridor comes after the sender, so that a stranger's letter to a closed request
 * is named «unknown sender» and not «closed».
 */
async function decideLetter(parsed: ParsedLetter, keptAttachmentCount: number): Promise<Decision> {
  const unmatched = (
    reason: UnmatchedReason,
    request: RequestRow | null = null,
    sender: SenderIds = { userId: null, counterpartyId: null },
  ): Decision => ({ status: 'unmatched', reason, request, sender });

  const numbers = serviceRequestNumbersInSubject(parsed.subject);
  if (numbers.length === 0) return unmatched('no_number');
  if (numbers.length > 1) return unmatched('ambiguous_number');

  const [request] = await db
    .select()
    .from(serviceRequests)
    .where(and(eq(serviceRequests.num, numbers[0]!), isNull(serviceRequests.deletedAt)));
  if (!request) return unmatched('request_not_found');

  const threads = await threadRequestIds(parsed.threadIds);
  if (threads.size > 0 && !threads.has(request.id)) return unmatched('thread_mismatch', request);

  const address = normalizeMailAddress(parsed.fromAddress);
  if (address === '') return unmatched('unknown_sender', request);

  // Who the address is. An active account first; the shared mailbox of the assigned company second.
  // An account that may not write does not shut the second door: the company's mailbox may well be
  // an address an account of the same company also uses.
  const [account] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.email, address), eq(users.isActive, true), isNull(users.deletedAt)));
  const principal = account ? await loadPrincipal(account.id) : null;
  const executorIds = principal ? await executorIdsOf(db, request.id) : [];
  const verdict = principal ? await accountVerdict(principal, request, executorIds) : null;

  const assignedMailbox = request.serviceCounterpartyId
    ? await counterpartyMailbox(db, request.serviceCounterpartyId)
    : '';
  // The company's mailbox is judged by the contracts' predicate and nothing else, here and again
  // under the request's lock: `canServiceMailboxWriteChat` is «the assigned company's mailbox AND
  // the request is open», and `isAssignedServiceMailbox` is its first half, asked alone to tell
  // «not that company's mailbox» from «that company's, but the request is closed».
  const mailboxFacts = { senderAddress: address, assignedMailbox };
  const isMailbox = isAssignedServiceMailbox(mailboxFacts);
  const mailboxMayWrite = canServiceMailboxWriteChat(mailboxFacts, request.status);

  const text = stripQuotedReply(parsed.text).text.slice(0, STORED_TEXT_LIMIT);
  const sender: SenderIds = {
    userId: principal?.id ?? null,
    counterpartyId: !principal && isMailbox ? request.serviceCounterpartyId : null,
  };

  if (verdict === 'ok' || (verdict !== 'closed' && mailboxMayWrite)) {
    const asAccount = verdict === 'ok' && principal ? principal : null;
    // THE PORTAL'S RULE FOR FILES ON A CONSUMABLES REQUEST (ADR 0254, Р7): the send route refuses a
    // contractor's attachments there («К сообщениям в этой заявке файлы не прикладываются») because
    // he would not see his own file, and the intake follows it — the text is taken, the files are
    // not. The question is the route's own: for an account it is the reader built by
    // `chatAttachmentReaderFor`, which the route asks; the company's mailbox has no account to
    // build a reader of, and the whole question about it is the request half of the same rule.
    const filesBlocked = asAccount
      ? chatAttachmentReaderFor(asAccount, request, executorIds).consumablesHidden
      : serviceConsumablesHiddenFromContractors(request);
    // Files that will not be attached do not make a letter a letter: with no text it is empty.
    const files = filesBlocked ? 0 : keptAttachmentCount;
    if (text === '' && files === 0) return unmatched('empty_body', request, sender);
    if (asAccount) {
      return {
        status: 'matched',
        request,
        sender: { kind: 'user', principal: asAccount },
        text,
        filesBlocked,
      };
    }
    return {
      status: 'matched',
      request,
      sender: { kind: 'mailbox', counterpartyId: request.serviceCounterpartyId! },
      text,
      filesBlocked,
    };
  }
  if (verdict === 'closed' || (isMailbox && !mailboxMayWrite)) {
    return unmatched('request_closed', request, sender);
  }
  if (verdict === 'not_allowed') return unmatched('sender_not_allowed', request, sender);
  return unmatched('unknown_sender', request, sender);
}

// ── Attachments ──

export interface AttachmentPlan {
  /** The log's document: one entry per attachment of the letter, in order. */
  entries: ServiceReplyMailAttachment[];
  /** The ones that are to become files, index-aligned with `entries`' `saved`/`held` ones. */
  keep: { entryIndex: number; filename: string; contentType: string; content: Buffer }[];
}

/**
 * What becomes of each attachment: kept, or dropped with a reason. Decided before the decision on
 * the letter, because the decision needs the count (a letter of files alone is not empty), and
 * written down for every letter, kept or not — the administrator reading the list sees what the
 * sender attached, not what the portal was able to keep.
 */
export function planAttachments(parsed: ParsedLetter): AttachmentPlan {
  const entries: ServiceReplyMailAttachment[] = [];
  const keep: AttachmentPlan['keep'] = [];
  for (const a of parsed.attachments) {
    const base = { name: a.filename, size: a.size, contentType: a.contentType };
    if (a.skip) {
      entries.push({ ...base, state: 'skipped', reason: a.skip });
    } else if (a.size > config.files.maxSize) {
      entries.push({ ...base, state: 'skipped', reason: 'too_large' });
    } else if (keep.length >= SERVICE_CHAT_MAX_FILES) {
      entries.push({ ...base, state: 'skipped', reason: 'over_limit' });
    } else {
      keep.push({
        entryIndex: entries.length,
        filename: a.filename,
        contentType: a.contentType,
        content: a.content,
      });
      // `held` until the transaction says otherwise: for a letter that has no request to attach
      // to, it stays so — the file lives in the raw letter.
      entries.push({ ...base, state: 'held' });
    }
  }
  return { entries, keep };
}

// ── The write ──

export interface ReplyLetterInput {
  account: string;
  uidValidity: bigint;
  uid: bigint;
  /** The size by the mailbox's envelope: how a letter over the cap is known without being read. */
  size: number;
  messageIdHeader: string;
  dateHeader: string | null;
  /** The envelope's subject and sender: all that is known of a letter whose body was not read. */
  subject: string;
  fromAddress: string;
  /** The whole letter, or `null` for the one over the cap (`skipReason`). */
  raw: Buffer | null;
  skipReason: 'too_large' | null;
}

export interface ReplyLetterOutcome {
  /** `existed` is a letter taken before (a lost response, a copy of it): a normal success. */
  outcome: 'created' | 'existed';
  status: ServiceReplyMailStatus;
  reason: ServiceReplyMailReason;
  lastUid: bigint;
  requestId: string | null;
  chatMessageId: string | null;
}

/** The part of a log row the call sites differ in; the rest is the letter's own. */
interface LetterRecord {
  status: ServiceReplyMailStatus;
  reason: ServiceReplyMailReason;
  request: RequestRow | null;
  sender: SenderIds;
  text: string;
  attachments: ServiceReplyMailAttachment[];
  rawKey: string | null;
  chatMessageId: string | null;
}

/** Facts of the letter the log keeps whatever became of it. */
interface LetterFacts {
  key: string;
  fromAddress: string;
  fromName: string;
  subject: string;
  sentAt: Date | null;
}

function parseHeaderDate(value: string | null): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function logLetter(
  tx: Tx,
  input: ReplyLetterInput,
  facts: LetterFacts,
  record: LetterRecord,
  receivedAt: Date,
): Promise<void> {
  const rawExpiresAt = record.rawKey
    ? await scheduleReplyMailRawCleanup(tx, record.rawKey, receivedAt)
    : null;
  await tx.insert(serviceReplyMailLetters).values({
    account: input.account,
    uidValidity: input.uidValidity,
    uid: input.uid,
    messageIdHeader: facts.key,
    fromAddress: facts.fromAddress.slice(0, 320),
    fromName: facts.fromName.slice(0, 300),
    subject: facts.subject.slice(0, 1000),
    sentAt: facts.sentAt,
    receivedAt,
    sizeBytes: input.size,
    status: record.status,
    reason: record.reason,
    requestId: record.request?.id ?? null,
    chatMessageId: record.chatMessageId,
    senderUserId: record.sender.userId,
    senderCounterpartyId: record.sender.counterpartyId,
    bodyText: record.text,
    attachments: record.attachments,
    rawObjectKey: record.rawKey,
    rawExpiresAt,
  });
}

/** Whether an error is the unique index of the log saying «this letter is already here». */
function isDuplicateLetter(e: unknown): boolean {
  const pg = pgErrorOf(e);
  return (
    pg?.code === '23505' &&
    (pg.constraint === 'service_reply_mail_letters_message_id_unique' ||
      pg.constraint === 'service_reply_mail_letters_position_unique')
  );
}

/** Thrown inside the write when the locked request no longer is what the decision stood on. */
class StaleDecision extends Error {}

/**
 * Take one letter. The entry point of the route.
 *
 * Returns `existed` for a letter already in the log — by position (the worker repeats a letter whose
 * answer was lost) or by Message-ID (the same letter arrived twice) — and moves the cursor past it
 * all the same, because a repeated letter that left the cursor behind would be repeated forever.
 */
export async function intakeReplyLetter(input: ReplyLetterInput): Promise<ReplyLetterOutcome> {
  let state = await ensureReplyMailMailbox(db, input.account);
  state = await syncEpoch(state, input.uidValidity);

  const existedOutcome = async (row: {
    status: ServiceReplyMailStatus;
    reason: ServiceReplyMailReason;
    requestId: string | null;
    chatMessageId: string | null;
  }): Promise<ReplyLetterOutcome> => {
    const lastUid = await db.transaction((tx) =>
      advanceCursor(tx, state, input.uidValidity, input.uid),
    );
    return {
      outcome: 'existed',
      status: row.status,
      reason: row.reason,
      lastUid,
      requestId: row.requestId,
      chatMessageId: row.chatMessageId,
    };
  };

  const LETTER_COLUMNS = {
    status: serviceReplyMailLetters.status,
    reason: serviceReplyMailLetters.reason,
    requestId: serviceReplyMailLetters.requestId,
    chatMessageId: serviceReplyMailLetters.chatMessageId,
  };
  const findByKey = async (key: string) => {
    const [row] = await db
      .select(LETTER_COLUMNS)
      .from(serviceReplyMailLetters)
      .where(eq(serviceReplyMailLetters.messageIdHeader, key));
    return row ?? null;
  };
  const storeRaw = async (key: string, bytes: Buffer): Promise<void> => {
    try {
      await putReplyMailObject(key, bytes, REPLY_MAIL_RAW_CONTENT_TYPE);
    } catch (e) {
      throw new ReplyMailPauseError('Хранилище недоступно: письмо останется в ящике', e);
    }
  };
  const [atPosition] = await db
    .select(LETTER_COLUMNS)
    .from(serviceReplyMailLetters)
    .where(
      and(
        eq(serviceReplyMailLetters.account, input.account),
        eq(serviceReplyMailLetters.uidValidity, input.uidValidity),
        eq(serviceReplyMailLetters.uid, input.uid),
      ),
    );
  if (atPosition) return existedOutcome(atPosition);

  const receivedAt = new Date();
  const position = { account: input.account, uidValidity: input.uidValidity, uid: input.uid };

  /** A letter with nothing to read (not downloaded, unreadable, or one the intake gave up on). */
  const closeWithoutBody = async (
    status: ServiceReplyMailStatus,
    reason: ServiceReplyMailReason,
    facts: LetterFacts,
    options: {
      rawKey?: string | null;
      text?: string;
      attachments?: ServiceReplyMailAttachment[];
    } = {},
  ): Promise<ReplyLetterOutcome> => {
    const duplicate = await findByKey(facts.key);
    if (duplicate) return existedOutcome(duplicate);
    try {
      const lastUid = await db.transaction(async (tx) => {
        await logLetter(
          tx,
          input,
          facts,
          {
            status,
            reason,
            request: null,
            sender: { userId: null, counterpartyId: null },
            text: options.text ?? '',
            attachments: options.attachments ?? [],
            rawKey: options.rawKey ?? null,
            chatMessageId: null,
          },
          receivedAt,
        );
        return advanceCursor(tx, state, input.uidValidity, input.uid);
      });
      return { outcome: 'created', status, reason, lastUid, requestId: null, chatMessageId: null };
    } catch (e) {
      if (options.rawKey) await discardReplyMailObjects([options.rawKey]);
      if (isDuplicateLetter(e)) {
        const again = await findByKey(facts.key);
        if (again) return existedOutcome(again);
      }
      throw e;
    }
  };

  // The envelope's facts: all there is when the body is not read.
  const headerId = normalizeMessageId(input.messageIdHeader);
  const envelopeFacts: LetterFacts = {
    key: letterKey(headerId, null, position),
    fromAddress: normalizeMailAddress(input.fromAddress),
    fromName: '',
    subject: input.subject.trim(),
    sentAt: parseHeaderDate(input.dateHeader),
  };

  // A letter this very UID has failed on too many times is closed as it stands: stopping the whole
  // mailbox for the sake of one poison letter is the worse of the two losses.
  if (
    state.stuckUidValidity === input.uidValidity &&
    state.stuckUid === input.uid &&
    state.stuckAttempts >= SERVICE_REPLY_MAIL_STUCK_ATTEMPTS
  ) {
    logger.warn(
      { account: input.account, uid: String(input.uid), attempts: state.stuckAttempts },
      'Приём ответов по почте: письмо закрыто как необработанное после повторных отказов',
    );
    return closeWithoutBody('ignored', 'processing_failed', envelopeFacts);
  }

  if (input.raw === null || input.skipReason === 'too_large') {
    if (input.raw === null && input.skipReason === null) {
      throw err.badRequest('Письмо без тела должно сопровождаться причиной');
    }
    return closeWithoutBody('unmatched', 'too_large', envelopeFacts);
  }
  const raw = input.raw;
  // The cap is the worker's decision by the envelope; this is the same cap read by the API, which
  // may be configured differently by mistake. Whichever is lower wins.
  if (raw.length > config.serviceReplyMail.maxSizeBytes) {
    return closeWithoutBody('unmatched', 'too_large', envelopeFacts);
  }

  let parsed: ParsedLetter;
  try {
    parsed = await parseReplyLetter(raw);
  } catch (e) {
    logger.warn({ err: e, uid: String(input.uid) }, 'Приём ответов по почте: письмо не разобрано');
    const rawKey = buildReplyMailRawKey(receivedAt);
    const facts = { ...envelopeFacts, key: letterKey(headerId, raw, position) };
    // The raw letter is the only thing a person can still read, so it is stored even now.
    const duplicate = await findByKey(facts.key);
    if (duplicate) return existedOutcome(duplicate);
    await storeRaw(rawKey, raw);
    return closeWithoutBody('unmatched', 'parse_failed', facts, { rawKey });
  }

  const facts: LetterFacts = {
    key: letterKey(parsed.messageId || headerId, raw, position),
    fromAddress: parsed.fromAddress,
    fromName: parsed.fromName,
    subject: parsed.subject,
    sentAt: parsed.sentAt ?? parseHeaderDate(input.dateHeader),
  };
  const duplicate = await findByKey(facts.key);
  if (duplicate) return existedOutcome(duplicate);

  const machine = detectMachineLetter({
    headers: parsed.headers,
    subject: parsed.subject,
    fromAddress: parsed.fromAddress,
    ownAddresses: ownMailAddresses(),
  });
  if (machine) return closeWithoutBody('ignored', machine, facts);

  const plan = planAttachments(parsed);

  // The decision, repeated once if the lock finds the request changed under it.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const decision = await decideLetter(parsed, plan.keep.length);
    const written = await writeDecision({
      input,
      state,
      facts,
      parsed,
      raw,
      plan,
      decision,
      receivedAt,
    });
    if (written) return written;
    logger.info(
      { uid: String(input.uid), attempt },
      'Приём ответов по почте: заявка изменилась, пока письмо разбиралось, решение пересмотрено',
    );
  }
  throw err.conflict('Заявка менялась всё время, пока письмо разбиралось');
}

/**
 * Write objects to the storage and remember what was written, so that a failure — of a later
 * object or of the transaction — takes them all back. Shared by the intake and by a person
 * attaching a letter by hand: both store files BEFORE their transaction (statement 3 above).
 */
export function createObjectWriter(
  /**
   * What the refusal says. The intake's default speaks to the worker's log («the letter stays in the
   * mailbox»); a person attaching a letter by hand is told where HIS letter stays.
   */
  refusal = 'Хранилище недоступно: письмо останется в ящике',
): {
  keys: string[];
  put: (key: string, bytes: Buffer, contentType: string) => Promise<void>;
} {
  const keys: string[] = [];
  const put = async (key: string, bytes: Buffer, contentType: string): Promise<void> => {
    try {
      await putReplyMailObject(key, bytes, contentType);
    } catch (e) {
      // Whatever this call stored before the refusal is taken back with it.
      await discardReplyMailObjects(keys);
      if (e instanceof ReplyMailStorageError) {
        throw new ReplyMailPauseError(refusal, e);
      }
      throw e;
    }
    keys.push(key);
  };
  return { keys, put };
}

/** An attachment already written to the storage, waiting for the transaction to give it a row. */
export interface StoredMailFile {
  /** Index of the attachment in `AttachmentPlan.entries`: where its `saved` mark goes. */
  entryIndex: number;
  objectKey: string;
  filename: string;
  contentType: string;
  content: Buffer;
}

/**
 * THE ONE PLACE A MESSAGE THAT CAME BY MAIL IS WRITTEN: the intake and an operator attaching an
 * unmatched letter both end here, so the files' audience, the message's origin, the addressee and
 * the letters about it cannot differ between «the intake understood the letter» and «a person did».
 * A copy would let the second silently show a mail-born file to the requester or skip the office's
 * letter.
 *
 * What the caller owes: the TOP-LEVEL transaction `tx`, the request row LOCKED by that transaction,
 * the right to write decided already (the intake's matching, or the operator's act), and the
 * objects of `files` already in the storage.
 *
 * `authorId` is the sender's account for a reply the intake matched to an account, and `null`
 * otherwise (a company's mailbox; every letter an operator attached by hand — see `letters.ts`).
 */
export async function postMailMessage(
  tx: Tx,
  args: {
    request: RequestRow;
    authorId: string | null;
    mailFrom: string;
    text: string;
    files: readonly StoredMailFile[];
    mailPlan: ServiceMailPreparation;
    /** Who the letters about the message name as its author. */
    mailAuthor: { id: string | null; name: string };
  },
): Promise<{ posted: InsertedChatMessage; fileIds: string[] }> {
  const fileIds: string[] = [];
  if (args.files.length > 0) {
    const inserted = await tx
      .insert(files)
      .values(
        args.files.map((item) => ({
          bucket: config.s3.bucket,
          objectKey: item.objectKey,
          filename: item.filename,
          contentType: item.contentType,
          size: item.content.length,
          status: 'active' as const,
          // Nobody uploaded it: the intake stored what a stranger sent. The portal's file door reads
          // the audience of the message link, not an uploader.
          uploadedBy: null,
          // The object was written a moment ago by this very process: the storage mark that upload
          // completion normally sets.
          storageVerifiedAt: new Date(),
        })),
      )
      .returning({ id: files.id, objectKey: files.objectKey });
    const byKey = new Map(inserted.map((row) => [row.objectKey, row.id]));
    for (const item of args.files) fileIds.push(byKey.get(item.objectKey)!);
  }

  const message = {
    requestId: args.request.id,
    authorId: args.authorId,
    origin: 'mail' as const,
    mailFrom: args.mailFrom,
    body: truncateForMessage(args.text),
    // The operator side: the people who work this mailbox. The discussion is visible to the whole
    // request either way; the addressee drives the highlight and the letter.
    addressees: { sides: ['operator' as const], users: [] },
  };
  const posted = await insertServiceChatMessage(
    tx,
    // `service`: a file that came by mail is not the requester's (ADR 0254). `uploaderId` null: the
    // rows above are nobody's and were written by this very transaction.
    fileIds.length > 0
      ? { ...message, files: fileIds, fileAudience: 'service', uploaderId: null }
      : message,
  );

  await queueChatMessageMails(tx, {
    prepared: args.mailPlan,
    row: args.request,
    posted,
    origin: 'mail',
    author: args.mailAuthor,
  });
  return { posted, fileIds };
}

/** The log's `attachments` document once the transaction has given the kept files their rows. */
export function withSavedFiles(
  entries: readonly ServiceReplyMailAttachment[],
  stored: readonly StoredMailFile[],
  fileIds: readonly string[],
): ServiceReplyMailAttachment[] {
  const attachments = entries.map((entry) => ({ ...entry }));
  stored.forEach((item, index) => {
    attachments[item.entryIndex] = {
      ...attachments[item.entryIndex]!,
      state: 'saved',
      fileId: fileIds[index]!,
    };
  });
  return attachments;
}

interface WriteArgs {
  input: ReplyLetterInput;
  state: ReplyMailCursor;
  facts: LetterFacts;
  parsed: ParsedLetter;
  raw: Buffer;
  plan: AttachmentPlan;
  decision: Decision;
  receivedAt: Date;
}

/**
 * Write what was decided: the objects first, then ONE transaction with everything the letter
 * becomes. Returns `null` when the lock found the request changed (the caller decides again).
 */
async function writeDecision(args: WriteArgs): Promise<ReplyLetterOutcome | null> {
  const { input, state, facts, parsed, raw, plan, decision, receivedAt } = args;
  const writer = createObjectWriter();
  const storedKeys = writer.keys;
  const put = writer.put;

  const rawKey = buildReplyMailRawKey(receivedAt);
  await put(rawKey, raw, REPLY_MAIL_RAW_CONTENT_TYPE);

  try {
    if (decision.status === 'unmatched') {
      const lastUid = await db.transaction(async (tx) => {
        await logLetter(
          tx,
          input,
          facts,
          {
            status: 'unmatched',
            reason: decision.reason,
            request: decision.request,
            sender: decision.sender,
            text: stripQuotedReply(parsed.text).text.slice(0, STORED_TEXT_LIMIT),
            attachments: plan.entries,
            rawKey,
            chatMessageId: null,
          },
          receivedAt,
        );
        return advanceCursor(tx, state, input.uidValidity, input.uid);
      });
      return {
        outcome: 'created',
        status: 'unmatched',
        reason: decision.reason,
        lastUid,
        requestId: decision.request?.id ?? null,
        chatMessageId: null,
      };
    }

    // A contractor's files on a consumables request are not attached (see `decideLetter`): nothing
    // is stored for them, and the log says why instead of leaving them as `held`.
    const toStore = decision.filesBlocked ? [] : plan.keep;
    const entries: ServiceReplyMailAttachment[] = decision.filesBlocked
      ? plan.entries.map((entry) =>
          entry.state === 'held'
            ? { ...entry, state: 'skipped', reason: 'contractor_consumables' }
            : entry,
        )
      : plan.entries;

    // Attachments go to the storage before the transaction, like the raw letter.
    const stored = await Promise.all(
      toStore.map(async (item) => {
        const key = buildReplyMailFileKey(item.filename, receivedAt);
        await put(key, item.content, item.contentType);
        return { ...item, objectKey: key };
      }),
    );

    // Mail is planned BEFORE the transaction, from the process' configuration: a failure inside it
    // would roll the message back, and the portal does the same for its own messages.
    const sender = decision.sender;
    const mailPlan = await prepareServiceMail({
      event: 'service_request_comment',
      actor:
        sender.kind === 'user'
          ? {
              id: sender.principal.id,
              email: sender.principal.email,
              counterpartyId: sender.principal.counterpartyId,
            }
          : {
              id: '',
              email: facts.fromAddress,
              counterpartyId: sender.counterpartyId,
            },
      authorId: null,
    });

    const outcome = await db.transaction(async (tx) => {
      // The lock, and the two facts the decision stood on. The message function takes the same
      // lock again (free inside one transaction); taking it here first is what makes the check
      // and the write one step.
      const [locked] = await tx
        .select()
        .from(serviceRequests)
        .where(eq(serviceRequests.id, decision.request.id))
        .for('update');
      if (
        !locked ||
        locked.deletedAt ||
        locked.status !== decision.request.status ||
        locked.serviceCounterpartyId !== decision.request.serviceCounterpartyId
      ) {
        throw new StaleDecision();
      }
      // A company's mailbox is asked again by the same contracts predicate, on the LOCKED row: the
      // status and the assignment did not move, but the address on the company's card may have
      // (an administrator edited it a moment ago), and the predicate is the one place that knows.
      if (sender.kind === 'mailbox') {
        const assignedMailbox = locked.serviceCounterpartyId
          ? await counterpartyMailbox(tx, locked.serviceCounterpartyId)
          : '';
        if (
          !canServiceMailboxWriteChat(
            { senderAddress: facts.fromAddress, assignedMailbox },
            locked.status,
          )
        ) {
          throw new StaleDecision();
        }
      }

      const { posted, fileIds } = await postMailMessage(tx, {
        request: locked,
        authorId: sender.kind === 'user' ? sender.principal.id : null,
        mailFrom: facts.fromAddress,
        text: decision.text,
        files: stored,
        mailPlan,
        mailAuthor: {
          id: sender.kind === 'user' ? sender.principal.id : null,
          name:
            sender.kind === 'user'
              ? sender.principal.fullName
              : facts.fromName || facts.fromAddress,
        },
      });

      const attachments = withSavedFiles(entries, stored, fileIds);
      await logLetter(
        tx,
        input,
        facts,
        {
          status: 'matched',
          reason: 'ok',
          request: decision.request,
          sender: {
            userId: sender.kind === 'user' ? sender.principal.id : null,
            counterpartyId: sender.kind === 'mailbox' ? sender.counterpartyId : null,
          },
          text: decision.text,
          attachments,
          rawKey,
          chatMessageId: posted.id,
        },
        receivedAt,
      );
      const lastUid = await advanceCursor(tx, state, input.uidValidity, input.uid);
      return { lastUid, chatMessageId: posted.id };
    });
    return {
      outcome: 'created',
      status: 'matched',
      reason: 'ok',
      lastUid: outcome.lastUid,
      requestId: decision.request.id,
      chatMessageId: outcome.chatMessageId,
    };
  } catch (e) {
    await discardReplyMailObjects(storedKeys);
    if (e instanceof StaleDecision) return null;
    if (isDuplicateLetter(e)) {
      // The same letter was taken by a parallel visit between our check and our insert. It is in
      // the log, and this one's objects are gone: report it as taken.
      const [row] = await db
        .select({
          status: serviceReplyMailLetters.status,
          reason: serviceReplyMailLetters.reason,
          requestId: serviceReplyMailLetters.requestId,
          chatMessageId: serviceReplyMailLetters.chatMessageId,
        })
        .from(serviceReplyMailLetters)
        .where(eq(serviceReplyMailLetters.messageIdHeader, facts.key));
      if (row) {
        const lastUid = await db.transaction((tx) =>
          advanceCursor(tx, state, input.uidValidity, input.uid),
        );
        return { outcome: 'existed', ...row, lastUid };
      }
    }
    throw e;
  }
}

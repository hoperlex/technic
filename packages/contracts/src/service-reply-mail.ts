import type { AccessSubject } from './permissions';
import {
  actsAsServiceOperator,
  isServiceRequestClosed,
  type ServiceRequestStatus,
} from './service-requests';

/**
 * Replies by mail to the letters about an office-equipment request (ADR 0258, the intake section).
 *
 * Everything here is a rule BOTH sides ask: the server decides what a letter becomes, and the portal
 * (the list of unmatched letters, the discussion feed) names the outcome in words. A copy of any of
 * it on the portal's side would diverge silently, so the vocabulary, the number of a request in a
 * subject and the sender predicate live here and nowhere else.
 */

/**
 * What became of an incoming letter.
 *
 * - `matched`   — it is a message of a request's discussion;
 * - `unmatched` — a person has to look at it: the intake could not tell whose it is, or would not
 *                 trust it (the list of the administrator, stream 2А-3);
 * - `ignored`   — nobody has to look: a machine's letter, our own letter, or a letter a person
 *                 discarded.
 */
export const SERVICE_REPLY_MAIL_STATUSES = ['matched', 'unmatched', 'ignored'] as const;
export type ServiceReplyMailStatus = (typeof SERVICE_REPLY_MAIL_STATUSES)[number];

/**
 * Why a letter has its status, per status. A closed vocabulary pinned by the schema (one CHECK holds
 * the pairs «status — reason»): a reason invented in code but unknown to the schema fails at the
 * first such letter, and a test compares this table with the constraint text.
 *
 * `matched`
 *   - `ok`       the intake matched it by itself;
 *   - `attached` an operator attached it to a request by hand (stream 2А-3).
 * `unmatched`
 *   - `no_number`        the subject carries no request number;
 *   - `ambiguous_number` the subject carries two different numbers — guessing one would put the
 *                        letter into a stranger's discussion;
 *   - `thread_mismatch`  the letter answers a letter of the portal about ANOTHER request than the
 *                        subject names (`In-Reply-To` / `References` against the sent letters);
 *   - `request_not_found` the number names no request (or an archived one);
 *   - `unknown_sender`   the address is no active account and no assigned company's mailbox;
 *   - `sender_not_allowed` the account exists but is not a party of THAT request's discussion;
 *   - `request_closed`   the request is accepted or cancelled: the discussion is read-only;
 *   - `empty_body`       nothing is left after the quotes and the signature are cut, and no file;
 *   - `too_large`        over the size cap: the body was never downloaded;
 *   - `parse_failed`     the MIME structure could not be read.
 * `ignored`
 *   - `auto_reply`  an automatic answer (`Auto-Submitted`, `X-Autoreply`, `Precedence`);
 *   - `bounce`      a delivery report or a mailer-daemon letter;
 *   - `own_channel` sent FROM the portal's own `repair` address — staff who answered from the shared
 *                   mailbox itself; the address says nothing about WHO of them wrote, and a letter
 *                   with the channel's From would otherwise be a way to speak as the service;
 *   - `discarded`   a person threw it away (stream 2А-3);
 *   - `processing_failed` the intake failed on this very letter repeatedly and gave up (a poison
 *                   letter must not stop the whole mailbox).
 */
export const SERVICE_REPLY_MAIL_REASONS = {
  matched: ['ok', 'attached'],
  unmatched: [
    'no_number',
    'ambiguous_number',
    'thread_mismatch',
    'request_not_found',
    'unknown_sender',
    'sender_not_allowed',
    'request_closed',
    'empty_body',
    'too_large',
    'parse_failed',
  ],
  ignored: ['auto_reply', 'bounce', 'own_channel', 'discarded', 'processing_failed'],
} as const satisfies Record<ServiceReplyMailStatus, readonly string[]>;

export type ServiceReplyMailReason =
  (typeof SERVICE_REPLY_MAIL_REASONS)[ServiceReplyMailStatus][number];

/** The reasons of one status — the type the intake's outcome is narrowed by. */
export type ServiceReplyMailReasonOf<S extends ServiceReplyMailStatus> =
  (typeof SERVICE_REPLY_MAIL_REASONS)[S][number];

export const serviceReplyMailReasonLabels: Record<ServiceReplyMailReason, string> = {
  ok: 'Распознано автоматически',
  attached: 'Привязано вручную',
  no_number: 'В теме нет номера заявки',
  ambiguous_number: 'В теме два разных номера заявок',
  thread_mismatch: 'Письмо отвечает на письмо по другой заявке, чем названо в теме',
  request_not_found: 'Заявки с таким номером нет',
  unknown_sender: 'Отправитель не известен порталу',
  sender_not_allowed: 'Отправитель не участвует в обсуждении этой заявки',
  request_closed: 'Заявка закрыта, обсуждение только читается',
  empty_body: 'В письме нет текста и вложений',
  too_large: 'Письмо больше допустимого размера и не загружалось',
  parse_failed: 'Письмо не удалось разобрать',
  auto_reply: 'Автоответ',
  bounce: 'Отчёт о недоставке',
  own_channel: 'Письмо от адреса самой службы',
  discarded: 'Отброшено вручную',
  processing_failed: 'Портал не смог обработать письмо',
};

/**
 * Every lawful pair «status — reason», flattened. The migration spells the pairs out by hand (a
 * migration never imports code); a database test reads the live constraint and compares its pairs
 * with this list, so the two cannot drift.
 */
export function serviceReplyMailPairs(): { status: ServiceReplyMailStatus; reason: string }[] {
  return SERVICE_REPLY_MAIL_STATUSES.flatMap((status) =>
    SERVICE_REPLY_MAIL_REASONS[status].map((reason) => ({ status, reason })),
  );
}

/**
 * The code of a refusal that means «the portal does not take letters right now», and not «this
 * letter is bad»: the storage is down, a release is in progress. The worker leaves the letter in
 * the mailbox and does not move the cursor; the intake does not count such a refusal against the
 * letter. A code in the body and not only the status, because a gateway may rewrite a status and
 * will not rewrite a body.
 */
export const SERVICE_REPLY_MAIL_PAUSE_CODE = 'service_reply_mail_paused';

/** How many failed attempts on the SAME letter before the intake gives up on it (`processing_failed`). */
export const SERVICE_REPLY_MAIL_STUCK_ATTEMPTS = 10;

// ── The request number in a subject ──

/**
 * «СО-» of the portal (`SERVICE_REQUEST_NUMBER_PREFIX`) in every spelling a person's mail takes:
 * Cyrillic or Latin letters in any case — С and О look the same as C and O, and a keyboard layout
 * switched halfway through a word is an everyday accident, not an attack. The hyphen may be any
 * the typographers substitute for it: the Unicode hyphen, the non-breaking hyphen, the figure dash,
 * the en and em dashes and the minus sign — word processors and phones turn a typed hyphen into one
 * of these, and a number lost to a typographer's dash is a reply nobody sees.
 *
 * Two borders are deliberate. The prefix must not follow a letter or digit: «ПСО-12» is another
 * word. And the hyphen is mandatory: «со 5 апреля» is a sentence, not a number.
 *
 * A regex LITERAL and not `new RegExp(...)`: this module is re-exported by the contracts' index,
 * which the portal's bundle imports, and a top-level call is something a bundler must prove pure
 * before it may drop the module; a literal needs no proof.
 */
const NUMBER_IN_SUBJECT =
  /(?<![\p{L}\p{N}])[СсCc][ОоOo][-\u2010\u2011\u2012\u2013\u2014\u2212](\d{1,9})(?!\d)/gu;

/**
 * The distinct request numbers named in a subject, in order of appearance. `Re:`, `Fwd:`, «СРОЧНО · »
 * and the rest of the subject need no special treatment: the number is found wherever it stands, and
 * the shapes the portal writes (`СО-<n> · …`) are pinned by their own test on the sending side.
 *
 * Two answers matter to the caller: none (`no_number`), and more than one (`ambiguous_number` — the
 * intake never picks).
 */
export function serviceRequestNumbersInSubject(subject: string): number[] {
  const found: number[] = [];
  for (const match of subject.matchAll(NUMBER_IN_SUBJECT)) {
    const num = Number(match[1]);
    if (num > 0 && !found.includes(num)) found.push(num);
  }
  return found;
}

// ── The sender that is a company, not a person ──

/** An address in the one form both sides compare: trimmed and lowercased. */
export function normalizeMailAddress(address: string): string {
  return address.trim().toLowerCase();
}

/**
 * Is this letter from the shared mailbox of the service company the request is assigned to NOW.
 *
 * ONE predicate, asked by the intake and by whatever shows the sender: the company's mailbox is the
 * one the portal itself writes to when it mails the contractor (ADR 0153), so a reply from it is a
 * reply of the company. It is the CURRENT assignment and nothing else: a company that was taken off
 * the request, or one never assigned, writes to nothing — its letter goes to the list of unmatched
 * ones. An empty mailbox (the card has no address) matches nobody, not even an empty `From`.
 *
 * The address in `From` is claimed by the sender and not verified by the portal (the exposure is
 * named in ADR 0258); this predicate decides what the claim is worth, not whether it is true.
 */
export function isAssignedServiceMailbox(facts: {
  senderAddress: string;
  assignedMailbox: string;
}): boolean {
  const sender = normalizeMailAddress(facts.senderAddress);
  return sender !== '' && sender === normalizeMailAddress(facts.assignedMailbox);
}

/**
 * May the company's mailbox write into THIS request's discussion now: it is the assigned company's
 * mailbox and the request is open. The closed corridor is `isServiceRequestClosed`, the same one the
 * portal's own send route asks (`canWriteChat`).
 */
export function canServiceMailboxWriteChat(
  facts: { senderAddress: string; assignedMailbox: string },
  status: ServiceRequestStatus,
): boolean {
  return isAssignedServiceMailbox(facts) && !isServiceRequestClosed(status);
}

// ── The list of unmatched letters (stream 2А-3) ──

/**
 * Who may read the list of unmatched letters, attach one to a request and discard one: the
 * administrator and the holder of «Ведение» — `actsAsServiceOperator`, and nothing of its own.
 *
 * ONE PREDICATE FOR BOTH SIDES. The routes ask it in the handler and the portal asks it to decide
 * whether the tab exists; a permission would not do, because the permission of the module that fits
 * (`serviceRequests.status`) is also the contractor's, and a letter from the customer's mailbox is
 * not the contractor's to read. It is a function of its own and not a bare re-export so that a later
 * narrowing (a separate profile for the mailbox) changes one place.
 */
export function canHandleUnmatchedServiceMail(subject: AccessSubject | null | undefined): boolean {
  return actsAsServiceOperator(subject);
}

/**
 * The refusals of the list's routes that the portal tells apart. Codes, not texts: a gateway may
 * rewrite a status and a text is for people, and the portal's tests read the code.
 *
 * - `handled`      somebody attached or discarded the letter first (409);
 * - `raw_gone`     the raw letter is past its retention or was never stored (`too_large`): the files
 *                  cannot be taken any more, so the letter can only be discarded (409);
 * - `unreadable`   the raw letter is there, but cannot be read (`parse_failed`): attaching what
 *                  nobody could read would put an empty message into a discussion (409);
 * - `empty`        no text and no file: nothing to attach (422).
 */
export const SERVICE_REPLY_MAIL_LETTER_CODES = {
  handled: 'service_reply_mail_handled',
  rawGone: 'service_reply_mail_raw_gone',
  unreadable: 'service_reply_mail_unreadable',
  empty: 'service_reply_mail_empty',
} as const;

/** The longest note an operator may leave with a decision on a letter. */
export const SERVICE_REPLY_MAIL_NOTE_MAX = 500;

/**
 * The count the tab reads and what decides whether the tab is shown at all. `intakeSeen` is true
 * when the intake has ever left a trace — a letter of any status, or a cursor of the mailbox — so
 * that the tab does not sit empty in a portal where the intake was never switched on.
 */
export interface ServiceReplyMailSummaryDto {
  /** Letters waiting for a decision (`unmatched`). */
  count: number;
  intakeSeen: boolean;
}

/** One attachment as the intake saw it; `saved` and `held` are names, `skipped` carries the reason. */
export interface ServiceReplyMailAttachmentDto {
  name: string;
  size: number;
  contentType: string;
  state: 'saved' | 'held' | 'skipped';
  reason: string | null;
}

/** The request the subject of a letter named, when the operator may see it. */
export interface ServiceReplyMailRequestHintDto {
  id: string;
  number: string;
  status: ServiceRequestStatus;
  closed: boolean;
}

/** A row of the list: the text is a preview, the whole letter is `ServiceReplyMailLetterDto`. */
export interface ServiceReplyMailLetterRowDto {
  id: string;
  receivedAt: string;
  fromAddress: string;
  fromName: string;
  subject: string;
  reason: ServiceReplyMailReason;
  preview: string;
  attachmentCount: number;
  /** The raw letter is still in the storage (before its retention date, and it was ever stored). */
  rawAvailable: boolean;
  /**
   * The letter can be attached and not only discarded: the raw letter is there AND it could be read
   * (`parse_failed` has a raw and no text, and the attach refuses it). Two facts and not one because
   * the screen tells the person different words: «the original is gone» and «it could not be read».
   */
  attachable: boolean;
}

export interface ServiceReplyMailLetterDto extends Omit<ServiceReplyMailLetterRowDto, 'preview'> {
  sentAt: string | null;
  sizeBytes: number;
  /** The new text of the letter, quotes and signature cut, in full. */
  text: string;
  attachments: ServiceReplyMailAttachmentDto[];
  request: ServiceReplyMailRequestHintDto | null;
}

export interface ServiceReplyMailLetterPageDto {
  items: ServiceReplyMailLetterRowDto[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ServiceReplyMailAttachResultDto {
  requestId: string;
  requestNumber: string;
  chatMessageId: string;
  /** Files that became files of the message, and the ones the portal did not take. */
  filesAttached: number;
  filesSkipped: number;
}

export interface ServiceReplyMailAttachInput {
  /** The number as people say it: `12` for СО-12. */
  requestNumber: number;
  note?: string;
}

export interface ServiceReplyMailDiscardInput {
  note?: string;
}

import { SERVICE_REPLY_MAIL_PAUSE_CODE } from '@technic/contracts';

/**
 * The worker's talk with the internal routes of the reply intake: `x-internal-token` and the base
 * of `INTERNAL_API_URL`, the same door as the mailings clock and the device mailbox.
 *
 * THE CURSOR IS ASKED OF THE API AND NOT KEPT HERE (the device mailbox's reasoning): in the memory
 * of the process it would not survive a restart, and the worker has no row of its own — it does not
 * read the database at all.
 */

export interface ReplyMailCursor {
  uidValidity: number;
  lastUid: number;
  stuckUidValidity: number | null;
  stuckUid: number | null;
  stuckAttempts: number;
}

export interface ReplyMailSubmission {
  account: string;
  uidValidity: number;
  uid: number;
  size: number;
  messageIdHeader?: string;
  dateHeader?: string;
  /** What the envelope says: all the portal learns of a letter whose body is not downloaded. */
  subject?: string;
  fromAddress?: string;
  /** The whole letter; absent exactly with `skipReason`. */
  rawBase64?: string;
  skipReason?: 'too_large';
}

export interface ReplyMailAccepted {
  outcome: 'created' | 'existed';
  status: string;
  reason: string;
  lastUid: number;
}

/**
 * «The portal does not take letters now» (a 503, or the pause code in the body): the storage is
 * down, a release is running. A stop at the batch's border and not a verdict on the letter — the
 * letter stays in the mailbox and the cursor does not move; going on past it would carry the cursor
 * beyond a letter that was never taken.
 */
export class ReplyMailPausedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplyMailPausedError';
  }
}

/**
 * The API refused the BODY of the request as too large (413) — its cap is lower than the worker's.
 * The two read the same variable, and a disagreement is a mistake in the environment; but the
 * letter must not be lost to it. The poller answers this refusal by handing the letter over again
 * as an envelope alone, which the API takes as «over the cap» and writes to the list with the
 * reason, instead of repeating a refused body forever.
 */
export class ReplyMailTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplyMailTooLargeError';
  }
}

export interface ReplyMailApi {
  /**
   * The mailbox's cursor. `mailboxError` is the reason the PREVIOUS visit could not read the
   * mailbox: the API writes it to the mailbox's row, the one door through which that news reaches
   * the portal.
   */
  cursor(account: string, mailboxError?: string): Promise<ReplyMailCursor>;
  submit(message: ReplyMailSubmission): Promise<ReplyMailAccepted>;
}

/** The numbers of a cursor come from `bigint` columns and may arrive as numbers or as strings. */
function toNumber(v: unknown, fallback: number): number {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

function toNullableNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

export function createReplyMailApi(apiBaseUrl: string, internalToken: string): ReplyMailApi {
  return {
    async cursor(account, mailboxError) {
      const query = new URLSearchParams({ account });
      if (mailboxError) query.set('mailboxError', mailboxError.slice(0, 500));
      const res = await fetch(`${apiBaseUrl}/internal/service-reply-mail/cursor?${query}`, {
        method: 'GET',
        headers: { 'x-internal-token': internalToken },
      });
      // The cursor is the entry to a visit: with no answer there is nothing to read the mailbox
      // from, and the visit simply did not happen. The next one repeats it.
      if (!res.ok) throw new Error(`API ответил ${res.status} на запрос курсора ящика ответов`);
      const raw = (await res.json()) as Record<string, unknown>;
      return {
        uidValidity: toNumber(raw.uidValidity, 0),
        lastUid: toNumber(raw.lastUid, 0),
        stuckUidValidity: toNullableNumber(raw.stuckUidValidity),
        stuckUid: toNullableNumber(raw.stuckUid),
        stuckAttempts: toNumber(raw.stuckAttempts, 0),
      };
    },
    async submit(message) {
      const res = await fetch(`${apiBaseUrl}/internal/service-reply-mail/messages`, {
        method: 'POST',
        headers: { 'x-internal-token': internalToken, 'content-type': 'application/json' },
        body: JSON.stringify(message),
      });
      if (!res.ok) {
        // The body is read once and before parsing: the pause code lives in it, and `json()` on an
        // empty body throws, which would turn the refusal into another error and lose its number.
        const body = await res.text().catch(() => '');
        let code = '';
        try {
          code = String((JSON.parse(body) as { code?: unknown }).code ?? '');
        } catch {
          // Not JSON: it was not our handler that answered (a gateway, a proxy). The status remains.
        }
        // Both marks, because each survives what the other does not: the code outlives a gateway
        // that rewrote the status, the status outlives a refusal that never reached the body.
        if (res.status === 413) {
          throw new ReplyMailTooLargeError(`API ответил 413 на письмо UID ${message.uid}`);
        }
        if (res.status === 503 || code === SERVICE_REPLY_MAIL_PAUSE_CODE) {
          throw new ReplyMailPausedError(`Приём ответов приостановлен: API ответил ${res.status}`);
        }
        // Any other refusal stops the batch as well, deliberately: the letter was not taken, and
        // going on would move the cursor past it. A terminal outcome of a letter is not a refusal —
        // the API closes it itself and answers with success.
        throw new Error(`API ответил ${res.status} на сдачу письма UID ${message.uid}`);
      }
      const raw = (await res.json()) as Record<string, unknown>;
      return {
        outcome: raw.outcome === 'existed' ? 'existed' : 'created',
        status: typeof raw.status === 'string' ? raw.status : '',
        reason: typeof raw.reason === 'string' ? raw.reason : '',
        lastUid: toNumber(raw.lastUid, message.uid),
      };
    },
  };
}

import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { config } from '../../config';
import type { db } from '../../db/client';
import { JOB_DELETE_S3_OBJECT, enqueueJob } from '../../lib/jobs';
import { deleteObject, getObjectBytes, putObject } from '../../lib/s3';

/**
 * The object storage side of the reply intake (ADR 0258): the raw letter and the files that came
 * with it.
 *
 * KEYS OF THEIR OWN, under `service-reply-mail/`. The files of a reply do land in the common
 * `files` table (they are files of a discussion message, read through the portal's file door), but
 * their objects do not share the upload prefix of the portal's forms: a person cleaning the storage
 * or tracing a stray object must be able to tell where it came from by the key alone.
 *
 * THE RAW LETTER IS NOT A FILE. It is not in `files` (no quarantine, no rights, no links): nobody
 * uploaded it, nobody is shown it, and it disappears after the retention period by a delayed
 * `delete_s3_object` job queued by the same transaction that records its key. One mechanism for
 * every object the portal deletes later, so two sweepers cannot disagree.
 */

/** Type of the raw letter: the one IMAP serves it as. */
export const REPLY_MAIL_RAW_CONTENT_TYPE = 'message/rfc822';

const DAY_MS = 24 * 60 * 60 * 1000;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function monthPath(now: Date): string {
  return `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function buildReplyMailRawKey(now: Date = new Date()): string {
  return `service-reply-mail/raw/${monthPath(now)}/${randomUUID()}.eml`;
}

/**
 * The key of an attachment. The extension is the sender's, reduced to what is safe in a key (a
 * name is never a path); the object itself is addressed by a fresh UUID, so two letters carrying
 * `schet.pdf` never meet in the storage.
 */
export function buildReplyMailFileKey(filename: string, now: Date = new Date()): string {
  const ext = extname(filename)
    .toLowerCase()
    .slice(0, 12)
    .replace(/[^.a-z0-9]/gu, '');
  return `service-reply-mail/files/${monthPath(now)}/${randomUUID()}${ext}`;
}

/**
 * The storage is unreachable or refused a write. A class of its own, and not a plain error: the
 * route answers it with the PAUSE code, the worker leaves the letter in the mailbox without moving
 * the cursor, and the stuck counter does NOT count it — an hour of an unavailable storage must not
 * be enough to give up on a perfectly good letter.
 */
export class ReplyMailStorageError extends Error {
  constructor(
    message: string,
    readonly objectKey: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = 'ReplyMailStorageError';
    if (cause !== undefined) this.cause = cause;
  }
}

export async function putReplyMailObject(
  objectKey: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  try {
    await putObject(objectKey, body, contentType);
  } catch (e) {
    throw new ReplyMailStorageError('Хранилище не приняло объект письма', objectKey, e);
  }
}

/**
 * Read the raw letter back (a person attaches an unmatched letter). `null` — the object is gone,
 * which is an answer: the retention job deleted it, or it was never stored. A refusal of the storage
 * is the thrown `ReplyMailStorageError`, and the two must not be told as one: «this letter can only
 * be discarded» is true of the first and a lie about the second.
 */
export async function getReplyMailRaw(objectKey: string): Promise<Buffer | null> {
  try {
    return await getObjectBytes(objectKey);
  } catch (e) {
    throw new ReplyMailStorageError('Хранилище не отдало письмо', objectKey, e);
  }
}

/**
 * Take back objects written for a letter whose transaction did not commit. Best effort and silent:
 * a failure here leaves an object nobody refers to, which is exactly what the key prefix is for,
 * and must not replace the error that made us clean up.
 */
export async function discardReplyMailObjects(objectKeys: readonly string[]): Promise<void> {
  await Promise.all(objectKeys.map((key) => deleteObject(key).catch(() => undefined)));
}

/**
 * Delete the raw letter after the retention period (`SERVICE_REPLY_MAIL_RAW_TTL_DAYS`). The date
 * counts from the moment the portal took the letter and is never in the past; it is returned so
 * that the same value is written on the letter's row.
 *
 * Queued by the transaction that writes the key to the log: a key with no job is an object nobody
 * ever deletes, since the sweeper walks jobs, not rows.
 */
export async function scheduleReplyMailRawCleanup(
  tx: Tx,
  objectKey: string,
  receivedAt: Date,
): Promise<Date> {
  const due = new Date(receivedAt.getTime() + config.serviceReplyMail.rawTtlDays * DAY_MS);
  const runAt = due.getTime() > Date.now() ? due : new Date();
  await enqueueJob(JOB_DELETE_S3_OBJECT, { objectKey }, { runAt, tx });
  return runAt;
}

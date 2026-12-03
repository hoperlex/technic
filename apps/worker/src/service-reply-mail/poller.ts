import {
  createDirMailbox,
  createImapMailbox,
  type DeviceMailEnvelope,
  type DeviceMailbox,
} from '../device-mail';
import {
  ReplyMailPausedError,
  ReplyMailTooLargeError,
  createReplyMailApi,
  type ReplyMailApi,
  type ReplyMailSubmission,
} from './api-client';
import type { ServiceReplyMailConfig } from './config';

/**
 * The poller of the reply mailbox (ADR 0258): ask for the cursor, take the letters above it, hand
 * each to the API whole, and mark it processed only after the API answered.
 *
 * Three actions and no parsing — the same split as the device mailbox's poller
 * (`device-mail/poller.ts`), whose protocol this follows step by step and whose mailbox factories
 * (`createImapMailbox`, `createDirMailbox`, with the IMAP fixes of 27.10.2026: an `error` listener
 * before `connect()`, a socket timeout, a rethrown `NoConnection`) it reuses as they are. WHAT IT
 * DOES NOT SHARE is the poller itself: that one is built around the reset barrier of a recreated
 * device mailbox and a cursor with six fields, and bending it to this one would put a reply
 * mailbox's rules into a telemetry intake. A copy of fifty lines of protocol is the lesser evil;
 * the order of the steps below is the part that took five review rounds there and is kept.
 *
 * NOTHING HERE DECIDES WHAT A LETTER IS. The API answers `created` or `existed` for every letter it
 * took, whatever it made of it (a message, a row on the administrator's list, a log line) — so a
 * letter that is not a reply is not a failure of the poller, and the cursor moves past it.
 */

export interface ServiceReplyMailPollerDeps {
  config: ServiceReplyMailConfig;
  apiBaseUrl: string;
  internalToken: string;
  log: (meta: Record<string, unknown>, msg: string) => void;
  warn: (meta: Record<string, unknown>, msg: string) => void;
  /** Substitutes for the mailbox and the API: the only way to test a mailbox that is not there. */
  mailbox?: DeviceMailbox;
  api?: ReplyMailApi;
}

export interface ServiceReplyMailTickResult {
  /** Envelopes taken from the mailbox in this visit. */
  taken: number;
  /** Letters the API took, repeats included (a repeat is a normal success). */
  accepted: number;
  /** Of those, how many were new to the API. */
  created: number;
  /** Letters over the size cap, handed over as an envelope without a body. */
  skipped: number;
  /** Letters that left the mailbox between the listing and the download. */
  vanished: number;
  /** The batch stopped at a letter the API did not take; it stays in the mailbox. */
  paused: boolean;
  /** The cursor after the visit, as the API last answered. */
  lastUid: number;
  /** The visit failed because of the MAILBOX (not open, dropped); named to the API next time. */
  mailboxError?: string;
}

export interface ServiceReplyMailPoller {
  /** One visit. Does not throw on a refusal of the API: a refusal is an outcome of the visit. */
  tick(): Promise<ServiceReplyMailTickResult>;
  /** How often to visit. The time itself is kept by the worker's one loop, not by a timer here. */
  readonly intervalMs: number;
  stop(): Promise<void>;
}

function createMailbox(deps: ServiceReplyMailPollerDeps): DeviceMailbox {
  if (deps.mailbox) return deps.mailbox;
  return deps.config.transport === 'dir'
    ? createDirMailbox(deps.config)
    : createImapMailbox(deps.config, deps.warn);
}

/** The API's limits on the envelope's text fields; a longer value would be refused as a whole. */
const SUBJECT_LIMIT = 998;
const ADDRESS_LIMIT = 320;

function envelopeFields(envelope: DeviceMailEnvelope): Partial<ReplyMailSubmission> {
  return {
    ...(envelope.messageIdHeader
      ? { messageIdHeader: envelope.messageIdHeader.slice(0, 998) }
      : {}),
    ...(envelope.dateHeader ? { dateHeader: envelope.dateHeader.slice(0, 200) } : {}),
    ...(envelope.subject ? { subject: envelope.subject.slice(0, SUBJECT_LIMIT) } : {}),
    ...(envelope.fromAddress ? { fromAddress: envelope.fromAddress.slice(0, ADDRESS_LIMIT) } : {}),
  };
}

/**
 * Build the poller. It has no timer of its own on purpose: the worker keeps one loop, and a second
 * source of ticks would wake up during a shutdown and in the middle of a long batch of jobs. The
 * shape «the tick goes outside» is the mailings clock's (`mail-scheduler.ts`).
 */
export function startServiceReplyMailPoller(
  deps: ServiceReplyMailPollerDeps,
): ServiceReplyMailPoller {
  const { config } = deps;
  const api = deps.api ?? createReplyMailApi(deps.apiBaseUrl, deps.internalToken);
  const mailbox = createMailbox(deps);
  /**
   * Why the previous visit failed, kept until the next cursor request carries it to the API and
   * then forgotten: a mailbox that cannot be read at all (a wrong password, a missing folder)
   * leaves no letter and so no row, and this is the one door through which it reaches the portal.
   */
  let pendingMailboxError = '';

  async function tick(): Promise<ServiceReplyMailTickResult> {
    // Step 1. The cursor is asked BEFORE the mailbox: without it there is no telling where to read
    // from, and no reason to enter the mailbox.
    const cursor = await api.cursor(config.account, pendingMailboxError || undefined);
    pendingMailboxError = '';
    const result: ServiceReplyMailTickResult = {
      taken: 0,
      accepted: 0,
      created: 0,
      skipped: 0,
      vanished: 0,
      paused: false,
      lastUid: cursor.lastUid,
    };

    try {
      // The mailbox is opened INSIDE this attempt: its refusal is a branch of the outcome, not a
      // failure of the tick.
      const { uidValidity } = await mailbox.open();
      // A different epoch is a recreated mailbox: the old numbers mean nothing, and reading starts
      // from the first. The letters read again come back as `existed`, and nothing is doubled.
      const freshEpoch = cursor.uidValidity !== uidValidity;
      if (freshEpoch && cursor.uidValidity > 0) {
        deps.warn(
          { account: config.account, was: cursor.uidValidity, now: uidValidity },
          'Ящик ответов пересоздан: читаем сначала',
        );
      }
      const fromUid = freshEpoch ? 1 : cursor.lastUid + 1;

      if (cursor.stuckAttempts > 0 && cursor.stuckUidValidity === uidValidity) {
        // The API closes the stuck letter on its own next visit; the worker only says aloud that
        // the cursor stands, or a dead intake would be seen nowhere.
        deps.warn(
          { account: config.account, uid: cursor.stuckUid, attempts: cursor.stuckAttempts },
          'Курсор ящика ответов стоит на письме',
        );
      }

      // Step 2. Envelopes without bodies, from the cursor up, a batch at a time.
      const envelopes = await mailbox.listEnvelopes(fromUid, config.batch);
      result.taken = envelopes.length;

      for (const envelope of envelopes) {
        // Step 3. A letter over the cap is NOT downloaded: its size is in the envelope. The API
        // writes it as a row of the list with the reason, and the cursor goes on. Downloading it
        // would bring the same heavy letter up in every batch and push the fresh ones out.
        const tooLarge = envelope.size > config.maxSizeBytes;
        let rawBase64: string | undefined;
        if (!tooLarge) {
          // Step 4. Otherwise the whole letter, downloaded and handed over in one call.
          const raw = await mailbox.fetchRaw(envelope.uid);
          if (!raw) {
            // Taken out of the mailbox by hand between the listing and the download. Nothing to
            // hand over, and no reason to stop the batch: the cursor passes it with the next letter.
            result.vanished += 1;
            deps.warn(
              { account: config.account, uid: envelope.uid },
              'Письмо ящика ответов исчезло до скачивания',
            );
            continue;
          }
          rawBase64 = raw.toString('base64');
        }

        const submission: ReplyMailSubmission = {
          account: config.account,
          uidValidity,
          uid: envelope.uid,
          size: envelope.size,
          ...envelopeFields(envelope),
        };
        try {
          let accepted;
          let asEnvelope = tooLarge;
          try {
            accepted = await api.submit(
              rawBase64 === undefined
                ? { ...submission, skipReason: 'too_large' }
                : { ...submission, rawBase64 },
            );
          } catch (e) {
            // The API's cap is lower than ours: say so once and hand over the envelope, which is
            // taken as «over the cap». Any other refusal goes to the border of the batch below.
            if (!(e instanceof ReplyMailTooLargeError) || rawBase64 === undefined) throw e;
            deps.warn(
              { account: config.account, uid: envelope.uid, size: envelope.size },
              'API отверг тело письма как слишком большое: сдаём конверт',
            );
            asEnvelope = true;
            accepted = await api.submit({ ...submission, skipReason: 'too_large' });
          }
          result.accepted += 1;
          if (accepted.outcome === 'created') result.created += 1;
          if (asEnvelope) result.skipped += 1;
          result.lastUid = accepted.lastUid;
        } catch (e) {
          // Step 6. The border of the batch. A letter the API did not take stays in the mailbox
          // and the cursor stands; going on past it would carry the cursor beyond a letter that
          // was never taken, and lose it for good.
          result.paused = true;
          const message = e instanceof Error ? e.message : String(e);
          if (e instanceof ReplyMailPausedError) {
            deps.warn({ account: config.account, uid: envelope.uid }, message);
          } else {
            deps.warn(
              { account: config.account, uid: envelope.uid, err: message },
              'Письмо ящика ответов не сдано',
            );
          }
          break;
        }

        // Step 5. Marked AFTER the answer, never before: the other order loses a letter at every
        // lost answer — downloaded and marked, and nobody to take it.
        try {
          await mailbox.markProcessed(envelope.uid);
        } catch (e) {
          // The letter is taken and the cursor is past it; the mark decides nothing now. Said aloud
          // all the same: an unmarked letter piles up in the mailbox and meets the quota some day.
          deps.warn(
            {
              account: config.account,
              uid: envelope.uid,
              err: e instanceof Error ? e.message : String(e),
            },
            'Письмо ящика ответов принято, но не помечено обработанным',
          );
        }
      }
    } catch (e) {
      // Only refusals of the MAILBOX arrive here: the submit and the mark are handled in the loop.
      // The text must differ from «the API did not answer»: a typo in the mailbox's password reads
      // as the portal's trouble otherwise, and is looked for in the wrong place.
      result.mailboxError = e instanceof Error ? e.message : String(e);
      pendingMailboxError = result.mailboxError;
      deps.warn(
        { account: config.account, transport: mailbox.name, err: result.mailboxError },
        'Ящик ответов не читается',
      );
    } finally {
      await mailbox.close();
    }

    return result;
  }

  return {
    tick,
    intervalMs: config.pollIntervalMs,
    async stop() {
      await mailbox.close();
    },
  };
}

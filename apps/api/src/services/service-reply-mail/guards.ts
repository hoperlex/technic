import { normalizeMailAddress, type ServiceReplyMailReason } from '@technic/contracts';
import type { LetterHeaders } from './parse';

/**
 * Letters the intake must not treat as a person's reply: automatic answers, delivery reports and
 * the portal's own letters.
 *
 * WHY THIS IS NOT OPTIONAL. Every letter the portal sends about a request lands in people's boxes
 * and many of those boxes answer by themselves (an out-of-office, a full mailbox, a ticket system).
 * Without this guard each such answer would become a message of the discussion, and — worse — the
 * discussion's own letter about it would be answered by the same robot again. The sending side
 * marks its letters `Auto-Submitted: auto-generated` and `X-Auto-Response-Suppress` so that well-
 * behaved robots stay quiet; this is the receiving half for the ones that do not.
 */

/** `Extract` so that a reason renamed in the vocabulary fails here, not at the first such letter. */
export type MachineLetterReason = Extract<
  ServiceReplyMailReason,
  'auto_reply' | 'bounce' | 'own_channel'
>;

/** Subjects that automatic systems prefix, in Russian and English. A secondary signal only. */
const AUTO_REPLY_SUBJECT =
  /^\s*(?:(?:re|fw|fwd)\s*:\s*)*(?:автоответ|автоматический ответ|auto(?:matic)?[ -]?reply|automatic reply|out of office|вне офиса|я в отпуске)(?![\p{L}\p{N}_])/iu;
const BOUNCE_SUBJECT =
  /^\s*(?:(?:re|fw|fwd)\s*:\s*)*(?:undeliverable|undelivered mail|недоставлено|не доставлено|delivery status notification|mail delivery (?:failed|system|subsystem)|returned mail|failure notice|delivery has failed)(?![\p{L}\p{N}_])/iu;

/** Senders that exist only to report failures. */
const BOUNCE_SENDER_LOCAL = /^(?:mailer-daemon|postmaster|mail-daemon)$/iu;

function localPart(address: string): string {
  const at = address.lastIndexOf('@');
  return at < 0 ? address : address.slice(0, at);
}

export interface MachineLetterFacts {
  headers: LetterHeaders;
  subject: string;
  fromAddress: string;
  /** Every address the portal itself sends from, normalized (`ownMailAddresses`). */
  ownAddresses: readonly string[];
}

/**
 * Whether the letter is machine-made, and in what way; `null` is a letter for a person to read.
 * The order is the order of certainty: the headers that are defined for exactly this purpose
 * (RFC 3834, RFC 3464) first, then the sender's address, then the wording of the subject.
 *
 * `Auto-Submitted: no` is a person; ANY other value (`auto-replied`, `auto-generated`,
 * `auto-notified`) is a machine. `Precedence` only counts for the values that mean «not a person»;
 * `list` is a mailing list, which nobody answers the portal through.
 */
export function detectMachineLetter(facts: MachineLetterFacts): MachineLetterReason | null {
  const { headers } = facts;
  const from = normalizeMailAddress(facts.fromAddress);

  if (headers.contentType === 'multipart/report') {
    // A delivery report and a read receipt both come as `multipart/report`; neither is a reply.
    return 'bounce';
  }
  if (from !== '' && BOUNCE_SENDER_LOCAL.test(localPart(from))) return 'bounce';
  if (headers.nullReturnPath) return 'bounce';

  if (headers.autoSubmitted !== '' && headers.autoSubmitted !== 'no') return 'auto_reply';
  if (headers.hasAutoreplyHeader) return 'auto_reply';
  if (['bulk', 'junk', 'auto_reply', 'auto-reply'].includes(headers.precedence)) {
    return 'auto_reply';
  }

  // The portal's own address as the sender. Staff who answer from the shared mailbox itself write
  // with exactly this `From`, and so would anyone who forged it: the address says nothing about WHO
  // wrote, so the letter is not taken (ADR 0258). The check follows the machine headers because a
  // robot's answer FROM our address (a loop through a forwarding rule) is better named a robot's.
  if (from !== '' && facts.ownAddresses.includes(from)) return 'own_channel';

  if (BOUNCE_SUBJECT.test(facts.subject)) return 'bounce';
  if (AUTO_REPLY_SUBJECT.test(facts.subject)) return 'auto_reply';
  return null;
}

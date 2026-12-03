import { createHash } from 'node:crypto';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import { normalizeMailAddress } from '@technic/contracts';

/**
 * A reply letter as the intake needs it: who, what subject, the text, the files and the few headers
 * the guards read. `mailparser` does the MIME (charsets, HTML-only letters, nested multiparts);
 * what this file adds is the shape — everything the rest of the intake touches is a plain field
 * here, so no other file sees a `ParsedMail` or a `Buffer` of MIME.
 */

/** The headers the guards of `guards.ts` read, in the one form they compare. */
export interface LetterHeaders {
  /** `Auto-Submitted`, lowercased; empty when absent. */
  autoSubmitted: string;
  /** Whether `X-Autoreply`, `X-Autorespond` or `X-Auto-Reply` is present at all (any value). */
  hasAutoreplyHeader: boolean;
  /** `Precedence`, lowercased; empty when absent. */
  precedence: string;
  /** The top-level media type, lowercased: `multipart/report` marks a delivery report. */
  contentType: string;
  /** The `report-type` parameter of a `multipart/report`, lowercased. */
  reportType: string;
  /** `Return-Path` is the null path `<>` — the mark of a bounce or an automatic answer. */
  nullReturnPath: boolean;
}

export interface LetterAttachment {
  filename: string;
  contentType: string;
  size: number;
  content: Buffer;
  /** Why the intake will not keep it, decided here because only the parser sees the MIME shape. */
  skip: 'inline' | 'winmail' | null;
}

export interface ParsedLetter {
  /** The Message-ID without angle brackets, lowercased; empty when the letter has none. */
  messageId: string;
  /** Message-IDs this letter answers (`In-Reply-To` and `References`), the same normal form. */
  threadIds: string[];
  fromAddress: string;
  fromName: string;
  subject: string;
  sentAt: Date | null;
  /** The plain text: the `text/plain` part, or the text of the HTML when there is only HTML. */
  text: string;
  attachments: LetterAttachment[];
  headers: LetterHeaders;
}

/** `<A.B@Host>` → `a.b@host`: the form the log's unique key and the thread lookup compare. */
export function normalizeMessageId(raw: string | undefined | null): string {
  return (raw ?? '').trim().replace(/^<|>$/gu, '').trim().toLowerCase();
}

function headerString(mail: ParsedMail, name: string): string {
  const value = mail.headers.get(name);
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(String).join(' ');
  if (typeof value === 'object' && 'text' in value && typeof value.text === 'string') {
    return value.text;
  }
  if (typeof value === 'object' && 'value' in value && typeof value.value === 'string') {
    return value.value;
  }
  return String(value);
}

/** The first address of an address header, in the form the portal compares. */
function firstAddress(header: AddressObject | AddressObject[] | undefined): {
  address: string;
  name: string;
} {
  const object = Array.isArray(header) ? header[0] : header;
  const first = object?.value?.[0];
  return { address: normalizeMailAddress(first?.address ?? ''), name: (first?.name ?? '').trim() };
}

function contentTypeOf(mail: ParsedMail): { type: string; reportType: string } {
  const raw = mail.headers.get('content-type');
  if (raw && typeof raw === 'object' && 'value' in raw && typeof raw.value === 'string') {
    const params =
      'params' in raw && raw.params && typeof raw.params === 'object' ? raw.params : {};
    const report = (params as Record<string, unknown>)['report-type'];
    return {
      type: raw.value.toLowerCase(),
      reportType: typeof report === 'string' ? report.toLowerCase() : '',
    };
  }
  return { type: typeof raw === 'string' ? raw.toLowerCase() : '', reportType: '' };
}

/**
 * A file name that is safe to store and to show: no path, no control characters, bounded. A letter
 * may carry any bytes in a name (`../../x`, a name of 400 characters, none at all), and the name
 * ends up in a link header and on a screen.
 */
export function safeAttachmentName(raw: string | undefined | null, index: number): string {
  const base = (raw ?? '')
    .replace(/[\\/]+/gu, '_')
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .trim();
  const name = base === '' || base === '.' || base === '..' ? `вложение-${index + 1}` : base;
  if (name.length <= 200) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
  return `${name.slice(0, 200 - ext.length)}${ext}`;
}

/**
 * Parse a raw letter. Throws only when the MIME structure is unreadable (the caller turns that into
 * `parse_failed`); a letter with missing or odd headers parses, with empty fields.
 */
export async function parseReplyLetter(raw: Buffer): Promise<ParsedLetter> {
  const mail = await simpleParser(raw);

  const from = firstAddress(mail.from);
  const html = typeof mail.html === 'string' ? mail.html : '';
  const { type, reportType } = contentTypeOf(mail);
  // mailparser reads `Return-Path: <>` as one address entry with an empty address, and an absent or
  // empty header as no entry at all — only the first is the null reverse path of a bounce.
  const returnPath = mail.headers.get('return-path');
  const returnPathEntries =
    returnPath &&
    typeof returnPath === 'object' &&
    'value' in returnPath &&
    Array.isArray(returnPath.value)
      ? returnPath.value
      : [];
  const nullReturnPath =
    returnPathEntries.length === 1 && (returnPathEntries[0]?.address ?? '') === '';

  const attachments: LetterAttachment[] = mail.attachments.map((a, index) => {
    const contentType = (a.contentType || 'application/octet-stream').toLowerCase();
    const filename = safeAttachmentName(a.filename, index);
    const isImage = contentType.startsWith('image/');
    // An image the HTML body embeds (a logo in the signature, a picture inside the text) is part of
    // the letter's looks, not a file somebody sent. It is told by the MIME shape — inside a
    // `multipart/related` — or by a `cid:` the HTML really uses; an image attached next to the text,
    // even with a Content-ID (Apple Mail), is a photo the sender meant to send.
    const embedded = isImage && (a.related === true || (!!a.cid && html.includes(`cid:${a.cid}`)));
    const winmail =
      filename.toLowerCase() === 'winmail.dat' || contentType === 'application/ms-tnef';
    return {
      filename,
      contentType,
      size: a.size ?? a.content.length,
      content: a.content,
      skip: winmail ? 'winmail' : embedded ? 'inline' : null,
    };
  });

  const references = Array.isArray(mail.references)
    ? mail.references
    : typeof mail.references === 'string'
      ? mail.references.split(/\s+/u)
      : [];
  const threadIds = [mail.inReplyTo, ...references]
    .map((id) => normalizeMessageId(id))
    .filter((id, index, all) => id !== '' && all.indexOf(id) === index);

  return {
    messageId: normalizeMessageId(mail.messageId),
    threadIds,
    fromAddress: from.address,
    fromName: from.name,
    subject: (mail.subject ?? '').trim(),
    sentAt: mail.date instanceof Date && !Number.isNaN(mail.date.getTime()) ? mail.date : null,
    text: typeof mail.text === 'string' ? mail.text : '',
    attachments,
    headers: {
      autoSubmitted: headerString(mail, 'auto-submitted').trim().toLowerCase(),
      hasAutoreplyHeader:
        mail.headers.has('x-autoreply') ||
        mail.headers.has('x-autorespond') ||
        mail.headers.has('x-auto-reply'),
      precedence: headerString(mail, 'precedence').trim().toLowerCase(),
      contentType: type,
      reportType,
      nullReturnPath,
    },
  };
}

/**
 * The key a letter is unique by: its Message-ID, and for a letter that has none a hash of the whole
 * letter — the same bytes arriving twice are the same letter, and two different letters never
 * collide on «no id». A letter whose body was never downloaded has no bytes to hash and takes its
 * position in the mailbox instead.
 */
export function letterKey(
  messageId: string,
  raw: Buffer | null,
  position: { account: string; uidValidity: bigint; uid: bigint },
): string {
  if (messageId !== '') return messageId;
  if (raw) return `no-id:sha256:${createHash('sha256').update(raw).digest('hex')}`;
  return `no-id:pos:${position.account}:${position.uidValidity}:${position.uid}`;
}

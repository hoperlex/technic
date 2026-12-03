import { describe, expect, it } from 'vitest';
import {
  normalizeMessageId,
  letterKey,
  parseReplyLetter,
  safeAttachmentName,
} from '../src/services/service-reply-mail/parse';
import { detectMachineLetter } from '../src/services/service-reply-mail/guards';

/**
 * The parser and the guards of the reply intake (ADR 0258) on real MIME: charsets, HTML-only
 * letters, the files that are and are not files, and the headers that mark a robot. Letters are
 * written out as text here — a fixture someone can read beats a binary one nobody can.
 */

const CRLF = '\r\n';

function eml(headers: string[], body: string): Buffer {
  return Buffer.from(`${headers.join(CRLF)}${CRLF}${CRLF}${body}`, 'utf8');
}

const BASE_HEADERS = [
  'From: =?UTF-8?B?0JjQstCw0L0g0JjQstCw0L3QvtCy?= <Ivan.Ivanov@Example.RU>',
  'To: repair@example.ru',
  'Subject: =?UTF-8?B?UmU6INCh0J4tMTIgwrcg0JfQsNGP0LLQutCwINC/0YDQuNC90Y/RgtCw?=',
  'Message-ID: <ABC.123@Mail.Example.RU>',
  'Date: Mon, 02 Dec 2026 10:00:00 +0300',
  'MIME-Version: 1.0',
];

/** Cyrillic to windows-1251, the one charset the customer's older clients still send. */
function cp1251(text: string): Buffer {
  const bytes = [...text].map((ch) => {
    const code = ch.codePointAt(0)!;
    if (code < 0x80) return code;
    if (code >= 0x410 && code <= 0x44f) return code - 0x410 + 0xc0;
    if (code === 0x401) return 0xa8;
    if (code === 0x451) return 0xb8;
    return 0x3f;
  });
  return Buffer.from(bytes);
}

describe('parseReplyLetter — identity and text', () => {
  it('reads the sender, the decoded subject, the id, the date and the thread', async () => {
    const parsed = await parseReplyLetter(
      eml(
        [
          ...BASE_HEADERS,
          'In-Reply-To: <orig-1@portal.example>',
          'References: <orig-0@portal.example> <ORIG-1@portal.example>',
          'Content-Type: text/plain; charset=utf-8',
        ],
        'Принято.',
      ),
    );
    expect(parsed.fromAddress).toBe('ivan.ivanov@example.ru');
    expect(parsed.fromName).toBe('Иван Иванов');
    expect(parsed.subject).toBe('Re: СО-12 · Заявка принята');
    expect(parsed.messageId).toBe('abc.123@mail.example.ru');
    expect(parsed.sentAt?.toISOString()).toBe('2026-12-02T07:00:00.000Z');
    expect(parsed.threadIds).toEqual(['orig-1@portal.example', 'orig-0@portal.example']);
    expect(parsed.text.trim()).toBe('Принято.');
    expect(parsed.attachments).toEqual([]);
  });

  it('reads an HTML-only letter in windows-1251 as text', async () => {
    const head = Buffer.from(
      [
        ...BASE_HEADERS,
        'Content-Type: text/html; charset=windows-1251',
        'Content-Transfer-Encoding: 8bit',
      ].join(CRLF) +
        CRLF +
        CRLF,
      'utf8',
    );
    const body = cp1251('<html><body><p>Картридж привезли</p><p>Спасибо</p></body></html>');
    const parsed = await parseReplyLetter(Buffer.concat([head, body]));
    expect(parsed.text).toContain('Картридж привезли');
    expect(parsed.text).toContain('Спасибо');
    expect(parsed.text).not.toContain('<p>');
  });

  it('prefers the plain part of a multipart/alternative', async () => {
    const body = [
      '--b1',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Простой текст',
      '--b1',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Другой <b>текст</b></p>',
      '--b1--',
    ].join(CRLF);
    const parsed = await parseReplyLetter(
      eml([...BASE_HEADERS, 'Content-Type: multipart/alternative; boundary="b1"'], body),
    );
    expect(parsed.text.trim()).toBe('Простой текст');
  });

  it('survives a letter with no headers worth the name', async () => {
    const parsed = await parseReplyLetter(Buffer.from('Subject: x\r\n\r\ntext', 'utf8'));
    expect(parsed.fromAddress).toBe('');
    expect(parsed.messageId).toBe('');
    expect(parsed.sentAt).toBeNull();
    expect(parsed.threadIds).toEqual([]);
  });
});

describe('parseReplyLetter — attachments', () => {
  const multipart = (parts: string[]): Buffer =>
    eml(
      [...BASE_HEADERS, 'Content-Type: multipart/mixed; boundary="m1"'],
      [...parts, '--m1--'].join(CRLF),
    );
  const textPart = [
    '--m1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Счёт во вложении',
    '',
  ].join(CRLF);
  const file = (type: string, name: string, extra: string[] = []): string =>
    [
      '--m1',
      `Content-Type: ${type}; name="${name}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${name}"`,
      ...extra,
      '',
      Buffer.from(`содержимое ${name}`).toString('base64'),
      '',
    ].join(CRLF);

  it('keeps a document and reports its type, size and bytes', async () => {
    const parsed = await parseReplyLetter(
      multipart([textPart, file('application/pdf', 'schet-0107.pdf')]),
    );
    expect(parsed.attachments).toHaveLength(1);
    const [pdf] = parsed.attachments;
    expect(pdf!.filename).toBe('schet-0107.pdf');
    expect(pdf!.contentType).toBe('application/pdf');
    expect(pdf!.skip).toBeNull();
    expect(pdf!.content.toString('utf8')).toBe('содержимое schet-0107.pdf');
    expect(pdf!.size).toBe(pdf!.content.length);
  });

  it('skips winmail.dat, which nobody can open', async () => {
    const parsed = await parseReplyLetter(
      multipart([
        textPart,
        file('application/ms-tnef', 'winmail.dat'),
        file('application/pdf', 'akt.pdf'),
      ]),
    );
    expect(parsed.attachments.map((a) => [a.filename, a.skip])).toEqual([
      ['winmail.dat', 'winmail'],
      ['akt.pdf', null],
    ]);
  });

  it('skips an image the HTML embeds and keeps a photo attached next to the text', async () => {
    const related = [
      '--m1',
      'Content-Type: multipart/related; boundary="r1"',
      '',
      '--r1',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Привет</p><img src="cid:logo@sig">',
      '--r1',
      'Content-Type: image/png; name="logo.png"',
      'Content-Transfer-Encoding: base64',
      'Content-ID: <logo@sig>',
      'Content-Disposition: inline; filename="logo.png"',
      '',
      Buffer.from('png-bytes').toString('base64'),
      '--r1--',
      '',
    ].join(CRLF);
    // Apple Mail puts a Content-ID on a photo that sits beside the text: a photo, not a logo.
    const photo = file('image/jpeg', 'defekt.jpg', ['Content-ID: <photo-1@apple>']);
    const parsed = await parseReplyLetter(multipart([related, photo]));
    const byName = Object.fromEntries(parsed.attachments.map((a) => [a.filename, a.skip]));
    expect(byName['logo.png']).toBe('inline');
    expect(byName['defekt.jpg']).toBeNull();
  });

  it('makes a safe name out of a hostile or missing one', () => {
    expect(safeAttachmentName('../../etc/passwd', 0)).toBe('.._.._etc_passwd');
    expect(safeAttachmentName('a\\b\u0001c.pdf', 0)).toBe('a_bc.pdf');
    expect(safeAttachmentName('', 2)).toBe('вложение-3');
    expect(safeAttachmentName('..', 0)).toBe('вложение-1');
    const long = `${'д'.repeat(400)}.pdf`;
    const name = safeAttachmentName(long, 0);
    expect(name.length).toBeLessThanOrEqual(200);
    expect(name.endsWith('.pdf')).toBe(true);
  });
});

describe('parseReplyLetter — machine headers', () => {
  const headersOf = async (extra: string[], contentType = 'text/plain; charset=utf-8') =>
    (await parseReplyLetter(eml([...BASE_HEADERS, ...extra, `Content-Type: ${contentType}`], 'x')))
      .headers;

  it('reads Auto-Submitted, X-Autoreply, Precedence and the null return path', async () => {
    expect((await headersOf(['Auto-Submitted: auto-replied'])).autoSubmitted).toBe('auto-replied');
    expect((await headersOf(['X-Autoreply: yes'])).hasAutoreplyHeader).toBe(true);
    expect((await headersOf(['Precedence: Bulk'])).precedence).toBe('bulk');
    expect((await headersOf(['Return-Path: <>'])).nullReturnPath).toBe(true);
    expect((await headersOf(['Return-Path: <a@b.ru>'])).nullReturnPath).toBe(false);
  });

  it('reads multipart/report and its report type', async () => {
    const headers = await headersOf(
      [],
      'multipart/report; report-type=delivery-status; boundary="r"',
    );
    expect(headers.contentType).toBe('multipart/report');
    expect(headers.reportType).toBe('delivery-status');
  });
});

describe('detectMachineLetter', () => {
  const OWN = ['repair@example.ru'];
  const plain = {
    headers: {
      autoSubmitted: '',
      hasAutoreplyHeader: false,
      precedence: '',
      contentType: 'text/plain',
      reportType: '',
      nullReturnPath: false,
    },
    subject: 'Re: СО-12 · Заявка принята',
    fromAddress: 'ivan@example.ru',
    ownAddresses: OWN,
  };
  const with_ = (patch: Partial<typeof plain.headers>, rest: Partial<typeof plain> = {}) => ({
    ...plain,
    ...rest,
    headers: { ...plain.headers, ...patch },
  });

  it('lets a person through', () => {
    expect(detectMachineLetter(plain)).toBeNull();
    // `Auto-Submitted: no` is the explicit way of saying «a person wrote this».
    expect(detectMachineLetter(with_({ autoSubmitted: 'no' }))).toBeNull();
    expect(detectMachineLetter(with_({ precedence: 'list' }))).toBeNull();
  });

  it('names an automatic answer by any of its headers', () => {
    expect(detectMachineLetter(with_({ autoSubmitted: 'auto-replied' }))).toBe('auto_reply');
    expect(detectMachineLetter(with_({ autoSubmitted: 'auto-generated' }))).toBe('auto_reply');
    expect(detectMachineLetter(with_({ hasAutoreplyHeader: true }))).toBe('auto_reply');
    expect(detectMachineLetter(with_({ precedence: 'bulk' }))).toBe('auto_reply');
    expect(detectMachineLetter(with_({ precedence: 'auto_reply' }))).toBe('auto_reply');
  });

  it('names a delivery report by its type, its sender, its null path or its subject', () => {
    expect(detectMachineLetter(with_({ contentType: 'multipart/report' }))).toBe('bounce');
    expect(detectMachineLetter(with_({}, { fromAddress: 'mailer-daemon@mx.example.ru' }))).toBe(
      'bounce',
    );
    expect(detectMachineLetter(with_({ nullReturnPath: true }))).toBe('bounce');
    expect(
      detectMachineLetter(with_({}, { subject: 'Undeliverable: СО-12 · Заявка принята' })),
    ).toBe('bounce');
    expect(detectMachineLetter(with_({}, { subject: 'Недоставлено: СО-12' }))).toBe('bounce');
  });

  it('names an automatic answer by the wording of its subject when the headers are silent', () => {
    expect(detectMachineLetter(with_({}, { subject: 'Автоответ: СО-12 · Заявка принята' }))).toBe(
      'auto_reply',
    );
    expect(detectMachineLetter(with_({}, { subject: 'Re: Out of Office: СО-12' }))).toBe(
      'auto_reply',
    );
    expect(detectMachineLetter(with_({}, { subject: 'Automatic reply: СО-12' }))).toBe(
      'auto_reply',
    );
  });

  it('does not take a subject that merely mentions the words for a robot', () => {
    expect(
      detectMachineLetter(with_({}, { subject: 'Re: СО-12 · автоответчик на ресепшене сломан' })),
    ).toBeNull();
  });

  it('refuses a letter from the portal’s own address, in any case', () => {
    expect(detectMachineLetter(with_({}, { fromAddress: 'repair@example.ru' }))).toBe(
      'own_channel',
    );
    expect(detectMachineLetter(with_({}, { fromAddress: 'Repair@Example.RU' }))).toBe(
      'own_channel',
    );
    // A robot FROM our address is a robot first.
    expect(
      detectMachineLetter(
        with_({ autoSubmitted: 'auto-replied' }, { fromAddress: 'repair@example.ru' }),
      ),
    ).toBe('auto_reply');
  });
});

describe('message identity', () => {
  it('normalizes a Message-ID the same way everywhere', () => {
    expect(normalizeMessageId('<A.B@Host>')).toBe('a.b@host');
    expect(normalizeMessageId('  <a.b@host>  ')).toBe('a.b@host');
    expect(normalizeMessageId(undefined)).toBe('');
  });

  it('keys a letter without an id by its bytes, and one with no bytes by its place', () => {
    const position = { account: 'repair', uidValidity: 7n, uid: 42n };
    expect(letterKey('abc@x', null, position)).toBe('abc@x');
    const a = letterKey('', Buffer.from('one'), position);
    expect(a).toMatch(/^no-id:sha256:[0-9a-f]{64}$/u);
    expect(letterKey('', Buffer.from('one'), { ...position, uid: 43n })).toBe(a);
    expect(letterKey('', Buffer.from('two'), position)).not.toBe(a);
    expect(letterKey('', null, position)).toBe('no-id:pos:repair:7:42');
  });
});

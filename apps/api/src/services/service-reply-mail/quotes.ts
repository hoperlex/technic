/**
 * The new part of a reply: the text without the quoted letter below it and without the signature.
 *
 * WHY OUR OWN STRIPPER AND WHY SMALL. Every mail client quotes in its own way, and a library that
 * claims to know them all is a promise nobody can test. This one knows the handful of shapes the
 * customer's people produce (Outlook, Gmail, Yandex, Mail.ru, phones) and is pinned by a test per
 * shape. It errs on the side of KEEPING text: a quote left in costs a longer message, a sentence
 * cut out is a lost reply — and the raw letter stays in the storage for the retention period either
 * way.
 *
 * TWO KINDS OF MARKER, AND THE DIFFERENCE IS THE POINT.
 * - A separator that no reply continues after (`-----Original Message-----`, Outlook's From/Sent/To
 *   block, a forwarded-message banner) ends the text: everything below is the quoted letter.
 * - An attribution line («On <date>, <name> wrote:», «<name> <address> пишет:») is followed by `>`
 *   lines in the plain-text clients that allow replying INSIDE the quote. When `>` lines follow, only the attribution and
 *   the quoted lines are dropped and the lines between them stay — those are the answers. When no
 *   `>` line follows (the HTML clients that indent without a marker), the attribution ends the text
 *   like a separator.
 */

/** The result of stripping: the new text and whether anything was cut (the intake logs the second). */
export interface StrippedReply {
  text: string;
  cut: boolean;
}

/** A banner line between a reply and the letter it carries: «-----Original Message-----» and kin. */
const SEPARATOR_BANNER =
  /^[\s\-_=*]{0,}(?:original message|исходное сообщение|пересылаемое сообщение|forwarded message|пересланное сообщение|начало пересылаемого сообщения|начало пересланного сообщения|begin forwarded message|ursprüngliche nachricht)[\s\-_=*:]*$/iu;

/** A line of nothing but rule characters (Outlook draws one above its header block). */
const RULE_LINE = /^[\s\-_=*]{5,}$/u;

/** The first line of an Outlook-style header block, and the lines that confirm it is one. */
const HEADER_FROM = /^\s*(?:from|от|von|de)\s*:\s*\S/iu;
const HEADER_FIELDS: readonly RegExp[] = [
  /^\s*(?:sent|date|отправлено|дата|gesendet)\s*:/iu,
  /^\s*(?:to|кому|an|à)\s*:/iu,
  /^\s*(?:subject|тема|betreff|objet)\s*:/iu,
  /^\s*(?:cc|копия|kopie)\s*:/iu,
];

/**
 * An attribution line. English «On <date>, <name> wrote:», Russian «<name> <address> пишет:» /
 * «написал(а):» / «писал(а):», and the shape Gmail, Yandex and Mail.ru all use for Russian
 * accounts: «пн, 2 дек. 2026 г. в 14:30, Иван <ivan@example.ru>:» — a line that ends with an angle
 * address and a colon.
 *
 * THE ENDING WORD ALONE IS NOT ENOUGH. «Как я уже писал:» ends a sentence of the reply itself, and
 * cutting there would drop everything below it, silently — matched letters are never reviewed. Every
 * form a client writes carries a date or a time (a digit) or an address (`@`), and that is what is
 * required besides the word. A bare «Иван Иванов пишет:» is therefore NOT an attribution: it cannot
 * be told from prose, and keeping a quote costs less than losing an answer.
 */
const ATTRIBUTION_WORDS =
  /(?:\bwrote|пишет|писал(?:\(а\)|а|и)?|написал(?:\(а\)|а|и)?|schrieb)\s*:\s*$/iu;
const ATTRIBUTION_DATE_OR_ADDRESS = /[\d@]/u;
const ATTRIBUTION_ADDRESS = /<[^<>@\s]+@[^<>\s]+>\s*:\s*$/u;
/** The longest attribution that is plausible: a longer line is a paragraph that happens to end so. */
const ATTRIBUTION_MAX = 240;

/** `-- ` on its own line — the signature delimiter (RFC 3676); clients strip the trailing space. */
const SIGNATURE_DELIMITER = /^--\s*$/u;

/**
 * The footers phone and web clients add, by their KNOWN wording. A phone's footer is the last line
 * of the letter (or the last two, when the client adds a pair), and a pattern as loose as «отправлено
 * с <any word>» cuts real text: «Отправлено с курьером вчера, трек 123» is a sentence of a short
 * reply, which would lose it and everything below. So the pattern names the clients: the device or
 * the mail application has to stand right after «с / из», as it does in every footer below.
 *
 * - English: «Sent from my iPhone», «Sent from my Android phone», «Sent from Yandex Mail»,
 *   «Get Outlook for Android».
 * - Russian: «Отправлено с iPhone», «Отправлено с моего iPhone», «Отправлено с Android»,
 *   «Отправлено с моего устройства Samsung», «Отправлено из мобильной Почты Mail.ru», «… для
 *   Android», «Отправлено из приложения Яндекс Почта», «Отправлено из Яндекс.Почты», «Получено из
 *   Яндекс.Почты».
 */
const MOBILE_FOOTER = new RegExp(
  '^(?:' +
    [
      'sent from (?:my )?(?:iphone|ipad|android|samsung|galaxy|huawei|xiaomi|blackberry|windows phone|mobile|phone|device|yandex|mail|outlook)',
      'get outlook for (?:android|ios|iphone|ipad|mac|windows)',
      'отправлено (?:с|из) (?:моего |мобильного |мобильной |своего |нашего )?(?:iphone|ipad|android|андроид|устройства|телефона|планшета|смартфона|приложения|почты|яндекс|mail|samsung|huawei|xiaomi)',
      'получено из (?:яндекс|mail|мобильной)',
    ].join('|') +
    ')',
  'iu',
);
/** A footer is one line, or a pair; longer than a phone's own wording is not a footer. */
const FOOTER_MAX_LINES = 2;
const FOOTER_MAX_LENGTH = 100;

/** Formal sign-offs. «Спасибо» is deliberately not here: a reply may BE that word. */
const SIGN_OFF =
  /^(?:с\s+уважением|с\s+наилучшими\s+пожеланиями|с\s+благодарностью|best\s+regards|kind\s+regards|warm\s+regards|regards|sincerely|всего\s+доброго|всего\s+хорошего)\s*[,.!]*\s*$/iu;

/**
 * How much may stand BELOW a sign-off for it to be a signature: a name, a position, a phone, an
 * address. Anything longer is the letter going on after a polite word, and is kept.
 */
const SIGNATURE_MAX_LINES = 4;

/** The same text, normalized the way every comparison here wants it. */
function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(/[\u00a0\u2007\u202f]/gu, ' ')
    .replace(/[\u200b-\u200d\ufeff]/gu, '');
}

function isQuoted(line: string): boolean {
  return line.trimStart().startsWith('>');
}

function isBlank(line: string): boolean {
  return line.trim() === '';
}

/**
 * Is there an Outlook-style header block starting here: «From:» and at least two more of the
 * sent/to/subject/cc fields in the next lines. One «From:» alone is a line of the letter.
 */
function isHeaderBlock(lines: readonly string[], at: number): boolean {
  if (!HEADER_FROM.test(lines[at] ?? '')) return false;
  const next = lines.slice(at + 1, at + 7);
  const present = HEADER_FIELDS.filter((field) => next.some((line) => field.test(line)));
  return present.length >= 2;
}

/**
 * The length of the attribution that starts here, in lines (0 — there is none). A long attribution
 * is wrapped by the sender's client at 70-78 columns, so the two-line form is tried as well:
 * the first line carries the start and the second the «wrote:».
 */
function attributionSpan(lines: readonly string[], at: number): number {
  const first = (lines[at] ?? '').trim();
  if (first === '') return 0;
  const matches = (line: string): boolean =>
    line.length <= ATTRIBUTION_MAX &&
    ((ATTRIBUTION_WORDS.test(line) && ATTRIBUTION_DATE_OR_ADDRESS.test(line)) ||
      ATTRIBUTION_ADDRESS.test(line));
  if (matches(first)) return 1;
  const second = (lines[at + 1] ?? '').trim();
  if (second !== '' && !isQuoted(first) && /^(?:on|в письме|le|am)\s/iu.test(first)) {
    if (matches(`${first} ${second}`)) return 2;
  }
  return 0;
}

/** Index of the first non-blank line at or after `from`; `lines.length` when there is none. */
function nextNonBlank(lines: readonly string[], from: number): number {
  let i = from;
  while (i < lines.length && isBlank(lines[i] ?? '')) i += 1;
  return i;
}

/** Drop blank lines at both ends and squeeze runs of blank lines to one. */
function tidy(lines: readonly string[]): string {
  const out: string[] = [];
  for (const raw of lines) {
    const line = raw.replace(/[ \t]+$/u, '');
    if (line === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

/**
 * Cut the signature off the end of already de-quoted lines. The delimiter wins wherever it stands.
 * A sign-off that is EXACTLY a sign-off cuts when no more than `SIGNATURE_MAX_LINES` non-empty lines
 * follow it; a phone's footer cuts when it is the last line (or the last two). Both cut only when
 * something was said before them — a reply that IS «С уважением» is kept whole.
 */
function cutSignature(lines: string[]): string[] {
  const delimiter = lines.findIndex((line) => SIGNATURE_DELIMITER.test(line));
  let body = delimiter >= 0 ? lines.slice(0, delimiter) : lines;
  const saidBefore = (end: number): boolean => body.slice(0, end).some((l) => !isBlank(l));

  // The footer first: it is the last thing in the letter, and a sign-off may stand above it.
  const nonEmpty = (): number[] => body.flatMap((line, index) => (isBlank(line) ? [] : [index]));
  const isFooter = (index: number): boolean => {
    const trimmed = (body[index] ?? '').trim();
    return trimmed.length <= FOOTER_MAX_LENGTH && MOBILE_FOOTER.test(trimmed);
  };
  let tail = nonEmpty();
  let footerFrom = -1;
  for (let n = 1; n <= FOOTER_MAX_LINES && n <= tail.length; n += 1) {
    const index = tail[tail.length - n]!;
    if (!isFooter(index)) break;
    footerFrom = index;
  }
  if (footerFrom >= 0 && saidBefore(footerFrom)) body = body.slice(0, footerFrom);

  tail = nonEmpty();
  for (let n = 0; n < tail.length; n += 1) {
    const index = tail[n]!;
    if (!SIGN_OFF.test((body[index] ?? '').trim())) continue;
    if (tail.length - n - 1 > SIGNATURE_MAX_LINES) continue;
    if (saidBefore(index)) return body.slice(0, index);
  }
  return body;
}

/**
 * The new text of a reply. See the file's head for the two kinds of marker. The result may be empty
 * (a letter that is only a quotation): the caller decides what that means.
 */
export function stripQuotedReply(input: string): StrippedReply {
  const lines = normalizeText(input).split('\n');
  const kept: string[] = [];
  let cut = false;

  for (let i = 0; i < lines.length;) {
    const line = lines[i] ?? '';

    if (SEPARATOR_BANNER.test(line.trim()) || isHeaderBlock(lines, i)) {
      cut = true;
      break;
    }

    const span = attributionSpan(lines, i);
    if (span > 0) {
      cut = true;
      const after = nextNonBlank(lines, i + span);
      // Quoted lines follow: this is a client that lets one answer between them. Drop the
      // attribution and let the loop drop the `>` lines; what stands between them is the answer.
      if (after < lines.length && isQuoted(lines[after] ?? '')) {
        i = after;
        continue;
      }
      // Nothing marks the quote below: it is everything that is left.
      break;
    }

    if (isQuoted(line)) {
      cut = true;
      i += 1;
      continue;
    }

    kept.push(line);
    i += 1;
  }

  // Outlook draws a rule above its header block, and some clients a banner of dashes: they belong
  // to the quote, not to the answer.
  while (
    kept.length > 0 &&
    (isBlank(kept[kept.length - 1] ?? '') || RULE_LINE.test((kept[kept.length - 1] ?? '').trim()))
  ) {
    kept.pop();
  }

  const unsigned = cutSignature(kept);
  if (unsigned.length !== kept.length) cut = true;
  return { text: tidy(unsigned), cut };
}

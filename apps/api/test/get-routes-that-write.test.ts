import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * GET routes that write (ADR 0261, decision 4).
 *
 * A cookie rides a cross-site navigation, so a GET that writes can be triggered by another page; the
 * `Sec-Fetch-Site` refusal of the guard covers every GET, but the ADR keeps an inventory of the ones
 * that write, because the accepted gap (a browser without that header) is exactly their effect. This
 * file keeps the inventory checked: a new GET handler that writes an audit row or touches a table
 * fails here until somebody decides it belongs on the list, in the ADR and below.
 *
 * **What it sees and what it does not.** It scans the source of every `r.get(` registration under
 * `src/routes` for a DIRECT write: `writeAudit`, `writeAuditTx`, `queueMail`, and drizzle `insert`,
 * `update` and `delete`. A handler that calls a helper which writes is invisible to a scan, and so is
 * the `onError` hook of `registerServiceAccessDenialAudit`, which writes for a GET that was refused;
 * both are on the ADR's list by hand. It is a net for the common way of adding such a route, not a
 * proof.
 *
 * The scanner follows the call's own parentheses, skipping comments, strings and templates, instead
 * of cutting at the next registration: handlers are followed by helpers that write, and cutting
 * there blamed the GET before them.
 */

const ROUTES_DIR = join(import.meta.dirname, '../src/routes');

/** `file: path` of every GET route known to write, as the ADR lists them. */
const KNOWN_WRITING_GETS = [
  'directory-transfer.ts: /:key/export',
  'files.ts: /:id/download',
  'office-equipment.ts: /:id/history.xlsx',
  'ticket-audit.ts: /ticket-audit/events.csv',
  'waybills.ts: /:id/export',
  'waybills.ts: /:id/print',
];

const WRITE = /\b(?:writeAudit|writeAuditTx|queueMail)\(|\.(?:insert|update|delete)\(/u;

/** Does the `/` at `at` open a regexp literal (it follows an operator or a bracket) and not divide? */
function startsRegex(source: string, at: number): boolean {
  let k = at - 1;
  while (k >= 0 && /\s/u.test(source[k]!)) k -= 1;
  if (k < 0) return true;
  if ('(,=:[!&|?{};'.includes(source[k]!)) return true;
  return /(?:^|[^\w$])(?:return|typeof)$/u.test(source.slice(Math.max(0, k - 7), k + 1));
}

/**
 * The source with comments, string literals and the text of templates blanked out (same length, so
 * offsets still point into the original), and the code inside `${}` kept. What is left is what the
 * parser would read as code: brackets can be matched and the write names looked for without a
 * comment, a message or a log line fooling either.
 */
function maskNonCode(source: string): string {
  const out = source.split('');
  const blank = (from: number, to: number): void => {
    for (let k = from; k < Math.min(to, out.length); k += 1) if (out[k] !== '\n') out[k] = ' ';
  };
  const braces: ('code' | 'template')[] = [];
  let inTemplate = false;
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    const d = source[i + 1];
    if (inTemplate) {
      if (c === '\\') {
        blank(i, i + 2);
        i += 2;
      } else if (c === '`') {
        inTemplate = false;
        i += 1;
      } else if (c === '$' && d === '{') {
        braces.push('template');
        inTemplate = false;
        i += 2;
      } else {
        blank(i, i + 1);
        i += 1;
      }
    } else if (c === '/' && d === '/') {
      const end = source.indexOf('\n', i);
      blank(i, end === -1 ? source.length : end);
      i = end === -1 ? source.length : end;
    } else if (c === '/' && d === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (c === '/' && startsRegex(source, i)) {
      // A regexp literal can hold a quote (`/[",]/`) that would otherwise open a string.
      let j = i + 1;
      let inClass = false;
      while (j < source.length && (inClass || source[j] !== '/')) {
        if (source[j] === '\\') j += 1;
        else if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
        j += 1;
      }
      blank(i + 1, j);
      i = j + 1;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < source.length && source[j] !== c) j += source[j] === '\\' ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
    } else if (c === '`') {
      inTemplate = true;
      i += 1;
    } else if (c === '{') {
      braces.push('code');
      i += 1;
    } else if (c === '}') {
      if (braces.pop() === 'template') inTemplate = true;
      i += 1;
    } else {
      i += 1;
    }
  }
  return out.join('');
}

/** The end offset (exclusive) of the call whose opening parenthesis is at `open`, or -1. */
function callEnd(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function writingGets(): string[] {
  const found: string[] = [];
  for (const file of readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.ts'))) {
    const source = readFileSync(join(ROUTES_DIR, file), 'utf8');
    const code = maskNonCode(source);
    for (const m of code.matchAll(/\b(?:r|app)\.get\(/gu)) {
      const open = m.index + m[0].length - 1;
      const end = callEnd(code, open);
      if (end === -1) throw new Error(`${file}: unbalanced r.get( at offset ${m.index}`);
      if (!WRITE.test(code.slice(open, end))) continue;
      // The path is a string, which the mask blanked: read it from the original text.
      const path = /['"`]([^'"`]+)['"`]/u.exec(source.slice(open, end))?.[1] ?? '?';
      found.push(`${file}: ${path}`);
    }
  }
  return found.sort();
}

describe('GET routes that write (ADR 0261, decision 4)', () => {
  it('are exactly the ones the ADR lists', () => {
    expect(writingGets()).toEqual([...KNOWN_WRITING_GETS].sort());
  });

  it('the scanner sees a write in code and not in a comment, a string or a template text', () => {
    const run = (text: string): boolean => WRITE.test(maskNonCode(text));
    expect(run("r.get('/x', async () => { await writeAudit({}); });")).toBe(true);
    expect(run("r.get('/x', async () => { await db.insert(t).values({}); });")).toBe(true);
    expect(run("r.get('/x', async () => { /* writeAudit( */ return 1; });")).toBe(false);
    expect(run("r.get('/x', async () => { // writeAudit(\n return 1; });")).toBe(false);
    expect(run("r.get('/x', async () => { return 'db.insert(x)'; });")).toBe(false);
    expect(run("r.get('/x', async () => { return `db.insert(${1})`; });")).toBe(false);
    // A quote inside a regexp literal does not open a string that would swallow the write after it.
    expect(run("r.get('/x', async () => { const q = /[\",]/u; await writeAudit({}); });")).toBe(
      true,
    );
    // Code inside `${}` is code.
    expect(run("r.get('/x', async () => { return `${await writeAudit({})}`; });")).toBe(true);
  });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ReplyMailPausedError,
  ReplyMailTooLargeError,
  createReplyMailApi,
  describeDormancy,
  readServiceReplyMailConfig,
  startServiceReplyMailPoller,
  type ReplyMailApi,
  type ReplyMailSubmission,
  type ServiceReplyMailConfig,
} from '../src/service-reply-mail';
import type { DeviceMailbox } from '../src/device-mail';

/**
 * The reply mailbox's side in the worker (ADR 0258): dormant without its settings, and on the
 * directory transport a poller that follows the device mailbox's protocol — cursor first, the
 * letter handed over whole, marked AFTER the answer, stopped at a letter the API did not take.
 * The mailbox transports themselves are the device mailbox's and are proved in its own tests
 * (`device-mail-imap.test.ts`, `device-mail-poll.test.ts`); what is proved here is what is NEW.
 */

describe('readServiceReplyMailConfig', () => {
  const COMPLETE_IMAP = {
    SERVICE_REPLY_MAIL_ENABLED: 'true',
    SERVICE_REPLY_MAIL_IMAP_HOST: 'imap.example.invalid',
    SERVICE_REPLY_MAIL_IMAP_USER: 'repair@example.invalid',
    SERVICE_REPLY_MAIL_IMAP_PASSWORD: 'secret',
    SERVICE_REPLY_MAIL_IMAP_MAILBOX: 'Ответы',
  } as NodeJS.ProcessEnv;

  it('is dormant with nothing set, and says so without an error', () => {
    const settings = readServiceReplyMailConfig({} as NodeJS.ProcessEnv);
    expect(settings.config).toBeNull();
    expect(settings.dormant).toEqual({ reason: 'disabled' });
    expect(describeDormancy(settings.dormant!)).toContain('SERVICE_REPLY_MAIL_ENABLED');
  });

  it('stays dormant when the settings are complete but the switch is not on', () => {
    const { SERVICE_REPLY_MAIL_ENABLED: _off, ...rest } = COMPLETE_IMAP;
    expect(readServiceReplyMailConfig(rest as NodeJS.ProcessEnv).config).toBeNull();
    expect(
      readServiceReplyMailConfig({ ...COMPLETE_IMAP, SERVICE_REPLY_MAIL_ENABLED: 'false' }).config,
    ).toBeNull();
  });

  it('switched on with something missing: dormant, and names what is missing', () => {
    const settings = readServiceReplyMailConfig({
      SERVICE_REPLY_MAIL_ENABLED: 'true',
      SERVICE_REPLY_MAIL_IMAP_HOST: 'imap.example.invalid',
    } as NodeJS.ProcessEnv);
    expect(settings.config).toBeNull();
    expect(settings.dormant).toEqual({
      reason: 'incomplete',
      missing: [
        'SERVICE_REPLY_MAIL_IMAP_USER',
        'SERVICE_REPLY_MAIL_IMAP_PASSWORD',
        'SERVICE_REPLY_MAIL_IMAP_MAILBOX',
      ],
    });
    expect(describeDormancy(settings.dormant!)).toContain('SERVICE_REPLY_MAIL_IMAP_MAILBOX');
  });

  it('has no default folder: INBOX must be said aloud', () => {
    const noFolder = { ...COMPLETE_IMAP, SERVICE_REPLY_MAIL_IMAP_MAILBOX: '  ' };
    expect(readServiceReplyMailConfig(noFolder).config).toBeNull();
    const inbox = readServiceReplyMailConfig({
      ...COMPLETE_IMAP,
      SERVICE_REPLY_MAIL_IMAP_MAILBOX: 'INBOX',
    });
    expect(inbox.config?.mailbox).toBe('INBOX');
  });

  it('reads an IMAP mailbox with the defaults of the plan', () => {
    const { config } = readServiceReplyMailConfig(COMPLETE_IMAP);
    expect(config).toMatchObject({
      account: 'replies',
      transport: 'imap',
      imapHost: 'imap.example.invalid',
      imapPort: 993,
      imapSecure: true,
      imapUser: 'repair@example.invalid',
      mailbox: 'Ответы',
      processedMailbox: '',
      pollIntervalMs: 300_000,
      batch: 50,
      maxSizeBytes: 20_971_520,
    });
  });

  it('takes the default account for an EMPTY value too, as the API does', () => {
    const { config } = readServiceReplyMailConfig({
      ...COMPLETE_IMAP,
      SERVICE_REPLY_MAIL_ACCOUNT: '',
    });
    expect(config?.account).toBe('replies');
    expect(
      readServiceReplyMailConfig({ ...COMPLETE_IMAP, SERVICE_REPLY_MAIL_ACCOUNT: 'pilot' }).config
        ?.account,
    ).toBe('pilot');
  });

  it('reads the directory transport and refuses it without a directory', () => {
    expect(
      readServiceReplyMailConfig({
        SERVICE_REPLY_MAIL_ENABLED: 'True',
        SERVICE_REPLY_MAIL_TRANSPORT: 'dir',
        SERVICE_REPLY_MAIL_DIR: '/var/mail-fixture',
      } as NodeJS.ProcessEnv).config,
    ).toMatchObject({ transport: 'dir', dir: '/var/mail-fixture' });
    expect(
      readServiceReplyMailConfig({
        SERVICE_REPLY_MAIL_ENABLED: 'true',
        SERVICE_REPLY_MAIL_TRANSPORT: 'dir',
      } as NodeJS.ProcessEnv).dormant,
    ).toEqual({ reason: 'incomplete', missing: ['SERVICE_REPLY_MAIL_DIR'] });
  });

  it('does not read the device mailbox’s variables', () => {
    const settings = readServiceReplyMailConfig({
      DEVICE_MAIL_ENABLED: 'true',
      DEVICE_MAIL_TRANSPORT: 'dir',
      DEVICE_MAIL_DIR: '/devices',
    } as NodeJS.ProcessEnv);
    expect(settings.config).toBeNull();
  });
});

// ── The poller ──

/** The API as the cursor and the log of letters it keeps: a stub with the same memory. */
function createStubApi() {
  const state = { uidValidity: 0, lastUid: 0 };
  const submissions: ReplyMailSubmission[] = [];
  const cursorCalls: (string | undefined)[] = [];
  const refuse = new Map<number, 'pause' | 'error'>();
  const api: ReplyMailApi = {
    async cursor(_account, mailboxError) {
      cursorCalls.push(mailboxError);
      return {
        uidValidity: state.uidValidity,
        lastUid: state.lastUid,
        stuckUidValidity: null,
        stuckUid: null,
        stuckAttempts: 0,
      };
    },
    async submit(message) {
      const how = refuse.get(message.uid);
      if (how === 'pause') throw new ReplyMailPausedError('Приём ответов приостановлен: 503');
      if (how === 'error') throw new Error('API ответил 500');
      submissions.push(message);
      state.uidValidity = message.uidValidity;
      state.lastUid = Math.max(state.lastUid, message.uid);
      return {
        outcome: 'created' as const,
        status: message.skipReason ? 'unmatched' : 'matched',
        reason: message.skipReason ? 'too_large' : 'ok',
        lastUid: state.lastUid,
      };
    },
  };
  return { api, state, submissions, cursorCalls, refuse };
}

function stateFileOf(dir: string): string {
  return join(dirname(dir), `${basename(dir)}.device-mail-state.json`);
}

function writeLetter(dir: string, name: string, subject: string, body: string): void {
  writeFileSync(
    join(dir, name),
    [
      'From: Иван <ivan@example.test>',
      'To: repair@example.test',
      `Message-ID: <${name}@example.test>`,
      'Date: Wed, 02 Dec 2026 09:00:00 +0300',
      `Subject: ${subject}`,
      '',
      body,
      '',
    ].join('\r\n'),
    'utf8',
  );
}

describe('the poller of the reply mailbox on the directory transport', () => {
  let dir = '';
  let config: ServiceReplyMailConfig;
  let warnings: string[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'service-reply-mail-'));
    const parsed = readServiceReplyMailConfig({
      SERVICE_REPLY_MAIL_ENABLED: 'true',
      SERVICE_REPLY_MAIL_TRANSPORT: 'dir',
      SERVICE_REPLY_MAIL_DIR: dir,
      SERVICE_REPLY_MAIL_ACCOUNT: 'pilot',
      SERVICE_REPLY_MAIL_BATCH: '10',
      SERVICE_REPLY_MAIL_MAX_SIZE_BYTES: '2048',
    } as NodeJS.ProcessEnv).config;
    if (!parsed) throw new Error('The settings did not assemble');
    config = parsed;
    warnings = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(stateFileOf(dir), { force: true });
  });

  function poller(api: ReplyMailApi, mailbox?: DeviceMailbox) {
    return startServiceReplyMailPoller({
      config,
      apiBaseUrl: 'http://api.invalid',
      internalToken: 'test',
      log: () => {},
      warn: (_meta, msg) => warnings.push(msg),
      api,
      ...(mailbox ? { mailbox } : {}),
    });
  }

  it('hands each letter over whole with its envelope and takes none twice', async () => {
    writeLetter(dir, '01.eml', 'Re: СО-12 · Заявка принята', 'Принято.');
    writeLetter(dir, '02.eml', 'Re: СО-13', 'Второе.');
    const stub = createStubApi();

    const first = await poller(stub.api).tick();
    expect(first).toMatchObject({ taken: 2, accepted: 2, created: 2, paused: false, lastUid: 2 });
    expect(stub.submissions.map((m) => m.uid)).toEqual([1, 2]);
    const [one] = stub.submissions;
    expect(one).toMatchObject({
      account: 'pilot',
      messageIdHeader: '<01.eml@example.test>',
      fromAddress: 'ivan@example.test',
      subject: 'Re: СО-12 · Заявка принята',
    });
    expect(Buffer.from(one!.rawBase64!, 'base64').toString('utf8')).toContain('Принято.');

    // The cursor lives in the API: the second visit reads from above it and finds nothing.
    const second = await poller(stub.api).tick();
    expect(second).toMatchObject({ taken: 0, accepted: 0 });
    expect(stub.submissions).toHaveLength(2);

    // A letter that arrives later is taken by the next visit, and only it.
    writeLetter(dir, '03.eml', 'Re: СО-14', 'Третье.');
    const third = await poller(stub.api).tick();
    expect(third).toMatchObject({ taken: 1, accepted: 1 });
    expect(stub.submissions.map((m) => m.uid)).toEqual([1, 2, 3]);
  });

  it('does not download a letter over the cap: it goes as an envelope with the reason', async () => {
    writeLetter(dir, '01.eml', 'Re: СО-12 · Счёт', 'Б'.repeat(4096));
    writeLetter(dir, '02.eml', 'Re: СО-13', 'Короткое.');
    const stub = createStubApi();
    const calls: string[] = [];
    // The real mailbox with a spy over `fetchRaw`: the size is in the envelope, and the body of an
    // oversize letter must never be asked for.
    const { createDirMailbox } = await import('../src/device-mail');
    const real = createDirMailbox(config);
    const spy: DeviceMailbox = {
      ...real,
      fetchRaw: async (uid) => {
        calls.push(`fetch ${uid}`);
        return real.fetchRaw(uid);
      },
    };
    const result = await poller(stub.api, spy).tick();
    expect(result).toMatchObject({ accepted: 2, skipped: 1 });
    expect(calls).toEqual(['fetch 2']);
    const [big] = stub.submissions;
    expect(big).toMatchObject({ uid: 1, skipReason: 'too_large', subject: 'Re: СО-12 · Счёт' });
    expect(big!.rawBase64).toBeUndefined();
    expect(big!.size).toBeGreaterThan(2048);
  });

  it('hands over an envelope when the API refuses the body as too large, instead of repeating it forever', async () => {
    writeLetter(dir, '01.eml', 'Re: СО-12 · Счёт', 'Содержимое');
    writeLetter(dir, '02.eml', 'Re: СО-13', 'Второе.');
    const stub = createStubApi();
    const inner = stub.api.submit;
    // The API's cap is below the worker's: the first letter's body is refused with a 413.
    stub.api.submit = async (message) => {
      if (message.uid === 1 && message.rawBase64 !== undefined) {
        throw new ReplyMailTooLargeError('API ответил 413');
      }
      return inner(message);
    };
    const result = await poller(stub.api).tick();
    expect(result).toMatchObject({ accepted: 2, skipped: 1, paused: false, lastUid: 2 });
    expect(stub.submissions[0]).toMatchObject({ uid: 1, skipReason: 'too_large' });
    expect(stub.submissions[0]!.rawBase64).toBeUndefined();
    expect(stub.submissions[1]!.rawBase64).toBeDefined();
    expect(warnings.join('\n')).toContain('слишком большое');
  });

  it('marks a letter processed only AFTER the answer, and never one the API refused', async () => {
    writeLetter(dir, '01.eml', 'Re: СО-1', 'один');
    writeLetter(dir, '02.eml', 'Re: СО-2', 'два');
    writeLetter(dir, '03.eml', 'Re: СО-3', 'три');
    const stub = createStubApi();
    stub.refuse.set(2, 'pause');
    const { createDirMailbox } = await import('../src/device-mail');
    const real = createDirMailbox(config);
    const order: string[] = [];
    const spy: DeviceMailbox = {
      ...real,
      markProcessed: async (uid) => {
        order.push(`mark ${uid}`);
        await real.markProcessed(uid);
      },
    };
    const result = await poller(stub.api, spy).tick();
    // The batch stopped at the letter the portal did not take: the first is taken and marked, the
    // second stays, and the third is NOT taken past it — the cursor must not jump over a letter.
    expect(result).toMatchObject({ accepted: 1, paused: true, lastUid: 1 });
    expect(stub.submissions.map((m) => m.uid)).toEqual([1]);
    expect(order).toEqual(['mark 1']);
    expect(warnings.join('\n')).toContain('приостановлен');

    // The refusal passes; the next visit takes the second and the third.
    stub.refuse.clear();
    const next = await poller(stub.api, spy).tick();
    expect(next).toMatchObject({ accepted: 2, paused: false });
    expect(stub.submissions.map((m) => m.uid)).toEqual([1, 2, 3]);
  });

  it('stops the batch on any other refusal too, and says it was an API refusal', async () => {
    writeLetter(dir, '01.eml', 'Re: СО-1', 'один');
    writeLetter(dir, '02.eml', 'Re: СО-2', 'два');
    const stub = createStubApi();
    stub.refuse.set(1, 'error');
    const result = await poller(stub.api).tick();
    expect(result).toMatchObject({ accepted: 0, paused: true, lastUid: 0 });
    expect(result.mailboxError).toBeUndefined();
    expect(warnings.join('\n')).toContain('не сдано');
  });

  it('passes over a letter that left the mailbox between the listing and the download', async () => {
    writeLetter(dir, '01.eml', 'Re: СО-1', 'один');
    writeLetter(dir, '02.eml', 'Re: СО-2', 'два');
    const stub = createStubApi();
    const { createDirMailbox } = await import('../src/device-mail');
    const real = createDirMailbox(config);
    const spy: DeviceMailbox = {
      ...real,
      fetchRaw: async (uid) => (uid === 1 ? null : real.fetchRaw(uid)),
    };
    const result = await poller(stub.api, spy).tick();
    expect(result).toMatchObject({ vanished: 1, accepted: 1, paused: false });
    expect(stub.submissions.map((m) => m.uid)).toEqual([2]);
  });

  it('survives a mailbox that cannot be read, and names the reason to the API next time', async () => {
    const stub = createStubApi();
    const broken: DeviceMailbox = {
      name: 'imap',
      async open() {
        throw new Error('Папка «Ответы» в ящике не открывается');
      },
      async listEnvelopes() {
        return [];
      },
      async fetchRaw() {
        return null;
      },
      async markProcessed() {},
      async close() {},
    };
    const p = poller(stub.api, broken);
    const first = await p.tick();
    expect(first.mailboxError).toContain('Папка «Ответы»');
    expect(stub.cursorCalls).toEqual([undefined]);
    // The next cursor request carries the reason once, then the reason is forgotten.
    await p.tick();
    await p.tick();
    expect(stub.cursorCalls[1]).toContain('Папка «Ответы»');
    expect(stub.cursorCalls[2]).toBe(first.mailboxError);
  });

  it('does not throw when the IMAP server refuses the connection: the visit reports it', async () => {
    const stub = createStubApi();
    const imap: ServiceReplyMailConfig = {
      ...config,
      transport: 'imap',
      imapHost: '127.0.0.1',
      // Nothing listens here: the connect fails at once, with the library's `error` event armed.
      imapPort: 1,
      imapUser: 'u',
      imapPassword: 'p',
      mailbox: 'Ответы',
    };
    const p = startServiceReplyMailPoller({
      config: imap,
      apiBaseUrl: 'http://api.invalid',
      internalToken: 'test',
      log: () => {},
      warn: (_meta, msg) => warnings.push(msg),
      api: stub.api,
    });
    const result = await p.tick();
    expect(result.accepted).toBe(0);
    expect(result.mailboxError).toBeTruthy();
    expect(warnings.join('\n')).toContain('Ящик ответов не читается');
  });
});

describe('the API client of the reply mailbox', () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubFetch = (status: number, body: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
      ),
    );
  const message: ReplyMailSubmission = { account: 'a', uidValidity: 1, uid: 7, size: 10 };

  it('reads the cursor and the answer', async () => {
    stubFetch(200, {
      uidValidity: '5',
      lastUid: 9,
      stuckAttempts: 2,
      stuckUid: 3,
      stuckUidValidity: 5,
    });
    const api = createReplyMailApi('http://api', 'token');
    expect(await api.cursor('a')).toEqual({
      uidValidity: 5,
      lastUid: 9,
      stuckUidValidity: 5,
      stuckUid: 3,
      stuckAttempts: 2,
    });
    stubFetch(200, { outcome: 'existed', status: 'matched', reason: 'ok', lastUid: 12 });
    expect(await api.submit(message)).toEqual({
      outcome: 'existed',
      status: 'matched',
      reason: 'ok',
      lastUid: 12,
    });
  });

  it('takes a 503 and the pause code for a pause, and any other refusal for a refusal', async () => {
    const api = createReplyMailApi('http://api', 'token');
    stubFetch(503, '');
    await expect(api.submit(message)).rejects.toBeInstanceOf(ReplyMailPausedError);
    // A gateway rewrote the status; the code in the body still says it.
    stubFetch(502, { code: 'service_reply_mail_paused' });
    await expect(api.submit(message)).rejects.toBeInstanceOf(ReplyMailPausedError);
    // A 413 is the API's cap on the body: its own error, which the poller answers with an envelope.
    stubFetch(413, { code: 'FST_ERR_CTP_BODY_TOO_LARGE' });
    await expect(api.submit(message)).rejects.toBeInstanceOf(ReplyMailTooLargeError);
    stubFetch(500, { code: 'internal_error' });
    await expect(api.submit(message)).rejects.not.toBeInstanceOf(ReplyMailPausedError);
    await expect(api.submit(message)).rejects.toThrow('500');
    stubFetch(401, '<html>nginx</html>');
    await expect(api.cursor('a')).rejects.toThrow('401');
  });

  it('sends the secret and the reason of an unreadable mailbox with the cursor request', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({}), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await createReplyMailApi('http://api', 'token').cursor('a b', 'не открывается');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      'http://api/internal/service-reply-mail/cursor?account=a+b&mailboxError=%D0%BD%D0%B5+%D0%BE%D1%82%D0%BA%D1%80%D1%8B%D0%B2%D0%B0%D0%B5%D1%82%D1%81%D1%8F',
    );
    expect((init.headers as Record<string, string>)['x-internal-token']).toBe('token');
  });
});

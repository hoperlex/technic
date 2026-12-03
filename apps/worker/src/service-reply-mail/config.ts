import type { DeviceMailConfig } from '../device-mail';

/**
 * The settings of the reply mailbox (ADR 0258), read here and only here.
 *
 * ITS OWN NAMES, `SERVICE_REPLY_MAIL_*`, and not the device mailbox's: that one is hard-wired to
 * `DEVICE_MAIL_*` and reads a different mailbox with different rules (the device mailbox takes
 * every letter of its folder and trusts the sender list; this one takes replies of people). Two
 * mailboxes behind one set of variables would be one mistake in `prod.env` away from reading the
 * devices' folder as replies.
 *
 * The names and defaults must agree with `apps/api/src/config.ts` to the letter where the API reads
 * them as well (the account, the size cap): the account is the key of the cursor.
 */

/**
 * What the poller needs to know. The mailbox factories are the device mailbox's and take its shape,
 * so the settings have that shape too; the fields that mean the same thing keep the same names.
 */
export type ServiceReplyMailConfig = DeviceMailConfig;

/** Why the poller does not start — said in one line at the start of the worker. */
export type ServiceReplyMailDormancy =
  { reason: 'disabled' } | { reason: 'incomplete'; missing: string[] };

function num(raw: string | undefined, fallback: number): number {
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Read as the API reads a flag (`boolFromEnv`): case-insensitive, so the two never disagree. */
function bool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  return raw.toLowerCase() === 'true';
}

export interface ServiceReplyMailSettings {
  config: ServiceReplyMailConfig | null;
  /** Set exactly when `config` is `null`. */
  dormant: ServiceReplyMailDormancy | null;
}

/**
 * Read the settings, and say why there are none when they are not there.
 *
 * DORMANT BY DEFAULT, and silently so: `SERVICE_REPLY_MAIL_ENABLED` is off unless set, because the
 * customer has not granted access to a mailbox yet (02.12.2026) and the worker must start the same
 * way without a word of this in its environment. Enabled with a setting missing is NOT an error
 * either — the worker's job is the queue, and a typo in a mailbox name must not stop it — but it is
 * named (`incomplete`), because «switched on and silent» is the one state nobody can tell from
 * «switched off».
 *
 * THE FOLDER HAS NO DEFAULT, and that is the device mailbox's lesson, not a style choice: the
 * intake downloads EVERY letter of the folder it is given, stores it raw and marks it read. On a
 * shared mailbox a forgotten `INBOX` would carry people's whole correspondence into the storage and
 * into the administrator's list. `INBOX` is a lawful answer, but given aloud.
 */
export function readServiceReplyMailConfig(env: NodeJS.ProcessEnv): ServiceReplyMailSettings {
  if (!bool(env.SERVICE_REPLY_MAIL_ENABLED, false)) {
    return { config: null, dormant: { reason: 'disabled' } };
  }

  const transport = env.SERVICE_REPLY_MAIL_TRANSPORT === 'dir' ? 'dir' : 'imap';
  const dir = env.SERVICE_REPLY_MAIL_DIR ?? '';
  const imapHost = env.SERVICE_REPLY_MAIL_IMAP_HOST ?? '';
  const imapUser = env.SERVICE_REPLY_MAIL_IMAP_USER ?? '';
  const imapPassword = env.SERVICE_REPLY_MAIL_IMAP_PASSWORD ?? '';
  const mailbox = (env.SERVICE_REPLY_MAIL_IMAP_MAILBOX ?? '').trim();

  const missing: string[] = [];
  if (transport === 'dir') {
    if (!dir) missing.push('SERVICE_REPLY_MAIL_DIR');
  } else {
    if (!imapHost) missing.push('SERVICE_REPLY_MAIL_IMAP_HOST');
    if (!imapUser) missing.push('SERVICE_REPLY_MAIL_IMAP_USER');
    if (!imapPassword) missing.push('SERVICE_REPLY_MAIL_IMAP_PASSWORD');
    if (mailbox === '') missing.push('SERVICE_REPLY_MAIL_IMAP_MAILBOX');
  }
  if (missing.length > 0) return { config: null, dormant: { reason: 'incomplete', missing } };

  return {
    dormant: null,
    config: {
      // `||`, not `??`: an EMPTY value takes the default, as the API's `min(1)` schema demands.
      account: env.SERVICE_REPLY_MAIL_ACCOUNT || 'replies',
      transport,
      dir,
      imapHost,
      imapPort: num(env.SERVICE_REPLY_MAIL_IMAP_PORT, 993),
      // true is implicit TLS (993); false is STARTTLS on 143. Neither value allows a cleartext
      // session: the mailbox password crosses the network either way.
      imapSecure: bool(env.SERVICE_REPLY_MAIL_IMAP_SECURE, true),
      imapUser,
      imapPassword,
      mailbox,
      processedMailbox: env.SERVICE_REPLY_MAIL_IMAP_PROCESSED_MAILBOX ?? '',
      pollIntervalMs: num(env.SERVICE_REPLY_MAIL_POLL_INTERVAL_MS, 300_000),
      batch: num(env.SERVICE_REPLY_MAIL_BATCH, 50),
      // Above the device mailbox's five megabytes on purpose: a contractor's invoice or act is a
      // scan of a few megabytes, and mail servers allow twenty and more.
      maxSizeBytes: num(env.SERVICE_REPLY_MAIL_MAX_SIZE_BYTES, 20_971_520),
    },
  };
}

/** The line the worker prints at start for a poller that does not run. */
export function describeDormancy(dormant: ServiceReplyMailDormancy): string {
  return dormant.reason === 'disabled'
    ? 'Приём ответов по почте выключен: SERVICE_REPLY_MAIL_ENABLED не true'
    : `Приём ответов по почте включён, но не настроен, не хватает: ${dormant.missing.join(', ')}`;
}

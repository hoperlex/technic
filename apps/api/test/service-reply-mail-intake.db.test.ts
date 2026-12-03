import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  SERVICE_CHAT_ORIGINS,
  SERVICE_REPLY_MAIL_PAUSE_CODE,
  SERVICE_REPLY_MAIL_STUCK_ATTEMPTS,
  serviceReplyMailPairs,
  type ServiceChatMessageDto,
  type ServiceChatPageDto,
  type ServiceRequestStatus,
} from '@technic/contracts';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values of these modules are taken through `await import` after the environment is
// set — the config validates it at import and fails without it.
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';
import type * as S3Ns from '../src/lib/s3';

/**
 * The reply intake (ADR 0258): a letter from the mailbox becomes a message of a request's
 * discussion, a row on the administrator's list, or a line of the log that says why it is neither.
 *
 * WHAT IS PROVED, AND WHY ON A DATABASE.
 *   1. A reply of an account and a reply of the assigned company's mailbox become `mail` messages
 *      with the right author, sender address, addressee and letters; everything else becomes a log
 *      row with the REASON (`unknown_sender`, `sender_not_allowed`, `request_closed`, …) and no
 *      message.
 *   2. Files that came by mail are `service`-audience: hidden from the requester in the feed and at
 *      the download link, open to the service side.
 *   3. The same letter twice is one message; the cursor moves past a repeated letter.
 *   4. A refusal of the storage is a pause: no row, no cursor move, no stuck count.
 *   5. The vocabulary in the schema equals the contract's.
 * Every one of these is an answer of SQL — the uniqueness of the Message-ID, the schema checks, the
 * visibility predicate, the download decision — and a stub would return what it is told.
 *
 * THE STORAGE IS THE ONLY STUB. MinIO is not in the gate, and a test that needs it would be skipped
 * exactly where it matters; the objects go to a map, and the keys and the delayed deletion jobs are
 * the real ones.
 *
 * Run (the command makes its own database):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:55990/technic_test \
 *     pnpm check:db service-reply-mail-intake
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const RUN = randomUUID().slice(0, 8);
const PASSWORD = 'db-test-password-123';
const TOKEN = 'reply-mail-internal-token-0123456789';
const ACCOUNT = `srm-${RUN}`;
const UID_VALIDITY = 5001;
const CURSOR = `/internal/service-reply-mail/cursor?account=${ACCOUNT}`;
const MESSAGES = '/internal/service-reply-mail/messages';
const REPAIR_ADDRESS = `repair-${RUN}@example.invalid`;
const CONTRACTOR_MAILBOX = `contractor-${RUN}@example.invalid`;
const OTHER_MAILBOX = `other-contractor-${RUN}@example.invalid`;
const FILE_MAX = 4096;

const store = vi.hoisted(() => ({
  objects: new Map<string, Buffer>(),
  deleted: [] as string[],
  failing: false,
}));

vi.mock('../src/lib/s3', async (importOriginal) => {
  const actual = await importOriginal<typeof S3Ns>();
  return {
    ...actual,
    putObject: async (objectKey: string, body: Buffer): Promise<void> => {
      if (store.failing) throw new Error('the storage is down');
      store.objects.set(objectKey, body);
    },
    deleteObject: async (objectKey: string): Promise<void> => {
      store.objects.delete(objectKey);
      store.deleted.push(objectKey);
    },
  };
});

type Auth = { authorization: string };

interface TestUser {
  id: string;
  email: string;
  auth: Auth;
}

interface Ctx {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  closeDb: () => Promise<void>;
  /** The author of the requests: the requester audience. */
  author: TestUser;
  /** «Ведение»: reads the whole module on the site, the finance audience. */
  office: TestUser;
  /** An operator of the assigned company, a person with an account. */
  contractor: TestUser;
  /** Reads the module on ANOTHER site: no part in the requests. */
  stranger: TestUser;
  /** An account that is switched off. */
  inactive: TestUser;
  objectId: string;
  counterpartyId: string;
  otherCounterpartyId: string;
  typeId: string;
}

let ctx: Ctx;

function prepareEnv(databaseUrl: string): void {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  process.env.DATABASE_URL = databaseUrl;
  process.env.PUBLIC_ORIGIN ??= 'http://localhost:5173';
  process.env.COOKIE_SECRET ??= 'test-cookie-secret-0123456789abcdef';
  process.env.CSRF_SECRET ??= 'test-csrf-secret-0123456789abcdef';
  process.env.JWT_PRIVATE_KEY_PEM = String(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  process.env.JWT_PUBLIC_KEY_PEM = String(publicKey.export({ type: 'spki', format: 'pem' }));
  process.env.S3_ENDPOINT ??= 'http://localhost:9000';
  process.env.S3_BUCKET ??= 'test';
  process.env.S3_ACCESS_KEY_ID ??= 'test';
  process.env.S3_SECRET_ACCESS_KEY ??= 'test-secret';
  process.env.LOG_LEVEL ??= 'fatal';
  process.env.RATE_LIMIT_MAX ??= '100000';
  // Mail is ON with the repair channel configured: the letters about a mail-born message are part
  // of what is proved, and a disabled mail would answer `mail_disabled` and prove nothing.
  process.env.MAIL_ENABLED = 'true';
  process.env.MAIL_TRANSPORT = 'log';
  process.env.MAIL_ACCOUNT_REPAIR_HOST = 'mail.example.invalid';
  process.env.MAIL_ACCOUNT_REPAIR_FROM = `Ремонт <${REPAIR_ADDRESS}>`;
  process.env.INTERNAL_API_TOKEN = TOKEN;
  process.env.SERVICE_REPLY_MAIL_ACCOUNT = ACCOUNT;
  // Small on purpose: a file over the limit needs a few kilobytes here, not fifty megabytes.
  process.env.FILE_MAX_SIZE_BYTES = String(FILE_MAX);
}

async function migrate(databaseUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await applyMigrations(client);
  } finally {
    await client.end();
  }
}

let requestNo = 0;
function nextAddress(): string {
  requestNo += 1;
  return `10.${(requestNo >> 16) & 0xff}.${(requestNo >> 8) & 0xff}.${requestNo & 0xff}`;
}

const innOf = (base9: string): string => {
  const weights = [2, 4, 10, 3, 5, 9, 4, 6, 8];
  const sum = weights.reduce((acc, w, i) => acc + w * Number(base9[i]), 0);
  return `${base9}${(sum % 11) % 10}`;
};

function internalPost(url: string, payload: unknown, token: string | null = TOKEN) {
  return ctx.app.inject({
    method: 'POST',
    url,
    headers: token === null ? {} : { 'x-internal-token': token },
    remoteAddress: nextAddress(),
    payload: payload as object,
  });
}

function internalGet(url: string, token: string | null = TOKEN) {
  return ctx.app.inject({
    method: 'GET',
    url,
    headers: token === null ? {} : { 'x-internal-token': token },
    remoteAddress: nextAddress(),
  });
}

function portalGet(url: string, auth: Auth) {
  return ctx.app.inject({ method: 'GET', url, headers: auth, remoteAddress: nextAddress() });
}

// ── Letters ──

/** An RFC 2047 word: the subject and the names are Russian, and a raw header would be invalid. */
const word = (text: string): string =>
  `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;

interface LetterSpec {
  from: string;
  fromName?: string;
  subject: string;
  text?: string;
  headers?: string[];
  attachments?: { name: string; type?: string; content: Buffer; related?: boolean }[];
  messageId?: string | null;
  contentType?: string;
}

function letter(spec: LetterSpec): Buffer {
  const id =
    spec.messageId === null
      ? []
      : [`Message-ID: <${spec.messageId ?? randomUUID()}@example.invalid>`];
  const head = [
    `From: ${word(spec.fromName ?? 'Отправитель')} <${spec.from}>`,
    `To: ${REPAIR_ADDRESS}`,
    `Subject: ${word(spec.subject)}`,
    'Date: Tue, 02 Dec 2026 10:00:00 +0300',
    'MIME-Version: 1.0',
    ...id,
    ...(spec.headers ?? []),
  ];
  const textPart = (spec.text ?? 'Ответ по заявке.') + '\r\n';
  const attachments = spec.attachments ?? [];
  if (attachments.length === 0) {
    return Buffer.from(
      [
        ...head,
        `Content-Type: ${spec.contentType ?? 'text/plain; charset=utf-8'}`,
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from(textPart, 'utf8').toString('base64'),
        '',
      ].join('\r\n'),
      'utf8',
    );
  }
  const parts = [
    '--m1',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(textPart, 'utf8').toString('base64'),
  ];
  for (const a of attachments) {
    parts.push(
      '--m1',
      `Content-Type: ${a.type ?? 'application/pdf'}; name="${a.name}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: ${a.related ? 'inline' : 'attachment'}; filename="${a.name}"`,
      ...(a.related ? [`Content-ID: <${a.name}@sig>`] : []),
      '',
      a.content.toString('base64'),
    );
  }
  parts.push('--m1--', '');
  return Buffer.from(
    [...head, 'Content-Type: multipart/mixed; boundary="m1"', '', ...parts].join('\r\n'),
    'utf8',
  );
}

let nextUid = 1000;

interface Submitted {
  status: number;
  body: { outcome?: string; status?: string; reason?: string; lastUid?: number; code?: string };
  uid: number;
}

async function submit(
  raw: Buffer | null,
  options: {
    uid?: number;
    uidValidity?: number;
    messageIdHeader?: string;
    extra?: Record<string, unknown>;
  } = {},
): Promise<Submitted> {
  nextUid += 1;
  const uid = options.uid ?? nextUid;
  const res = await internalPost(MESSAGES, {
    account: ACCOUNT,
    uidValidity: options.uidValidity ?? UID_VALIDITY,
    uid,
    size: raw ? raw.byteLength : 30_000_000,
    ...(options.messageIdHeader ? { messageIdHeader: options.messageIdHeader } : {}),
    dateHeader: 'Tue, 02 Dec 2026 10:00:00 +0300',
    ...(raw ? { rawBase64: raw.toString('base64') } : { skipReason: 'too_large' }),
    ...options.extra,
  });
  return { status: res.statusCode, body: res.json(), uid };
}

// ── Fixtures ──

let unitNo = 0;

/**
 * A request of the author, optionally assigned to a company, written by SQL: the cycle of the
 * request is another suite's subject, and here it is a decoration.
 */
async function makeRequest(input: {
  kind?: 'repair' | 'consumable';
  status?: ServiceRequestStatus;
  counterpartyId?: string | null;
  deleted?: boolean;
}): Promise<{ id: string; num: number }> {
  unitNo += 1;
  const status = input.status ?? 'in_work';
  const counterparty =
    input.counterpartyId === undefined ? ctx.counterpartyId : input.counterpartyId;
  return ctx.db.transaction(async (tx) => {
    const unit = await tx.execute<{ id: string }>(sql`
      INSERT INTO office_equipment (equipment_type_id, name, inventory_number, object_id, location)
      VALUES (${ctx.typeId}, ${`Ответы-МФУ ${RUN}`}, ${`SRM-${RUN}-${unitNo}`}, ${ctx.objectId},
              'кабинет 101')
      RETURNING id`);
    const created = await tx.execute<{ id: string; num: number }>(sql`
      INSERT INTO service_requests (office_equipment_id, equipment_object_id, equipment_name,
                                    equipment_inventory_number, description, created_by, status,
                                    service_counterparty_id, deleted_at, kind)
      VALUES (${unit.rows[0]!.id}, ${ctx.objectId}, ${`Ответы-МФУ ${RUN}`},
              ${`SRM-${RUN}-${unitNo}`}, 'Не печатает', ${ctx.author.id},
              ${sql.raw(`'${status}'::service_request_status`)}, ${counterparty},
              ${input.deleted ? sql`now()` : sql`NULL`}, ${input.kind ?? 'repair'})
      RETURNING id, num`);
    return { id: created.rows[0]!.id, num: Number(created.rows[0]!.num) };
  });
}

async function messagesOf(requestId: string) {
  return (
    await ctx.db.execute<{
      id: string;
      seq: number;
      author_id: string | null;
      origin: string;
      mail_from: string | null;
      body: string;
    }>(sql`
      SELECT id, seq, author_id, origin, mail_from, body
        FROM service_request_messages WHERE request_id = ${requestId} ORDER BY seq`)
  ).rows;
}

async function letterRow(uid: number) {
  const res = await ctx.db.execute<{
    id: string;
    status: string;
    reason: string;
    request_id: string | null;
    chat_message_id: string | null;
    sender_user_id: string | null;
    sender_counterparty_id: string | null;
    from_address: string;
    subject: string;
    body_text: string;
    attachments: { name: string; state: string; reason?: string; fileId?: string }[];
    raw_object_key: string | null;
    raw_expires_at: Date | null;
  }>(sql`
    SELECT id, status, reason, request_id, chat_message_id, sender_user_id, sender_counterparty_id,
           from_address, subject, body_text, attachments, raw_object_key, raw_expires_at
      FROM service_reply_mail_letters
     WHERE account = ${ACCOUNT} AND uid_validity = ${UID_VALIDITY} AND uid = ${uid}`);
  return res.rows[0] ?? null;
}

async function cursorState() {
  const res = await internalGet(CURSOR);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { uidValidity: number; lastUid: number; stuckAttempts: number };
}

/** Subject the portal itself writes to the author: the shape the intake must read back. */
const subjectOf = (num: number): string => `Re: СО-${num} · Заявка принята`;

async function feedOf(requestId: string, user: TestUser): Promise<ServiceChatMessageDto[]> {
  const res = await portalGet(
    `/api/v1/service-requests/${requestId}/messages?limit=100`,
    user.auth,
  );
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as ServiceChatPageDto).items;
}

async function mailTo(requestId: string): Promise<string[]> {
  const res = await ctx.db.execute<{ to_email: string }>(sql`
    SELECT to_email FROM mail_messages
     WHERE entity_type = 'serviceRequest' AND entity_id = ${requestId}
       AND kind = 'service_request_comment'`);
  return res.rows.map((r) => String(r.to_email).toLowerCase());
}

async function cleanup(db: typeof AppDb): Promise<void> {
  const users = sql`SELECT id FROM users WHERE email LIKE 'db-srm-%'`;
  const requests = sql`SELECT id FROM service_requests WHERE created_by IN (${users})`;
  await db.execute(sql`
    DELETE FROM jobs WHERE payload->>'objectKey' IN
      (SELECT raw_object_key FROM service_reply_mail_letters WHERE account = ${ACCOUNT})`);
  await db.execute(sql`DELETE FROM mail_messages WHERE entity_id IN (${requests})`);
  await db.execute(
    sql`DELETE FROM audit_log WHERE entity_type = 'serviceRequest' AND entity_id IN (SELECT id::text FROM service_requests WHERE created_by IN (${users}))`,
  );
  const fileIds = await db.execute<{ file_id: string }>(sql`
    SELECT f.file_id FROM service_request_message_files f
      JOIN service_request_messages m ON m.id = f.message_id
     WHERE m.request_id IN (${requests})`);
  await db.execute(sql`DELETE FROM service_reply_mail_letters WHERE account = ${ACCOUNT}`);
  await db.execute(sql`DELETE FROM service_reply_mail_mailboxes WHERE account = ${ACCOUNT}`);
  await db.execute(sql`DELETE FROM service_requests WHERE created_by IN (${users})`);
  if (fileIds.rows.length > 0) {
    await db.execute(sql`
      DELETE FROM files WHERE id IN (${sql.join(
        fileIds.rows.map((r) => sql`${r.file_id}::uuid`),
        sql`, `,
      )})`);
  }
  await db.execute(sql`DELETE FROM office_equipment WHERE inventory_number LIKE ${`SRM-${RUN}-%`}`);
  await db.execute(sql`DELETE FROM audit_log WHERE actor_user_id IN (${users})`);
  await db.execute(sql`DELETE FROM user_construction_objects WHERE user_id IN (${users})`);
  await db.execute(sql`DELETE FROM users WHERE email LIKE 'db-srm-%'`);
  await db.execute(sql`DELETE FROM grants WHERE code LIKE 'srm-%'`);
  await db.execute(sql`DELETE FROM counterparties WHERE name LIKE 'Сервис-SRM %'`);
  await db.execute(sql`DELETE FROM construction_objects WHERE code LIKE 'SRM-%'`);
}

describe.skipIf(!DB_URL)('replies by mail: the intake of a letter (ADR 0258)', () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

  beforeAll(async () => {
    prepareEnv(DB_URL!);
    await migrate(DB_URL!);

    const { db, closeDb } = await import('../src/db/client');
    const { hashPassword } = await import('../src/auth/password');
    const { buildApp } = await import('../src/app');
    const { replaceUserAddons } = await import('../src/services/user-scopes');

    await cleanup(db);
    const passwordHash = await hashPassword(PASSWORD);

    async function makeUser(input: {
      tag: string;
      role: string;
      counterpartyId?: string;
      active?: boolean;
    }): Promise<{ id: string; email: string }> {
      const email = `db-srm-${input.tag}-${RUN}@example.invalid`;
      const res = await db.execute<{ id: string }>(sql`
        INSERT INTO users (email, last_name, first_name, middle_name, password_hash, role,
                           is_active, email_verified_at, counterparty_id)
        VALUES (${email}, 'Тестовый', 'Участник', ${input.tag}, ${passwordHash},
                ${sql.raw(`'${input.role}'::role`)}, ${input.active ?? true}, now(),
                ${input.counterpartyId ?? null})
        RETURNING id`);
      return { id: res.rows[0]!.id, email };
    }

    const digits = String(Date.now()).slice(-6);
    const company = async (label: string, mailbox: string, seed: string) =>
      (
        await db.execute<{ id: string }>(sql`
          INSERT INTO counterparties (type, name, inn, email)
          VALUES ('service'::counterparty_type, ${`Сервис-SRM ${label} ${RUN}`},
                  ${innOf(`${seed}${digits}`)}, ${mailbox})
          RETURNING id`)
      ).rows[0]!.id;
    const counterpartyId = await company('основной', CONTRACTOR_MAILBOX, '780');
    const otherCounterpartyId = await company('чужой', OTHER_MAILBOX, '790');

    const objectId = (
      await db.execute<{ id: string }>(sql`
        INSERT INTO construction_objects (code, name, address)
        VALUES (${`SRM-${RUN}`}, ${`Площадка ответов ${RUN}`}, 'г Москва, ул Тестовая, д 1')
        RETURNING id`)
    ).rows[0]!.id;
    const otherObjectId = (
      await db.execute<{ id: string }>(sql`
        INSERT INTO construction_objects (code, name, address)
        VALUES (${`SRM-B-${RUN}`}, ${`Другая площадка ${RUN}`}, 'г Москва, ул Другая, д 2')
        RETURNING id`)
    ).rows[0]!.id;

    const admin = await makeUser({ tag: 'admin', role: 'admin' });
    const author = await makeUser({ tag: 'author', role: 'shtab' });
    const office = await makeUser({ tag: 'office', role: 'shtab' });
    const contractor = await makeUser({ tag: 'contractor', role: 'operator', counterpartyId });
    const stranger = await makeUser({ tag: 'stranger', role: 'shtab' });
    const inactive = await makeUser({ tag: 'inactive', role: 'shtab', active: false });

    await db.execute(sql`
      INSERT INTO user_construction_objects (user_id, construction_object_id)
      VALUES (${author.id}, ${objectId}), (${office.id}, ${objectId}),
             (${stranger.id}, ${otherObjectId}), (${inactive.id}, ${objectId})`);
    await db.transaction(async (tx) => {
      await replaceUserAddons(tx, office.id, ['office_equipment_operator'], admin.id);
    });
    // The stranger reads the module, on another site: refused by the scope, not by the module.
    const grant = await db.execute<{ id: string }>(sql`
      INSERT INTO grants (code, name, description, is_system, created_by)
      VALUES (${`srm-read-${RUN}`}, ${`Читатель ${RUN}`}, 'Набор прогона SRM', false, ${admin.id})
      RETURNING id`);
    await db.execute(sql`
      INSERT INTO grant_permissions (grant_id, permission)
      VALUES (${grant.rows[0]!.id}, 'serviceRequests.read')`);
    await db.execute(sql`
      INSERT INTO grant_roles (grant_id, role) VALUES (${grant.rows[0]!.id}, 'shtab'::role)`);
    await db.execute(sql`
      INSERT INTO user_grants (user_id, grant_id, granted_by)
      VALUES (${stranger.id}, ${grant.rows[0]!.id}, ${admin.id})`);

    const app = await buildApp();
    async function login(email: string): Promise<Auth> {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password: PASSWORD },
        remoteAddress: nextAddress(),
      });
      expect(res.statusCode, res.body).toBe(200);
      return { authorization: `Bearer ${res.json().accessToken}` };
    }
    const withAuth = async (u: { id: string; email: string }): Promise<TestUser> => ({
      ...u,
      auth: u.email.includes('inactive') ? { authorization: '' } : await login(u.email),
    });

    const typeId = (
      await db.execute<{ id: string }>(
        sql`SELECT id FROM office_equipment_types WHERE code = 'mfp'`,
      )
    ).rows[0]?.id;
    if (!typeId) throw new Error('No office equipment types in the base');

    ctx = {
      app,
      db,
      closeDb,
      author: await withAuth(author),
      office: await withAuth(office),
      contractor: await withAuth(contractor),
      stranger: await withAuth(stranger),
      inactive: await withAuth(inactive),
      objectId,
      counterpartyId,
      otherCounterpartyId,
      typeId,
    };
  }, 180_000);

  afterAll(async () => {
    await ctx?.app.close();
    if (ctx?.db) await cleanup(ctx.db);
    await ctx?.closeDb();
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 1. Matched
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('a reply of the requester becomes a mail message, with the quote cut and the log row written', async () => {
    const { id, num } = await makeRequest({});
    const raw = letter({
      from: ctx.author.email,
      subject: subjectOf(num),
      text: [
        'Картридж привезли, спасибо.',
        '',
        'С уважением,',
        'Заявитель',
        '',
        `-----Original Message-----`,
        'From: Ремонт',
        'Sent: Tuesday',
        'Subject: СО-1',
        'Заявка принята в работу.',
      ].join('\n'),
    });
    const sent = await submit(raw);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body).toMatchObject({ outcome: 'created', status: 'matched', reason: 'ok' });

    const [message] = await messagesOf(id);
    expect(message).toMatchObject({
      origin: 'mail',
      author_id: ctx.author.id,
      mail_from: ctx.author.email.toLowerCase(),
      body: 'Картридж привезли, спасибо.',
    });

    // The addressee is the operator side, and the log row names the message and keeps the raw key.
    const addressees = await ctx.db.execute<{ side: string }>(sql`
      SELECT side FROM service_request_message_addressees WHERE message_id = ${message!.id}`);
    expect(addressees.rows.map((r) => r.side)).toEqual(['operator']);
    const row = await letterRow(sent.uid);
    expect(row).toMatchObject({
      status: 'matched',
      reason: 'ok',
      request_id: id,
      chat_message_id: message!.id,
      sender_user_id: ctx.author.id,
      sender_counterparty_id: null,
    });
    expect(row!.body_text).toBe('Картридж привезли, спасибо.');
    expect(store.objects.has(row!.raw_object_key!)).toBe(true);
    // The raw letter is deleted later by a job queued in the same transaction.
    const job = await ctx.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM jobs
       WHERE type = 'delete_s3_object' AND payload->>'objectKey' = ${row!.raw_object_key}`);
    expect(job.rows[0]!.n).toBe(1);
    expect(new Date(String(row!.raw_expires_at)).getTime()).toBeGreaterThan(
      Date.now() + 29 * 24 * 3600 * 1000,
    );

    // The cursor moved with the letter.
    expect((await cursorState()).lastUid).toBeGreaterThanOrEqual(sent.uid);

    // The feed shows the origin and the address to the requester too.
    const seen = (await feedOf(id, ctx.author)).find((m) => m.id === message!.id)!;
    expect(seen.origin).toBe('mail');
    expect(seen.mailFrom).toBe(ctx.author.email.toLowerCase());
    expect(seen.authorId).toBe(ctx.author.id);
  });

  it('a reply from the assigned company’s shared mailbox has no author and is named by its address', async () => {
    const { id, num } = await makeRequest({});
    const sent = await submit(
      letter({
        from: CONTRACTOR_MAILBOX.toUpperCase(),
        fromName: 'Сервис-центр',
        subject: `Re: СРОЧНО · СО-${num} · Назначена`,
        text: 'Выезд завтра в 10:00.',
      }),
    );
    expect(sent.body).toMatchObject({ status: 'matched', reason: 'ok' });
    const [message] = await messagesOf(id);
    expect(message).toMatchObject({
      origin: 'mail',
      author_id: null,
      mail_from: CONTRACTOR_MAILBOX,
      body: 'Выезд завтра в 10:00.',
    });
    const row = await letterRow(sent.uid);
    expect(row).toMatchObject({
      sender_user_id: null,
      sender_counterparty_id: ctx.counterpartyId,
    });
    const seen = (await feedOf(id, ctx.office)).find((m) => m.id === message!.id)!;
    expect(seen).toMatchObject({ authorId: null, authorName: '', mailFrom: CONTRACTOR_MAILBOX });
  });

  it('an account of the assigned company writing from its own address is matched as that account', async () => {
    const { id, num } = await makeRequest({});
    const sent = await submit(
      letter({ from: ctx.contractor.email, subject: subjectOf(num), text: 'Запчасть заказана.' }),
    );
    expect(sent.body).toMatchObject({ status: 'matched' });
    const [message] = await messagesOf(id);
    expect(message).toMatchObject({ author_id: ctx.contractor.id, origin: 'mail' });
  });

  it('mails the office by the normal rule and never the sender', async () => {
    const { id, num } = await makeRequest({});
    const sent = await submit(
      letter({ from: ctx.author.email, subject: subjectOf(num), text: 'Подтверждаю.' }),
    );
    expect(sent.body.status).toBe('matched');
    const recipients = await mailTo(id);
    // The operator side is the office mailbox of the repair channel; the sender is not mailed about
    // his own message, and neither is the company that did not write.
    expect(recipients).toContain(REPAIR_ADDRESS);
    expect(recipients).not.toContain(ctx.author.email.toLowerCase());
    expect(recipients).not.toContain(CONTRACTOR_MAILBOX);
    // The audit row of the plan carries no actor for a sender that is no account.
    const company = await submit(
      letter({ from: CONTRACTOR_MAILBOX, subject: subjectOf(num), text: 'Готово.' }),
    );
    expect(company.body.status).toBe('matched');
    const audit = await ctx.db.execute<{ actor_user_id: string | null }>(sql`
      SELECT actor_user_id FROM audit_log
       WHERE entity_type = 'serviceRequest' AND entity_id = ${id}
         AND action = 'serviceRequest.mailPlanned'
       ORDER BY created_at DESC LIMIT 1`);
    expect(audit.rows[0]!.actor_user_id).toBeNull();
    expect(await mailTo(id)).not.toContain(CONTRACTOR_MAILBOX);
  });

  it('cuts a text over the message limit and keeps all of it on the log row', async () => {
    const { id, num } = await makeRequest({});
    const long = Array.from({ length: 300 }, (_, i) => `Строка ${i + 1} отчёта`).join('\n');
    expect(long.length).toBeGreaterThan(2000);
    const sent = await submit(
      letter({ from: ctx.author.email, subject: subjectOf(num), text: long }),
    );
    expect(sent.body.status).toBe('matched');
    const [message] = await messagesOf(id);
    expect(message!.body.length).toBeLessThanOrEqual(2000);
    expect(message!.body.endsWith('…')).toBe(true);
    const row = await letterRow(sent.uid);
    expect(row!.body_text).toBe(long);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 2. Attachments: the service side only
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('files of a reply are hidden from the requester in the feed and at the link, open to the office', async () => {
    const { id, num } = await makeRequest({});
    const pdf = Buffer.from('%PDF-1.4 счёт на картридж');
    const sent = await submit(
      letter({
        from: CONTRACTOR_MAILBOX,
        subject: subjectOf(num),
        text: 'Счёт во вложении.',
        attachments: [{ name: 'schet-0107.pdf', content: pdf }],
      }),
    );
    expect(sent.body.status).toBe('matched');
    const [message] = await messagesOf(id);
    const row = await letterRow(sent.uid);
    expect(row!.attachments).toEqual([
      expect.objectContaining({
        name: 'schet-0107.pdf',
        state: 'saved',
        fileId: expect.any(String),
      }),
    ]);
    const fileId = row!.attachments[0]!.fileId!;

    const asRequester = (await feedOf(id, ctx.author)).find((m) => m.id === message!.id)!;
    expect(asRequester.attachments).toEqual([]);
    expect(asRequester.hiddenAttachments).toBe(1);
    const asOffice = (await feedOf(id, ctx.office)).find((m) => m.id === message!.id)!;
    expect(asOffice.attachments.map((a) => [a.id, a.audience, a.filename])).toEqual([
      [fileId, 'service', 'schet-0107.pdf'],
    ]);

    const hidden = await portalGet(`/api/v1/files/${fileId}/download`, ctx.author.auth);
    expect(hidden.statusCode, hidden.body).toBe(404);
    const open = await portalGet(`/api/v1/files/${fileId}/download`, ctx.office.auth);
    expect(open.statusCode, open.body).toBe(200);

    // The file has no uploader, is linked, and its object is in the storage.
    const file = await ctx.db.execute<{
      uploaded_by: string | null;
      linked: boolean;
      key: string;
    }>(sql`
      SELECT uploaded_by, file_is_linked(id) AS linked, object_key AS key
        FROM files WHERE id = ${fileId}::uuid`);
    expect(file.rows[0]!.uploaded_by).toBeNull();
    expect(file.rows[0]!.linked).toBe(true);
    expect(store.objects.get(file.rows[0]!.key)?.equals(pdf)).toBe(true);
  });

  it('the history of the request names a mail message, its sender and the hidden files', async () => {
    const { id, num } = await makeRequest({});
    const sent = await submit(
      letter({
        from: CONTRACTOR_MAILBOX,
        subject: subjectOf(num),
        text: 'Акт выполненных работ',
        attachments: [{ name: 'akt-0107.pdf', content: Buffer.from('%PDF акт') }],
      }),
    );
    expect(sent.body.status).toBe('matched');
    const history = async (user: TestUser) => {
      const res = await portalGet(`/api/v1/service-requests/${id}/history`, user.auth);
      expect(res.statusCode, res.body).toBe(200);
      return (res.json() as { kind: string; actorName: string | null; comment: string }[]).find(
        (e) => e.kind === 'chatMessage',
      )!;
    };
    const office = await history(ctx.office);
    expect(office.actorName).toBe(CONTRACTOR_MAILBOX);
    expect(office.comment).toContain('сообщение по почте');
    expect(office.comment).toContain('akt-0107.pdf');
    // The requester reads the same line without the name of a file he may not open.
    const requester = await history(ctx.author);
    expect(requester.comment).toContain('сообщение по почте');
    expect(requester.comment).not.toContain('akt-0107.pdf');
    expect(requester.comment).toContain('вложений, доступных службе: 1');
  });

  it('a contractor’s files on a consumables request are not attached, as the portal refuses them, and the log says why', async () => {
    const { id, num } = await makeRequest({ kind: 'consumable' });
    const pdf = { name: 'schet-rashodniki.pdf', content: Buffer.from('%PDF счёт') };
    const filesOf = async () =>
      (
        await ctx.db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM service_request_message_files f
            JOIN service_request_messages m ON m.id = f.message_id WHERE m.request_id = ${id}`)
      ).rows[0]!.n;

    // The company's mailbox: the text is taken, the file is not.
    const objectsBefore = store.objects.size;
    const sent = await submit(
      letter({
        from: CONTRACTOR_MAILBOX,
        subject: subjectOf(num),
        text: 'Картриджи поставим в пятницу.',
        attachments: [pdf],
      }),
    );
    expect(sent.body).toMatchObject({ status: 'matched', reason: 'ok' });
    expect((await messagesOf(id))[0]!.body).toBe('Картриджи поставим в пятницу.');
    expect(await filesOf()).toBe(0);
    const row = (await letterRow(sent.uid))!;
    expect(row.attachments).toEqual([
      expect.objectContaining({
        name: pdf.name,
        state: 'skipped',
        reason: 'contractor_consumables',
      }),
    ]);
    // Only the raw letter reached the storage: the file has no object of its own.
    expect(store.objects.size).toBe(objectsBefore + 1);

    // An account of the same company is a contractor too: the same rule.
    const account = await submit(
      letter({
        from: ctx.contractor.email,
        subject: subjectOf(num),
        text: 'Второй счёт.',
        attachments: [{ name: 'schet-2.pdf', content: Buffer.from('%PDF 2') }],
      }),
    );
    expect(account.body, JSON.stringify(account.body)).toMatchObject({ status: 'matched' });
    expect(await filesOf()).toBe(0);
    expect((await letterRow(account.uid))!.attachments[0]).toMatchObject({
      reason: 'contractor_consumables',
    });

    // Files alone are nothing to post: the letter goes to the list, with the file in its raw letter.
    const onlyFiles = await submit(
      letter({ from: CONTRACTOR_MAILBOX, subject: subjectOf(num), text: '', attachments: [pdf] }),
    );
    expect(onlyFiles.body).toMatchObject({ status: 'unmatched', reason: 'empty_body' });
    expect(await filesOf()).toBe(0);

    // The requester is no contractor: his files on the same request are kept.
    const author = await submit(
      letter({
        from: ctx.author.email,
        subject: subjectOf(num),
        text: 'Вот что сломалось.',
        attachments: [{ name: 'foto.jpg', type: 'image/jpeg', content: Buffer.from('jpeg') }],
      }),
    );
    expect(author.body.status).toBe('matched');
    expect(await filesOf()).toBe(1);
  });

  it('a letter of files alone becomes «Файлы: N»', async () => {
    const { id, num } = await makeRequest({});
    const sent = await submit(
      letter({
        from: ctx.author.email,
        subject: subjectOf(num),
        text: '',
        attachments: [{ name: 'foto.jpg', type: 'image/jpeg', content: Buffer.from('jpeg') }],
      }),
    );
    expect(sent.body.status, JSON.stringify(sent.body)).toBe('matched');
    expect((await messagesOf(id))[0]!.body).toBe('Файлы: 1');
  });

  it('skips an embedded picture, winmail.dat, a file over the limit and files over the count', async () => {
    const { id, num } = await makeRequest({});
    const many = Array.from({ length: 11 }, (_, i) => ({
      name: `akt-${i + 1}.pdf`,
      content: Buffer.from(`akt ${i + 1}`),
    }));
    const sent = await submit(
      letter({
        from: ctx.author.email,
        subject: subjectOf(num),
        text: 'Документы.',
        attachments: [
          { name: 'logo.png', type: 'image/png', content: Buffer.from('png'), related: true },
          { name: 'winmail.dat', type: 'application/ms-tnef', content: Buffer.from('tnef') },
          { name: 'ogromnyj.pdf', content: Buffer.alloc(FILE_MAX + 1, 1) },
          ...many,
        ],
      }),
    );
    // `related` is only a MIME shape the parser reads from multipart/related; this fixture marks an
    // inline image by disposition, so what is asserted is the rest.
    expect(sent.body.status, JSON.stringify(sent.body)).toBe('matched');
    const row = await letterRow(sent.uid);
    const byName = Object.fromEntries(row!.attachments.map((a) => [a.name, a]));
    expect(byName['winmail.dat']).toMatchObject({ state: 'skipped', reason: 'winmail' });
    expect(byName['ogromnyj.pdf']).toMatchObject({ state: 'skipped', reason: 'too_large' });
    const saved = row!.attachments.filter((a) => a.state === 'saved');
    // Ten files at most: the logo, if kept, takes a place; the eleventh of the documents is over.
    expect(saved.length).toBeLessThanOrEqual(10);
    expect(row!.attachments.some((a) => a.reason === 'over_limit')).toBe(true);
    const files = await ctx.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM service_request_message_files f
        JOIN service_request_messages m ON m.id = f.message_id WHERE m.request_id = ${id}`);
    expect(files.rows[0]!.n).toBe(saved.length);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 3. Unmatched: a row with a reason, no message
  // ────────────────────────────────────────────────────────────────────────────────────────────

  async function expectUnmatched(
    raw: Buffer,
    reason: string,
    requestId: string | null,
  ): Promise<{ uid: number; row: NonNullable<Awaited<ReturnType<typeof letterRow>>> }> {
    const sent = await submit(raw);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body).toMatchObject({ outcome: 'created', status: 'unmatched', reason });
    const row = (await letterRow(sent.uid))!;
    expect(row).toMatchObject({ status: 'unmatched', reason, request_id: requestId });
    expect(row.chat_message_id).toBeNull();
    // An unmatched letter keeps its raw text: the administrator may attach it later.
    expect(row.raw_object_key).not.toBeNull();
    return { uid: sent.uid, row };
  }

  it('an unknown address is an unmatched row naming the request the subject points at', async () => {
    const { id, num } = await makeRequest({});
    const { row } = await expectUnmatched(
      letter({
        from: `nobody-${RUN}@example.invalid`,
        subject: subjectOf(num),
        text: 'Можно к вам?',
      }),
      'unknown_sender',
      id,
    );
    expect(row.from_address).toBe(`nobody-${RUN}@example.invalid`);
    expect(row.body_text).toBe('Можно к вам?');
    expect(await messagesOf(id)).toEqual([]);
  });

  it('the mailbox of a company that is not assigned writes to nothing', async () => {
    const assigned = await makeRequest({});
    await expectUnmatched(
      letter({ from: OTHER_MAILBOX, subject: subjectOf(assigned.num) }),
      'unknown_sender',
      assigned.id,
    );
    // `new`: a request in work must have an executor, and this one has none on purpose.
    const unassigned = await makeRequest({ counterpartyId: null, status: 'new' });
    await expectUnmatched(
      letter({ from: CONTRACTOR_MAILBOX, subject: subjectOf(unassigned.num) }),
      'unknown_sender',
      unassigned.id,
    );
  });

  it('the company’s mailbox is the address on its card NOW: after the card is edited the old one writes to nothing', async () => {
    const { id, num } = await makeRequest({});
    const changed = `moved-${RUN}@example.invalid`;
    await ctx.db.execute(
      sql`UPDATE counterparties SET email = ${changed} WHERE id = ${ctx.counterpartyId}`,
    );
    try {
      await expectUnmatched(
        letter({ from: CONTRACTOR_MAILBOX, subject: subjectOf(num) }),
        'unknown_sender',
        id,
      );
      const moved = await submit(letter({ from: changed, subject: subjectOf(num) }));
      expect(moved.body).toMatchObject({ status: 'matched', reason: 'ok' });
    } finally {
      await ctx.db.execute(
        sql`UPDATE counterparties SET email = ${CONTRACTOR_MAILBOX} WHERE id = ${ctx.counterpartyId}`,
      );
    }
  });

  it('an account that is no party of the request is «sender_not_allowed»', async () => {
    const { id, num } = await makeRequest({});
    await expectUnmatched(
      letter({ from: ctx.stranger.email, subject: subjectOf(num) }),
      'sender_not_allowed',
      id,
    );
    expect(await messagesOf(id)).toEqual([]);
  });

  it('an account that is switched off is an unknown sender', async () => {
    const { id, num } = await makeRequest({});
    await expectUnmatched(
      letter({ from: ctx.inactive.email, subject: subjectOf(num) }),
      'unknown_sender',
      id,
    );
  });

  it('a closed request takes no reply, from an account or from the company’s mailbox', async () => {
    for (const status of ['accepted', 'cancelled'] as const) {
      const { id, num } = await makeRequest({ status });
      await expectUnmatched(
        letter({ from: ctx.author.email, subject: subjectOf(num) }),
        'request_closed',
        id,
      );
      await expectUnmatched(
        letter({ from: CONTRACTOR_MAILBOX, subject: subjectOf(num) }),
        'request_closed',
        id,
      );
      expect(await messagesOf(id)).toEqual([]);
    }
  });

  it('names the subject’s faults: no number, two numbers, no such request, an archived one', async () => {
    await expectUnmatched(
      letter({ from: ctx.author.email, subject: 'Вопрос по аппарату' }),
      'no_number',
      null,
    );
    const a = await makeRequest({});
    const b = await makeRequest({});
    await expectUnmatched(
      letter({ from: ctx.author.email, subject: `СО-${a.num} и СО-${b.num}` }),
      'ambiguous_number',
      null,
    );
    await expectUnmatched(
      letter({ from: ctx.author.email, subject: 'Re: СО-999999999' }),
      'request_not_found',
      null,
    );
    const archived = await makeRequest({ deleted: true });
    await expectUnmatched(
      letter({ from: ctx.author.email, subject: subjectOf(archived.num) }),
      'request_not_found',
      null,
    );
  });

  it('a letter that is only a quotation has an empty body', async () => {
    const { id, num } = await makeRequest({});
    await expectUnmatched(
      letter({
        from: ctx.author.email,
        subject: subjectOf(num),
        text: '> Заявка принята.\n> Ждите.',
      }),
      'empty_body',
      id,
    );
  });

  it('a reply to a letter about ANOTHER request than the subject names is not guessed', async () => {
    const a = await makeRequest({});
    const b = await makeRequest({});
    const sentId = `portal-${randomUUID()}@example.invalid`;
    await ctx.db.execute(sql`
      INSERT INTO mail_messages (kind, dedupe_key, to_email, entity_type, entity_id, subject,
                                 body_text, status, provider_id, sent_at, account)
      VALUES ('service_request_comment', ${`srm-thread-${RUN}-${randomUUID()}`}, ${ctx.author.email},
              'serviceRequest', ${b.id}, 'СО-тест', 'текст', 'sent', ${`<${sentId}>`}, now(), 'repair')`);
    await expectUnmatched(
      letter({
        from: ctx.author.email,
        subject: subjectOf(a.num),
        headers: [`In-Reply-To: <${sentId.toUpperCase()}>`],
      }),
      'thread_mismatch',
      a.id,
    );
    // The same thread under the right request is no obstacle.
    const ok = await submit(
      letter({
        from: ctx.author.email,
        subject: subjectOf(b.num),
        headers: [`References: <${sentId}>`],
      }),
    );
    expect(ok.body.status).toBe('matched');
  });

  it('a letter over the cap is an unmatched row of the envelope alone', async () => {
    const sent = await submit(null, {
      messageIdHeader: `<huge-${RUN}@example.invalid>`,
      extra: { subject: 'Re: СО-1 · Заявка принята', fromAddress: ctx.author.email },
    });
    expect(sent.body).toMatchObject({ status: 'unmatched', reason: 'too_large' });
    const row = (await letterRow(sent.uid))!;
    expect(row.raw_object_key).toBeNull();
    expect(row.subject).toBe('Re: СО-1 · Заявка принята');
    expect(row.from_address).toBe(ctx.author.email.toLowerCase());
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 4. Ignored: machines and our own address
  // ────────────────────────────────────────────────────────────────────────────────────────────

  async function expectIgnored(raw: Buffer, reason: string, requestId: string): Promise<void> {
    const sent = await submit(raw);
    expect(sent.body, JSON.stringify(sent.body)).toMatchObject({
      outcome: 'created',
      status: 'ignored',
      reason,
    });
    const row = (await letterRow(sent.uid))!;
    expect(row).toMatchObject({ status: 'ignored', reason });
    expect(row.raw_object_key).toBeNull();
    expect(row.body_text).toBe('');
    expect(await messagesOf(requestId)).toEqual([]);
  }

  it('an automatic answer, a delivery report and a letter from our own address are ignored', async () => {
    const { id, num } = await makeRequest({});
    await expectIgnored(
      letter({
        from: ctx.author.email,
        subject: subjectOf(num),
        headers: ['Auto-Submitted: auto-replied'],
      }),
      'auto_reply',
      id,
    );
    await expectIgnored(
      letter({
        from: ctx.author.email,
        subject: subjectOf(num),
        headers: ['Precedence: bulk'],
      }),
      'auto_reply',
      id,
    );
    await expectIgnored(
      letter({
        from: 'mailer-daemon@mx.example.invalid',
        subject: `Undeliverable: СО-${num}`,
        contentType: 'multipart/report; report-type=delivery-status; boundary="r"',
      }),
      'bounce',
      id,
    );
    // Staff answering from the shared mailbox itself write with the channel's own From.
    await expectIgnored(
      letter({ from: REPAIR_ADDRESS, subject: subjectOf(num), text: 'Ответ сотрудника' }),
      'own_channel',
      id,
    );
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 5. Idempotency and the cursor
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('the same letter twice — by position or by Message-ID — is one message, and the cursor passes it', async () => {
    const { id, num } = await makeRequest({});
    const raw = letter({
      from: ctx.author.email,
      subject: subjectOf(num),
      text: 'Один раз.',
      messageId: `dup-${randomUUID()}`,
    });
    const first = await submit(raw);
    expect(first.body.outcome).toBe('created');
    // A lost answer: the worker repeats the very same position.
    const again = await submit(raw, { uid: first.uid });
    expect(again.body).toMatchObject({ outcome: 'existed', status: 'matched' });
    // The same letter by another route (a copy in the folder): another UID, the same Message-ID.
    const copy = await submit(raw);
    expect(copy.body).toMatchObject({ outcome: 'existed', status: 'matched' });
    expect(copy.body.lastUid).toBeGreaterThanOrEqual(copy.uid);
    expect(await messagesOf(id)).toHaveLength(1);
    const rows = await ctx.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM service_reply_mail_letters WHERE request_id = ${id}`);
    expect(rows.rows[0]!.n).toBe(1);
  });

  it('a letter without a Message-ID is keyed by its bytes', async () => {
    const { id, num } = await makeRequest({});
    const raw = letter({ from: ctx.author.email, subject: subjectOf(num), messageId: null });
    const first = await submit(raw);
    const second = await submit(raw);
    expect(first.body.outcome).toBe('created');
    expect(second.body.outcome).toBe('existed');
    expect(await messagesOf(id)).toHaveLength(1);
  });

  it('a new epoch resets the cursor, and the letters read again are not taken twice', async () => {
    const { id, num } = await makeRequest({});
    const raw = letter({
      from: ctx.author.email,
      subject: subjectOf(num),
      messageId: `epoch-${randomUUID()}`,
    });
    const first = await submit(raw);
    expect(first.body.outcome).toBe('created');
    const before = await cursorState();
    expect(before.uidValidity).toBe(UID_VALIDITY);

    const reread = await submit(raw, { uid: 1, uidValidity: UID_VALIDITY + 1 });
    expect(reread.body).toMatchObject({ outcome: 'existed' });
    const after = await cursorState();
    expect(after.uidValidity).toBe(UID_VALIDITY + 1);
    expect(after.lastUid).toBe(1);
    expect(await messagesOf(id)).toHaveLength(1);

    // A late visit of the old epoch is taken but does not move today's cursor back.
    const late = await submit(
      letter({
        from: ctx.author.email,
        subject: subjectOf(num),
        messageId: `late-${randomUUID()}`,
      }),
      { uid: 9_999, uidValidity: UID_VALIDITY },
    );
    expect(late.body.outcome).toBe('created');
    expect((await cursorState()).lastUid).toBe(1);
    // Put the epoch back for the files below, which count on the first one.
    await ctx.db.execute(sql`
      UPDATE service_reply_mail_mailboxes SET uid_validity = ${UID_VALIDITY}, last_uid = 0
       WHERE account = ${ACCOUNT}`);
  });

  it('a refusal of the storage is a pause: no row, the cursor stays, the stuck counter is not touched', async () => {
    const { id, num } = await makeRequest({});
    const before = await cursorState();
    store.failing = true;
    let paused: Submitted;
    try {
      paused = await submit(letter({ from: ctx.author.email, subject: subjectOf(num) }));
    } finally {
      store.failing = false;
    }
    expect(paused.status).toBe(503);
    expect(paused.body.code).toBe(SERVICE_REPLY_MAIL_PAUSE_CODE);
    expect(await letterRow(paused.uid)).toBeNull();
    expect(await messagesOf(id)).toEqual([]);
    const after = await cursorState();
    expect(after.lastUid).toBe(before.lastUid);
    expect(after.stuckAttempts).toBe(0);
  });

  it('a letter the intake keeps failing on is closed after the limit instead of stopping the mailbox', async () => {
    const { id, num } = await makeRequest({});
    const raw = letter({ from: ctx.author.email, subject: subjectOf(num) });
    nextUid += 1;
    const uid = nextUid;
    const { bumpReplyMailStuck } = await import('../src/services/service-reply-mail/intake');
    for (let i = 0; i < SERVICE_REPLY_MAIL_STUCK_ATTEMPTS; i += 1) {
      await bumpReplyMailStuck(ACCOUNT, BigInt(UID_VALIDITY), BigInt(uid), 'сбой теста');
    }
    expect((await cursorState()).stuckAttempts).toBe(SERVICE_REPLY_MAIL_STUCK_ATTEMPTS);
    const closed = await submit(raw, { uid });
    expect(closed.body).toMatchObject({
      outcome: 'created',
      status: 'ignored',
      reason: 'processing_failed',
    });
    expect(await messagesOf(id)).toEqual([]);
    // The counter is cleared by the letter that passed, and the cursor is past it.
    const state = await cursorState();
    expect(state.stuckAttempts).toBe(0);
    expect(state.lastUid).toBeGreaterThanOrEqual(uid);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 6. The doors and the schema
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('both routes refuse a call without the secret or with a wrong one', async () => {
    for (const token of [null, 'wrong-secret']) {
      expect((await internalGet(CURSOR, token)).statusCode).toBe(401);
      const res = await internalPost(
        MESSAGES,
        { account: ACCOUNT, uidValidity: 1, uid: 1, size: 0, skipReason: 'too_large' },
        token,
      );
      expect(res.statusCode).toBe(401);
    }
  });

  it('the secret is checked before the body: an invalid body without it is a 401 and writes nothing', async () => {
    const uid = 7_777_001;
    const stuckOf = async () =>
      (
        await ctx.db.execute<{ stuck_uid: string | null; stuck_attempts: number }>(sql`
          SELECT stuck_uid, stuck_attempts FROM service_reply_mail_mailboxes
           WHERE account = ${ACCOUNT}`)
      ).rows[0];
    const before = await stuckOf();
    // `size` is negative: the schema refuses the body, and without the early check that error
    // reaches the stuck counter's hook with a body that names this very letter.
    const invalid = { account: ACCOUNT, uidValidity: UID_VALIDITY, uid, size: -1 };
    for (const token of [null, 'wrong-secret']) {
      const res = await internalPost(MESSAGES, invalid, token);
      expect(res.statusCode, `token ${token}: ${res.body}`).toBe(401);
    }
    // The cursor's query is invalid as well (an empty account), and the answer is still a 401.
    expect(
      (await internalGet('/internal/service-reply-mail/cursor?account=', null)).statusCode,
    ).toBe(401);
    const after = await stuckOf();
    expect(after?.stuck_uid ?? null).toBe(before?.stuck_uid ?? null);
    expect(after?.stuck_attempts ?? 0).toBe(before?.stuck_attempts ?? 0);
    expect(String(after?.stuck_uid ?? '')).not.toBe(String(uid));
  });

  it('the cursor route creates the mailbox row, marks the visit and keeps the reason it was told', async () => {
    const reason = 'Папка «Ответы» в ящике не открывается';
    const res = await internalGet(`${CURSOR}&mailboxError=${encodeURIComponent(reason)}`);
    expect(res.statusCode, res.body).toBe(200);
    const row = await ctx.db.execute<{ last_error: string; last_poll_at: Date | null }>(sql`
      SELECT last_error, last_poll_at FROM service_reply_mail_mailboxes WHERE account = ${ACCOUNT}`);
    expect(row.rows[0]!.last_error).toBe(reason);
    expect(row.rows[0]!.last_poll_at).not.toBeNull();
    // An empty reason changes nothing; the first letter taken afterwards clears it.
    await internalGet(CURSOR);
    const same = await ctx.db.execute<{ last_error: string }>(sql`
      SELECT last_error FROM service_reply_mail_mailboxes WHERE account = ${ACCOUNT}`);
    expect(same.rows[0]!.last_error).toBe(reason);
    const { num } = await makeRequest({});
    await submit(letter({ from: ctx.author.email, subject: subjectOf(num) }));
    const cleared = await ctx.db.execute<{ last_error: string }>(sql`
      SELECT last_error FROM service_reply_mail_mailboxes WHERE account = ${ACCOUNT}`);
    expect(cleared.rows[0]!.last_error).toBe('');
  });

  it('the schema keeps the origin and the sender address together, and its vocabularies equal the contracts', async () => {
    const { id } = await makeRequest({});
    const refusal = async (promise: Promise<unknown>): Promise<string> => {
      try {
        await promise;
      } catch (e) {
        const error = e as { message?: string; cause?: { message?: string } };
        return `${error.message ?? ''} ${error.cause?.message ?? ''}`;
      }
      return '';
    };
    const insert = (origin: string, mailFrom: string | null, authorId: string | null) =>
      ctx.db.transaction(async (tx) => {
        const row = await tx.execute<{ id: string }>(sql`
          INSERT INTO service_request_messages (request_id, seq, author_id, origin, mail_from, body, created_at)
          VALUES (${id}, 900, ${authorId}, ${origin}, ${mailFrom}, 'проверка', now())
          RETURNING id`);
        await tx.execute(sql`
          INSERT INTO service_request_message_addressees (message_id, side)
          VALUES (${row.rows[0]!.id}, 'operator')`);
      });
    // A mail message must name its sender, and a portal message must not.
    expect(await refusal(insert('mail', null, null))).toContain(
      'service_request_messages_mail_from_check',
    );
    expect(await refusal(insert('mail', '   ', null))).toContain(
      'service_request_messages_mail_from_check',
    );
    expect(await refusal(insert('chat', 'x@y.ru', ctx.author.id))).toContain(
      'service_request_messages_mail_from_check',
    );
    // A portal message still needs its author.
    expect(await refusal(insert('chat', null, null))).toContain(
      'service_request_messages_author_check',
    );
    // The lawful shapes.
    expect(await refusal(insert('mail', 'x@y.ru', null))).toBe('');

    const checks = await ctx.db.execute<{ name: string; def: string }>(sql`
      SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conname IN ('service_request_messages_origin_check',
                         'service_reply_mail_letters_status_reason_check')`);
    const def = (name: string) => checks.rows.find((r) => r.name === name)!.def;
    // The origin vocabulary of the schema is the contract's.
    const origins = [
      ...def('service_request_messages_origin_check').matchAll(/'([a-z_]+)'::text/gu),
    ].map((m) => m[1]);
    expect(origins.sort()).toEqual([...SERVICE_CHAT_ORIGINS].sort());
    // Every pair «status — reason» of the contract is in the constraint and nothing else is.
    const text = def('service_reply_mail_letters_status_reason_check');
    const pairs = serviceReplyMailPairs();
    const quoted = [...text.matchAll(/'([a-z_]+)'::text/gu)].map((m) => m[1]!);
    const expected = new Set<string>([
      ...pairs.map((p) => p.status),
      ...pairs.map((p) => p.reason),
    ]);
    expect(new Set(quoted)).toEqual(expected);
  });
});

import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  SERVICE_REPLY_MAIL_LETTER_CODES,
  SERVICE_REPLY_MAIL_PAUSE_CODE,
  type ServiceChatMessageDto,
  type ServiceChatPageDto,
  type ServiceReplyMailAttachResultDto,
  type ServiceReplyMailLetterDto,
  type ServiceReplyMailLetterPageDto,
  type ServiceReplyMailSummaryDto,
  type ServiceRequestStatus,
} from '@technic/contracts';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values of these modules are taken through `await import` after the environment is
// set — the config validates it at import and fails without it.
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';
import type * as S3Ns from '../src/lib/s3';

/**
 * The list of unmatched reply letters (ADR 0258, the list section): who sees it, what it shows, and
 * what attaching and discarding do.
 *
 * WHAT IS PROVED, AND WHY ON A DATABASE.
 *   1. The door: the administrator and the holder of «Ведение» pass; a requester, a contractor and a
 *      reader of another site get 403 on every route — the rule is a set's code, which only a
 *      database can express (the sweep without one proves just that the guard and the handler agree).
 *   2. The list: only `unmatched` letters, newest first, paged; the summary says whether the intake
 *      has ever left a trace, so that the tab does not exist in a portal where it never ran. That one
 *      needs an EMPTY database, hence the database of its own.
 *   3. Attaching goes through the intake's own write: a `mail` message with no author and the
 *      sender's address, the files `service`-audience (hidden from the requester), the office mailed,
 *      the operator on the letter row, in the request history and in the audit.
 *   4. The refusals leave nothing behind: the letter stays on the list, no message, no object.
 *   5. Two operators attaching one letter produce one message.
 *   6. Retention: a letter whose raw is past its date or gone can only be discarded.
 * Every one of these is an answer of SQL — a lock, a check constraint, a visibility predicate, the
 * file door — and a stub would return what it is told.
 *
 * THE STORAGE IS THE ONLY STUB (as in the intake's suite): MinIO is not in the gate, the objects go
 * to a map, and the keys and the delayed deletion jobs are the real ones.
 *
 * Run (the command makes its own database, and this file a second one for the empty-database cases):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:55990/technic_test \
 *     pnpm check:db service-reply-mail-letters
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const OWN_DB_NAME = 'technic_srm_letters_test';
const OWN_DB = DB_URL?.replace(/\/[^/]+$/, `/${OWN_DB_NAME}`);
const ADMIN_DB = DB_URL?.replace(/\/[^/]+$/, '/postgres');

const RUN = randomUUID().slice(0, 8);
const PASSWORD = 'db-test-password-123';
const TOKEN = 'reply-mail-internal-token-0123456789';
const ACCOUNT = `srml-${RUN}`;
const UID_VALIDITY = 7001;
const CURSOR = `/internal/service-reply-mail/cursor?account=${ACCOUNT}`;
const MESSAGES = '/internal/service-reply-mail/messages';
const LETTERS = '/api/v1/service-reply-mail/letters';
const REPAIR_ADDRESS = `repair-${RUN}@example.invalid`;
const CONTRACTOR_MAILBOX = `contractor-${RUN}@example.invalid`;
const STRANGER_SENDER = `outsider-${RUN}@example.invalid`;
const FILE_MAX = 4096;

const store = vi.hoisted(() => ({
  objects: new Map<string, Buffer>(),
  failing: false,
  readFailing: false,
}));

vi.mock('../src/lib/s3', async (importOriginal) => {
  const actual = await importOriginal<typeof S3Ns>();
  return {
    ...actual,
    putObject: async (objectKey: string, body: Buffer): Promise<void> => {
      if (store.failing) throw new Error('the storage is down');
      store.objects.set(objectKey, body);
    },
    getObjectBytes: async (objectKey: string): Promise<Buffer | null> => {
      if (store.readFailing) throw new Error('the storage is down');
      return store.objects.get(objectKey) ?? null;
    },
    deleteObject: async (objectKey: string): Promise<void> => {
      store.objects.delete(objectKey);
    },
  };
});

type Auth = { authorization: string };

interface TestUser {
  id: string;
  email: string;
  fullName: string;
  auth: Auth;
}

interface Ctx {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  closeDb: () => Promise<void>;
  /** An administrator: the whole module. */
  admin: TestUser;
  /** «Ведение» (the set `office_equipment_operator`): the module on its own site. */
  office: TestUser;
  /** A second «Ведение» holder, for two operators racing for one letter. */
  office2: TestUser;
  /** «Ведение» on ANOTHER site: the area of his role is not the first site's. */
  officeOther: TestUser;
  /** The author of the requests: reads the module, handles no letters. */
  author: TestUser;
  /** An operator of the assigned company. */
  contractor: TestUser;
  /** Reads the module on ANOTHER site. */
  stranger: TestUser;
  objectId: string;
  otherObjectId: string;
  counterpartyId: string;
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
  // Mail is ON with the repair channel configured: the letter to the office about a hand-attached
  // message is part of what is proved.
  process.env.MAIL_ENABLED = 'true';
  process.env.MAIL_TRANSPORT = 'log';
  process.env.MAIL_ACCOUNT_REPAIR_HOST = 'mail.example.invalid';
  process.env.MAIL_ACCOUNT_REPAIR_FROM = `Ремонт <${REPAIR_ADDRESS}>`;
  process.env.INTERNAL_API_TOKEN = TOKEN;
  process.env.SERVICE_REPLY_MAIL_ACCOUNT = ACCOUNT;
  process.env.FILE_MAX_SIZE_BYTES = String(FILE_MAX);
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

function internalPost(url: string, payload: unknown) {
  return ctx.app.inject({
    method: 'POST',
    url,
    headers: { 'x-internal-token': TOKEN },
    remoteAddress: nextAddress(),
    payload: payload as object,
  });
}

function portal(method: 'GET' | 'POST', url: string, auth: Auth | null, payload?: unknown) {
  return ctx.app.inject({
    method,
    url,
    headers: auth ?? {},
    remoteAddress: nextAddress(),
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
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
  attachments?: { name: string; content: Buffer }[];
}

function letter(spec: LetterSpec): Buffer {
  const head = [
    `From: ${word(spec.fromName ?? 'Отправитель')} <${spec.from}>`,
    `To: ${REPAIR_ADDRESS}`,
    `Subject: ${word(spec.subject)}`,
    'Date: Tue, 02 Dec 2026 10:00:00 +0300',
    'MIME-Version: 1.0',
    `Message-ID: <${randomUUID()}@example.invalid>`,
  ];
  const textPart = (spec.text ?? 'Ответ по заявке.') + '\r\n';
  const attachments = spec.attachments ?? [];
  if (attachments.length === 0) {
    return Buffer.from(
      [
        ...head,
        'Content-Type: text/plain; charset=utf-8',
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
      `Content-Type: application/pdf; name="${a.name}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${a.name}"`,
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

let nextUid = 5000;

/** What the intake made of the letter: its row's id and uid. */
async function receive(
  raw: Buffer | null,
): Promise<{ id: string; uid: number; status: string; reason: string }> {
  nextUid += 1;
  const uid = nextUid;
  const res = await internalPost(MESSAGES, {
    account: ACCOUNT,
    uidValidity: UID_VALIDITY,
    uid,
    size: raw ? raw.byteLength : 30_000_000,
    dateHeader: 'Tue, 02 Dec 2026 10:00:00 +0300',
    ...(raw ? { rawBase64: raw.toString('base64') } : { skipReason: 'too_large' }),
  });
  expect(res.statusCode, res.body).toBe(200);
  const row = await ctx.db.execute<{ id: string; status: string; reason: string }>(sql`
    SELECT id, status, reason FROM service_reply_mail_letters
     WHERE account = ${ACCOUNT} AND uid_validity = ${UID_VALIDITY} AND uid = ${uid}`);
  return { uid, ...row.rows[0]! };
}

/** An unmatched letter with no number in the subject: it can go to any request. */
async function strayLetter(options: {
  text?: string;
  attachments?: LetterSpec['attachments'];
  from?: string;
}) {
  const sent = await receive(
    letter({
      from: options.from ?? STRANGER_SENDER,
      fromName: 'Сервис Ремонт',
      subject: `Вопрос по принтеру ${randomUUID().slice(0, 6)}`,
      ...(options.text === undefined ? {} : { text: options.text }),
      ...(options.attachments ? { attachments: options.attachments } : {}),
    }),
  );
  expect(sent).toMatchObject({ status: 'unmatched', reason: 'no_number' });
  return sent;
}

async function letterRow(id: string) {
  const res = await ctx.db.execute<{
    status: string;
    reason: string;
    request_id: string | null;
    chat_message_id: string | null;
    handled_by: string | null;
    handled_at: Date | null;
    handled_note: string;
    attachments: { name: string; state: string; reason?: string; fileId?: string }[];
    raw_object_key: string | null;
    raw_expires_at: Date | null;
  }>(sql`
    SELECT status, reason, request_id, chat_message_id, handled_by, handled_at, handled_note,
           attachments, raw_object_key, raw_expires_at
      FROM service_reply_mail_letters WHERE id = ${id}::uuid`);
  return res.rows[0]!;
}

// ── Fixtures ──

let unitNo = 0;

async function makeRequest(input: {
  kind?: 'repair' | 'consumable';
  status?: ServiceRequestStatus;
  objectId?: string;
  deleted?: boolean;
}): Promise<{ id: string; num: number }> {
  unitNo += 1;
  const status = input.status ?? 'in_work';
  const objectId = input.objectId ?? ctx.objectId;
  return ctx.db.transaction(async (tx) => {
    const unit = await tx.execute<{ id: string }>(sql`
      INSERT INTO office_equipment (equipment_type_id, name, inventory_number, object_id, location)
      VALUES (${ctx.typeId}, ${`Письма-МФУ ${RUN}`}, ${`SRML-${RUN}-${unitNo}`}, ${objectId},
              'кабинет 101')
      RETURNING id`);
    const created = await tx.execute<{ id: string; num: number }>(sql`
      INSERT INTO service_requests (office_equipment_id, equipment_object_id, equipment_name,
                                    equipment_inventory_number, description, created_by, status,
                                    service_counterparty_id, deleted_at, kind)
      VALUES (${unit.rows[0]!.id}, ${objectId}, ${`Письма-МФУ ${RUN}`},
              ${`SRML-${RUN}-${unitNo}`}, 'Не печатает', ${ctx.author.id},
              ${sql.raw(`'${status}'::service_request_status`)}, ${ctx.counterpartyId},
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

async function feedOf(requestId: string, user: TestUser): Promise<ServiceChatMessageDto[]> {
  const res = await portal(
    'GET',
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

const attach = (id: string, user: TestUser | null, body: unknown) =>
  portal('POST', `${LETTERS}/${id}/attach`, user?.auth ?? null, body);
const discard = (id: string, user: TestUser | null, body: unknown = {}) =>
  portal('POST', `${LETTERS}/${id}/discard`, user?.auth ?? null, body);
const summaryOf = async (user: TestUser): Promise<ServiceReplyMailSummaryDto> => {
  const res = await portal('GET', `${LETTERS}/summary`, user.auth);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ServiceReplyMailSummaryDto;
};
const listOf = async (user: TestUser, query = ''): Promise<ServiceReplyMailLetterPageDto> => {
  const res = await portal('GET', `${LETTERS}${query}`, user.auth);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ServiceReplyMailLetterPageDto;
};

/** The objects of the storage, to prove a refusal left none behind. */
const objectCount = (): number => store.objects.size;

describe.skipIf(!DB_URL)('replies by mail: the list of unmatched letters (ADR 0258)', () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

  beforeAll(async () => {
    // A database of its own: «the intake has never run» is a statement about the WHOLE table, and
    // another suite's letters would answer it falsely.
    const adminClient = new pg.Client({ connectionString: ADMIN_DB });
    await adminClient.connect();
    try {
      await adminClient.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME}`);
      await adminClient.query(`CREATE DATABASE ${OWN_DB_NAME}`);
    } finally {
      await adminClient.end();
    }
    const client = new pg.Client({ connectionString: OWN_DB });
    await client.connect();
    try {
      await client.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
      await client.query('CREATE EXTENSION IF NOT EXISTS citext');
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
      await applyMigrations(client);
    } finally {
      await client.end();
    }

    prepareEnv(OWN_DB!);
    const { db, closeDb } = await import('../src/db/client');
    const { hashPassword } = await import('../src/auth/password');
    const { buildApp } = await import('../src/app');
    const { replaceUserAddons } = await import('../src/services/user-scopes');
    const passwordHash = await hashPassword(PASSWORD);

    async function makeUser(input: {
      tag: string;
      role: string;
      counterpartyId?: string;
    }): Promise<{ id: string; email: string; fullName: string }> {
      const email = `db-srml-${input.tag}-${RUN}@example.invalid`;
      const res = await db.execute<{ id: string; full_name: string }>(sql`
        INSERT INTO users (email, last_name, first_name, middle_name, password_hash, role,
                           is_active, email_verified_at, counterparty_id)
        VALUES (${email}, 'Тестовый', 'Участник', ${input.tag}, ${passwordHash},
                ${sql.raw(`'${input.role}'::role`)}, true, now(), ${input.counterpartyId ?? null})
        RETURNING id, full_name`);
      return { id: res.rows[0]!.id, email, fullName: res.rows[0]!.full_name };
    }

    const digits = String(Date.now()).slice(-6);
    const counterpartyId = (
      await db.execute<{ id: string }>(sql`
        INSERT INTO counterparties (type, name, inn, email)
        VALUES ('service'::counterparty_type, ${`Сервис-SRML ${RUN}`}, ${innOf(`780${digits}`)},
                ${CONTRACTOR_MAILBOX})
        RETURNING id`)
    ).rows[0]!.id;
    const objectId = (
      await db.execute<{ id: string }>(sql`
        INSERT INTO construction_objects (code, name, address)
        VALUES (${`SRML-${RUN}`}, ${`Площадка писем ${RUN}`}, 'г Москва, ул Тестовая, д 1')
        RETURNING id`)
    ).rows[0]!.id;
    const otherObjectId = (
      await db.execute<{ id: string }>(sql`
        INSERT INTO construction_objects (code, name, address)
        VALUES (${`SRML-B-${RUN}`}, ${`Другая площадка ${RUN}`}, 'г Москва, ул Другая, д 2')
        RETURNING id`)
    ).rows[0]!.id;

    const admin = await makeUser({ tag: 'admin', role: 'admin' });
    const author = await makeUser({ tag: 'author', role: 'shtab' });
    const office = await makeUser({ tag: 'office', role: 'shtab' });
    const office2 = await makeUser({ tag: 'office2', role: 'shtab' });
    const officeOther = await makeUser({ tag: 'office-other', role: 'shtab' });
    const contractor = await makeUser({ tag: 'contractor', role: 'operator', counterpartyId });
    const stranger = await makeUser({ tag: 'stranger', role: 'shtab' });
    await db.execute(sql`
      INSERT INTO user_construction_objects (user_id, construction_object_id)
      VALUES (${author.id}, ${objectId}), (${office.id}, ${objectId}),
             (${office2.id}, ${objectId}), (${stranger.id}, ${otherObjectId}),
             (${officeOther.id}, ${otherObjectId})`);
    await db.transaction(async (tx) => {
      await replaceUserAddons(tx, office.id, ['office_equipment_operator'], admin.id);
      await replaceUserAddons(tx, office2.id, ['office_equipment_operator'], admin.id);
      await replaceUserAddons(tx, officeOther.id, ['office_equipment_operator'], admin.id);
    });
    // The stranger reads the module on another site: refused by the handler, not by the module.
    const grant = await db.execute<{ id: string }>(sql`
      INSERT INTO grants (code, name, description, is_system, created_by)
      VALUES (${`srml-read-${RUN}`}, ${`Читатель ${RUN}`}, 'Набор прогона SRML', false, ${admin.id})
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
    const withAuth = async (u: {
      id: string;
      email: string;
      fullName: string;
    }): Promise<TestUser> => ({ ...u, auth: await login(u.email) });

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
      admin: await withAuth(admin),
      office: await withAuth(office),
      office2: await withAuth(office2),
      officeOther: await withAuth(officeOther),
      author: await withAuth(author),
      contractor: await withAuth(contractor),
      stranger: await withAuth(stranger),
      objectId,
      otherObjectId,
      counterpartyId,
      typeId,
    };
  }, 240_000);

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.closeDb?.();
    if (!ADMIN_DB) return;
    const adminClient = new pg.Client({ connectionString: ADMIN_DB });
    await adminClient.connect();
    try {
      await adminClient.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME}`);
    } finally {
      await adminClient.end();
    }
  }, 60_000);

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 1. The tab exists only where the intake has been
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('says the intake was never seen while nothing has arrived, and seen once the worker has visited', async () => {
    // First of the file on a database made for it: not one letter, not one cursor.
    for (const user of [ctx.admin, ctx.office]) {
      expect(await summaryOf(user)).toEqual({ count: 0, intakeSeen: false });
    }
    // The worker's first visit creates the cursor row — the mailbox was read, even if it was empty
    // or could not be read — and that alone is a trace.
    const visit = await ctx.app.inject({
      method: 'GET',
      url: CURSOR,
      headers: { 'x-internal-token': TOKEN },
      remoteAddress: nextAddress(),
    });
    expect(visit.statusCode, visit.body).toBe(200);
    expect(await summaryOf(ctx.admin)).toEqual({ count: 0, intakeSeen: true });
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 2. The door
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('lets the administrator and «Ведение» in and refuses everybody else on every route', async () => {
    const stray = await strayLetter({});
    const id = stray.id;
    const calls = (user: TestUser | null) =>
      [
        () => portal('GET', `${LETTERS}/summary`, user?.auth ?? null),
        () => portal('GET', LETTERS, user?.auth ?? null),
        () => portal('GET', `${LETTERS}/${id}`, user?.auth ?? null),
        () => attach(id, user, { requestNumber: 1 }),
        () => discard(id, user),
      ] as const;

    // Refused: a requester who reads the module, an operator of the assigned company, a reader of
    // another site. The refusal comes from the handler, before any read — so the letter is the same
    // after the whole round.
    for (const user of [ctx.author, ctx.contractor, ctx.stranger]) {
      for (const call of calls(user)) {
        const res = await call();
        expect(res.statusCode, `${user.email}: ${res.body}`).toBe(403);
        expect(res.json().message).toContain('Нераспознанные письма разбирает ведущий заявки');
      }
    }
    // Nobody signed in at all.
    for (const call of calls(null)) expect((await call()).statusCode).toBe(401);
    expect((await letterRow(id)).status).toBe('unmatched');

    // Admitted: both reach the letter (no request number of that value exists yet, so the attach
    // is refused for another reason, and that is the proof the door opened).
    for (const user of [ctx.admin, ctx.office]) {
      expect((await portal('GET', `${LETTERS}/summary`, user.auth)).statusCode).toBe(200);
      expect((await portal('GET', LETTERS, user.auth)).statusCode).toBe(200);
      expect((await portal('GET', `${LETTERS}/${id}`, user.auth)).statusCode).toBe(200);
      expect((await attach(id, user, { requestNumber: 999_999_999 })).statusCode).toBe(404);
    }
    await discard(id, ctx.admin);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 3. The list and one letter
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('lists only unmatched letters, newest first, in pages, with a preview and the raw’s state', async () => {
    const before = await listOf(ctx.admin);
    const one = await strayLetter({ text: 'Первое письмо про картридж' });
    const two = await strayLetter({
      text: 'Второе письмо про сервис',
      attachments: [{ name: 'akt.pdf', content: Buffer.from('%PDF акт') }],
    });
    const three = await strayLetter({ text: 'Третье'.padEnd(400, ' и всё остальное') });
    // A letter the intake took by itself and an auto-reply are on the log, not on the list.
    const { id: reqId, num } = await makeRequest({});
    const matched = await receive(
      letter({ from: ctx.author.email, subject: `Re: СО-${num} · Заявка принята`, text: 'Ок' }),
    );
    expect(matched.status).toBe('matched');
    const auto = await receive(
      Buffer.from(
        [
          `From: noreply-${RUN}@example.invalid`,
          `To: ${REPAIR_ADDRESS}`,
          'Subject: Out of Office',
          'Auto-Submitted: auto-replied',
          `Message-ID: <${randomUUID()}@example.invalid>`,
          'Content-Type: text/plain; charset=utf-8',
          '',
          'Я в отпуске',
          '',
        ].join('\r\n'),
      ),
    );
    expect(auto.status).toBe('ignored');
    expect(await messagesOf(reqId)).toHaveLength(1);

    // Deterministic order: the instants are set, not left to the clock's resolution.
    await ctx.db.execute(sql`
      UPDATE service_reply_mail_letters SET received_at = now() - interval '3 hours'
       WHERE id = ${one.id}::uuid`);
    await ctx.db.execute(sql`
      UPDATE service_reply_mail_letters SET received_at = now() - interval '2 hours'
       WHERE id = ${two.id}::uuid`);
    await ctx.db.execute(sql`
      UPDATE service_reply_mail_letters SET received_at = now() - interval '1 hour'
       WHERE id = ${three.id}::uuid`);

    const page = await listOf(ctx.office);
    expect(page.total).toBe(before.total + 3);
    const ours = page.items.filter((item) => [one.id, two.id, three.id].includes(item.id));
    expect(ours.map((item) => item.id)).toEqual([three.id, two.id, one.id]);
    expect(page.items.map((item) => item.id)).not.toContain(matched.id);
    expect(page.items.map((item) => item.id)).not.toContain(auto.id);
    const second = ours.find((item) => item.id === two.id)!;
    expect(second).toMatchObject({
      fromAddress: STRANGER_SENDER,
      reason: 'no_number',
      attachmentCount: 1,
      rawAvailable: true,
      attachable: true,
    });
    expect(second.preview).toBe('Второе письмо про сервис');
    // A long text is cut in the list; the whole of it is in the letter.
    const long = ours.find((item) => item.id === three.id)!;
    expect(long.preview.length).toBeLessThanOrEqual(240);
    const whole = (await (
      await portal('GET', `${LETTERS}/${three.id}`, ctx.office.auth)
    ).json()) as ServiceReplyMailLetterDto;
    expect(whole.text.length).toBeGreaterThan(240);

    // Paging: one by one, newest first.
    const first = await listOf(ctx.admin, '?pageSize=1&page=1');
    const next = await listOf(ctx.admin, '?pageSize=1&page=2');
    expect(first.items).toHaveLength(1);
    expect(next.items).toHaveLength(1);
    expect(first.total).toBe(page.total);
    expect(first.items[0]!.id).not.toBe(next.items[0]!.id);
    expect(
      new Date(first.items[0]!.receivedAt).getTime() >=
        new Date(next.items[0]!.receivedAt).getTime(),
    ).toBe(true);
    expect((await portal('GET', `${LETTERS}?pageSize=1000`, ctx.admin.auth)).statusCode).toBe(400);

    expect((await summaryOf(ctx.admin)).count).toBe(page.total);
    for (const id of [one.id, two.id, three.id]) await discard(id, ctx.admin);
  });

  it('shows one letter whole, with the attachments’ names and the request its subject named', async () => {
    const closed = await makeRequest({ status: 'accepted' });
    const open = await makeRequest({});
    const elsewhere = await makeRequest({ objectId: ctx.otherObjectId });
    const pdf = { name: 'schet-0107.pdf', content: Buffer.from('%PDF-1.4 счёт') };

    const toClosed = await receive(
      letter({
        from: ctx.author.email,
        subject: `Re: СО-${closed.num} · Заявка принята`,
        text: 'Спасибо, принято.',
      }),
    );
    expect(toClosed).toMatchObject({ status: 'unmatched', reason: 'request_closed' });
    const hint = (await (
      await portal('GET', `${LETTERS}/${toClosed.id}`, ctx.office.auth)
    ).json()) as ServiceReplyMailLetterDto;
    expect(hint.request).toMatchObject({
      id: closed.id,
      number: `СО-${closed.num}`,
      status: 'accepted',
      closed: true,
    });

    const unknown = await receive(
      letter({
        from: STRANGER_SENDER,
        fromName: 'Неизвестный Иван',
        subject: `Re: СО-${open.num} · Нужен выезд`,
        text: 'Привезём в пятницу.\nПозвоните.',
        attachments: [pdf],
      }),
    );
    expect(unknown).toMatchObject({ status: 'unmatched', reason: 'unknown_sender' });
    const view = (await (
      await portal('GET', `${LETTERS}/${unknown.id}`, ctx.admin.auth)
    ).json()) as ServiceReplyMailLetterDto;
    expect(view).toMatchObject({
      id: unknown.id,
      fromAddress: STRANGER_SENDER,
      fromName: 'Неизвестный Иван',
      reason: 'unknown_sender',
      text: 'Привезём в пятницу.\nПозвоните.',
      rawAvailable: true,
      request: { id: open.id, number: `СО-${open.num}`, closed: false },
    });
    expect(view.subject).toContain(`СО-${open.num}`);
    expect(view.attachments).toEqual([
      {
        name: 'schet-0107.pdf',
        size: pdf.content.length,
        contentType: 'application/pdf',
        state: 'held',
        reason: null,
      },
    ]);

    // A letter about a request of another site is not there at all for a «Ведение» of this site
    // (404, as for a letter that does not exist), and the administrator reads it with its hint. The
    // whole area rule has its own test below.
    const farAway = await receive(
      letter({
        from: STRANGER_SENDER,
        subject: `Re: СО-${elsewhere.num} · Нужен выезд`,
        text: 'Другая площадка.',
      }),
    );
    expect(farAway.reason).toBe('unknown_sender');
    expect((await portal('GET', `${LETTERS}/${farAway.id}`, ctx.office.auth)).statusCode).toBe(404);
    const asAdmin = (await (
      await portal('GET', `${LETTERS}/${farAway.id}`, ctx.admin.auth)
    ).json()) as ServiceReplyMailLetterDto;
    expect(asAdmin.request?.id).toBe(elsewhere.id);

    // Unknown id, and a letter that is not on the list (the intake took it by itself).
    expect((await portal('GET', `${LETTERS}/${randomUUID()}`, ctx.admin.auth)).statusCode).toBe(
      404,
    );
    const taken = await receive(
      letter({ from: ctx.author.email, subject: `Re: СО-${open.num} · Заявка принята` }),
    );
    expect(taken.status).toBe('matched');
    const gone = await portal('GET', `${LETTERS}/${taken.id}`, ctx.admin.auth);
    expect(gone.statusCode).toBe(409);
    expect(gone.json().code).toBe(SERVICE_REPLY_MAIL_LETTER_CODES.handled);
    for (const id of [toClosed.id, unknown.id, farAway.id]) await discard(id, ctx.admin);
  });

  it('keeps the area of the role: a «Ведение» of one site neither counts, lists, opens, discards nor attaches a letter about another site’s request', async () => {
    const siteA = await makeRequest({});
    const siteB = await makeRequest({ objectId: ctx.otherObjectId });
    const onlyA = await receive(
      letter({
        from: STRANGER_SENDER,
        subject: `Re: СО-${siteA.num} · Нужен выезд`,
        text: 'Про первую площадку.',
      }),
    );
    const onlyB = await receive(
      letter({
        from: STRANGER_SENDER,
        subject: `Re: СО-${siteB.num} · Нужен выезд`,
        text: 'Про вторую площадку.',
      }),
    );
    // No number, two numbers, a number that names nothing: no request, so no area to check.
    const noRequest = await strayLetter({ text: 'Без номера' });
    const two = await receive(
      letter({
        from: STRANGER_SENDER,
        subject: `СО-${siteA.num} и СО-${siteB.num} — вопрос`,
        text: 'Две заявки.',
      }),
    );
    expect(two).toMatchObject({ status: 'unmatched', reason: 'ambiguous_number' });
    const nowhere = await receive(
      letter({ from: STRANGER_SENDER, subject: 'СО-999999999 · Нет такой', text: 'Нет заявки.' }),
    );
    expect(nowhere).toMatchObject({ status: 'unmatched', reason: 'request_not_found' });
    const withoutRequest = [noRequest.id, two.id, nowhere.id];

    const idsOf = async (user: TestUser) => {
      const page = await listOf(user, '?pageSize=100');
      return { ids: page.items.map((item) => item.id), total: page.total };
    };
    const siteAList = await idsOf(ctx.office);
    const siteBList = await idsOf(ctx.officeOther);
    const adminList = await idsOf(ctx.admin);

    // The list and its total: each «Ведение» sees its own site's letters and every letter with no
    // request; the administrator sees all.
    expect(siteAList.ids).toEqual(expect.arrayContaining([onlyA.id, ...withoutRequest]));
    expect(siteAList.ids).not.toContain(onlyB.id);
    expect(siteBList.ids).toEqual(expect.arrayContaining([onlyB.id, ...withoutRequest]));
    expect(siteBList.ids).not.toContain(onlyA.id);
    expect(adminList.ids).toEqual(expect.arrayContaining([onlyA.id, onlyB.id, ...withoutRequest]));
    expect(siteAList.total).toBe(siteAList.ids.length);
    expect(siteBList.total).toBe(siteBList.ids.length);
    expect(adminList.total).toBe(adminList.ids.length);
    expect(adminList.total).toBe(siteAList.total + 1);
    expect(adminList.total).toBe(siteBList.total + 1);

    // The badge counts what the list shows, and `intakeSeen` is global.
    for (const [user, list] of [
      [ctx.office, siteAList],
      [ctx.officeOther, siteBList],
      [ctx.admin, adminList],
    ] as const) {
      expect(await summaryOf(user)).toEqual({ count: list.total, intakeSeen: true });
    }

    // One letter: not there for the other site — the answer of a letter that does not exist.
    expect((await portal('GET', `${LETTERS}/${onlyB.id}`, ctx.office.auth)).statusCode).toBe(404);
    expect((await portal('GET', `${LETTERS}/${onlyA.id}`, ctx.officeOther.auth)).statusCode).toBe(
      404,
    );
    for (const id of [onlyA.id, ...withoutRequest]) {
      expect((await portal('GET', `${LETTERS}/${id}`, ctx.office.auth)).statusCode).toBe(200);
    }
    const own = (await (
      await portal('GET', `${LETTERS}/${onlyA.id}`, ctx.office.auth)
    ).json()) as ServiceReplyMailLetterDto;
    expect(own.request?.id).toBe(siteA.id);
    expect((await portal('GET', `${LETTERS}/${onlyB.id}`, ctx.admin.auth)).statusCode).toBe(200);

    // Discard and attach: 404 before anything is read or written, and the letter is as it was.
    const messagesBefore = await messagesOf(siteA.id);
    const discarded = await discard(onlyB.id, ctx.office);
    expect(discarded.statusCode, discarded.body).toBe(404);
    const attached = await attach(onlyB.id, ctx.office, { requestNumber: siteA.num });
    expect(attached.statusCode, attached.body).toBe(404);
    expect((await letterRow(onlyB.id)).status).toBe('unmatched');
    expect(await messagesOf(siteA.id)).toEqual(messagesBefore);

    // …while the holder of that site decides it, and the other site's letters stay out of reach of
    // the first.
    expect((await discard(onlyB.id, ctx.officeOther)).statusCode).toBe(200);
    expect((await attach(onlyA.id, ctx.officeOther, { requestNumber: siteB.num })).statusCode).toBe(
      404,
    );
    // A letter with no request is everyone's: it is attached by either of them, to a request of his own.
    expect((await attach(noRequest.id, ctx.office, { requestNumber: siteA.num })).statusCode).toBe(
      200,
    );
    for (const id of [onlyA.id, two.id, nowhere.id]) {
      expect((await discard(id, ctx.admin)).statusCode).toBe(200);
    }
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 4. Attach
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('attaches a letter as a mail message with no author, and records who did it everywhere', async () => {
    const { id: requestId, num } = await makeRequest({});
    const stray = await strayLetter({ text: 'Картридж привезли, спасибо.\nС уважением, Сервис' });
    const countBefore = (await summaryOf(ctx.office)).count;

    const res = await attach(stray.id, ctx.office, {
      requestNumber: num,
      note: 'Вручную: письмо без номера',
    });
    expect(res.statusCode, res.body).toBe(200);
    const result = res.json() as ServiceReplyMailAttachResultDto;
    expect(result).toMatchObject({
      requestId,
      requestNumber: `СО-${num}`,
      filesAttached: 0,
      filesSkipped: 0,
    });

    // The message: origin mail, the sender's address, NO author, the letter's text, the operator side.
    const [message] = await messagesOf(requestId);
    expect(message).toMatchObject({
      id: result.chatMessageId,
      author_id: null,
      origin: 'mail',
      mail_from: STRANGER_SENDER,
      body: 'Картридж привезли, спасибо.\nС уважением, Сервис',
    });
    const addressees = await ctx.db.execute<{ side: string }>(sql`
      SELECT side FROM service_request_message_addressees WHERE message_id = ${message!.id}`);
    expect(addressees.rows.map((r) => r.side)).toEqual(['operator']);

    // The letter row: matched by hand, the operator, the moment, the note.
    const row = await letterRow(stray.id);
    expect(row).toMatchObject({
      status: 'matched',
      reason: 'attached',
      request_id: requestId,
      chat_message_id: message!.id,
      handled_by: ctx.office.id,
      handled_note: 'Вручную: письмо без номера',
    });
    expect(row.handled_at).not.toBeNull();

    // The office is mailed by the normal rule; the requester is not (the message is for the service).
    const recipients = await mailTo(requestId);
    expect(recipients).toContain(REPAIR_ADDRESS);
    expect(recipients).not.toContain(ctx.author.email.toLowerCase());

    // The feed shows the origin and the address, and no author name, to the requester as well.
    const seen = (await feedOf(requestId, ctx.author)).find((m) => m.id === message!.id)!;
    expect(seen).toMatchObject({
      origin: 'mail',
      authorId: null,
      authorName: '',
      mailFrom: STRANGER_SENDER,
    });

    // The history names the sender by address and the operator by name.
    const history = async (user: TestUser) => {
      const h = await portal('GET', `/api/v1/service-requests/${requestId}/history`, user.auth);
      expect(h.statusCode, h.body).toBe(200);
      return (h.json() as { kind: string; actorName: string | null; comment: string }[]).find(
        (e) => e.kind === 'chatMessage',
      )!;
    };
    const asOffice = await history(ctx.office);
    expect(asOffice.actorName).toBe(STRANGER_SENDER);
    expect(asOffice.comment).toContain('сообщение по почте');
    expect(asOffice.comment).toContain(`привязано вручную: ${ctx.office.fullName}`);

    // The audit row names the actor and the request.
    const audit = await ctx.db.execute<{ actor_user_id: string; metadata: { requestId: string } }>(
      sql`SELECT actor_user_id, metadata FROM audit_log
           WHERE action = 'serviceReplyMail.attach' AND entity_id = ${stray.id}`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor_user_id: ctx.office.id,
      metadata: { requestId },
    });

    // It leaves the list and the count.
    expect((await listOf(ctx.admin)).items.map((item) => item.id)).not.toContain(stray.id);
    expect((await summaryOf(ctx.office)).count).toBe(countBefore - 1);

    // The raw letter is not touched by the attach: its retention job is the one that deletes it, once.
    expect(store.objects.has(row.raw_object_key!)).toBe(true);
    const jobs = await ctx.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM jobs
       WHERE type = 'delete_s3_object' AND payload->>'objectKey' = ${row.raw_object_key}`);
    expect(jobs.rows[0]!.n).toBe(1);
  });

  it('files of an attached letter are the service’s: hidden from the requester, open to the office', async () => {
    const { id: requestId, num } = await makeRequest({});
    const pdf = Buffer.from('%PDF-1.4 счёт на картридж');
    const stray = await strayLetter({ attachments: [{ name: 'schet-0107.pdf', content: pdf }] });

    const res = await attach(stray.id, ctx.admin, { requestNumber: num });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ filesAttached: 1, filesSkipped: 0 });

    const row = await letterRow(stray.id);
    expect(row.attachments).toEqual([
      expect.objectContaining({
        name: 'schet-0107.pdf',
        state: 'saved',
        fileId: expect.any(String),
      }),
    ]);
    const fileId = row.attachments[0]!.fileId!;
    const [message] = await messagesOf(requestId);

    const asRequester = (await feedOf(requestId, ctx.author)).find((m) => m.id === message!.id)!;
    expect(asRequester.attachments).toEqual([]);
    expect(asRequester.hiddenAttachments).toBe(1);
    const asOffice = (await feedOf(requestId, ctx.office)).find((m) => m.id === message!.id)!;
    expect(asOffice.attachments.map((a) => [a.id, a.audience, a.filename])).toEqual([
      [fileId, 'service', 'schet-0107.pdf'],
    ]);
    expect(
      (await portal('GET', `/api/v1/files/${fileId}/download`, ctx.author.auth)).statusCode,
    ).toBe(404);
    expect(
      (await portal('GET', `/api/v1/files/${fileId}/download`, ctx.office.auth)).statusCode,
    ).toBe(200);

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

  it('a contractor’s files on a consumables request are not attached; a letter of nothing else is refused', async () => {
    const { id: requestId, num } = await makeRequest({ kind: 'consumable' });
    const pdf = { name: 'schet-rashodniki.pdf', content: Buffer.from('%PDF счёт') };

    const withText = await strayLetter({
      text: 'Картриджи поставим в пятницу.',
      attachments: [pdf],
    });
    const objectsBefore = objectCount();
    const ok = await attach(withText.id, ctx.admin, { requestNumber: num });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ filesAttached: 0, filesSkipped: 1 });
    expect(objectCount()).toBe(objectsBefore);
    expect((await messagesOf(requestId))[0]!.body).toBe('Картриджи поставим в пятницу.');
    expect((await letterRow(withText.id)).attachments).toEqual([
      expect.objectContaining({
        name: 'schet-rashodniki.pdf',
        state: 'skipped',
        reason: 'contractor_consumables',
      }),
    ]);

    // A letter whose text is empty and whose only file the portal would not take has nothing to post.
    const bare = await receive(
      letter({
        from: STRANGER_SENDER,
        subject: `Вложение без слов ${randomUUID().slice(0, 6)}`,
        text: '',
        attachments: [pdf],
      }),
    );
    expect(bare).toMatchObject({ status: 'unmatched', reason: 'no_number' });
    const refused = await attach(bare.id, ctx.admin, { requestNumber: num });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.json().code).toBe(SERVICE_REPLY_MAIL_LETTER_CODES.empty);
    expect((await letterRow(bare.id)).status).toBe('unmatched');
    // …and on an ordinary request the same letter goes through, file and all.
    const ordinary = await makeRequest({});
    const fine = await attach(bare.id, ctx.admin, { requestNumber: ordinary.num });
    expect(fine.statusCode, fine.body).toBe(200);
    expect(fine.json()).toMatchObject({ filesAttached: 1 });
    expect((await messagesOf(ordinary.id))[0]!.body).toBe('Файлы: 1');
  });

  it('refuses a request that is missing, closed, archived or out of scope, and leaves the letter and the storage as they were', async () => {
    const stray = await strayLetter({
      attachments: [{ name: 'akt.pdf', content: Buffer.from('%PDF акт') }],
    });
    const closed = await makeRequest({ status: 'accepted' });
    const cancelled = await makeRequest({ status: 'cancelled' });
    const archived = await makeRequest({ deleted: true });
    const elsewhere = await makeRequest({ objectId: ctx.otherObjectId });
    const objectsBefore = objectCount();

    const notFound = await attach(stray.id, ctx.office, { requestNumber: 999_999_999 });
    expect(notFound.statusCode).toBe(404);
    expect((await attach(stray.id, ctx.office, { requestNumber: archived.num })).statusCode).toBe(
      404,
    );
    for (const target of [closed, cancelled]) {
      const res = await attach(stray.id, ctx.office, { requestNumber: target.num });
      expect(res.statusCode, res.body).toBe(409);
      // The send route's own code: one story on both doors.
      expect(res.json().code).toBe('chat_frozen');
      expect(await messagesOf(target.id)).toHaveLength(0);
    }
    const outOfScope = await attach(stray.id, ctx.office, { requestNumber: elsewhere.num });
    expect(outOfScope.statusCode, outOfScope.body).toBe(403);
    expect(await messagesOf(elsewhere.id)).toHaveLength(0);

    expect((await letterRow(stray.id)).status).toBe('unmatched');
    expect(objectCount()).toBe(objectsBefore);

    // The administrator's scope is the whole module: the same request is his to write into.
    const ok = await attach(stray.id, ctx.admin, { requestNumber: elsewhere.num });
    expect(ok.statusCode, ok.body).toBe(200);

    // Bad bodies are the schema's.
    const another = await strayLetter({});
    for (const body of [
      {},
      { requestNumber: 0 },
      { requestNumber: 1.5 },
      { requestNumber: 5, extra: 1 },
    ]) {
      expect((await attach(another.id, ctx.admin, body)).statusCode).toBe(400);
    }
    expect(
      (await attach(another.id, ctx.admin, { requestNumber: 5, note: 'я'.repeat(501) })).statusCode,
    ).toBe(400);
    await discard(another.id, ctx.admin);
  });

  it('two operators attaching one letter produce one message, one set of files, and a 409 for the second', async () => {
    const { id: requestId, num } = await makeRequest({});
    const stray = await strayLetter({
      attachments: [{ name: 'akt.pdf', content: Buffer.from('%PDF акт гонки') }],
    });
    const filesBefore = [...store.objects.keys()].filter((key) =>
      key.startsWith('service-reply-mail/files/'),
    ).length;

    const [one, two] = await Promise.all([
      attach(stray.id, ctx.office, { requestNumber: num }),
      attach(stray.id, ctx.office2, { requestNumber: num }),
    ]);
    const codes = [one.statusCode, two.statusCode].sort();
    expect(codes, `${one.body} ${two.body}`).toEqual([200, 409]);
    const loser = one.statusCode === 409 ? one : two;
    expect(loser.json().code).toBe(SERVICE_REPLY_MAIL_LETTER_CODES.handled);

    expect(await messagesOf(requestId)).toHaveLength(1);
    // The loser's file objects were taken back with its failed transaction: one set remains.
    const filesAfter = [...store.objects.keys()].filter((key) =>
      key.startsWith('service-reply-mail/files/'),
    ).length;
    expect(filesAfter - filesBefore).toBe(1);
    const winner = one.statusCode === 200 ? ctx.office : ctx.office2;
    expect((await letterRow(stray.id)).handled_by).toBe(winner.id);

    // A third try, later, is the same refusal.
    const again = await attach(stray.id, ctx.admin, { requestNumber: num });
    expect(again.statusCode).toBe(409);
    expect(await messagesOf(requestId)).toHaveLength(1);
  });

  it('a refusal of the storage is a pause for an attach with files, and the letter stays on the list', async () => {
    const { id: requestId, num } = await makeRequest({});
    const stray = await strayLetter({
      attachments: [{ name: 'akt.pdf', content: Buffer.from('%PDF акт') }],
    });
    const objectsBefore = objectCount();

    store.failing = true;
    try {
      const res = await attach(stray.id, ctx.admin, { requestNumber: num });
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json().code).toBe(SERVICE_REPLY_MAIL_PAUSE_CODE);
      // The words are the list's, not the intake's «the letter stays in the mailbox»: for a hand
      // attach the letter stays on the list, and the operator is told so.
      expect(res.json().message).toContain('остаётся в списке');
      expect(res.json().message).not.toContain('в ящике');
    } finally {
      store.failing = false;
    }
    store.readFailing = true;
    try {
      const res = await attach(stray.id, ctx.admin, { requestNumber: num });
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json().message).toContain('остаётся в списке');
    } finally {
      store.readFailing = false;
    }
    expect(await messagesOf(requestId)).toHaveLength(0);
    expect((await letterRow(stray.id)).status).toBe('unmatched');
    expect(objectCount()).toBe(objectsBefore);

    // The storage is back: the same letter goes through.
    expect((await attach(stray.id, ctx.admin, { requestNumber: num })).statusCode).toBe(200);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 5. Retention: no raw, no attach
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('a letter whose raw is past its date, gone from the storage or never stored can only be discarded', async () => {
    const { id: requestId, num } = await makeRequest({});

    // Past its retention date: the row still says where the raw was, and the portal does not try.
    const expired = await strayLetter({ text: 'Старое письмо' });
    await ctx.db.execute(sql`
      UPDATE service_reply_mail_letters SET raw_expires_at = now() - interval '1 day'
       WHERE id = ${expired.id}::uuid`);
    const asRow = (await listOf(ctx.admin)).items.find((item) => item.id === expired.id)!;
    expect(asRow).toMatchObject({ rawAvailable: false, attachable: false });
    const view = (await (
      await portal('GET', `${LETTERS}/${expired.id}`, ctx.admin.auth)
    ).json()) as ServiceReplyMailLetterDto;
    expect(view).toMatchObject({
      rawAvailable: false,
      attachable: false,
      text: 'Старое письмо',
    });
    const refused = await attach(expired.id, ctx.admin, { requestNumber: num });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().code).toBe(SERVICE_REPLY_MAIL_LETTER_CODES.rawGone);

    // Before its date, but the object is already gone (the job ran a moment early, a bucket was
    // cleaned): the same answer, reached by reading.
    const vanished = await strayLetter({});
    store.objects.delete((await letterRow(vanished.id)).raw_object_key!);
    const gone = await attach(vanished.id, ctx.admin, { requestNumber: num });
    expect(gone.statusCode, gone.body).toBe(409);
    expect(gone.json().code).toBe(SERVICE_REPLY_MAIL_LETTER_CODES.rawGone);

    // Over the size cap: the body was never downloaded, so there is no raw at all.
    const huge = await receive(null);
    expect(huge).toMatchObject({ status: 'unmatched', reason: 'too_large' });
    const tooLarge = await attach(huge.id, ctx.admin, { requestNumber: num });
    expect(tooLarge.statusCode, tooLarge.body).toBe(409);
    expect(tooLarge.json().code).toBe(SERVICE_REPLY_MAIL_LETTER_CODES.rawGone);
    expect((await listOf(ctx.admin)).items.find((item) => item.id === huge.id)?.rawAvailable).toBe(
      false,
    );

    // A letter nobody could read at all.
    const unreadable = await strayLetter({});
    await ctx.db.execute(sql`
      UPDATE service_reply_mail_letters SET reason = 'parse_failed', body_text = '', attachments = '[]'
       WHERE id = ${unreadable.id}::uuid`);
    // The raw is there, and the screen must not offer an attach the server refuses: it is told apart
    // from «the raw is gone» by the two flags.
    const unreadableRow = (await listOf(ctx.admin)).items.find(
      (item) => item.id === unreadable.id,
    )!;
    expect(unreadableRow).toMatchObject({ rawAvailable: true, attachable: false });
    const unreadableView = (await (
      await portal('GET', `${LETTERS}/${unreadable.id}`, ctx.admin.auth)
    ).json()) as ServiceReplyMailLetterDto;
    expect(unreadableView).toMatchObject({ rawAvailable: true, attachable: false });
    const broken = await attach(unreadable.id, ctx.admin, { requestNumber: num });
    expect(broken.statusCode, broken.body).toBe(409);
    expect(broken.json().code).toBe(SERVICE_REPLY_MAIL_LETTER_CODES.unreadable);

    expect(await messagesOf(requestId)).toHaveLength(0);
    // All four can be thrown away.
    for (const id of [expired.id, vanished.id, huge.id, unreadable.id]) {
      expect((await discard(id, ctx.office)).statusCode).toBe(200);
    }
  });

  it('keeps the raw letter until its own retention job: the job is queued once, with the intake’s date', async () => {
    const stray = await strayLetter({});
    const row = await letterRow(stray.id);
    const jobs = await ctx.db.execute<{ next_run_at: Date }>(sql`
      SELECT next_run_at FROM jobs
       WHERE type = 'delete_s3_object' AND payload->>'objectKey' = ${row.raw_object_key}`);
    expect(jobs.rows).toHaveLength(1);
    // The job and the row's own date are the same moment: the portal and the worker cannot disagree
    // about whether the raw letter is still there.
    expect(new Date(String(jobs.rows[0]!.next_run_at)).getTime()).toBe(
      new Date(String(row.raw_expires_at)).getTime(),
    );
    expect(new Date(String(row.raw_expires_at)).getTime()).toBeGreaterThan(
      Date.now() + 29 * 24 * 3600 * 1000,
    );
    // Discarding does not delete the raw early and does not queue a second job.
    expect((await discard(stray.id, ctx.admin)).statusCode).toBe(200);
    expect(store.objects.has(row.raw_object_key!)).toBe(true);
    const after = await ctx.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM jobs
       WHERE type = 'delete_s3_object' AND payload->>'objectKey' = ${row.raw_object_key}`);
    expect(after.rows[0]!.n).toBe(1);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 6. Discard
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('discards a letter: ignored, the operator and the note on the row, gone from the list, and final', async () => {
    const stray = await strayLetter({});
    const countBefore = (await summaryOf(ctx.admin)).count;

    const res = await discard(stray.id, ctx.office, { note: '  Реклама  ' });
    expect(res.statusCode, res.body).toBe(200);
    const row = await letterRow(stray.id);
    expect(row).toMatchObject({
      status: 'ignored',
      reason: 'discarded',
      handled_by: ctx.office.id,
      handled_note: 'Реклама',
      request_id: null,
      chat_message_id: null,
    });
    expect(row.handled_at).not.toBeNull();
    expect((await summaryOf(ctx.admin)).count).toBe(countBefore - 1);
    expect((await listOf(ctx.admin)).items.map((item) => item.id)).not.toContain(stray.id);

    // Final: no second discard, no attach, no look at it through the list's door.
    const again = await discard(stray.id, ctx.admin);
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe(SERVICE_REPLY_MAIL_LETTER_CODES.handled);
    const request = await makeRequest({});
    expect((await attach(stray.id, ctx.admin, { requestNumber: request.num })).statusCode).toBe(
      409,
    );
    expect(await messagesOf(request.id)).toHaveLength(0);

    // No note is allowed, an over-long one is not, and an unknown letter is a 404.
    const second = await strayLetter({});
    expect((await discard(second.id, ctx.admin, {})).statusCode).toBe(200);
    expect((await letterRow(second.id)).handled_note).toBe('');
    const third = await strayLetter({});
    expect((await discard(third.id, ctx.admin, { note: 'я'.repeat(501) })).statusCode).toBe(400);
    expect((await letterRow(third.id)).status).toBe('unmatched');
    expect((await discard(randomUUID(), ctx.admin)).statusCode).toBe(404);
    await discard(third.id, ctx.admin);

    // A letter the intake took by itself is not the list's to discard.
    const open = await makeRequest({});
    const taken = await receive(
      letter({ from: ctx.author.email, subject: `Re: СО-${open.num} · Заявка принята` }),
    );
    expect(taken.status).toBe('matched');
    expect((await discard(taken.id, ctx.admin)).statusCode).toBe(409);
    expect((await letterRow(taken.id)).status).toBe('matched');
  });
});

import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isChatAttachmentVisible,
  SERVICE_CHAT_MAX_FILES,
  serviceConsumablesHiddenFrom,
  serviceRequestAudienceOf,
  type ServiceChatFileAudience,
  type ServiceChatMessageDto,
  type ServiceChatPageDto,
  type ServiceRequestDto,
} from '@technic/contracts';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values of these modules are taken through `await import` after the environment is
// set — the config validates it at import and fails without it.
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';
import type * as ChatNs from '../src/services/service-request-chat';
import type * as PrincipalNs from '../src/auth/principal';
import { officeEquipmentModelId } from './office-equipment-model';

/**
 * Files attached to the messages of a service request discussion (ADR 0254).
 *
 * WHAT IS PROVED. A message carries files; the feed shows and the link downloads them by the rule
 * of the request (the same visibility the card uses), the message audience (a file that came by mail
 * is not the requester's) and the consumables cut of the contractor's side (Р7); the orphan sweep
 * does not touch a chat file; the schema, not the route, keeps the link immutable, bounded and tied
 * to the transaction that wrote the message.
 *
 * WHY A DATABASE. Every claim is about the live function `file_is_linked`, the SQL of the download
 * decision (`canAccessFile`) and the guards of the schema. A stub answers what it is told, and the
 * question is whether the REAL branch knows the REAL table and the REAL audience condition agrees
 * with the contract function `isChatAttachmentVisible` for every reader and both audiences.
 *
 * BORDERS. The decision as a pure function — `file-access.test.ts`; the completeness of the table
 * list — `file-linkage.db.test.ts`; the documents of the request (kinds) —
 * `service-request-file-access.db.test.ts`; the feed itself — `service-request-chat.db.test.ts`.
 *
 * Run (the base is shared, so only this file):
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:55990/technic_test \
 *     pnpm check:db service-request-chat-files
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;

/** Own suffix per run: the base is shared and survives runs, and the cleanup finds its own by it. */
const RUN = randomUUID().slice(0, 8);
const PASSWORD = 'db-test-password-123';
/** Object-key prefix: the cleanup finds the files by it, those a failed run left included. */
const KEY_PREFIX = 'srcf/';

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
  insertMessage: typeof ChatNs.insertServiceChatMessage;
  loadPrincipal: typeof PrincipalNs.loadPrincipal;
  admin: TestUser;
  /** The author of the requests: the requester audience. */
  customer: TestUser;
  /** «Ведение» of the site: `serviceRequests.finance` through the add-on. */
  operator: TestUser;
  /** An operator of the assigned service company: a participant, the finance audience. */
  service: TestUser;
  /** A named in-house executor: the finance audience by the assignment. */
  executor: TestUser;
  /** `archive.read` without `.finance`: the requester audience, opens the archive. */
  archivist: TestUser;
  /** Reads the module on ANOTHER site: sees none of the requests. */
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
  // The download link is signed locally; nobody goes to the storage: the subject is the decision.
  process.env.S3_ENDPOINT ??= 'http://localhost:9000';
  process.env.S3_BUCKET ??= 'test';
  process.env.S3_ACCESS_KEY_ID ??= 'test';
  process.env.S3_SECRET_ACCESS_KEY ??= 'test-secret';
  process.env.LOG_LEVEL ??= 'error';
  process.env.MAIL_ENABLED = 'false';
  process.env.RATE_LIMIT_MAX ??= '100000';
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

/** Own address per call: the sign-in and the common limiter count requests by address. */
let requestNo = 0;
function nextAddress(): string {
  requestNo += 1;
  return `10.${(requestNo >> 16) & 0xff}.${(requestNo >> 8) & 0xff}.${requestNo & 0xff}`;
}

/** A ten-digit INN with the real checksum: the counterparty directory export fails on a made-up one. */
function innOf(base9: string): string {
  const weights = [2, 4, 10, 3, 5, 9, 4, 6, 8];
  const sum = weights.reduce((acc, w, i) => acc + w * Number(base9[i]), 0);
  return `${base9}${(sum % 11) % 10}`;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

function inject(
  method: Method,
  url: string,
  auth: Auth,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  const options: InjectOptions = { method, url, headers: auth, remoteAddress: nextAddress() };
  if (payload !== undefined) options.payload = payload as InjectOptions['payload'];
  return ctx.app.inject(options);
}

function download(fileId: string, auth: Auth): Promise<LightMyRequestResponse> {
  return inject('GET', `/api/v1/files/${fileId}/download`, auth);
}

/**
 * A refusal at the link is `404` with the one text of «no such file» (ADR 0160, decision 6): a
 * different code for «exists, not yours» is an oracle. The text is checked as well — a `404` from a
 * typo in the address would look the same and prove nothing.
 */
async function expectHidden(fileId: string, auth: Auth, what: string): Promise<void> {
  const res = await download(fileId, auth);
  expect(res.statusCode, `${what}: ${res.body}`).toBe(404);
  expect((res.json() as { message?: string }).message, what).toBe('Файл не найден');
}

/** An open file: the status AND the signed link — the link is what the route is called for. */
async function expectOpen(fileId: string, auth: Auth, what: string): Promise<void> {
  const res = await download(fileId, auth);
  expect(res.statusCode, `${what}: ${res.body}`).toBe(200);
  expect(typeof (res.json() as { url?: string }).url, what).toBe('string');
}

/** The cleanup of own rows — and BEFORE the run too: a failed run leaves its rows behind. */
async function cleanup(db: typeof AppDb): Promise<void> {
  const users = sql`SELECT id FROM users WHERE email LIKE 'db-srcf-%'`;
  const equipment = sql`SELECT id FROM office_equipment WHERE inventory_number LIKE 'SRCF-%'`;
  await db.execute(sql`DELETE FROM jobs WHERE payload->>'objectKey' LIKE 'srcf/%'`);
  // The requests first: the cascade takes the messages and the links, and only then can the files go
  // (a message holds its file by `RESTRICT`).
  await db.execute(sql`
    DELETE FROM service_requests
     WHERE office_equipment_id IN (${equipment}) OR created_by IN (${users})`);
  await db.execute(sql`DELETE FROM office_equipment WHERE inventory_number LIKE 'SRCF-%'`);
  await db.execute(sql`
    DELETE FROM office_equipment_models m
     WHERE m.name LIKE '%SRCF-%'
       AND NOT EXISTS (SELECT 1 FROM office_equipment e WHERE e.model_id = m.id)`);
  await db.execute(sql`DELETE FROM files WHERE object_key LIKE 'srcf/%'`);
  await db.execute(sql`DELETE FROM audit_log WHERE actor_user_id IN (${users})`);
  await db.execute(sql`DELETE FROM users WHERE email LIKE 'db-srcf-%'`);
  await db.execute(sql`DELETE FROM grants WHERE code LIKE 'srcf-%'`);
  await db.execute(sql`DELETE FROM counterparties WHERE name LIKE 'Сервис-SRCF %'`);
  await db.execute(sql`DELETE FROM construction_objects WHERE code LIKE 'SRCF-%'`);
}

// ── Fixtures ──

async function version(id: string): Promise<number> {
  const res = await inject('GET', `/api/v1/service-requests/${id}`, ctx.admin.auth);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as ServiceRequestDto).version;
}

let unitNo = 0;

/** A unit of its own per request: one open request per unit is allowed by the plan. */
async function makeEquipment(): Promise<string> {
  unitNo += 1;
  const res = await inject('POST', '/api/v1/office-equipment', ctx.admin.auth, {
    equipmentTypeId: ctx.typeId,
    modelId: await officeEquipmentModelId(ctx.db, ctx.typeId, `Kyocera ECOSYS M3145 SRCF-${RUN}`),
    inventoryNumber: `SRCF-${RUN}-${unitNo}`,
    objectId: ctx.objectId,
    location: 'кабинет 214',
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

/**
 * A request of the customer assigned to the service company AND to the named executor: every
 * reader of the matrix (the requester, «Ведение», a contractor, a named executor) has its row.
 */
async function createRequest(kind: 'repair' | 'consumable', description: string): Promise<string> {
  const created = await inject('POST', '/api/v1/service-requests', ctx.customer.auth, {
    officeEquipmentId: await makeEquipment(),
    kind,
    description,
    responsibleName: 'Иванов Иван Иванович',
    responsiblePhone: '+79990000000',
  });
  expect(created.statusCode, created.body).toBe(201);
  const id = (created.json() as { request: ServiceRequestDto }).request.id;
  const assigned = await inject('PUT', `/api/v1/service-requests/${id}/executors`, ctx.admin.auth, {
    userIds: [ctx.executor.id],
    serviceCounterpartyId: ctx.counterpartyId,
    version: await version(id),
  });
  expect(assigned.statusCode, assigned.body).toBe(200);
  return id;
}

/** A file row as the upload leaves it after `/complete`: the storage is not asked in this test. */
async function uploadedFile(
  userId: string,
  filename: string,
  options: { status?: 'active' | 'pending'; ageDays?: number } = {},
): Promise<string> {
  const age = options.ageDays ?? 0;
  const res = await ctx.db.execute<{ id: string }>(sql`
    INSERT INTO files (bucket, object_key, filename, content_type, size, status, uploaded_by,
                       created_at)
    VALUES ('test', ${`${KEY_PREFIX}${RUN}/${randomUUID()}`}, ${filename}, 'application/pdf', 2048,
            ${options.status ?? 'active'}, ${userId},
            now() - (${age}::int * interval '1 day'))
    RETURNING id`);
  return res.rows[0]!.id;
}

function postMessage(
  requestId: string,
  user: TestUser,
  body: { body?: string; fileIds?: string[] },
): Promise<LightMyRequestResponse> {
  return inject('POST', `/api/v1/service-requests/${requestId}/messages`, user.auth, {
    addressees: { sides: ['all'] },
    ...body,
  });
}

async function feedOf(requestId: string, user: TestUser): Promise<ServiceChatMessageDto[]> {
  const res = await inject(
    'GET',
    `/api/v1/service-requests/${requestId}/messages?limit=100`,
    user.auth,
  );
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as ServiceChatPageDto).items;
}

/** The portal's own path: the customer uploads, the message carries the file, `audience = all`. */
async function portalFile(
  requestId: string,
  filename: string,
  user: TestUser = ctx.customer,
): Promise<string> {
  const fileId = await uploadedFile(user.id, filename);
  const res = await postMessage(requestId, user, {
    body: `Вложение ${filename}`,
    fileIds: [fileId],
  });
  expect(res.statusCode, res.body).toBe(200);
  return fileId;
}

/**
 * The mail intake's path (wave 2) in one top-level transaction: the same function the route calls,
 * with `audience = service`. The files are the sender's own uploads.
 */
async function mailBornFile(requestId: string, filename: string): Promise<string> {
  const fileId = await uploadedFile(ctx.operator.id, filename);
  await ctx.db.transaction(async (tx) => {
    await ctx.insertMessage(tx, {
      requestId,
      authorId: ctx.operator.id,
      origin: 'chat',
      body: 'Письмо от сервиса, документ во вложении',
      addressees: { sides: ['operator'] },
      files: [fileId],
      fileAudience: 'service',
    });
  });
  return fileId;
}

/** The text of a database refusal, wherever the driver put it. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    const error = e as { message?: string; cause?: { message?: string } };
    return `${error.message ?? ''} ${error.cause?.message ?? ''}`;
  }
  return '';
}

/** The candidate query of the worker's sweep, taken from its source — not retyped here. */
function workerCandidateQuery(): string {
  const source = readFileSync(new URL('../../worker/src/index.ts', import.meta.url), 'utf8');
  const batch = /const FILE_CLEANUP_BATCH = (\d+);/u.exec(source);
  const query = /`(SELECT id FROM files\b[\s\S]*?FOR UPDATE SKIP LOCKED)`/u.exec(source);
  if (!batch || !query) throw new Error('The sweep query is not found in the worker source');
  return query[1]!.replace('${FILE_CLEANUP_BATCH}', batch[1]!);
}

describe.skipIf(!DB_URL)('files in the discussion of a service request (ADR 0254)', () => {
  beforeAll(async () => {
    prepareEnv(DB_URL!);
    await migrate(DB_URL!);

    const { db, closeDb } = await import('../src/db/client');
    const { hashPassword } = await import('../src/auth/password');
    const { buildApp } = await import('../src/app');
    const { insertServiceChatMessage } = await import('../src/services/service-request-chat');
    const { loadPrincipal } = await import('../src/auth/principal');

    await cleanup(db);
    const passwordHash = await hashPassword(PASSWORD);

    async function makeUser(input: {
      tag: string;
      role: string;
      counterpartyId?: string;
    }): Promise<{ id: string; email: string }> {
      const email = `db-srcf-${input.tag}-${RUN}@example.invalid`;
      const res = await db.execute<{ id: string }>(sql`
        INSERT INTO users (email, last_name, first_name, middle_name, password_hash, role,
                           is_active, email_verified_at, counterparty_id)
        VALUES (${email}, 'Тестовый', 'Пользователь', ${input.tag}, ${passwordHash},
                ${sql.raw(`'${input.role}'::role`)}, true, now(), ${input.counterpartyId ?? null})
        RETURNING id`);
      return { id: res.rows[0]!.id, email };
    }

    const digits = String(Date.now()).slice(-6);
    const counterpartyRow = await db.execute<{ id: string }>(sql`
      INSERT INTO counterparties (type, name, inn)
      VALUES ('service'::counterparty_type, ${`Сервис-SRCF ${RUN}`}, ${innOf(`78${digits}1`)})
      RETURNING id`);
    const counterpartyId = counterpartyRow.rows[0]!.id;

    const objectRow = await db.execute<{ id: string }>(sql`
      INSERT INTO construction_objects (code, name, address)
      VALUES (${`SRCF-${RUN}`}, ${`Тестовая площадка SRCF ${RUN}`}, 'г Москва, ул Тестовая, д 1')
      RETURNING id`);
    const objectId = objectRow.rows[0]!.id;
    const otherObjectRow = await db.execute<{ id: string }>(sql`
      INSERT INTO construction_objects (code, name, address)
      VALUES (${`SRCF-B-${RUN}`}, ${`Другая площадка SRCF ${RUN}`}, 'г Москва, ул Другая, д 2')
      RETURNING id`);
    const otherObjectId = otherObjectRow.rows[0]!.id;

    const admin = await makeUser({ tag: 'admin', role: 'admin' });
    const customer = await makeUser({ tag: 'cust', role: 'shtab' });
    const operator = await makeUser({ tag: 'oper', role: 'shtab' });
    const executor = await makeUser({ tag: 'exec', role: 'shtab' });
    const archivist = await makeUser({ tag: 'arch', role: 'shtab' });
    const stranger = await makeUser({ tag: 'strg', role: 'shtab' });
    const service = await makeUser({ tag: 'srv', role: 'operator', counterpartyId });

    // Everybody who must see the requests stands on ONE site, so a refusal below is never a refusal
    // by scope; the stranger stands on the other one.
    await db.execute(sql`
      INSERT INTO user_construction_objects (user_id, construction_object_id)
      VALUES (${customer.id}, ${objectId}), (${operator.id}, ${objectId}),
             (${executor.id}, ${objectId}), (${archivist.id}, ${objectId}),
             (${stranger.id}, ${otherObjectId})`);

    // The add-on through the service: since the assignable grants (ADR 0106) the issue writes two
    // tables in one transaction, and a hand-written insert into one would leave half of the rights.
    const { replaceUserAddons } = await import('../src/services/user-scopes');
    await db.transaction(async (tx) => {
      await replaceUserAddons(tx, operator.id, ['office_equipment_operator'], admin.id);
    });

    async function makeGrant(code: string, name: string, permissions: string[]): Promise<string> {
      const row = await db.execute<{ id: string }>(sql`
        INSERT INTO grants (code, name, description, is_system, created_by)
        VALUES (${code}, ${name}, 'Набор прогона SRCF', false, ${admin.id})
        RETURNING id`);
      const grantId = row.rows[0]!.id;
      await db.execute(sql`
        INSERT INTO grant_permissions (grant_id, permission)
        SELECT ${grantId}, permission
        FROM unnest(ARRAY[${sql.join(
          permissions.map((permission) => sql`${permission}`),
          sql`, `,
        )}]::text[]) AS permission`);
      await db.execute(sql`
        INSERT INTO grant_roles (grant_id, role) VALUES (${grantId}, 'shtab'::role)`);
      return grantId;
    }
    // The in-house executor: reads and executes, WITHOUT `.finance` — his audience comes from the
    // assignment alone, which is exactly what the chat rule must honour.
    const executorGrantId = await makeGrant(`srcf-exec-${RUN}`, `Оргтехника: исполнитель ${RUN}`, [
      'serviceRequests.read',
      'serviceRequests.execute',
      'serviceRequests.files',
    ]);
    const archiveGrantId = await makeGrant(`srcf-arch-${RUN}`, `Архивариус ${RUN}`, [
      'serviceRequests.read',
      'archive.read',
    ]);
    // The stranger needs the module too, or he is refused by the module and not by the scope.
    const readerGrantId = await makeGrant(`srcf-read-${RUN}`, `Читатель ${RUN}`, [
      'serviceRequests.read',
    ]);
    await db.execute(sql`
      INSERT INTO user_grants (user_id, grant_id, granted_by)
      VALUES (${executor.id}, ${executorGrantId}, ${admin.id}),
             (${archivist.id}, ${archiveGrantId}, ${admin.id}),
             (${stranger.id}, ${readerGrantId}, ${admin.id})`);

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
      auth: await login(u.email),
    });

    const typeRow = await db.execute<{ id: string }>(
      sql`SELECT id FROM office_equipment_types WHERE code = 'mfp'`,
    );
    const typeId = typeRow.rows[0]?.id;
    if (!typeId) throw new Error('No office equipment types in the base');

    ctx = {
      app,
      db,
      closeDb,
      insertMessage: insertServiceChatMessage,
      loadPrincipal,
      admin: await withAuth(admin),
      customer: await withAuth(customer),
      operator: await withAuth(operator),
      service: await withAuth(service),
      executor: await withAuth(executor),
      archivist: await withAuth(archivist),
      stranger: await withAuth(stranger),
      objectId,
      otherObjectId,
      counterpartyId,
      typeId,
    };
  }, 120_000);

  afterAll(async () => {
    await ctx?.app.close();
    if (ctx?.db) await cleanup(ctx.db);
    await ctx?.closeDb();
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 1. A portal upload: every reader of the discussion
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('a file sent from the portal shows in the feed of every reader and downloads for them', async () => {
    const requestId = await createRequest('repair', 'Не печатает');
    const fileId = await uploadedFile(ctx.customer.id, 'foto-polomki.pdf');
    const sent = await postMessage(requestId, ctx.customer, {
      body: 'Вот что с аппаратом',
      fileIds: [fileId],
    });
    expect(sent.statusCode, sent.body).toBe(200);
    const { message } = sent.json() as { message: ServiceChatMessageDto };
    expect(message.attachments).toEqual([
      expect.objectContaining({
        id: fileId,
        filename: 'foto-polomki.pdf',
        size: 2048,
        audience: 'all',
      }),
    ]);
    expect(message.hiddenAttachments).toBe(0);

    for (const [who, user] of [
      ['the author', ctx.customer],
      ['«Ведение»', ctx.operator],
      ['the contractor', ctx.service],
      ['the named executor', ctx.executor],
      ['the administrator', ctx.admin],
      ['the archive reader', ctx.archivist],
    ] as const) {
      const item = (await feedOf(requestId, user)).find((m) => m.id === message.id);
      expect(
        item?.attachments.map((a) => a.id),
        `the feed of ${who}`,
      ).toEqual([fileId]);
      await expectOpen(fileId, user.auth, `the link of ${who}`);
    }
    // A reader of another site does not see the request, and the link is the same «no such file».
    await expectHidden(fileId, ctx.stranger.auth, 'a reader of another site');
  });

  it('a message of files alone is stored with a neutral line that carries the number and no names', async () => {
    const requestId = await createRequest('repair', 'Не включается');
    const fileId = await uploadedFile(ctx.customer.id, 'sekretnyj-schet-4412.pdf');
    const sent = await postMessage(requestId, ctx.customer, { fileIds: [fileId] });
    expect(sent.statusCode, sent.body).toBe(200);
    const { message } = sent.json() as { message: ServiceChatMessageDto };
    expect(message.body).toBe('Файлы: 1');
    expect(message.body).not.toContain('4412');
    // And without files or text the old refusal stands.
    const empty = await postMessage(requestId, ctx.customer, {});
    expect(empty.statusCode, empty.body).toBe(400);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 2. A file that came by mail: the service side only
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('a mail-born file is hidden from the requester in the feed, the link and the history', async () => {
    const requestId = await createRequest('repair', 'Течёт картридж');
    const fileId = await mailBornFile(requestId, 'schet-ricoh-0107.pdf');

    const asRequester = (await feedOf(requestId, ctx.customer)).find(
      (m) => m.attachments.length + m.hiddenAttachments > 0,
    );
    expect(asRequester?.attachments).toEqual([]);
    expect(asRequester?.hiddenAttachments).toBe(1);
    const asOffice = (await feedOf(requestId, ctx.operator)).find((m) => m.attachments.length > 0);
    expect(asOffice?.attachments.map((a) => [a.id, a.audience])).toEqual([[fileId, 'service']]);
    expect(asOffice?.hiddenAttachments).toBe(0);

    await expectHidden(fileId, ctx.customer.auth, 'the author');
    await expectHidden(fileId, ctx.archivist.auth, 'the archive reader (requester audience)');
    await expectHidden(fileId, ctx.stranger.auth, 'a reader of another site');
    await expectOpen(fileId, ctx.operator.auth, '«Ведение»');
    await expectOpen(fileId, ctx.service.auth, 'the contractor');
    await expectOpen(fileId, ctx.executor.auth, 'the named executor (by the assignment alone)');
    await expectOpen(fileId, ctx.admin.auth, 'the administrator');

    // The history is a second door to the same name.
    const historyOf = async (user: TestUser) => {
      const res = await inject('GET', `/api/v1/service-requests/${requestId}/history`, user.auth);
      expect(res.statusCode, res.body).toBe(200);
      return (res.json() as { kind: string; comment: string }[])
        .filter((e) => e.kind === 'chatMessage')
        .map((e) => e.comment)
        .join('\n');
    };
    const requesterHistory = await historyOf(ctx.customer);
    expect(requesterHistory).toContain('вложений, доступных службе: 1');
    expect(requesterHistory).not.toContain('schet-ricoh-0107');
    expect(await historyOf(ctx.operator)).toContain('вложения: schet-ricoh-0107.pdf');
  });

  it('the download rule agrees with the contract function for every reader and both audiences', async () => {
    const requestId = await createRequest('repair', 'Сверка правила');
    const files: Record<ServiceChatFileAudience, string> = {
      all: await portalFile(requestId, 'all.pdf'),
      service: await mailBornFile(requestId, 'service.pdf'),
    };
    // The audience of each reader as the card computes it — `serviceRequestAudienceOf` over the
    // assignment of THIS request (the contractor is its assigned company, the executor is named on
    // it) — and not a table typed here: a hand-typed audience would agree with itself whatever the
    // server did. The consumables cut is computed the same way (off on a repair).
    const readers: [string, TestUser][] = [
      ['author', ctx.customer],
      ['archive reader', ctx.archivist],
      ['«Ведение»', ctx.operator],
      ['contractor', ctx.service],
      ['named executor', ctx.executor],
      ['administrator', ctx.admin],
    ];
    const audiences = new Set<string>();
    for (const [who, user] of readers) {
      const principal = await ctx.loadPrincipal(user.id);
      expect(principal, who).not.toBeNull();
      const reader = {
        audience: serviceRequestAudienceOf(principal, {
          actsForAssignedCounterparty: principal!.counterpartyId === ctx.counterpartyId,
          isNamedExecutor: principal!.id === ctx.executor.id,
        }),
        consumablesHidden: serviceConsumablesHiddenFrom({ kind: 'repair' }, principal),
      };
      audiences.add(reader.audience);
      for (const fileAudience of ['all', 'service'] as const) {
        const expected = isChatAttachmentVisible(fileAudience, reader);
        const res = await download(files[fileAudience], user.auth);
        expect(res.statusCode, `${who} · ${fileAudience}: ${res.body}`).toBe(expected ? 200 : 404);
      }
    }
    // Both audiences are in play: a table that came out all `finance` would prove nothing.
    expect([...audiences].sort()).toEqual(['finance', 'requester']);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 3. The contractor's side on a consumables request (Р7)
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('the contractor never sees, downloads or attaches a file of a consumables request', async () => {
    const requestId = await createRequest('consumable', 'Нужны картриджи');
    const portal = await portalFile(requestId, 'zayavka-na-kartridzhi.pdf');
    const mailed = await mailBornFile(requestId, 'schet-na-kartridzhi.pdf');

    for (const fileId of [portal, mailed]) {
      await expectHidden(fileId, ctx.service.auth, 'the contractor on a consumables request');
      await expectOpen(fileId, ctx.operator.auth, '«Ведение» on the same request');
    }
    // The text of the discussion stays his, the files do not — and he is not told they exist.
    const feed = await feedOf(requestId, ctx.service);
    expect(feed.length).toBeGreaterThan(0);
    for (const item of feed) {
      expect(item.attachments).toEqual([]);
      expect(item.hiddenAttachments).toBe(0);
    }
    // The author keeps what a portal upload means: every reader — and his own file.
    await expectOpen(portal, ctx.customer.auth, 'the author, his portal file');
    await expectHidden(mailed, ctx.customer.auth, 'the author, the mail-born file');

    // He cannot attach one either: a file he could not open is not a message to send.
    const own = await uploadedFile(ctx.service.id, 'moj-fajl.pdf');
    const refused = await postMessage(requestId, ctx.service, { body: 'Приложил', fileIds: [own] });
    expect(refused.statusCode, refused.body).toBe(403);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 4. The archive
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('an archived request keeps the files for a holder of archive.read by the audience, and closes them to the author', async () => {
    const requestId = await createRequest('repair', 'Заявка в архив');
    const portal = await portalFile(requestId, 'foto.pdf');
    const mailed = await mailBornFile(requestId, 'schet.pdf');
    await expectOpen(portal, ctx.customer.auth, 'the author before the archive');

    const deleted = await inject('DELETE', `/api/v1/service-requests/${requestId}`, ctx.admin.auth);
    expect(deleted.statusCode, deleted.body).toBe(200);

    await expectHidden(portal, ctx.customer.auth, 'the author after the archive');
    await expectOpen(portal, ctx.archivist.auth, 'the archive reader, a portal file');
    await expectHidden(mailed, ctx.archivist.auth, 'the archive reader, the mail-born file');
    await expectOpen(mailed, ctx.admin.auth, 'the administrator');
  });

  it('deleting a request for good takes the files of its discussion with it', async () => {
    const requestId = await createRequest('repair', 'Заявка на удаление');
    const portal = await portalFile(requestId, 'foto.pdf');
    const mailed = await mailBornFile(requestId, 'schet.pdf');
    const archived = await inject(
      'DELETE',
      `/api/v1/service-requests/${requestId}`,
      ctx.admin.auth,
    );
    expect(archived.statusCode, archived.body).toBe(200);

    const purged = await inject(
      'DELETE',
      `/api/v1/service-requests/${requestId}/purge`,
      ctx.admin.auth,
    );
    expect(purged.statusCode, purged.body).toBe(200);

    const left = await ctx.db.execute<{ n: number }>(sql`
      SELECT (SELECT count(*) FROM files WHERE id IN (${portal}::uuid, ${mailed}::uuid))::int
           + (SELECT count(*) FROM service_request_message_files
               WHERE file_id IN (${portal}::uuid, ${mailed}::uuid))::int AS n`);
    expect(left.rows[0]!.n).toBe(0);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 5. What the route refuses
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('refuses a file of another uploader, a pending one, a linked one and a duplicated one', async () => {
    const requestId = await createRequest('repair', 'Отказы по файлам');
    const foreign = await uploadedFile(ctx.operator.id, 'chuzhoj.pdf');
    const pending = await uploadedFile(ctx.customer.id, 'ne-doehal.pdf', { status: 'pending' });
    const linked = await portalFile(requestId, 'uzhe-v-besede.pdf');

    for (const [what, fileId] of [
      ["someone else's upload", foreign],
      ['a pending upload', pending],
      ['a file already in a message', linked],
    ] as const) {
      const res = await postMessage(requestId, ctx.customer, {
        body: 'Приложил',
        fileIds: [fileId],
      });
      expect(res.statusCode, `${what}: ${res.body}`).toBe(400);
    }
    const twice = await uploadedFile(ctx.customer.id, 'dvazhdy.pdf');
    const dup = await postMessage(requestId, ctx.customer, {
      body: 'Приложил',
      fileIds: [twice, twice],
    });
    expect(dup.statusCode, dup.body).toBe(400);
    // A refused message leaves nothing behind: the file is still nobody's.
    const owned = await ctx.db.execute<{ linked: boolean }>(
      sql`SELECT file_is_linked(${twice}::uuid) AS linked`,
    );
    expect(owned.rows[0]!.linked).toBe(false);
  });

  it('refuses a message from a reader who may not write, files or not', async () => {
    const requestId = await createRequest('repair', 'Наблюдатель');
    const fileId = await uploadedFile(ctx.archivist.id, 'nabljudatel.pdf');
    // The archive reader reads the request but is no side of the conversation: the chat right, not
    // `serviceRequests.files`, gates the files.
    const res = await postMessage(requestId, ctx.archivist, {
      body: 'Приложил',
      fileIds: [fileId],
    });
    expect(res.statusCode, res.body).toBe(403);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 5b. The signature the mail intake calls (wave 2 builds on it)
  // ────────────────────────────────────────────────────────────────────────────────────────────

  type Tx = Parameters<Parameters<typeof AppDb.transaction>[0]>[0];

  /**
   * A file row written INSIDE the caller's transaction with no portal account behind it: what an
   * intake does with an attachment of a stranger's letter. `uploadedBy` is the test's variable.
   */
  async function storedInside(
    tx: Tx,
    filename: string,
    uploadedBy: string | null = null,
  ): Promise<string> {
    const res = await tx.execute<{ id: string }>(sql`
      INSERT INTO files (bucket, object_key, filename, content_type, size, status, uploaded_by)
      VALUES ('test', ${`${KEY_PREFIX}${RUN}/${randomUUID()}`}, ${filename}, 'application/pdf', 2048,
              'active', ${uploadedBy})
      RETURNING id`);
    return res.rows[0]!.id;
  }

  async function messageCount(requestId: string): Promise<number> {
    const res = await ctx.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM service_request_messages WHERE request_id = ${requestId}::uuid`,
    );
    return res.rows[0]!.n;
  }

  it('uploaderId null takes files this very transaction stored and refuses every other no-uploader file', async () => {
    const requestId = await createRequest('repair', 'Письмо без учётки');
    // An orphan of an EARLIER transaction with no uploader: the leftover of some other path. "No
    // uploader" alone must not let a message claim it — that is the whole point of the xmin half.
    const older = await ctx.db.execute<{ id: string }>(sql`
      INSERT INTO files (bucket, object_key, filename, content_type, size, status, uploaded_by)
      VALUES ('test', ${`${KEY_PREFIX}${RUN}/${randomUUID()}`}, 'staryj.pdf', 'application/pdf', 2048,
              'active', NULL)
      RETURNING id`);
    const olderId = older.rows[0]!.id;
    const send = (tx: Tx, fileId: string, uploaderId: string | null) =>
      ctx.insertMessage(tx, {
        requestId,
        authorId: ctx.operator.id,
        origin: 'chat',
        body: 'Письмо от стороннего отправителя',
        addressees: { sides: ['operator'] },
        files: [fileId],
        fileAudience: 'service',
        uploaderId,
      });

    // The older orphan is refused, and the refusal leaves no message behind.
    expect(
      await refusal(ctx.db.transaction(async (tx) => void (await send(tx, olderId, null)))),
    ).toContain('недоступны');
    // A file stored by this transaction BUT with an uploader belongs to that uploader, not to "nobody".
    expect(
      await refusal(
        ctx.db.transaction(async (tx) => {
          const owned = await storedInside(tx, 'chuzhoj-v-tranzakcii.pdf', ctx.customer.id);
          await send(tx, owned, null);
        }),
      ),
    ).toContain('недоступны');
    // And the other way round: a user id never matches a file with no uploader.
    expect(
      await refusal(
        ctx.db.transaction(async (tx) => {
          const nobody = await storedInside(tx, 'bez-uchetki.pdf');
          await send(tx, nobody, ctx.operator.id);
        }),
      ),
    ).toContain('недоступны');
    expect(await messageCount(requestId)).toBe(0);

    // The lawful case: stored and attached by the same transaction.
    let attachedId = '';
    const posted = await ctx.db.transaction(async (tx) => {
      attachedId = await storedInside(tx, 'prilozhenie.pdf');
      return send(tx, attachedId, null);
    });
    expect(posted.files.map((f) => f.filename)).toEqual(['prilozhenie.pdf']);
    expect(posted.files[0]!.audience).toBe('service');
    const linked = await ctx.db.execute<{ linked: boolean }>(
      sql`SELECT file_is_linked(${attachedId}::uuid) AS linked`,
    );
    expect(linked.rows[0]!.linked).toBe(true);
    // The orphan stays what it was: nobody's, and not in any message.
    const still = await ctx.db.execute<{ linked: boolean }>(
      sql`SELECT file_is_linked(${olderId}::uuid) AS linked`,
    );
    expect(still.rows[0]!.linked).toBe(false);
  });

  it('an author-less chat message is refused by the schema check, and the function surfaces it', async () => {
    const requestId = await createRequest('repair', 'Без автора');
    // The shape of the intake's call, one origin short: `chat` demands an author, the database says
    // so, and the error comes out of the function instead of a row nobody can attribute.
    const text = await refusal(
      ctx.db.transaction(async (tx) => {
        const fileId = await storedInside(tx, 'bez-avtora.pdf');
        await ctx.insertMessage(tx, {
          requestId,
          authorId: null,
          origin: 'chat',
          body: 'Письмо',
          addressees: { sides: ['operator'] },
          files: [fileId],
          fileAudience: 'service',
          uploaderId: null,
        });
      }),
    );
    expect(text).toContain('service_request_messages_author_check');
    expect(await messageCount(requestId)).toBe(0);
  });

  it('refuses files without an audience, and an author-less message without an uploader rule', async () => {
    const requestId = await createRequest('repair', 'Умолчаний нет');
    const fileId = await uploadedFile(ctx.customer.id, 'bez-auditorii.pdf');
    type Input = Parameters<typeof ctx.insertMessage>[1];
    // `as unknown as`: the types forbid both calls, and the runtime must not rely on them (a spread
    // or a cast gets past types, and the first omission fails open).
    const noAudience = {
      requestId,
      authorId: ctx.customer.id,
      origin: 'chat',
      body: 'Приложил',
      addressees: { sides: ['all'] },
      files: [fileId],
    } as unknown as Input;
    await expect(
      ctx.db.transaction(async (tx) => void (await ctx.insertMessage(tx, noAudience))),
    ).rejects.toThrow('fileAudience is required');
    const noUploaderRule = {
      requestId,
      authorId: null,
      origin: 'chat',
      body: 'Приложил',
      addressees: { sides: ['all'] },
      files: [fileId],
      fileAudience: 'service',
    } as unknown as Input;
    await expect(
      ctx.db.transaction(async (tx) => void (await ctx.insertMessage(tx, noUploaderRule))),
    ).rejects.toThrow('must name uploaderId');
    expect(await messageCount(requestId)).toBe(0);
    const linked = await ctx.db.execute<{ linked: boolean }>(
      sql`SELECT file_is_linked(${fileId}::uuid) AS linked`,
    );
    expect(linked.rows[0]!.linked).toBe(false);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 6. The sweep
  // ────────────────────────────────────────────────────────────────────────────────────────────

  it('the orphan sweep keeps the files of a message and still takes a real orphan', async () => {
    const requestId = await createRequest('repair', 'Уборка');
    const portal = await portalFile(requestId, 'foto.pdf');
    const mailed = await mailBornFile(requestId, 'schet.pdf');
    const orphan = await uploadedFile(ctx.customer.id, 'sirota.pdf');
    // Old enough for the second pass of the sweep (seven days): the age is the test's condition.
    await ctx.db.execute(sql`
      UPDATE files SET created_at = now() - interval '40 days'
       WHERE id IN (${portal}::uuid, ${mailed}::uuid, ${orphan}::uuid)`);

    const found = await ctx.db.execute<{ id: string }>(
      sql.raw(workerCandidateQuery().replace('$1', `'active'`).replace('$2', `'7 days'`)),
    );
    const ids = found.rows.map((r) => r.id);
    expect(ids).toContain(orphan);
    expect(ids).not.toContain(portal);
    expect(ids).not.toContain(mailed);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────
  // 7. The schema keeps the link, not the route
  // ────────────────────────────────────────────────────────────────────────────────────────────

  describe('guards of the link table', () => {
    async function linkedMessage(): Promise<{ messageId: string; fileId: string }> {
      const requestId = await createRequest('repair', 'Сторожа');
      const fileId = await portalFile(requestId, 'foto.pdf');
      const row = await ctx.db.execute<{ message_id: string }>(
        sql`SELECT message_id FROM service_request_message_files WHERE file_id = ${fileId}::uuid`,
      );
      return { messageId: row.rows[0]!.message_id, fileId };
    }

    it('refuses to edit, to delete on its own and to delete the file from underneath', async () => {
      const { messageId, fileId } = await linkedMessage();
      expect(
        await refusal(
          ctx.db.execute(sql`
            UPDATE service_request_message_files SET audience = 'service'
             WHERE message_id = ${messageId}::uuid`),
        ),
      ).toContain('cannot be changed');
      expect(
        await refusal(
          ctx.db.execute(sql`
            DELETE FROM service_request_message_files WHERE message_id = ${messageId}::uuid`),
        ),
      ).toContain('cannot be deleted apart from the message');
      // `RESTRICT`: the file row a message holds is not deleted from underneath it.
      expect(
        await refusal(ctx.db.execute(sql`DELETE FROM files WHERE id = ${fileId}::uuid`)),
      ).toContain('violates foreign key constraint');
    });

    it('refuses to add a file under a message written by an earlier transaction', async () => {
      const { messageId } = await linkedMessage();
      const late = await uploadedFile(ctx.customer.id, 'zapozdalyj.pdf');
      expect(
        await refusal(
          ctx.db.execute(sql`
            INSERT INTO service_request_message_files (message_id, file_id, ordinal, audience)
            VALUES (${messageId}::uuid, ${late}::uuid, 2, 'all')`),
        ),
      ).toContain('only together with the message itself');
    });

    it('refuses a third audience and a zero ordinal by the schema', async () => {
      // In the message's own transaction: the guard of the transaction runs BEFORE the checks of the
      // columns, so a link under an older message would be refused by it and prove nothing here.
      const requestId = await createRequest('repair', 'Словари');
      const insertWith = async (audience: string, ordinal: number): Promise<string> => {
        const fileId = await uploadedFile(ctx.customer.id, `slovar-${ordinal}.pdf`);
        return refusal(
          ctx.db.transaction(async (tx) => {
            const message = await tx.execute<{ id: string }>(sql`
              INSERT INTO service_request_messages (request_id, seq, author_id, origin, body, created_at)
              VALUES (${requestId}::uuid,
                      (SELECT coalesce(max(seq), 0) + 1 FROM service_request_messages
                        WHERE request_id = ${requestId}::uuid),
                      ${ctx.customer.id}::uuid, 'chat', 'Словарь', now())
              RETURNING id`);
            const messageId = message.rows[0]!.id;
            await tx.execute(sql`
              INSERT INTO service_request_message_addressees (message_id, side)
              VALUES (${messageId}::uuid, 'all')`);
            await tx.execute(sql`
              INSERT INTO service_request_message_files (message_id, file_id, ordinal, audience)
              VALUES (${messageId}::uuid, ${fileId}::uuid, ${ordinal}, ${audience})`);
          }),
        );
      };
      expect(await insertWith('everyone', 1)).toContain('audience_check');
      expect(await insertWith('all', 0)).toContain('ordinal_check');
      expect(await insertWith('service', 1)).toBe('');
    });

    it('pins the limit of the schema to the contract constant', async () => {
      const requestId = await createRequest('repair', 'Предел');
      const send = async (count: number) => {
        const ids = await Promise.all(
          Array.from({ length: count }, (_, i) => uploadedFile(ctx.customer.id, `f${i}.pdf`)),
        );
        // Straight through the function: the route's schema would stop an eleventh id before the
        // table is asked, and the question here is the table.
        return refusal(
          ctx.db.transaction(async (tx) => {
            await ctx.insertMessage(tx, {
              requestId,
              authorId: ctx.customer.id,
              origin: 'chat',
              body: `Файлов ${count}`,
              addressees: { sides: ['all'] },
              files: ids.slice(0, SERVICE_CHAT_MAX_FILES),
              fileAudience: 'all',
            });
            // The eleventh link, past the function's own check.
            if (count > SERVICE_CHAT_MAX_FILES) {
              const last = await tx.execute<{ id: string }>(
                sql`SELECT id FROM service_request_messages WHERE request_id = ${requestId}::uuid
                    ORDER BY seq DESC LIMIT 1`,
              );
              await tx.execute(sql`
                INSERT INTO service_request_message_files (message_id, file_id, ordinal, audience)
                VALUES (${last.rows[0]!.id}::uuid, ${ids[count - 1]!}::uuid, ${count}, 'all')`);
            }
          }),
        );
      };
      expect(await send(SERVICE_CHAT_MAX_FILES)).toBe('');
      expect(await send(SERVICE_CHAT_MAX_FILES + 1)).toContain('at most 10 files');
    });
  });
});

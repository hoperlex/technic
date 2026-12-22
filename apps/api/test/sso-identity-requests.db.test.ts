import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values of these modules come through `await import` once the environment is set,
// because the config validates it on import.
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';
import type { config as appConfig } from '../src/config';
import {
  loginWithCookies,
  nextAddress,
  sessionForUser,
  type CookieSession,
  type RequestAuth,
} from './cookie-session';
import {
  installKeycloakStub,
  member as newMember,
  prepareApiEnv,
  ssoEnvironment,
  type KcMemberStub,
  type KeycloakStub,
} from './sso-test-kit';

/**
 * The admin side of the su10 single sign-on (ADR 0266, stage 2) over HTTP, on a live schema: the
 * tab «Заявки на доступ» and what its buttons do, the unlink of an account, the temporary password
 * of an account created from a request, and the letter «Доступ открыт».
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:55811/postgres \
 *     pnpm check:db sso-identity-requests
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const RUN = randomUUID().slice(0, 8);
const ENV = ssoEnvironment(RUN);
const ADMIN_EMAIL = `sso-req-admin-${RUN}@example.invalid`;
const PASSWORD = 'sso-req-password-123';
const TEMP_PASSWORD = 'Temporary-Pass-4821x';
const EMAIL_PREFIX = `sso-req-${RUN}-`;

interface Ctx {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  closeDb: () => Promise<void>;
  adminSession: CookieSession;
  admin: RequestAuth;
  passwordHash: string;
  stub: KeycloakStub;
  config: typeof appConfig;
  runPass: () => Promise<{ created: number; linked: number }>;
}

let ctx: Ctx;
const usedSubjects = new Set<string>();
/** SNILS of the person cards this file made, removed after the accounts that point at them. */
const createdSnils: string[] = [];

function member(overrides: Partial<KcMemberStub> = {}): KcMemberStub {
  const made = newMember(overrides);
  usedSubjects.add(made.id);
  return made;
}

function freshEmail(): string {
  return `${EMAIL_PREFIX}${randomUUID().slice(0, 8)}@example.invalid`;
}

async function makeUser(
  opts: {
    email?: string;
    active?: boolean;
    role?: string | null;
    fullName?: [string, string] | [string, string, string];
  } = {},
): Promise<{ id: string; email: string }> {
  const email = opts.email ?? freshEmail();
  const [last, first, middle = ''] = opts.fullName ?? ['Связанов', 'Пётр'];
  const res = await ctx.db.execute<{ id: string }>(sql`
    INSERT INTO users (email, password_hash, last_name, first_name, middle_name, role, is_active,
                       email_verified_at)
    VALUES (${email}, ${ctx.passwordHash}, ${last}, ${first}, ${middle},
            ${opts.role === undefined ? 'observer' : opts.role}::role, ${opts.active ?? true}, now())
    RETURNING id`);
  return { id: res.rows[0]!.id, email };
}

interface RequestRow {
  id: string;
  subject: string;
  status: string;
  decided_by: string | null;
  linked_user_id: string | null;
  auto_link_blocked_at: Date | null;
  in_group: boolean;
}

/** A request row written directly, the way the sync leaves it. */
async function makeRequest(
  overrides: Partial<{
    subject: string;
    email: string;
    fullName: string;
    status: string;
    origin: string;
    inGroup: boolean;
    decidedBy: string | null;
    firstSeenAt: boolean;
  }> = {},
): Promise<RequestRow> {
  const subject = overrides.subject ?? randomUUID();
  usedSubjects.add(subject);
  const res = await ctx.db.execute<RequestRow>(sql`
    INSERT INTO identity_requests (issuer, subject, email, full_name, status, origin, in_group,
                                   decided_by, first_seen_at)
    VALUES (${ENV.OIDC_ISSUER!}, ${subject}, ${overrides.email ?? freshEmail()},
            ${overrides.fullName ?? 'Заявкин Заявка'}, ${overrides.status ?? 'pending'},
            ${overrides.origin ?? 'kc_sync'}, ${overrides.inGroup ?? true},
            ${overrides.decidedBy ?? null}, ${overrides.firstSeenAt ? sql`now()` : null})
    RETURNING *`);
  return res.rows[0]!;
}

async function requestById(id: string): Promise<RequestRow> {
  const res = await ctx.db.execute<RequestRow>(
    sql`SELECT * FROM identity_requests WHERE id = ${id}`,
  );
  return res.rows[0]!;
}

async function linkOf(userId: string) {
  const res = await ctx.db.execute<{
    id: string;
    subject: string;
    source: string;
    linked_by: string | null;
    access_revoked_at: Date | null;
  }>(sql`SELECT * FROM identity_links WHERE user_id = ${userId}`);
  return res.rows[0];
}

async function auditRows(
  action: string,
  entityId: string,
): Promise<Array<Record<string, unknown>>> {
  const res = await ctx.db.execute<{ metadata: Record<string, unknown> }>(
    sql`SELECT metadata FROM audit_log WHERE action = ${action} AND entity_id = ${entityId} ORDER BY created_at, id`,
  );
  return res.rows.map((r) => r.metadata);
}

async function mailsTo(email: string, kind?: string) {
  const res = await ctx.db.execute<{
    kind: string;
    subject: string;
    body_text: string;
    body_html: string;
  }>(
    sql`SELECT kind, subject, body_text, body_html FROM mail_messages
         WHERE to_email = ${email} ${kind ? sql`AND kind = ${kind}::mail_kind` : sql``}`,
  );
  return res.rows;
}

function as(session: CookieSession, init: { method: string; url: string; payload?: unknown }) {
  return ctx.app.inject({ ...init, ...session.auth() } as never);
}

function post(url: string, payload?: unknown) {
  return ctx.app.inject({ method: 'POST', url, ...ctx.admin, ...(payload ? { payload } : {}) });
}

function createUserBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    email: freshEmail(),
    lastName: 'Создаев',
    firstName: 'Сергей',
    middleName: '',
    role: 'observer',
    password: TEMP_PASSWORD,
    ...overrides,
  };
}

async function login(email: string, password: string) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    remoteAddress: nextAddress(),
    payload: { email, password },
  });
}

describe.skipIf(!DB_URL)('su10 access requests, admin side (live schema)', () => {
  beforeAll(async () => {
    prepareApiEnv(DB_URL!);
    Object.assign(process.env, ENV);

    const migrator = new pg.Client({ connectionString: DB_URL });
    await migrator.connect();
    try {
      await applyMigrations(migrator);
    } finally {
      await migrator.end();
    }

    const { db, closeDb } = await import('../src/db/client');
    const { hashPassword } = await import('../src/auth/password');
    const { config } = await import('../src/config');
    const { syncAccessOnDemand, resetAccessSyncState } =
      await import('../src/services/sso/sync-runner');
    const passwordHash = await hashPassword(PASSWORD);
    await db.execute(sql`
      INSERT INTO users (email, password_hash, last_name, first_name, role, is_active)
      VALUES (${ADMIN_EMAIL}, ${passwordHash}, 'Админов', 'Антон', 'admin', true)`);

    const { buildApp } = await import('../src/app');
    const app = await buildApp();
    const adminSession = await loginWithCookies(app, { email: ADMIN_EMAIL, password: PASSWORD });
    const stub = installKeycloakStub(ENV);

    ctx = {
      app,
      db,
      closeDb,
      adminSession,
      admin: adminSession.auth(),
      passwordHash,
      stub,
      config,
      runPass: async () => {
        resetAccessSyncState();
        return syncAccessOnDemand();
      },
    };
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (ctx?.db) {
      await ctx.db.execute(sql`DELETE FROM identity_requests WHERE issuer = ${ENV.OIDC_ISSUER!}`);
      await ctx.db.execute(sql`DELETE FROM identity_links WHERE issuer = ${ENV.OIDC_ISSUER!}`);
      const ours = sql`email LIKE ${`${EMAIL_PREFIX}%`} OR email = ${ADMIN_EMAIL}`;
      const subjects = [...usedSubjects];
      await ctx.db.execute(sql`
        DELETE FROM audit_log
         WHERE entity_id IN (SELECT id::text FROM users WHERE ${ours})
            OR actor_user_id IN (SELECT id FROM users WHERE ${ours})
            ${
              subjects.length > 0
                ? sql`OR metadata->>'subject' IN (${sql.join(
                    subjects.map((id) => sql`${id}`),
                    sql`, `,
                  )})`
                : sql``
            }`);
      await ctx.db.execute(
        sql`DELETE FROM mail_messages WHERE to_email LIKE ${`${EMAIL_PREFIX}%`}`,
      );
      await ctx.db.execute(sql`DELETE FROM users WHERE ${ours}`);
      if (createdSnils.length > 0) {
        await ctx.db.execute(
          sql`DELETE FROM persons WHERE snils IN (${sql.join(
            createdSnils.map((x) => sql`${x}`),
            sql`, `,
          )})`,
        );
      }
    }
    await ctx?.app.close();
    await ctx?.closeDb();
  });

  beforeEach(async () => {
    await ctx.db.execute(sql`DELETE FROM identity_requests WHERE issuer = ${ENV.OIDC_ISSUER!}`);
    await ctx.db.execute(sql`DELETE FROM identity_links WHERE issuer = ${ENV.OIDC_ISSUER!}`);
    ctx.stub.members = [];
    ctx.stub.groupExists = true;
    ctx.stub.adminStatus = null;
    ctx.stub.resetCalls();
    ctx.config.sso.sync.enabled = true;
    ctx.config.sso.oidc.configured = false;
    ctx.config.mail.enabled = true;
    const { resetAccessSyncState } = await import('../src/services/sso/sync-runner');
    resetAccessSyncState();
  });

  // ── Who may ──

  describe('access', () => {
    it('answers 401 without a session and 403 to an account without users.manage', async () => {
      const observer = await makeUser();
      const session = await sessionForUser(observer.id);
      const request = await makeRequest();
      const target = await makeUser();

      const calls = [
        { method: 'GET', url: '/api/v1/identity-requests' },
        { method: 'GET', url: '/api/v1/identity-requests/pending-count' },
        { method: 'POST', url: '/api/v1/identity-requests/sync' },
        {
          method: 'POST',
          url: `/api/v1/identity-requests/${request.id}/create-user`,
          payload: createUserBody(),
        },
        {
          method: 'POST',
          url: `/api/v1/identity-requests/${request.id}/link`,
          payload: { userId: target.id },
        },
        { method: 'POST', url: `/api/v1/identity-requests/${request.id}/reject` },
        { method: 'POST', url: `/api/v1/identity-requests/${request.id}/reopen` },
        { method: 'POST', url: '/api/v1/identity-requests/holds/apply' },
        { method: 'POST', url: '/api/v1/identity-requests/holds/dismiss' },
        { method: 'DELETE', url: `/api/v1/users/${target.id}/identity` },
      ];
      for (const call of calls) {
        const anonymous = await ctx.app.inject(call as never);
        expect(anonymous.statusCode, `${call.method} ${call.url} anonymous`).toBe(401);
        const refused = await as(session, call);
        expect(refused.statusCode, `${call.method} ${call.url} observer`).toBe(403);
      }
      // Nothing happened to the request on the way.
      expect((await requestById(request.id)).status).toBe('pending');
    });

    it('a write without the CSRF header is refused even for an administrator', async () => {
      const request = await makeRequest();

      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/identity-requests/${request.id}/reject`,
        ...ctx.adminSession.auth({ csrf: false }),
      });

      expect(res.statusCode).toBe(403);
      expect((await requestById(request.id)).status).toBe('pending');
    });
  });

  // ── «Проверить доступы» ──

  describe('POST /identity-requests/sync', () => {
    it('without the sync group answers 409 kc_sync_unavailable and asks Keycloak nothing', async () => {
      ctx.config.sso.sync.enabled = false;

      const res = await post('/api/v1/identity-requests/sync');

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('kc_sync_unavailable');
      expect(ctx.stub.calls).toEqual({ discovery: 0, token: 0, groupSearch: 0, members: 0 });
    });

    it('reads the group and answers with the counts; a double call is one round to Keycloak', async () => {
      ctx.stub.members = [member(), member()];

      const [first, second] = [
        await post('/api/v1/identity-requests/sync'),
        await post('/api/v1/identity-requests/sync'),
      ];

      expect(first.statusCode, first.body).toBe(200);
      expect(first.json()).toMatchObject({ outcome: 'applied', created: 2 });
      expect(second.statusCode).toBe(200);
      expect(second.json()).toMatchObject({ outcome: 'throttled', created: 2 });
      expect(ctx.stub.calls.groupSearch).toBe(1);
      expect(ctx.stub.calls.members).toBe(1);
      expect(ctx.stub.calls.token).toBe(1);
    });

    it('two calls at once are one round too', async () => {
      ctx.stub.members = [member()];

      const [a, b] = await Promise.all([
        post('/api/v1/identity-requests/sync'),
        post('/api/v1/identity-requests/sync'),
      ]);

      expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
      expect(ctx.stub.calls.groupSearch).toBe(1);
    });

    it('a Keycloak failure answers 503 kc_sync_failed with a text and no body of the answer', async () => {
      ctx.stub.members = [member()];
      ctx.stub.adminStatus = 403;

      const res = await post('/api/v1/identity-requests/sync');

      expect(res.statusCode).toBe(503);
      expect(res.json().code).toBe('kc_sync_failed');
      expect(res.json().message).toMatch(/HTTP 403/);
      expect(res.body).not.toContain('stubbed');
      // Nothing was read into the portal.
      const list = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=pending',
        ...ctx.admin,
      });
      expect(list.json().items).toEqual([]);
    });
  });

  // ── The list ──

  describe('GET /identity-requests', () => {
    it('lists by filter and keeps the badge to people the group still lets in', async () => {
      const pending = await makeRequest();
      const outside = await makeRequest({ inGroup: false });
      const rejected = await makeRequest({ status: 'rejected', decidedBy: 'admin-seed' });
      const linked = await makeRequest({ status: 'linked', decidedBy: 'admin-seed' });
      const auto = await makeRequest({ status: 'linked', decidedBy: 'auto:email' });
      const subjectsOf = async (status: string) =>
        (
          (
            await ctx.app.inject({
              method: 'GET',
              url: `/api/v1/identity-requests?status=${status}`,
              ...ctx.admin,
            })
          ).json().items as Array<{ id: string }>
        )
          .map((i) => i.id)
          .sort();

      expect(await subjectsOf('pending')).toEqual([pending.id]);
      expect(await subjectsOf('withdrawn-from-group')).toEqual([outside.id]);
      expect(await subjectsOf('rejected')).toEqual([rejected.id]);
      expect(await subjectsOf('linked')).toEqual([linked.id, auto.id].sort());
      expect(await subjectsOf('auto')).toEqual([auto.id]);

      const count = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests/pending-count',
        ...ctx.admin,
      });
      expect(count.json()).toEqual({ count: 1, held: 0 });
      const bad = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=nonsense',
        ...ctx.admin,
      });
      expect(bad.statusCode).toBe(400);
    });

    it('hints by the name su10 knows — without the patronymic and with «е» for «ё»', async () => {
      // su10 has «Фамилия Имя»; the portal keeps «Фамилия Имя Отчество» and spells it with «ё».
      const withMiddle = await makeUser({ fullName: ['Фёдоров', 'Пётр', 'Иванович'] });
      const other = await makeUser({ fullName: ['Фёдоров', 'Павел', 'Иванович'] });
      const request = await makeRequest({ fullName: 'Федоров  Петр' });

      const res = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=pending',
        ...ctx.admin,
      });

      const item = (
        res.json().items as Array<{
          id: string;
          hints: Array<{ userId: string; matchedBy: string[] }>;
        }>
      ).find((i) => i.id === request.id)!;
      expect(item.hints.map((h) => h.userId)).toEqual([withMiddle.id]);
      expect(item.hints[0]!.matchedBy).toEqual(['name']);
      expect(item.hints.map((h) => h.userId)).not.toContain(other.id);
    });

    it('does not hint by an e-mail local part shorter than four characters', async () => {
      const short = `ab${randomUUID().slice(0, 1)}`;
      const four = `${randomUUID().slice(0, 4)}`;
      const shortMatch = await makeUser({ email: `${short}@match.example.test` });
      const fourMatch = await makeUser({ email: `${four}@match.example.test` });
      const first = await makeRequest({
        email: `${short}@kc.example.test`,
        fullName: 'Нетакойнов Никто',
      });
      const second = await makeRequest({
        email: `${four}@kc.example.test`,
        fullName: 'Нетакойнов Никто Второй',
      });

      const res = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=pending',
        ...ctx.admin,
      });

      const items = res.json().items as Array<{ id: string; hints: Array<{ userId: string }> }>;
      const hintsOf = (id: string) => items.find((i) => i.id === id)!.hints.map((h) => h.userId);
      expect(hintsOf(second.id)).toEqual([fourMatch.id]);
      expect(hintsOf(first.id)).not.toContain(shortMatch.id);
    });

    it('offers unlinked accounts that look like the person, with role and last sign-in', async () => {
      const email = freshEmail();
      const sameEmail = await makeUser({ email, active: false, role: null });
      const sameName = await makeUser({ fullName: ['Уникальнов', 'Игорь'] });
      const localPart = email.split('@')[0]!;
      const sameLocalPart = await makeUser({ email: `${localPart}@other.example.test` });
      const alreadyLinked = await makeUser({ email: `${localPart}@third.example.test` });
      await ctx.db.execute(sql`
        INSERT INTO identity_links (issuer, subject, user_id, source)
        VALUES (${ENV.OIDC_ISSUER!}, ${randomUUID()}, ${alreadyLinked.id}, 'admin')`);
      const archived = await makeUser({ email: `${localPart}@archive.example.test` });
      await ctx.db.execute(sql`UPDATE users SET deleted_at = now() WHERE id = ${archived.id}`);
      await sessionForUser(sameName.id);
      await makeRequest({ email, fullName: 'Уникальнов Игорь' });

      const res = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=pending',
        ...ctx.admin,
      });

      const [item] = res.json().items;
      const byId = new Map(
        (item.hints as Array<{ userId: string }>).map((h) => [
          h.userId,
          h as Record<string, unknown>,
        ]),
      );
      expect([...byId.keys()].sort()).toEqual([sameEmail.id, sameName.id, sameLocalPart.id].sort());
      expect(byId.get(sameEmail.id)).toMatchObject({
        isActive: false,
        role: null,
        lastLoginAt: null,
        matchedBy: expect.arrayContaining(['email', 'emailLocalPart']),
      });
      expect(byId.get(sameName.id)).toMatchObject({ role: 'observer', matchedBy: ['name'] });
      expect(byId.get(sameName.id)!.lastLoginAt).toEqual(expect.any(String));
      expect(byId.get(sameLocalPart.id)).toMatchObject({ matchedBy: ['emailLocalPart'] });
    });
  });

  // ── «Создать пользователя» ──

  describe('POST /identity-requests/:id/create-user', () => {
    it('creates the account with a temporary password, links it and closes the request', async () => {
      const request = await makeRequest();
      const body = createUserBody();

      const res = await post(`/api/v1/identity-requests/${request.id}/create-user`, body);

      expect(res.statusCode, res.body).toBe(201);
      const { user, request: closed, notified } = res.json();
      expect(user.email).toBe(body.email);
      expect(user.identity).toMatchObject({
        linked: true,
        source: 'request',
        accessRevokedAt: null,
      });
      expect(closed).toMatchObject({ status: 'linked', linkedUser: { id: user.id } });
      // OIDC sign-in is not configured here, so the letter is not promised.
      expect(notified).toBe('not_requested');

      const row = (
        await ctx.db.execute<{ must_change_password: boolean; days: number }>(sql`
          SELECT must_change_password,
                 extract(epoch FROM (temp_password_expires_at - now())) / 86400 AS days
            FROM users WHERE id = ${user.id}`)
      ).rows[0]!;
      expect(row.must_change_password).toBe(true);
      expect(Number(row.days)).toBeGreaterThan(13.99);
      expect(Number(row.days)).toBeLessThan(14.01);

      expect(await linkOf(user.id)).toMatchObject({
        subject: request.subject,
        source: 'request',
        linked_by: expect.any(String),
      });
      expect((await requestById(request.id)).decided_by).toBe((await linkOf(user.id))!.linked_by);
      expect((await auditRows('sso.link', user.id))[0]).toMatchObject({
        via: 'create_user',
        source: 'request',
      });
      expect((await auditRows('sso.request.decide', request.id))[0]).toMatchObject({
        decision: 'create_user',
        userId: user.id,
      });
      expect((await auditRows('user.create', user.id))[0]).toMatchObject({
        identityRequestId: request.id,
      });
      // The person is not sent the «account created» letter that promises a password.
      expect(await mailsTo(body.email as string, 'account_created')).toHaveLength(0);
    });

    it('queues «Доступ открыт» only when su10 sign-in is configured and mail is on', async () => {
      const entry = 'http://localhost:5173/api/auth/oidc/login?returnUrl=/';

      // Sign-in off: nothing is promised.
      let request = await makeRequest();
      let body = createUserBody();
      let res = await post(`/api/v1/identity-requests/${request.id}/create-user`, body);
      expect(res.json().notified).toBe('not_requested');
      expect(await mailsTo(body.email as string)).toHaveLength(0);

      // Sign-in on, mail off: the administrator is told the letter did not go.
      ctx.config.sso.oidc.configured = true;
      ctx.config.mail.enabled = false;
      request = await makeRequest();
      body = createUserBody();
      res = await post(`/api/v1/identity-requests/${request.id}/create-user`, body);
      expect(res.json().notified).toBe('mail_disabled');
      expect(await mailsTo(body.email as string)).toHaveLength(0);

      // Both on: the letter is queued, in the same transaction, with the su10 entry link.
      ctx.config.mail.enabled = true;
      request = await makeRequest();
      body = createUserBody();
      res = await post(`/api/v1/identity-requests/${request.id}/create-user`, body);
      expect(res.json().notified).toBe('queued');
      const letters = await mailsTo(body.email as string);
      expect(letters.map((l) => l.kind)).toEqual(['sso_access_granted']);
      expect(letters[0]!.subject).toBe('Доступ к «АВТО» открыт');
      expect(letters[0]!.body_text).toContain('Вам открыт доступ к «АВТО»');
      expect(letters[0]!.body_text).not.toContain('Техник');
      expect(letters[0]!.body_text).toContain(entry);
      expect(letters[0]!.body_html).toContain('returnUrl=/');

      // The administrator may untick the letter on the form.
      request = await makeRequest();
      body = createUserBody({ notifyUser: false });
      res = await post(`/api/v1/identity-requests/${request.id}/create-user`, body);
      expect(res.json().notified).toBe('not_requested');
      expect(await mailsTo(body.email as string)).toHaveLength(0);
    });

    it('a taken address answers 409 and names the account to link to; nothing is created', async () => {
      const taken = await makeUser();
      const request = await makeRequest();

      const res = await post(
        `/api/v1/identity-requests/${request.id}/create-user`,
        createUserBody({ email: taken.email }),
      );

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'identity_email_taken',
        details: { userId: taken.id },
      });
      expect((await requestById(request.id)).status).toBe('pending');
      expect(await linkOf(taken.id)).toBeUndefined();
    });

    it('refuses a request somebody already decided, and creates no account', async () => {
      const request = await makeRequest({ status: 'rejected', decidedBy: 'admin-seed' });
      const body = createUserBody();

      const res = await post(`/api/v1/identity-requests/${request.id}/create-user`, body);

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('identity_request_state');
      const accounts = await ctx.db.execute(
        sql`SELECT 1 FROM users WHERE email = ${body.email as string}`,
      );
      expect(accounts.rows).toHaveLength(0);
    });

    it('rolls the account back when the request is decided between the read and the write', async () => {
      const request = await makeRequest();
      const body = createUserBody();
      // A decision lands while the account is being made: the row of the request is taken FOR UPDATE
      // inside the creating transaction, so the loser finds it closed and the account never exists.
      const blocker = new pg.Client({ connectionString: DB_URL });
      await blocker.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT 1 FROM identity_requests WHERE id = $1 FOR UPDATE', [
          request.id,
        ]);
        const pending = post(`/api/v1/identity-requests/${request.id}/create-user`, body);
        await new Promise((resolve) => setTimeout(resolve, 400));
        await blocker.query(
          `UPDATE identity_requests SET status = 'rejected', decided_by = 'x' WHERE id = $1`,
          [request.id],
        );
        await blocker.query('COMMIT');
        const res = await pending;
        expect(res.statusCode, res.body).toBe(409);
      } finally {
        await blocker.end();
      }
      const accounts = await ctx.db.execute(
        sql`SELECT 1 FROM users WHERE email = ${body.email as string}`,
      );
      expect(accounts.rows).toHaveLength(0);
    });
  });

  describe('create-user for a driver and the revocation mark of a linked request', () => {
    function makeSnils(): string {
      const nums = Array.from({ length: 9 }, (_, i) =>
        i === 0 ? 1 + Math.floor(Math.random() * 9) : Math.floor(Math.random() * 10),
      );
      const sum = nums.reduce((acc, digit, i) => acc + digit * (9 - i), 0);
      const rest = sum < 100 ? sum : sum % 101;
      const checksum = rest === 100 ? 0 : rest;
      return `${nums.join('')}${String(checksum).padStart(2, '0')}`;
    }

    it("takes the driver's person fields exactly as POST /users does", async () => {
      const snils = makeSnils();
      createdSnils.push(snils);
      const person = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/drivers',
        ...ctx.admin,
        payload: {
          lastName: 'Петров',
          firstName: 'Никита',
          middleName: 'Игоревич',
          snils,
          phone: '',
          email: '',
          jobTitle: 'Водитель',
        },
      });
      expect(person.statusCode, person.body).toBe(201);
      const personId = person.json().id as string;
      const request = await makeRequest();
      // The e-mail of the portal account is its own: it need not be the one su10 knows (D5).
      const body = createUserBody({
        role: 'driver',
        lastName: 'Иванов',
        firstName: 'Никита',
        middleName: '',
        notifyUser: false,
        personId,
      });

      const refused = await post(`/api/v1/identity-requests/${request.id}/create-user`, body);
      // A surname that differs from the card needs a human's word, as on the account form.
      expect(refused.statusCode, refused.body).toBe(400);
      expect(refused.json().fields).toMatchObject({ confirmNameMismatch: expect.any(String) });
      expect((await requestById(request.id)).status).toBe('pending');

      const res = await post(`/api/v1/identity-requests/${request.id}/create-user`, {
        ...body,
        confirmNameMismatch: true,
      });

      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().user.person).toMatchObject({ id: personId });
      expect(res.json().user.identity).toMatchObject({ source: 'request' });
      expect(res.json().request.status).toBe('linked');
      expect((await auditRows('user.create', res.json().user.id))[0]).toMatchObject({
        nameMismatchConfirmed: true,
      });
      expect(await linkOf(res.json().user.id)).toMatchObject({ subject: request.subject });
    });

    it('says on a linked request whether su10 revoked the linked account', async () => {
      const user = await makeUser();
      const request = await makeRequest();
      await post(`/api/v1/identity-requests/${request.id}/link`, { userId: user.id });
      const read = async () =>
        (
          await ctx.app.inject({
            method: 'GET',
            url: '/api/v1/identity-requests?status=linked',
            ...ctx.admin,
          })
        ).json().items[0].linkedAccessRevokedAt;

      expect(await read()).toBeNull();
      await ctx.db.execute(
        sql`UPDATE identity_links SET access_revoked_at = now() WHERE user_id = ${user.id}`,
      );
      expect(await read()).toEqual(expect.any(String));
      // A stale mark is not advertised once the sync is off, like the card's.
      ctx.config.sso.sync.enabled = false;
      expect(await read()).toBeNull();
    });
  });

  // ── The temporary password ──

  describe('the temporary password of an account created from a request', () => {
    async function createdAccount(): Promise<{ id: string; email: string }> {
      const request = await makeRequest();
      const body = createUserBody();
      const res = await post(`/api/v1/identity-requests/${request.id}/create-user`, body);
      expect(res.statusCode, res.body).toBe(201);
      return { id: res.json().user.id, email: body.email as string };
    }
    const expire = (id: string) =>
      ctx.db.execute(
        sql`UPDATE users SET temp_password_expires_at = now() - interval '1 minute' WHERE id = ${id}`,
      );
    const expiryOf = async (id: string) =>
      (
        await ctx.db.execute<{ t: Date | null }>(
          sql`SELECT temp_password_expires_at AS t FROM users WHERE id = ${id}`,
        )
      ).rows[0]!.t;

    it('signs in before it expires and is refused after, whatever the password', async () => {
      const account = await createdAccount();
      expect((await login(account.email, TEMP_PASSWORD)).statusCode).toBe(200);

      await expire(account.id);

      const refused = await login(account.email, TEMP_PASSWORD);
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({
        code: 'temporary_password_expired',
        message: 'Временный пароль истёк — попросите администратора сбросить пароль',
      });
      // A wrong password is still just a wrong password: the state of the account is not offered.
      expect((await login(account.email, 'definitely-wrong-1')).json().code).toBe(
        'invalid_credentials',
      );
    });

    it("the administrator's password reset clears the expiry and does not set one", async () => {
      const account = await createdAccount();
      await expire(account.id);

      const res = await post(`/api/v1/users/${account.id}/password`, {
        newPassword: 'Administrator-Set-5532',
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await expiryOf(account.id)).toBeNull();
      expect((await login(account.email, 'Administrator-Set-5532')).statusCode).toBe(200);
      // An account that never had an expiry is left without one by the same reset.
      const plain = await makeUser();
      await post(`/api/v1/users/${plain.id}/password`, { newPassword: 'Administrator-Set-5533' });
      expect(await expiryOf(plain.id)).toBeNull();
    });

    it('the owner changing the password clears it', async () => {
      const account = await createdAccount();
      const session = await loginWithCookies(ctx.app, {
        email: account.email,
        password: TEMP_PASSWORD,
      });

      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/change-password',
        ...session.auth(),
        payload: { currentPassword: TEMP_PASSWORD, newPassword: 'Owner-Chosen-7741' },
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await expiryOf(account.id)).toBeNull();
    });

    it('the reset by a letter clears it', async () => {
      const account = await createdAccount();
      const { issueEmailToken } = await import('../src/services/email-tokens');
      const { token } = await issueEmailToken({
        userId: account.id,
        purpose: 'password_reset',
        ttlSeconds: 600,
      });

      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/password-reset/confirm',
        remoteAddress: nextAddress(),
        payload: { token, newPassword: 'Reset-By-Letter-6620' },
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(await expiryOf(account.id)).toBeNull();
    });
  });

  // ── «Привязать», «Отклонить», «Открыть заново» ──

  describe('link, reject and reopen', () => {
    it('links the request to an existing account and sends the letter only when su10 sign-in exists', async () => {
      const target = await makeUser();
      const request = await makeRequest();

      let res = await post(`/api/v1/identity-requests/${request.id}/link`, { userId: target.id });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({
        notified: 'not_requested',
        request: { status: 'linked', linkedUser: { id: target.id }, linkedAutomatically: false },
      });
      expect(await linkOf(target.id)).toMatchObject({ source: 'admin', subject: request.subject });
      expect((await auditRows('sso.request.decide', request.id))[0]).toMatchObject({
        decision: 'link',
      });
      expect(await mailsTo(target.email)).toHaveLength(0);

      ctx.config.sso.oidc.configured = true;
      const second = await makeUser();
      const next = await makeRequest();
      res = await post(`/api/v1/identity-requests/${next.id}/link`, { userId: second.id });
      expect(res.json().notified).toBe('queued');
      expect((await mailsTo(second.email)).map((m) => m.kind)).toEqual(['sso_access_granted']);
    });

    it('a registrant who is not active may be linked by hand, and gets no letter', async () => {
      ctx.config.sso.oidc.configured = true;
      const registrant = await makeUser({ active: false, role: null });
      const request = await makeRequest();

      const res = await post(`/api/v1/identity-requests/${request.id}/link`, {
        userId: registrant.id,
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().notified).toBe('not_requested');
      expect(await linkOf(registrant.id)).toBeDefined();
      expect(await mailsTo(registrant.email)).toHaveLength(0);
    });

    it('refuses an account that is linked, archived or unknown, and a request that is decided', async () => {
      const linked = await makeUser();
      await ctx.db.execute(sql`
        INSERT INTO identity_links (issuer, subject, user_id, source)
        VALUES (${ENV.OIDC_ISSUER!}, ${randomUUID()}, ${linked.id}, 'admin')`);
      const archived = await makeUser();
      await ctx.db.execute(sql`UPDATE users SET deleted_at = now() WHERE id = ${archived.id}`);
      const request = await makeRequest();

      for (const userId of [linked.id, archived.id]) {
        const res = await post(`/api/v1/identity-requests/${request.id}/link`, { userId });
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().code).toBe('identity_link_conflict');
      }
      const unknown = await post(`/api/v1/identity-requests/${request.id}/link`, {
        userId: randomUUID(),
      });
      expect(unknown.statusCode).toBe(409);
      expect((await requestById(request.id)).status).toBe('pending');

      const free = await makeUser();
      const decided = await makeRequest({ status: 'rejected', decidedBy: 'admin-seed' });
      const again = await post(`/api/v1/identity-requests/${decided.id}/link`, { userId: free.id });
      expect(again.statusCode).toBe(409);
      expect(again.json().code).toBe('identity_request_state');
      const missing = await post(`/api/v1/identity-requests/${randomUUID()}/reject`);
      expect(missing.statusCode).toBe(404);
    });

    it("rejects and reopens; a reopened request is not linked behind the administrator's back", async () => {
      const user = await makeUser();
      const m = member({ email: user.email });
      ctx.stub.members = [m];
      const request = await makeRequest({ subject: m.id, email: user.email });

      const rejected = await post(`/api/v1/identity-requests/${request.id}/reject`);
      expect(rejected.statusCode, rejected.body).toBe(200);
      expect(rejected.json()).toMatchObject({
        notified: 'not_requested',
        request: { status: 'rejected' },
      });
      expect((await requestById(request.id)).decided_by).toBe(
        (
          await ctx.db.execute<{ id: string }>(
            sql`SELECT id FROM users WHERE email = ${ADMIN_EMAIL}`,
          )
        ).rows[0]!.id,
      );
      // Rejecting twice, or reopening a pending one, is a state conflict.
      expect((await post(`/api/v1/identity-requests/${request.id}/reject`)).statusCode).toBe(409);

      const reopened = await post(`/api/v1/identity-requests/${request.id}/reopen`);
      expect(reopened.statusCode, reopened.body).toBe(200);
      expect(reopened.json().request.status).toBe('pending');
      expect((await post(`/api/v1/identity-requests/${request.id}/reopen`)).statusCode).toBe(409);
      expect((await auditRows('sso.request.decide', request.id)).map((a) => a.decision)).toEqual([
        'reject',
        'reopen',
      ]);

      // The decision stays on the row, so a pass neither links the account with the same address nor
      // deletes the request if its person leaves.
      expect((await ctx.runPass()).linked).toBe(0);
      expect(await linkOf(user.id)).toBeUndefined();
    });
  });

  // ── Unlinking ──

  describe('DELETE /users/:id/identity', () => {
    it('unlinks, ends the sessions and keeps the request away from the e-mail auto-link', async () => {
      const user = await makeUser();
      const request = await makeRequest({ email: user.email });
      const linkRes = await post(`/api/v1/identity-requests/${request.id}/link`, {
        userId: user.id,
      });
      expect(linkRes.statusCode, linkRes.body).toBe(200);
      const session = await sessionForUser(user.id);

      const res = await ctx.app.inject({
        method: 'DELETE',
        url: `/api/v1/users/${user.id}/identity`,
        ...ctx.admin,
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ ok: true, requestId: request.id });
      expect(await linkOf(user.id)).toBeUndefined();
      expect(await requestById(request.id)).toMatchObject({
        status: 'pending',
        decided_by: null,
        linked_user_id: null,
        auto_link_blocked_at: expect.anything(),
      });
      expect(
        (await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', ...session.auth() }))
          .statusCode,
      ).toBe(401);
      expect((await auditRows('sso.unlink', user.id))[0]).toMatchObject({
        via: 'admin',
        wasRevoked: false,
      });
      // A second unlink has nothing to remove.
      const again = await ctx.app.inject({
        method: 'DELETE',
        url: `/api/v1/users/${user.id}/identity`,
        ...ctx.admin,
      });
      expect(again.statusCode).toBe(404);
    });

    it('is «Снять блокировку единого входа»: a revoked person signs in by password again and stays unrevoked', async () => {
      const user = await makeUser();
      const stayer = await makeUser();
      const m = member({ email: user.email });
      const stayerMember = member({ email: stayer.email });
      ctx.stub.members = [m, stayerMember];
      await ctx.runPass();
      ctx.stub.members = [stayerMember];
      await ctx.runPass();
      expect((await login(user.email, PASSWORD)).statusCode).toBe(403);

      const res = await ctx.app.inject({
        method: 'DELETE',
        url: `/api/v1/users/${user.id}/identity`,
        ...ctx.admin,
      });
      expect(res.statusCode, res.body).toBe(200);

      expect((await login(user.email, PASSWORD)).statusCode).toBe(200);
      // The next pass cannot revoke an account that has no link, and does not link it back.
      expect((await ctx.runPass()).revoked).toBe(0);
      expect((await login(user.email, PASSWORD)).statusCode).toBe(200);
      expect((await auditRows('sso.unlink', user.id))[0]).toMatchObject({ wasRevoked: true });
    });
  });

  // ── The account card ──

  describe('the su10 block of the account card', () => {
    it('carries the link and what su10 says about the person, in the list and on the card', async () => {
      const user = await makeUser();
      const m = member({ email: user.email, firstName: 'Иностранец', lastName: 'Другойфамилиев' });
      ctx.stub.members = [m];
      await ctx.runPass();
      const plain = await makeUser();

      const card = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/users/${user.id}`,
        ...ctx.admin,
      });
      const list = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/users?search=${EMAIL_PREFIX}&pageSize=100`,
        ...ctx.admin,
      });

      expect(card.json().user.identity).toEqual({
        linked: true,
        source: 'email',
        kcEmail: m.email!.toLowerCase(),
        kcFullName: 'Другойфамилиев Иностранец',
        accessRevokedAt: null,
      });
      const rows = new Map(
        (list.json().items as Array<{ id: string; identity: unknown }>).map((i) => [
          i.id,
          i.identity,
        ]),
      );
      expect(rows.get(user.id)).toMatchObject({ linked: true });
      expect(rows.get(plain.id)).toBeNull();
    });

    it('shows the revocation mark only while the group sync is configured', async () => {
      const user = await makeUser();
      await ctx.db.execute(sql`
        INSERT INTO identity_links (issuer, subject, user_id, source, access_revoked_at)
        VALUES (${ENV.OIDC_ISSUER!}, ${randomUUID()}, ${user.id}, 'admin', now())`);
      const read = async () =>
        (
          await ctx.app.inject({ method: 'GET', url: `/api/v1/users/${user.id}`, ...ctx.admin })
        ).json().user.identity.accessRevokedAt;

      expect(await read()).toEqual(expect.any(String));
      ctx.config.sso.sync.enabled = false;
      expect(await read()).toBeNull();
    });
  });
});

import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values of these modules come through `await import` once the environment is set,
// because the config validates it on import.
import type { buildApp } from '../src/app';
import type { db as AppDb } from '../src/db/client';
import type { config as appConfig } from '../src/config';
import type { IdentitySyncCountsDto } from '@technic/contracts';
import { loginWithCookies, nextAddress, sessionForUser, type RequestAuth } from './cookie-session';
import {
  installKeycloakStub,
  member as newMember,
  prepareApiEnv,
  ssoEnvironment,
  type KcMemberStub,
  type KeycloakStub,
} from './sso-test-kit';

/**
 * The group sync of the su10 single sign-on (ADR 0266, stage 2) on a live schema, through the real
 * Admin API client against a stand-in Keycloak.
 *
 * Why a database. Everything the sync promises is a property of rows and locks: the auto-link rule
 * rests on unique indexes, the revocation on `FOR UPDATE` on the account row against `FOR SHARE` in
 * sign-in, the brake on a held set that survives between passes. None of it can be checked on mocks.
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:55811/postgres \
 *     pnpm check:db sso-access-sync
 *
 * Without `TEST_DATABASE_URL` the file is skipped, like every `*.db.test.ts`.
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const RUN = randomUUID().slice(0, 8);
const ENV = ssoEnvironment(RUN);
const ADMIN_EMAIL = `sso-sync-admin-${RUN}@example.invalid`;
const PASSWORD = 'sso-sync-password-123';
const EMAIL_PREFIX = `sso-sync-${RUN}-`;

interface Ctx {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  closeDb: () => Promise<void>;
  admin: RequestAuth;
  passwordHash: string;
  stub: KeycloakStub;
  runPass: () => Promise<IdentitySyncCountsDto & { outcome: string }>;
  config: typeof appConfig;
}

let ctx: Ctx;

/** Every `sub` this file makes, so that its audit rows (which carry the `sub`) can be removed at the end. */
const usedSubjects = new Set<string>();

function member(overrides: Partial<KcMemberStub> = {}): KcMemberStub {
  const made = newMember(overrides);
  usedSubjects.add(made.id);
  return made;
}

function freshEmail(): string {
  return `${EMAIL_PREFIX}${randomUUID().slice(0, 8)}@example.invalid`;
}

/** An account made by SQL: the shared hash, so a scenario with ten accounts does not run argon2 ten times. */
async function makeUser(
  opts: { email?: string; active?: boolean; role?: string | null; archived?: boolean } = {},
): Promise<{ id: string; email: string }> {
  const email = opts.email ?? freshEmail();
  const res = await ctx.db.execute<{ id: string }>(sql`
    INSERT INTO users (email, password_hash, last_name, first_name, role, is_active, deleted_at,
                       email_verified_at)
    VALUES (${email}, ${ctx.passwordHash}, 'Связанов', 'Пётр',
            ${opts.role === undefined ? 'observer' : opts.role}::role, ${opts.active ?? true},
            ${opts.archived ? sql`now()` : null}, now())
    RETURNING id`);
  return { id: res.rows[0]!.id, email };
}

interface LinkRow {
  id: string;
  user_id: string;
  subject: string;
  source: string;
  access_revoked_at: Date | null;
  kc_email: string | null;
  kc_full_name: string | null;
  kc_enabled: boolean | null;
}

async function linkOf(userId: string): Promise<LinkRow | undefined> {
  const res = await ctx.db.execute<LinkRow>(
    sql`SELECT * FROM identity_links WHERE user_id = ${userId}`,
  );
  return res.rows[0];
}

interface RequestRow {
  id: string;
  subject: string;
  email: string;
  full_name: string;
  status: string;
  origin: string;
  first_seen_at: Date | null;
  decided_by: string | null;
  linked_user_id: string | null;
  auto_link_blocked_at: Date | null;
  in_group: boolean;
}

async function requestOf(subject: string): Promise<RequestRow | undefined> {
  const res = await ctx.db.execute<RequestRow>(
    sql`SELECT * FROM identity_requests WHERE issuer = ${ENV.OIDC_ISSUER!} AND subject = ${subject}`,
  );
  return res.rows[0];
}

async function auditRows(
  action: string,
  entityId?: string,
): Promise<Array<Record<string, unknown>>> {
  const res = await ctx.db.execute<{ metadata: Record<string, unknown>; entity_id: string }>(sql`
    SELECT metadata, entity_id FROM audit_log
     WHERE action = ${action} ${entityId ? sql`AND entity_id = ${entityId}` : sql``}`);
  return res.rows.map((r) => ({ ...r.metadata, entityId: r.entity_id }));
}

async function liveSessions(userId: string): Promise<number> {
  const res = await ctx.db.execute<{ n: string }>(
    sql`SELECT count(*)::text AS n FROM portal_sessions WHERE user_id = ${userId} AND revoked_at IS NULL`,
  );
  return Number(res.rows[0]!.n);
}

/** Links an account with a su10 identity the way an administrator's «Привязать» ends up in the table. */
async function linkDirectly(
  userId: string,
  opts: { subject?: string; source?: string } = {},
): Promise<string> {
  const subject = opts.subject ?? randomUUID();
  usedSubjects.add(subject);
  await ctx.db.execute(sql`
    INSERT INTO identity_links (issuer, subject, user_id, source)
    VALUES (${ENV.OIDC_ISSUER!}, ${subject}, ${userId}, ${opts.source ?? 'admin'})`);
  await ctx.db.execute(sql`
    INSERT INTO identity_requests (issuer, subject, status, origin, decided_by, linked_user_id)
    VALUES (${ENV.OIDC_ISSUER!}, ${subject}, 'linked', 'kc_sync', 'admin-seed', ${userId})`);
  return subject;
}

async function login(email: string, password = PASSWORD) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    remoteAddress: nextAddress(),
    payload: { email, password },
  });
}

describe.skipIf(!DB_URL)('su10 group sync (live schema, stand-in Keycloak)', () => {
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
    const session = await loginWithCookies(app, { email: ADMIN_EMAIL, password: PASSWORD });
    const stub = installKeycloakStub(ENV);

    ctx = {
      app,
      db,
      closeDb,
      admin: session.auth(),
      passwordHash,
      stub,
      config,
      // Each pass starts from a clean runner (no throttle, no cached token), like a loop turn would.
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
      // Audit rows of the requests carry the `sub`; the ones of the accounts carry their id. Only this
      // file's are removed: the database is shared with the other su10 files running beside it.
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
    }
    await ctx?.app.close();
    await ctx?.closeDb();
  });

  beforeEach(async () => {
    // A scenario owns the whole group: the links and requests of the previous one would otherwise be
    // «outside the group» for this one and get revoked by its pass.
    await ctx.db.execute(sql`DELETE FROM identity_requests WHERE issuer = ${ENV.OIDC_ISSUER!}`);
    await ctx.db.execute(sql`DELETE FROM identity_links WHERE issuer = ${ENV.OIDC_ISSUER!}`);
    ctx.stub.members = [];
    ctx.stub.groupExists = true;
    ctx.stub.adminStatus = null;
    ctx.stub.resetCalls();
    ctx.config.sso.sync.enabled = true;
    ctx.config.maintenance.enabled = false;
  });

  afterEach(() => {
    ctx.config.sso.sync.enabled = true;
    ctx.config.maintenance.enabled = false;
  });

  // ── Reconciliation ──

  describe('reconciliation', () => {
    it('a member nobody has seen becomes a pending request before the first sign-in', async () => {
      const m = member();
      ctx.stub.members = [m];

      const counts = await ctx.runPass();

      expect(counts).toMatchObject({ created: 1, linked: 0, updated: 0, withdrawn: 0, revoked: 0 });
      const request = await requestOf(m.id);
      expect(request).toMatchObject({
        status: 'pending',
        origin: 'kc_sync',
        first_seen_at: null,
        in_group: true,
        decided_by: null,
        email: m.email,
      });
      expect(request!.full_name).toBe(`${m.lastName} ${m.firstName}`);
      expect((await auditRows('sso.request.create', request!.id))[0]).toMatchObject({
        origin: 'kc_sync',
      });
    });

    it('the same e-mail links automatically and the request shows as linked by e-mail', async () => {
      const user = await makeUser();
      const m = member({ email: ` ${user.email.toUpperCase()} ` });
      ctx.stub.members = [m];

      const counts = await ctx.runPass();

      expect(counts).toMatchObject({ linked: 1, created: 0 });
      expect(await linkOf(user.id)).toMatchObject({
        subject: m.id,
        source: 'email',
        kc_enabled: true,
      });
      expect(await requestOf(m.id)).toMatchObject({
        status: 'linked',
        decided_by: 'auto:email',
        linked_user_id: user.id,
      });
      expect((await auditRows('sso.link', user.id))[0]).toMatchObject({
        via: 'kc_sync',
        source: 'email',
      });
      const list = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=auto',
        ...ctx.admin,
      });
      expect(list.json().items.map((r: { subject: string }) => r.subject)).toEqual([m.id]);
    });

    it('an existing link changes nothing but the su10 view of the person', async () => {
      const user = await makeUser();
      const subject = await linkDirectly(user.id, { source: 'request' });
      ctx.stub.members = [
        member({ id: subject, email: 'renamed@example.test', firstName: 'Новое' }),
      ];

      const counts = await ctx.runPass();

      expect(counts).toMatchObject({ created: 0, linked: 0, updated: 0, withdrawn: 0, revoked: 0 });
      const link = await linkOf(user.id);
      expect(link).toMatchObject({ source: 'request', kc_email: 'renamed@example.test' });
      expect(link!.kc_full_name).toContain('Новое');
      expect(link!.access_revoked_at).toBeNull();
    });

    it('a pending request is refreshed with the e-mail and the name; rejected and linked ones are not', async () => {
      const pending = member();
      ctx.stub.members = [pending];
      await ctx.runPass();
      ctx.stub.members = [{ ...pending, email: 'later@example.test', firstName: 'Переименован' }];
      expect(await ctx.runPass()).toMatchObject({ updated: 1, created: 0 });
      expect(await requestOf(pending.id)).toMatchObject({ email: 'later@example.test' });

      // The decisions of an administrator are not rewritten by su10.
      const rejected = member();
      const linkedUser = await makeUser();
      const linkedSubject = await linkDirectly(linkedUser.id);
      await ctx.db.execute(sql`
        INSERT INTO identity_requests (issuer, subject, email, status, origin, decided_by)
        VALUES (${ENV.OIDC_ISSUER!}, ${rejected.id}, 'before@example.test', 'rejected', 'kc_sync', 'someone')`);
      ctx.stub.members = [
        { ...pending, email: 'later@example.test', firstName: 'Переименован' },
        { ...rejected, email: 'after@example.test' },
        member({ id: linkedSubject }),
      ];
      expect(await ctx.runPass()).toMatchObject({ updated: 0, created: 0, linked: 0 });
      expect(await requestOf(rejected.id)).toMatchObject({
        email: 'before@example.test',
        status: 'rejected',
      });
    });

    it('a disabled member gets no request', async () => {
      const m = member({ enabled: false });
      ctx.stub.members = [m];

      expect(await ctx.runPass()).toMatchObject({ created: 0 });
      expect(await requestOf(m.id)).toBeUndefined();
    });

    it('withdraws an unseen request whose person left the group, and keeps the others', async () => {
      const gone = member();
      const signedIn = member();
      const blocked = member();
      const decided = member();
      ctx.stub.members = [gone, signedIn, blocked, decided];
      await ctx.runPass();
      await ctx.db.execute(
        sql`UPDATE identity_requests SET first_seen_at = now() WHERE subject = ${signedIn.id}`,
      );
      await ctx.db.execute(
        sql`UPDATE identity_requests SET auto_link_blocked_at = now() WHERE subject = ${blocked.id}`,
      );
      await ctx.db.execute(
        sql`UPDATE identity_requests SET decided_by = 'admin-seed' WHERE subject = ${decided.id}`,
      );
      const goneId = (await requestOf(gone.id))!.id;

      ctx.stub.members = [];
      // An empty group trips the brake only when links exist; here none do, so the cleanup runs.
      const counts = await ctx.runPass();

      expect(counts.withdrawn).toBe(1);
      expect(await requestOf(gone.id)).toBeUndefined();
      expect((await auditRows('sso.request.withdraw', goneId))[0]).toMatchObject({
        subject: gone.id,
      });
      // The three that carry a sign-in, an unlink's block or an administrator's decision stay, and
      // leave the badge: they are outside the group now.
      for (const kept of [signedIn, blocked, decided]) {
        expect(await requestOf(kept.id)).toMatchObject({ status: 'pending', in_group: false });
      }
    });

    it('reads more than one page of members', async () => {
      ctx.stub.members = Array.from({ length: 250 }, () => member());

      const counts = await ctx.runPass();

      expect(counts.created).toBe(250);
      expect(ctx.stub.pages).toEqual([
        { first: 0, max: 100 },
        { first: 100, max: 100 },
        { first: 200, max: 100 },
      ]);
    }, 60_000);

    it('a page of exactly 100 asks for the next one and stops at an empty answer', async () => {
      ctx.stub.members = Array.from({ length: 100 }, () => member());

      expect((await ctx.runPass()).created).toBe(100);
      expect(ctx.stub.pages.map((p) => p.first)).toEqual([0, 100]);
    });

    it('a group that is not found, or an Admin API that refuses, is an error and changes nothing', async () => {
      const user = await makeUser();
      const subject = await linkDirectly(user.id);
      const unseen = member();
      ctx.stub.members = [member({ id: subject }), unseen];
      await ctx.runPass();

      // The group is gone from the search: this must not read as «everybody left».
      ctx.stub.groupExists = false;
      ctx.stub.members = [];
      await expect(ctx.runPass()).rejects.toMatchObject({
        statusCode: 503,
        code: 'kc_sync_failed',
      });
      // 403: the service client lost its right to read.
      ctx.stub.groupExists = true;
      ctx.stub.adminStatus = 403;
      await expect(ctx.runPass()).rejects.toMatchObject({
        statusCode: 503,
        code: 'kc_sync_failed',
        message: expect.stringContaining('HTTP 403'),
      });

      expect((await linkOf(user.id))!.access_revoked_at).toBeNull();
      expect(await requestOf(unseen.id)).toMatchObject({ status: 'pending' });
      expect(await requestOf(subject)).toMatchObject({ status: 'linked' });
    });

    it('a second pass over the same group writes nothing', async () => {
      const user = await makeUser();
      const linkedSubject = await linkDirectly(user.id);
      const newcomer = member();
      const auto = await makeUser();
      const autoMember = member({ email: auto.email });
      ctx.stub.members = [member({ id: linkedSubject }), newcomer, autoMember];

      expect(await ctx.runPass()).toMatchObject({ created: 1, linked: 1 });
      expect(await ctx.runPass()).toMatchObject({
        created: 0,
        linked: 0,
        updated: 0,
        withdrawn: 0,
        revoked: 0,
        restored: 0,
        conflicts: 0,
      });
    });
  });

  // ── Linking rules ──

  describe('linking', () => {
    it('an account linked to another identity is a conflict, not a second link', async () => {
      const user = await makeUser();
      await linkDirectly(user.id);
      const other = member({ email: user.email });
      ctx.stub.members = [other];

      const counts = await ctx.runPass();

      expect(counts).toMatchObject({ linked: 0, created: 1, conflicts: 1 });
      expect(await requestOf(other.id)).toMatchObject({ status: 'pending' });
      expect((await auditRows('sso.link_conflict', user.id))[0]).toMatchObject({
        subject: other.id,
      });
      // The conflict is written once, when the request is created, not every five minutes.
      expect((await ctx.runPass()).conflicts).toBe(0);
      expect(await auditRows('sso.link_conflict', user.id)).toHaveLength(1);
    });

    it('an unlinked account stays unlinked after the next pass', async () => {
      const user = await makeUser();
      const m = member({ email: user.email });
      ctx.stub.members = [m];
      await ctx.runPass();
      expect(await linkOf(user.id)).toBeDefined();

      const res = await ctx.app.inject({
        method: 'DELETE',
        url: `/api/v1/users/${user.id}/identity`,
        ...ctx.admin,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(await linkOf(user.id)).toBeUndefined();
      expect(await requestOf(m.id)).toMatchObject({ status: 'pending', decided_by: null });
      expect((await requestOf(m.id))!.auto_link_blocked_at).not.toBeNull();

      const counts = await ctx.runPass();

      // The block holds: the same e-mail, the same group, and still no link.
      expect(counts).toMatchObject({ linked: 0, created: 0 });
      expect(await linkOf(user.id)).toBeUndefined();
      expect(await requestOf(m.id)).toMatchObject({ status: 'pending' });
    });

    it('an inactive registrant with the same e-mail is a hint, not a link', async () => {
      const registrant = await makeUser({ active: false, role: null });
      const m = member({ email: registrant.email });
      ctx.stub.members = [m];

      expect(await ctx.runPass()).toMatchObject({ linked: 0, created: 1 });

      expect(await linkOf(registrant.id)).toBeUndefined();
      const list = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=pending',
        ...ctx.admin,
      });
      const [item] = list.json().items;
      expect(item.hints).toEqual([
        expect.objectContaining({
          userId: registrant.id,
          isActive: false,
          matchedBy: expect.arrayContaining(['email']),
        }),
      ]);
    });

    it('archiving removes the link, and a new account with the same address links again', async () => {
      const first = await makeUser();
      const m = member({ email: first.email });
      ctx.stub.members = [m];
      await ctx.runPass();
      expect(await linkOf(first.id)).toBeDefined();

      const res = await ctx.app.inject({
        method: 'DELETE',
        url: `/api/v1/users/${first.id}`,
        ...ctx.admin,
      });
      expect(res.statusCode, res.body).toBe(200);

      expect(await linkOf(first.id)).toBeUndefined();
      // Back among the waiting, undecided and unblocked: an archive is not an unlink.
      expect(await requestOf(m.id)).toMatchObject({
        status: 'pending',
        decided_by: null,
        auto_link_blocked_at: null,
        linked_user_id: null,
      });
      expect((await auditRows('sso.unlink', first.id))[0]).toMatchObject({ via: 'archive' });

      const second = await makeUser({ email: first.email });
      expect(await ctx.runPass()).toMatchObject({ linked: 1 });
      expect(await linkOf(second.id)).toMatchObject({ subject: m.id });
      // Restoring the archived account does not tie it back: its address is taken by the new one.
      expect(await linkOf(first.id)).toBeUndefined();
    });

    it('rejecting a registration the administrator linked by hand frees the request', async () => {
      const registrant = await makeUser({ active: false, role: null });
      const subject = await linkDirectly(registrant.id);

      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/users/${registrant.id}/reject`,
        ...ctx.admin,
        payload: { reason: 'Проверка', notifyApplicant: false },
      });
      expect(res.statusCode, res.body).toBe(200);

      expect(await linkOf(registrant.id)).toBeUndefined();
      expect(await requestOf(subject)).toMatchObject({ status: 'pending', linked_user_id: null });
    });
  });

  // ── Owner decision D7 ──

  describe('revocation (D7)', () => {
    it('a person who left the group loses the sessions and the password, and gets both back on return', async () => {
      const user = await makeUser();
      const stayer = await makeUser();
      const m = member({ email: user.email });
      const stayerMember = member({ email: stayer.email });
      ctx.stub.members = [m, stayerMember];
      await ctx.runPass();
      const session = await sessionForUser(user.id);
      expect(await liveSessions(user.id)).toBe(1);
      const versionOf = async () =>
        (
          await ctx.db.execute<{ v: number }>(
            sql`SELECT auth_version AS v FROM users WHERE id = ${user.id}`,
          )
        ).rows[0]!.v;
      const versionBefore = await versionOf();

      ctx.stub.members = [stayerMember];
      const counts = await ctx.runPass();

      expect(counts.revoked).toBe(1);
      expect((await linkOf(user.id))!.access_revoked_at).not.toBeNull();
      expect(await liveSessions(user.id)).toBe(0);
      expect(await versionOf()).toBeGreaterThan(versionBefore);
      expect((await auditRows('sso.revoke', user.id))[0]).toMatchObject({ via: 'kc_sync' });

      const refused = await login(user.email);
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({
        code: 'sso_access_revoked',
        message: 'Доступ отозван в едином входе — обратитесь к администратору',
      });
      // The session cookie of the revoked sign-in does not work either.
      const me = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        ...session.auth(),
      });
      expect(me.statusCode).toBe(401);

      // The person is back in the group: the mark is lifted by the sync, and the password works again.
      ctx.stub.members = [stayerMember, m];
      expect((await ctx.runPass()).restored).toBe(1);
      expect((await linkOf(user.id))!.access_revoked_at).toBeNull();
      expect((await login(user.email)).statusCode).toBe(200);
      expect(await auditRows('sso.restore', user.id)).toHaveLength(1);
    });

    it('a disabled member counts as outside the group (A10)', async () => {
      const user = await makeUser();
      const stayer = await makeUser();
      const m = member({ email: user.email });
      const stayerMember = member({ email: stayer.email });
      ctx.stub.members = [m, stayerMember];
      await ctx.runPass();

      ctx.stub.members = [{ ...m, enabled: false }, stayerMember];
      const counts = await ctx.runPass();

      expect(counts.revoked).toBe(1);
      expect(await linkOf(user.id)).toMatchObject({ kc_enabled: false });
      expect((await linkOf(user.id))!.access_revoked_at).not.toBeNull();
      expect((await login(user.email)).statusCode).toBe(403);
    });

    it('an unlinked account is never touched by it', async () => {
      const driver = await makeUser();
      const stayer = await makeUser();
      ctx.stub.members = [member({ email: stayer.email })];
      await ctx.runPass();

      await ctx.runPass();

      expect((await login(driver.email)).statusCode).toBe(200);
      expect(await linkOf(driver.id)).toBeUndefined();
    });

    it('without the sync group a stale mark does not refuse the password', async () => {
      const user = await makeUser();
      await linkDirectly(user.id);
      await ctx.db.execute(
        sql`UPDATE identity_links SET access_revoked_at = now() WHERE user_id = ${user.id}`,
      );

      expect((await login(user.email)).statusCode).toBe(403);
      ctx.config.sso.sync.enabled = false;
      expect((await login(user.email)).statusCode).toBe(200);
    });

    it('a repeated pass revokes a session that slipped through', async () => {
      const user = await makeUser();
      const stayer = await makeUser();
      const m = member({ email: user.email });
      const stayerMember = member({ email: stayer.email });
      ctx.stub.members = [m, stayerMember];
      await ctx.runPass();
      ctx.stub.members = [stayerMember];
      await ctx.runPass();
      expect(await liveSessions(user.id)).toBe(0);

      // A session born after the revocation, by a path that does not lock the account row.
      const slipped = await sessionForUser(user.id);
      expect(await liveSessions(user.id)).toBe(1);

      const counts = await ctx.runPass();

      expect(counts.revoked).toBe(1);
      expect(await liveSessions(user.id)).toBe(0);
      expect(slipped.sessionId).toBeDefined();
      // A quiet pass then locks nobody and counts nothing.
      expect((await ctx.runPass()).revoked).toBe(0);
    });

    it('a sign-in racing the revocation ends refused or revoked, never alive', async () => {
      const user = await makeUser();
      const stayer = await makeUser();
      const m = member({ email: user.email });
      const stayerMember = member({ email: stayer.email });
      ctx.stub.members = [m, stayerMember];
      await ctx.runPass();
      ctx.stub.members = [stayerMember];

      const outcomes = new Set<number>();
      for (let round = 0; round < 8; round += 1) {
        await ctx.db.execute(
          sql`UPDATE identity_links SET access_revoked_at = NULL WHERE user_id = ${user.id}`,
        );
        await ctx.db.execute(
          sql`UPDATE portal_sessions SET revoked_at = now() WHERE user_id = ${user.id}`,
        );

        const [signIn] = await Promise.all([login(user.email), ctx.runPass()]);
        outcomes.add(signIn.statusCode);

        // Whichever came first, the account ends the round with no live session and the mark set.
        expect(await liveSessions(user.id)).toBe(0);
        expect((await linkOf(user.id))!.access_revoked_at).not.toBeNull();
        expect([200, 403]).toContain(signIn.statusCode);
        if (signIn.statusCode === 403) expect(signIn.json().code).toBe('sso_access_revoked');
      }
      expect(outcomes.size).toBeGreaterThan(0);
    }, 60_000);

    it('a revocation waits for a sign-in in flight and ends the session it just made', async () => {
      const user = await makeUser();
      const stayer = await makeUser();
      const m = member({ email: user.email });
      const stayerMember = member({ email: stayer.email });
      ctx.stub.members = [m, stayerMember];
      await ctx.runPass();
      ctx.stub.members = [stayerMember];

      // The first half of `issuePortalSession`: the account row taken FOR SHARE and a session
      // inserted, the transaction still open.
      const signIn = new pg.Client({ connectionString: DB_URL });
      await signIn.connect();
      try {
        await signIn.query('BEGIN');
        await signIn.query('SELECT id FROM users WHERE id = $1 FOR SHARE', [user.id]);
        await signIn.query(
          `INSERT INTO portal_sessions (user_id, token_hash, method, idle_expires_at, reported_auth_version)
           VALUES ($1, $2, 'password', now() + interval '14 days', 0)`,
          [user.id, `race-${randomUUID()}`],
        );

        let finished = false;
        const pass = ctx.runPass().then((counts) => {
          finished = true;
          return counts;
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        // The revocation needs the row FOR UPDATE and so cannot finish while the sign-in holds it.
        expect(finished).toBe(false);

        await signIn.query('COMMIT');
        expect((await pass).revoked).toBe(1);
      } finally {
        await signIn.end();
      }

      expect(await liveSessions(user.id)).toBe(0);
    }, 60_000);
  });

  // ── The brake ──

  describe('the brake of the revocation', () => {
    async function linkedPeople(
      count: number,
    ): Promise<Array<{ id: string; email: string; m: KcMemberStub }>> {
      const people = [];
      for (let i = 0; i < count; i += 1) {
        const user = await makeUser();
        people.push({ id: user.id, email: user.email, m: member({ email: user.email }) });
      }
      ctx.stub.members = people.map((p) => p.m);
      await ctx.runPass();
      return people;
    }

    it('an empty group holds every link and the cleanup instead of revoking them', async () => {
      const people = await linkedPeople(3);
      const unseen = member();
      ctx.stub.members = [...people.map((p) => p.m), unseen];
      await ctx.runPass();

      ctx.stub.members = [];
      const counts = await ctx.runPass();

      expect(counts).toMatchObject({ revoked: 0, withdrawn: 0, held: 3 });
      for (const p of people) expect((await linkOf(p.id))!.access_revoked_at).toBeNull();
      expect(await requestOf(unseen.id)).toBeDefined();
      const list = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=pending',
        ...ctx.admin,
      });
      expect(list.json().hold).toMatchObject({ reason: 'empty_group' });
      expect(list.json().hold.links).toHaveLength(3);
      // The sign-in still works: nothing was revoked.
      expect((await login(people[0]!.email)).statusCode).toBe(200);
    });

    it('a crowd leaving at once is held; the next pass still acts on everybody outside the held set', async () => {
      const people = await linkedPeople(10);
      // Seven of ten leave: more than five and more than 20 %.
      ctx.stub.members = people.slice(7).map((p) => p.m);

      const first = await ctx.runPass();
      expect(first).toMatchObject({ revoked: 0, held: 7 });

      // An eighth leaves later: alone it is not a crowd, and the held seven freeze nobody else.
      ctx.stub.members = people.slice(8).map((p) => p.m);
      const second = await ctx.runPass();

      expect(second.revoked).toBe(1);
      expect((await linkOf(people[7]!.id))!.access_revoked_at).not.toBeNull();
      for (const p of people.slice(0, 7)) {
        expect((await linkOf(p.id))!.access_revoked_at).toBeNull();
      }
    });

    it('«Применить отзыв» revokes the held links and their sessions', async () => {
      const people = await linkedPeople(10);
      const sessions = await Promise.all(people.slice(0, 7).map((p) => sessionForUser(p.id)));
      ctx.stub.members = people.slice(7).map((p) => p.m);
      await ctx.runPass();

      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/identity-requests/holds/apply',
        ...ctx.admin,
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ count: 7, released: 0 });
      for (const p of people.slice(0, 7)) {
        expect((await linkOf(p.id))!.access_revoked_at).not.toBeNull();
        expect(await liveSessions(p.id)).toBe(0);
        expect((await auditRows('sso.revoke', p.id))[0]).toMatchObject({ via: 'hold_apply' });
      }
      expect(sessions).toHaveLength(7);
      const held = await ctx.db.execute(sql`SELECT 1 FROM identity_revocation_holds`);
      expect(held.rows).toHaveLength(0);
    });

    it('«Применить отзыв» reads the group afresh: a person who came back is released, not revoked', async () => {
      const people = await linkedPeople(10);
      ctx.stub.members = people.slice(7).map((p) => p.m);
      await ctx.runPass();
      expect((await ctx.runPass()).held).toBe(7);

      // The group was put right after the banner appeared: one held person is back.
      ctx.stub.members = people.slice(6).map((p) => p.m);
      ctx.stub.resetCalls();
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/identity-requests/holds/apply',
        ...ctx.admin,
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ count: 6, released: 1 });
      // The read was made for this call, not taken from the last pass.
      // Fresh for this call, and read twice because six held links would be revoked on it.
      expect(ctx.stub.calls.groupSearch).toBe(2);
      expect((await linkOf(people[6]!.id))!.access_revoked_at).toBeNull();
      for (const p of people.slice(0, 6)) {
        expect((await linkOf(p.id))!.access_revoked_at).not.toBeNull();
      }
      const holds = await ctx.db.execute(sql`SELECT 1 FROM identity_revocation_holds`);
      expect(holds.rows).toHaveLength(0);
      expect(await auditRows('sso.revoke', people[6]!.id)).toHaveLength(0);
    });

    it('«Применить отзыв» reads twice when it would revoke, and revokes only who is absent from both', async () => {
      const people = await linkedPeople(10);
      ctx.stub.members = people.slice(7).map((p) => p.m);
      await ctx.runPass();
      expect((await ctx.runPass()).held).toBe(7);

      // The first read lacks all seven; the second has one of them (shifted out by the paging).
      ctx.stub.resetCalls();
      ctx.stub.readSequence = [people.slice(7).map((p) => p.m), people.slice(6).map((p) => p.m)];
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/identity-requests/holds/apply',
        ...ctx.admin,
      });
      ctx.stub.readSequence = null;

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ count: 6, released: 1 });
      expect(ctx.stub.calls.groupSearch).toBe(2);
      expect((await linkOf(people[6]!.id))!.access_revoked_at).toBeNull();
    });

    it('«Применить отзыв» with a failed read applies nothing and answers 503', async () => {
      const people = await linkedPeople(10);
      ctx.stub.members = people.slice(7).map((p) => p.m);
      await ctx.runPass();

      ctx.stub.adminStatus = 403;
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/identity-requests/holds/apply',
        ...ctx.admin,
      });

      expect(res.statusCode).toBe(503);
      expect(res.json().code).toBe('kc_sync_failed');
      for (const p of people) expect((await linkOf(p.id))!.access_revoked_at).toBeNull();
      const held = await ctx.db.execute(
        sql`SELECT 1 FROM identity_revocation_holds WHERE state = 'held'`,
      );
      expect(held.rows).toHaveLength(7);
    });

    it('«Применить отзыв» without the sync group cannot read and answers 409', async () => {
      const people = await linkedPeople(10);
      ctx.stub.members = people.slice(7).map((p) => p.m);
      await ctx.runPass();
      ctx.config.sso.sync.enabled = false;

      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/identity-requests/holds/apply',
        ...ctx.admin,
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('kc_sync_unavailable');
    });

    it('«Отклонить» keeps the links until their membership changes again', async () => {
      const people = await linkedPeople(10);
      ctx.stub.members = people.slice(7).map((p) => p.m);
      await ctx.runPass();

      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/identity-requests/holds/dismiss',
        ...ctx.admin,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ count: 7 });
      expect(await auditRows('sso.hold_dismiss')).toHaveLength(7);

      // Still outside the group, still unrevoked, and the banner is gone.
      expect((await ctx.runPass()).revoked).toBe(0);
      for (const p of people.slice(0, 7)) {
        expect((await linkOf(p.id))!.access_revoked_at).toBeNull();
      }
      const list = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=pending',
        ...ctx.admin,
      });
      expect(list.json().hold).toBeNull();

      // One of them comes back and leaves again: judged afresh, and alone it is revoked.
      ctx.stub.members = people
        .slice(7)
        .concat(people[0]!)
        .map((p) => p.m);
      await ctx.runPass();
      ctx.stub.members = people.slice(7).map((p) => p.m);
      expect((await ctx.runPass()).revoked).toBe(1);
      expect((await linkOf(people[0]!.id))!.access_revoked_at).not.toBeNull();
      expect((await linkOf(people[1]!.id))!.access_revoked_at).toBeNull();
    });

    it('a held person who returns drops out of the held set', async () => {
      const people = await linkedPeople(3);
      ctx.stub.members = [];
      await ctx.runPass();
      expect((await ctx.runPass()).held).toBe(3);

      ctx.stub.members = [people[0]!.m];
      const counts = await ctx.runPass();

      // Back in the group, the one is released; the other two are still held (the group is not empty).
      expect(counts.held).toBe(2);
    });
  });

  // ── Requests of people outside the group ──

  describe('the badge', () => {
    it('a blocked request of a person outside the group is not counted and returns with the person', async () => {
      const user = await makeUser();
      const stayer = await makeUser();
      const m = member({ email: user.email });
      const stayerMember = member({ email: stayer.email });
      ctx.stub.members = [m, stayerMember];
      await ctx.runPass();
      await ctx.app.inject({
        method: 'DELETE',
        url: `/api/v1/users/${user.id}/identity`,
        ...ctx.admin,
      });
      const count = async () =>
        (
          await ctx.app.inject({
            method: 'GET',
            url: '/api/v1/identity-requests/pending-count',
            ...ctx.admin,
          })
        ).json().count;
      await ctx.runPass();
      expect(await count()).toBe(1);

      ctx.stub.members = [stayerMember];
      await ctx.runPass();

      // Kept (it carries the unlink's block), but outside the group and outside the badge.
      expect(await requestOf(m.id)).toMatchObject({ status: 'pending', in_group: false });
      expect(await count()).toBe(0);
      const outside = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=withdrawn-from-group',
        ...ctx.admin,
      });
      expect(outside.json().items.map((r: { subject: string }) => r.subject)).toEqual([m.id]);

      ctx.stub.members = [stayerMember, m];
      await ctx.runPass();
      expect(await count()).toBe(1);
    });
  });

  // ── Running ──

  describe('running', () => {
    it('is skipped while maintenance mode is on', async () => {
      const { tickAccessSync } = await import('../src/services/sso/sync-runner');
      ctx.config.maintenance.enabled = true;
      ctx.stub.members = [member()];

      expect(await tickAccessSync()).toBe('maintenance');
      expect(ctx.stub.calls).toEqual({ discovery: 0, token: 0, groupSearch: 0, members: 0 });

      ctx.config.maintenance.enabled = false;
      const { resetAccessSyncState } = await import('../src/services/sso/sync-runner');
      resetAccessSyncState();
      expect(await tickAccessSync()).toBe('done');
      expect(ctx.stub.calls.members).toBe(1);
    });

    it('does nothing when the group is not configured', async () => {
      const { tickAccessSync } = await import('../src/services/sso/sync-runner');
      ctx.config.sso.sync.enabled = false;

      expect(await tickAccessSync()).toBe('off');
      expect(ctx.stub.calls.members).toBe(0);
    });

    it('a failed read is logged and the loop survives it', async () => {
      const { tickAccessSync, resetAccessSyncState } =
        await import('../src/services/sso/sync-runner');
      resetAccessSyncState();
      ctx.stub.adminStatus = 500;

      expect(await tickAccessSync()).toBe('failed');

      ctx.stub.adminStatus = null;
      expect(await tickAccessSync()).toBe('done');
    });

    it('starts one timer however many times it is started, and stops', async () => {
      const { startAccessSyncLoop, stopAccessSyncLoop, resetAccessSyncState } =
        await import('../src/services/sso/sync-runner');
      resetAccessSyncState();
      ctx.stub.members = [];

      startAccessSyncLoop();
      startAccessSyncLoop();
      await vi.waitFor(() => expect(ctx.stub.calls.members).toBe(1));
      stopAccessSyncLoop();

      // One first run, not two: the second start found the timer and did nothing.
      expect(ctx.stub.calls.groupSearch).toBe(1);
    });

    it('does not read Keycloak while another run is in flight in this process', async () => {
      const { syncAccessOnDemand, resetAccessSyncState } =
        await import('../src/services/sso/sync-runner');
      resetAccessSyncState();
      ctx.stub.members = [member()];

      const [a, b] = await Promise.all([syncAccessOnDemand(), syncAccessOnDemand()]);

      expect(ctx.stub.calls.groupSearch).toBe(1);
      expect([a.outcome, b.outcome].sort()).toEqual(['applied', 'throttled']);
    });
  });

  // ── Hardening after the first judge round ──

  describe('loose ends and failures', () => {
    it('a request that says linked, for a person with no link, goes back to pending', async () => {
      const m = member();
      ctx.stub.members = [m];
      await ctx.db.execute(sql`
        INSERT INTO identity_requests (issuer, subject, email, full_name, status, origin, decided_by,
                                       decided_at)
        VALUES (${ENV.OIDC_ISSUER!}, ${m.id}, ${m.email}, ${`${m.lastName} ${m.firstName}`}, 'linked',
                'kc_sync', 'admin-seed', now())`);

      const counts = await ctx.runPass();

      expect(counts.updated).toBe(1);
      expect(await requestOf(m.id)).toMatchObject({
        status: 'pending',
        decided_by: null,
        linked_user_id: null,
      });
      // And it is an ordinary pending request from now on: a second pass leaves it alone.
      expect((await ctx.runPass()).updated).toBe(0);
    });

    it("one account's failure does not stop the revocation of the others or the requests after it", async () => {
      const bad = await makeUser();
      const good = await makeUser();
      const stayer = await makeUser();
      const [badM, goodM, stayerM] = [bad, good, stayer].map((u) => member({ email: u.email }));
      ctx.stub.members = [badM!, goodM!, stayerM!];
      await ctx.runPass();

      // A row the database refuses to update: the case a constraint nobody foresaw would be.
      const fn = `sso_test_refuse_${RUN}`;
      await ctx.db.execute(
        sql.raw(`
        CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.user_id = '${bad.id}'::uuid THEN
            RAISE EXCEPTION 'refused for the test' USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END $$`),
      );
      await ctx.db.execute(
        sql.raw(
          `CREATE TRIGGER ${fn} BEFORE UPDATE ON identity_links FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
        ),
      );
      try {
        const newcomer = member();
        ctx.stub.members = [stayerM!, newcomer];

        // The pass is NOT a success — one revocation failed — and it says so, naming the phase...
        await expect(ctx.runPass()).rejects.toMatchObject({
          statusCode: 503,
          code: 'kc_sync_failed',
          message: expect.stringContaining('отзыв доступа'),
        });
        // ...but everything else was applied: the other revocation and the phases after the failure.
        expect((await linkOf(good.id))!.access_revoked_at).not.toBeNull();
        expect((await linkOf(bad.id))!.access_revoked_at).toBeNull();
        expect(await requestOf(newcomer.id)).toMatchObject({ status: 'pending' });
      } finally {
        await ctx.db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${fn} ON identity_links`));
        await ctx.db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fn}()`));
      }
    });

    it('a pass with a failed phase is not a successful «Проверить доступы», and is not remembered as one', async () => {
      const { tickAccessSync, resetAccessSyncState } =
        await import('../src/services/sso/sync-runner');
      const m = member();
      ctx.stub.members = [m];
      // The members phase cannot write this person's request.
      const fn = `sso_test_members_${RUN}`;
      await ctx.db.execute(
        sql.raw(`
        CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.subject = '${m.id}'::uuid THEN
            RAISE EXCEPTION 'refused for the test' USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END $$`),
      );
      await ctx.db.execute(
        sql.raw(
          `CREATE TRIGGER ${fn} BEFORE INSERT ON identity_requests FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
        ),
      );
      try {
        resetAccessSyncState();
        const first = await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/identity-requests/sync',
          ...ctx.admin,
        });
        expect(first.statusCode, first.body).toBe(503);
        expect(first.json().code).toBe('kc_sync_failed');
        expect(first.json().message).toContain('заявки и привязка участников');

        // The throttle must not turn the failure into a green answer: the second call within 15 s
        // is answered from the failure, and no second round to Keycloak is made.
        ctx.stub.resetCalls();
        const second = await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/identity-requests/sync',
          ...ctx.admin,
        });
        expect(second.statusCode).toBe(503);
        expect(ctx.stub.calls.groupSearch).toBe(0);

        resetAccessSyncState();
        expect(await tickAccessSync()).toBe('failed');
      } finally {
        await ctx.db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${fn} ON identity_requests`));
        await ctx.db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fn}()`));
      }
    });

    it('a database error while deciding on a second read is not reported as a Keycloak failure', async () => {
      const accessSync = await import('../src/services/sso/access-sync');
      const { resetAccessSyncState, syncAccessOnDemand } =
        await import('../src/services/sso/sync-runner');
      resetAccessSyncState();
      ctx.stub.members = [member()];
      const spy = vi
        .spyOn(accessSync, 'needsConfirmation')
        .mockRejectedValueOnce(Object.assign(new Error('boom'), { code: '57014' }));
      try {
        const error = await syncAccessOnDemand().catch((e: unknown) => e as { code?: string });
        expect(error).toBeInstanceOf(Error);
        // Not the 503 the administrator reads as «look at Keycloak».
        expect((error as { code?: string }).code).not.toBe('kc_sync_failed');
        expect((error as Error).message).not.toContain('Keycloak');
      } finally {
        spy.mockRestore();
      }
    });

    it('releases a link that still points at an archived account, and reopens its request', async () => {
      const user = await makeUser();
      const subject = await linkDirectly(user.id, { source: 'request' });
      // Archived by a path that does not release the link.
      await ctx.db.execute(sql`UPDATE users SET deleted_at = now() WHERE id = ${user.id}`);
      const m = member({ id: subject, email: 'someone-else@example.test' });
      ctx.stub.members = [m];

      const counts = await ctx.runPass();

      expect(counts.updated).toBeGreaterThanOrEqual(1);
      expect(await linkOf(user.id)).toBeUndefined();
      expect(await requestOf(subject)).toMatchObject({
        status: 'pending',
        decided_by: null,
        linked_user_id: null,
      });
      expect((await auditRows('sso.unlink', user.id))[0]).toMatchObject({ via: 'heal' });
      // The `sub` is free again: a new account with the address of su10 would link.
      expect((await ctx.runPass()).updated).toBe(0);
    });

    it('uses both reads for the cleanup of requests and for «in the group», not only for revocation', async () => {
      const unseen = member();
      ctx.stub.members = [unseen];
      await ctx.runPass();
      expect(await requestOf(unseen.id)).toMatchObject({ in_group: true });

      // The person is shifted out of the first read only.
      ctx.stub.resetCalls();
      ctx.stub.readSequence = [[], [unseen]];
      const shifted = await ctx.runPass();
      expect(shifted.withdrawn).toBe(0);
      expect(ctx.stub.calls.groupSearch).toBe(2);
      expect(await requestOf(unseen.id)).toMatchObject({ status: 'pending', in_group: true });

      // Absent from both: withdrawn.
      ctx.stub.resetCalls();
      ctx.stub.readSequence = [[], []];
      expect((await ctx.runPass()).withdrawn).toBe(1);
      expect(await requestOf(unseen.id)).toBeUndefined();
      ctx.stub.readSequence = null;
    });

    it('a person who drops out of the first read only is not revoked; absent from both, they are', async () => {
      const user = await makeUser();
      const stayer = await makeUser();
      const m = member({ email: user.email });
      const stayerM = member({ email: stayer.email });
      ctx.stub.members = [m, stayerM];
      await ctx.runPass();

      // Keycloak pages by offset: the member is shifted out of every page of the first read.
      ctx.stub.resetCalls();
      ctx.stub.readSequence = [[stayerM], [stayerM, m]];
      const shifted = await ctx.runPass();
      expect(shifted.revoked).toBe(0);
      expect((await linkOf(user.id))!.access_revoked_at).toBeNull();
      expect(ctx.stub.calls.groupSearch).toBe(2);

      ctx.stub.resetCalls();
      ctx.stub.readSequence = [[stayerM], [stayerM]];
      expect((await ctx.runPass()).revoked).toBe(1);
      expect((await linkOf(user.id))!.access_revoked_at).not.toBeNull();
      expect(ctx.stub.calls.groupSearch).toBe(2);
      ctx.stub.readSequence = null;

      // A quiet group is read once.
      ctx.stub.resetCalls();
      ctx.stub.members = [stayerM];
      await ctx.runPass();
      expect(ctx.stub.calls.groupSearch).toBe(1);
    });

    it('a discovery that names another issuer fails with a text about OIDC_ISSUER, not the network', async () => {
      ctx.stub.discoveryIssuer = 'https://other.example.invalid/realms/x';
      ctx.stub.members = [member()];
      try {
        await expect(ctx.runPass()).rejects.toMatchObject({
          statusCode: 503,
          code: 'kc_sync_failed',
          message: expect.stringContaining('OIDC_ISSUER'),
        });
      } finally {
        ctx.stub.discoveryIssuer = null;
      }
    });

    it('keeps the cleanup of requests suspended while any link of the issuer is held', async () => {
      const people = [];
      for (let i = 0; i < 10; i += 1) {
        const user = await makeUser();
        people.push({ id: user.id, m: member({ email: user.email }) });
      }
      const unseen = member();
      ctx.stub.members = [...people.map((p) => p.m), unseen];
      await ctx.runPass();
      // Seven leave at once: held. The unseen person leaves in the same breath.
      ctx.stub.members = people.slice(7).map((p) => p.m);
      expect((await ctx.runPass()).held).toBe(7);

      // The pass is no longer «suspicious» (nothing new to revoke), but the hold stands: no cleanup.
      const second = await ctx.runPass();
      expect(second).toMatchObject({ withdrawn: 0, held: 7 });
      expect(await requestOf(unseen.id)).toBeDefined();

      // Once the administrator has decided, the cleanup resumes.
      await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/identity-requests/holds/dismiss',
        ...ctx.admin,
      });
      expect((await ctx.runPass()).withdrawn).toBe(1);
      expect(await requestOf(unseen.id)).toBeUndefined();
    });
  });

  describe('the auto-link by address', () => {
    it('does not link by an address su10 has not verified, and links once it is', async () => {
      const user = await makeUser();
      const m = member({ email: user.email, emailVerified: false });
      ctx.stub.members = [m];

      const first = await ctx.runPass();

      expect(first).toMatchObject({ linked: 0, created: 1 });
      expect(await linkOf(user.id)).toBeUndefined();
      expect(await requestOf(m.id)).toMatchObject({ status: 'pending' });
      // The administrator still sees the account as a hint.
      const list = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=pending',
        ...ctx.admin,
      });
      expect(list.json().items[0].hints.map((h: { userId: string }) => h.userId)).toContain(
        user.id,
      );

      ctx.stub.members = [{ ...m, emailVerified: true }];
      expect((await ctx.runPass()).linked).toBe(1);
      expect(await linkOf(user.id)).toMatchObject({ subject: m.id, source: 'email' });
    });

    it('never links an account that may manage accounts, whatever the address says', async () => {
      const admin = await makeUser({ role: 'admin' });
      const m = member({ email: admin.email });
      ctx.stub.members = [m];

      const counts = await ctx.runPass();

      expect(counts).toMatchObject({ linked: 0, created: 1 });
      expect(await linkOf(admin.id)).toBeUndefined();
      expect(await requestOf(m.id)).toMatchObject({ status: 'pending' });
      const list = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/identity-requests?status=pending',
        ...ctx.admin,
      });
      expect(list.json().items[0].hints).toEqual([
        expect.objectContaining({
          userId: admin.id,
          role: 'admin',
          matchedBy: expect.arrayContaining(['email']),
        }),
      ]);
      // The administrator's own decision is another matter: «Привязать» works for that account.
      const request = await requestOf(m.id);
      const linked = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/identity-requests/${request!.id}/link`,
        ...ctx.admin,
        payload: { userId: admin.id },
      });
      expect(linked.statusCode, linked.body).toBe(200);
    });

    it('the shared rule refuses the same two cases for a caller that is not the sync', async () => {
      const { findAutoLinkTarget } = await import('../src/services/sso/identity-links');
      const user = await makeUser();
      const admin = await makeUser({ role: 'admin' });
      const issuer = ENV.OIDC_ISSUER!;

      expect(await findAutoLinkTarget(ctx.db, issuer, user.email.toLowerCase(), true)).toEqual({
        kind: 'link',
        userId: user.id,
      });
      expect(await findAutoLinkTarget(ctx.db, issuer, user.email.toLowerCase(), false)).toEqual({
        kind: 'none',
        reason: 'unverified',
      });
      expect(await findAutoLinkTarget(ctx.db, issuer, admin.email.toLowerCase(), true)).toEqual({
        kind: 'none',
        reason: 'privileged',
      });
    });

    it('password change under a revoked link is refused, not given a new session', async () => {
      const user = await makeUser();
      const stayer = await makeUser();
      const m = member({ email: user.email });
      const stayerM = member({ email: stayer.email });
      ctx.stub.members = [m, stayerM];
      await ctx.runPass();
      // A session that outlived the revocation (the race the sweep exists for), and the revoked mark.
      ctx.stub.members = [stayerM];
      await ctx.runPass();
      const slipped = await sessionForUser(user.id);

      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/change-password',
        ...slipped.auth(),
        payload: { currentPassword: PASSWORD, newPassword: 'Brand-New-Pass-9917' },
      });

      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().code).toBe('sso_access_revoked');
      expect(await liveSessions(user.id)).toBe(0);
    });
  });
});

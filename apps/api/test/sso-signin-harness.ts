import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { eq, sql } from 'drizzle-orm';
import { expect, vi } from 'vitest';
import { applyMigrations } from '../src/db/migration-journal';
import type { buildApp } from '../src/app';
import type { config as appConfig } from '../src/config';
import type { db as AppDb } from '../src/db/client';
import type * as OidcNs from '../src/services/sso/oidc';
import type * as CryptoNs from '../src/services/sso/crypto';
import type * as LoggerNs from '../src/logger';
import { prepareApiEnv, ssoSignInEnvironment } from './sso-test-kit';
import { installSignInStand, realmUser, type RealmUser, type SignInStand } from './sso-signin-kit';
import { portalCookieName, PORTAL_CSRF_COOKIE, PORTAL_SESSION_COOKIE } from '@technic/contracts';
import { withCookieSession, type CookieSession } from './cookie-session';

/**
 * What the su10 sign-in db tests share (ADR 0266, stage 3): the environment of a portal with the
 * sign-in group configured, a live schema, the realm stand-in, and the browser's half of a sign-in
 * (start, bring the code back, keep the cookies).
 *
 * Every file gets its own issuer (`RUN`), so parallel files share no link or request row.
 */

export interface Harness {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: typeof AppDb;
  closeDb: () => Promise<void>;
  config: typeof appConfig;
  stand: SignInStand;
  oidc: typeof OidcNs;
  crypto: typeof CryptoNs;
  env: Record<string, string>;
  run: string;
  passwordHash: string;
  emailPrefix: string;
  makeUser: (opts?: {
    email?: string;
    active?: boolean;
    role?: string;
    mustChange?: boolean;
    personId?: string | null;
  }) => Promise<{ id: string; email: string }>;
  /** Link an existing account to the realm user, as the sync or an administrator would. */
  linkUser: (userId: string, user: RealmUser, revoked?: boolean) => Promise<void>;
  signIn: (user: RealmUser, options?: SignInOptions) => Promise<SignInResult>;
  start: (options?: {
    returnUrl?: string;
    cookies?: Record<string, string>;
  }) => Promise<StartedSignIn>;
  cleanup: () => Promise<void>;
}

export interface StartedSignIn {
  state: string;
  authorizationUrl: string;
  /** The state cookie(s) the login response set, as a browser would send them back. */
  cookies: Record<string, string>;
  location: URL;
}

export interface SignInOptions {
  returnUrl?: string;
  /** Cookies the browser already holds (a session, other state cookies). */
  cookies?: Record<string, string>;
  /** Extra query of the callback, e.g. `{ error: 'access_denied' }` replaces the code. */
  query?: Record<string, string | null>;
}

export interface SignInResult {
  response: Awaited<ReturnType<Harness['app']['inject']>>;
  location: string;
  /** The cookie session the callback set, when it did. */
  session: CookieSession | null;
  started: StartedSignIn;
}

let address = 0;
const nextIp = (): string => {
  address += 1;
  return `10.77.${(address >> 8) & 0xff}.${address & 0xff}`;
};

export interface HarnessOptions {
  /** Collect what the app's own logger writes (the log tests read it); needs `LOG_LEVEL=info`. */
  captureLogs?: string[];
}

export async function startHarness(file: string, options: HarnessOptions = {}): Promise<Harness> {
  const url = process.env.TEST_DATABASE_URL!;
  const run = randomUUID().slice(0, 8);
  const env: Record<string, string> = {
    OIDC_ISSUER: `https://sso.example.invalid/realms/${file}-${run}`,
    ...ssoSignInEnvironment(run),
  };
  prepareApiEnv(url);
  // The tests send many requests from few addresses; the global limit is not under test here.
  process.env.RATE_LIMIT_MAX = '100000';
  Object.assign(process.env, env);

  const migrator = new pg.Client({ connectionString: url });
  await migrator.connect();
  try {
    await applyMigrations(migrator);
  } finally {
    await migrator.end();
  }

  const { db, closeDb } = await import('../src/db/client');
  const { hashPassword } = await import('../src/auth/password');
  const { config } = await import('../src/config');
  const oidc = await import('../src/services/sso/oidc');
  const crypto = await import('../src/services/sso/crypto');
  const { buildApp } = await import('../src/app');
  const passwordHash = await hashPassword('sso-signin-password-123');
  let appLogger: ReturnType<typeof LoggerNs.buildLogger> | undefined;
  if (options.captureLogs) {
    const { buildLogger } = await import('../src/logger');
    const sink = options.captureLogs;
    appLogger = buildLogger({ write: (chunk: string) => void sink.push(chunk) });
  }
  const app = await buildApp(appLogger ? { logger: appLogger } : {});
  const stand = await installSignInStand(env);
  const emailPrefix = `sso-in-${run}-`;
  const usedSubjects = new Set<string>();

  const harness: Harness = {
    app,
    db,
    closeDb,
    config,
    stand,
    oidc,
    crypto,
    env,
    run,
    passwordHash,
    emailPrefix,
    makeUser: async (opts = {}) => {
      const email = opts.email ?? `${emailPrefix}${randomUUID().slice(0, 8)}@example.invalid`;
      const res = await db.execute<{ id: string }>(sql`
        INSERT INTO users (email, password_hash, last_name, first_name, role, is_active,
                           email_verified_at, must_change_password, person_id)
        VALUES (${email}, ${passwordHash}, 'Единов', 'Вход', ${opts.role ?? 'observer'}::role,
                ${opts.active ?? true}, now(), ${opts.mustChange ?? false},
                ${opts.personId ?? null})
        RETURNING id`);
      return { id: res.rows[0]!.id, email };
    },
    linkUser: async (userId, user, revoked = false) => {
      usedSubjects.add(user.sub);
      await db.execute(sql`
        INSERT INTO identity_links (issuer, subject, user_id, source, kc_email, kc_enabled,
                                    access_revoked_at)
        VALUES (${config.sso.oidc.issuer}, ${user.sub}, ${userId}, 'admin', ${user.email}, true,
                ${revoked ? sql`now()` : null})`);
    },
    start: async (options = {}) => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/auth/oidc/login${options.returnUrl === undefined ? '' : `?returnUrl=${encodeURIComponent(options.returnUrl)}`}`,
        remoteAddress: nextIp(),
        cookies: options.cookies,
      });
      expect(res.statusCode).toBe(302);
      const location = new URL(String(res.headers.location));
      const cookies: Record<string, string> = { ...options.cookies };
      for (const c of res.cookies) {
        if (/technic_oidc_[0-9a-f]{16}$/.test(c.name)) cookies[c.name] = c.value;
      }
      return {
        state: location.searchParams.get('state')!,
        authorizationUrl: location.toString(),
        cookies,
        location,
      };
    },
    signIn: async (user, options = {}) => {
      usedSubjects.add(user.sub);
      const started = await harness.start({
        returnUrl: options.returnUrl,
        cookies: options.cookies,
      });
      const code = stand.authorize(started.authorizationUrl, user);
      const query = new URLSearchParams({
        code,
        state: started.state,
        iss: stand.issuer,
      });
      for (const [key, value] of Object.entries(options.query ?? {})) {
        if (value === null) query.delete(key);
        else query.set(key, value);
      }
      const response = await app.inject({
        method: 'GET',
        url: `/api/auth/oidc/callback?${query.toString()}`,
        remoteAddress: nextIp(),
        cookies: started.cookies,
        headers: { 'sec-fetch-site': 'same-site' },
      });
      const jar = new Map(response.cookies.map((c) => [c.name, c.value]));
      const sessionName = portalCookieName(PORTAL_SESSION_COOKIE, false);
      const csrfName = portalCookieName(PORTAL_CSRF_COOKIE, false);
      const session =
        jar.get(sessionName) && jar.get(csrfName)
          ? withCookieSession(
              { sessionToken: jar.get(sessionName)!, csrfToken: jar.get(csrfName)! },
              false,
            )
          : null;
      return { response, location: String(response.headers.location ?? ''), session, started };
    },
    cleanup: async () => {
      vi.unstubAllGlobals();
      await db.execute(sql`DELETE FROM identity_requests WHERE issuer = ${config.sso.oidc.issuer}`);
      await db.execute(sql`DELETE FROM identity_links WHERE issuer = ${config.sso.oidc.issuer}`);
      const ours = sql`email LIKE ${`${emailPrefix}%`}`;
      const subjects = [...usedSubjects];
      await db.execute(sql`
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
      await db.execute(sql`DELETE FROM users WHERE ${ours}`);
      await closeDb();
    },
  };
  // The first discovery, so that a scenario starts from a portal that has reached Keycloak.
  harness.oidc.resetOidcStateForTests();
  await harness.oidc.ensureDiscovery();
  return harness;
}

/** The latest portal session of an account, straight from the table. */
export async function sessionRows(h: Harness, userId: string) {
  const res = await h.db.execute<{
    id: string;
    method: string;
    revoked_at: Date | null;
    kc_subject: string | null;
    kc_sid: string | null;
    kc_refresh_token_enc: string | null;
    kc_id_token_enc: string | null;
    kc_checked_at: Date | null;
    kc_attempt_at: Date | null;
    kc_lease_until: Date | null;
    absolute_expires_at: Date | null;
    idle_expires_at: Date | null;
    last_activity_at: Date;
    created_at: Date;
  }>(sql`SELECT * FROM portal_sessions WHERE user_id = ${userId} ORDER BY created_at`);
  // `db.execute` hands timestamptz back as text; the tests do arithmetic on them.
  const date = (value: unknown): Date | null => (value == null ? null : new Date(value as string));
  return res.rows.map((row) => ({
    ...row,
    revoked_at: date(row.revoked_at),
    kc_checked_at: date(row.kc_checked_at),
    kc_attempt_at: date(row.kc_attempt_at),
    kc_lease_until: date(row.kc_lease_until),
    absolute_expires_at: date(row.absolute_expires_at),
    idle_expires_at: date(row.idle_expires_at),
    last_activity_at: date(row.last_activity_at)!,
    created_at: date(row.created_at)!,
  }));
}

export async function auditRows(h: Harness, action: string, entityId: string) {
  const res = await h.db.execute<{ metadata: Record<string, unknown> }>(
    sql`SELECT metadata FROM audit_log WHERE action = ${action} AND entity_id = ${entityId} ORDER BY created_at, id`,
  );
  return res.rows.map((r) => r.metadata);
}

export { realmUser, eq };

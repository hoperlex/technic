import { EXPECTED_USER_HEADER, PORTAL_SESSION_ERROR_CODES } from '@technic/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { buildApp } from '../src/app';
import type * as PortalSessions from '../src/auth/portal-sessions';
import type { CookieSession } from './cookie-session';
import { stubCookieSession } from './session-stub';

/**
 * The stub of `session-stub.ts` replaces one read, the session row, and promises that every other
 * check of the cookie guard still runs. A dozen route tests rely on that promise to prove their
 * rights without a database, and none of them would notice if a change to the stub (or to the
 * guard's seam) let a request through that the real guard refuses. This file is where the promise
 * is held to.
 */

vi.mock('../src/db/client', () => {
  const chain: unknown = new Proxy(
    {},
    {
      get: (_target, prop): unknown =>
        prop === 'then'
          ? (_resolve: unknown, reject: (e: Error) => void) =>
              reject(new Error('a database call in the session stub test'))
          : () => chain,
    },
  );
  const db = new Proxy({}, { get: () => () => chain });
  return { db, pingDb: async () => {}, pool: { end: async () => {} } };
});

vi.mock('../src/auth/portal-sessions', async (importOriginal) => {
  const { stubPortalSessions } = await import('./session-stub');
  return stubPortalSessions(await importOriginal<typeof PortalSessions>());
});

vi.mock('../src/auth/principal', () => ({
  loadPrincipal: async () => ({
    id: 'user-1',
    email: 'user@test.local',
    lastName: 'Пользователь',
    firstName: 'Тестовый',
    middleName: '',
    fullName: 'Пользователь Тестовый',
    phone: '',
    role: 'admin',
    isActive: true,
    mustChangePassword: false,
    constructionObjectIds: [],
    departmentIds: [],
    departmentObjectIds: [],
    counterpartyId: null,
    counterpartyType: null,
    personId: null,
    grantCodes: [],
    grantPermissions: [],
    addons: [],
    authVersion: 1,
  }),
}));

let app: Awaited<ReturnType<typeof buildApp>>;
let session: CookieSession;
let requestNo = 0;

/** A route that only authenticates: what comes after the guard is the test database's refusal. */
const PROBE = '/api/v1/auth/change-password';
const PAYLOAD = { currentPassword: 'old-password-1', newPassword: 'new-password-2' };

function post(options: Parameters<CookieSession['auth']>[0], cookies = session.auth().cookies) {
  requestNo += 1;
  return app.inject({
    method: 'POST',
    url: PROBE,
    remoteAddress: `10.9.0.${requestNo}`,
    payload: PAYLOAD,
    ...session.auth(options),
    cookies,
  });
}

beforeAll(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: 'https://portal.test',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/technic_test',
    JWT_PUBLIC_KEY_PEM: '-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----',
    COOKIE_SECRET: 'test-cookie-secret-value',
    CSRF_SECRET: 'test-csrf-secret-value',
    S3_ENDPOINT: 'https://s3.test.local',
    S3_BUCKET: 'test-bucket',
    S3_ACCESS_KEY_ID: 'test-key',
    S3_SECRET_ACCESS_KEY: 'test-secret',
    LOG_LEVEL: 'fatal',
  });
  const { buildApp } = await import('../src/app');
  app = await buildApp();
  await app.ready();
  session = await stubCookieSession();
}, 60_000);

afterAll(async () => {
  await app?.close();
});

describe('stubbed session: the guard around the row still runs', () => {
  it('lets the stubbed session through the guard', async () => {
    const res = await post({});
    // The handler then meets the test database and fails; the guard is what this answer proves.
    expect([401, 403]).not.toContain(res.statusCode);
  });

  it('refuses an unsafe request without the CSRF header', async () => {
    const res = await post({ csrf: false });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ code: string }>().code).toBe(PORTAL_SESSION_ERROR_CODES.csrfFailed);
  });

  it('refuses an unsafe request with the CSRF value of another session', async () => {
    const res = await post({ csrf: 'not-the-value-of-this-session' });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ code: string }>().code).toBe(PORTAL_SESSION_ERROR_CODES.csrfFailed);
  });

  it('refuses a request that comes from another site', async () => {
    const res = await post({ headers: { 'sec-fetch-site': 'cross-site' } });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ code: string }>().code).toBe(PORTAL_SESSION_ERROR_CODES.crossSiteRefused);
  });

  it('refuses a tab that expects another account', async () => {
    const res = await post({ headers: { [EXPECTED_USER_HEADER]: 'user-2' } });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ code: string }>().code).toBe(PORTAL_SESSION_ERROR_CODES.accountMismatch);
  });

  it('accepts a tab that expects the stubbed account', async () => {
    const res = await post({ headers: { [EXPECTED_USER_HEADER]: 'user-1' } });
    expect([401, 403]).not.toContain(res.statusCode);
  });

  it('answers 401 to a session cookie the stub does not know', async () => {
    const [name] = Object.keys(session.auth().cookies);
    const res = await post({}, { [name!]: 'some-other-token' });
    expect(res.statusCode).toBe(401);
  });

  it('refuses a Bearer header even next to the stubbed session', async () => {
    const res = await post({ headers: { authorization: 'Bearer test-token' } });
    expect(res.statusCode).toBe(401);
    expect(res.json<{ code: string }>().code).toBe('bearer_refused');
  });
});

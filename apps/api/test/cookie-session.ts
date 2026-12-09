import {
  CSRF_HEADER,
  PORTAL_CSRF_COOKIE,
  PORTAL_SESSION_COOKIE,
  portalCookieName,
} from '@technic/contracts';
import type { buildApp } from '../src/app';

/**
 * Sign-in helper for API tests that talk to the portal the way the cookie client does (ADR 0261):
 * it logs in and hands back what a browser would then send — the session cookie, the CSRF value
 * and the header that echoes it.
 *
 * The cookie names are not hard-coded here: they are `portalCookieName` of the shared contract, so
 * a rename of the contract cannot leave a test passing against a name the server no longer uses.
 * `secure` picks the production (`__Host-`) names; by default the helper follows what the login
 * response itself carried.
 *
 * Since stage 1b the server refuses `Authorization: Bearer` and login answers with the user only: no
 * access token in the body, no refresh row, no refresh cookie. This helper is how every API test
 * signs in. A test that needs the refresh cookie a browser held BEFORE 1b (the exchange) plants a
 * refresh row itself and attaches the token with `withRefreshToken`.
 */

/** Only `inject` is needed, so a test may pass the app or any narrower stand-in. */
type Injector = Pick<Awaited<ReturnType<typeof buildApp>>, 'inject'>;

export interface RequestAuth {
  cookies: Record<string, string>;
  headers: Record<string, string>;
}

export interface AuthOptions {
  /** `false` omits the CSRF header; a string sends that value instead of the session's own. */
  csrf?: boolean | string;
  /** Production names (`__Host-…`) instead of the ones the login answered with. */
  secure?: boolean;
  /** Also send the refresh cookie, as an old tab does. */
  refresh?: boolean;
  /** Extra headers, e.g. `origin` or `sec-fetch-site`. */
  headers?: Record<string, string>;
}

export interface CookieSession {
  sessionToken: string;
  csrfToken: string;
  /**
   * A refresh token a test planted for the exchange (`withRefreshToken`). Login issues none since
   * stage 1b, so it is `null` after `loginWithCookies`. Optional so that older call sites compile.
   */
  refreshToken?: string | null;
  /** Always absent since stage 1b: login answers with no access token. Kept optional for old call sites. */
  accessToken?: string;
  secure: boolean;
  /** Cookies and headers for `app.inject`, the way the cookie client would send them. */
  auth: (options?: AuthOptions) => RequestAuth;
}

let sequence = 0;
/** A fresh client address: login is rate-limited per address and a file signs in many times. */
export function nextAddress(): string {
  sequence += 1;
  return `10.${(sequence >> 16) & 0xff}.${(sequence >> 8) & 0xff}.${sequence & 0xff}`;
}

export function withCookieSession(
  session: Pick<CookieSession, 'sessionToken' | 'csrfToken'> &
    Partial<Pick<CookieSession, 'refreshToken' | 'accessToken'>>,
  secure: boolean,
): CookieSession {
  return {
    ...session,
    secure,
    auth: (options = {}) => {
      const useSecure = options.secure ?? secure;
      const cookies: Record<string, string> = {
        [portalCookieName(PORTAL_SESSION_COOKIE, useSecure)]: session.sessionToken,
        [portalCookieName(PORTAL_CSRF_COOKIE, useSecure)]: session.csrfToken,
      };
      if (options.refresh && session.refreshToken) cookies.refresh_token = session.refreshToken;
      const headers: Record<string, string> = { ...options.headers };
      const csrf = options.csrf ?? true;
      if (csrf === true) headers[CSRF_HEADER] = session.csrfToken;
      else if (typeof csrf === 'string') headers[CSRF_HEADER] = csrf;
      return { cookies, headers };
    },
  };
}

/** The same browser, now holding a refresh cookie issued before stage 1b (a planted refresh row). */
export function withRefreshToken(session: CookieSession, refreshToken: string): CookieSession {
  return withCookieSession({ ...session, refreshToken }, session.secure);
}

/** Signs in through `POST /auth/login` and returns the cookie session the response set. */
export async function loginWithCookies(
  app: Injector,
  credentials: { email: string; password: string },
): Promise<CookieSession> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    remoteAddress: nextAddress(),
    payload: credentials,
  });
  if (res.statusCode !== 200) throw new Error(`login answered ${res.statusCode}: ${res.body}`);
  const jar = new Map(res.cookies.map((c) => [c.name, c.value]));
  const find = (base: string): { name: string; value: string; secure: boolean } => {
    for (const secure of [false, true]) {
      const name = portalCookieName(base, secure);
      const value = jar.get(name);
      if (value) return { name, value, secure };
    }
    throw new Error(`login did not set the ${base} cookie`);
  };
  const sessionCookie = find(PORTAL_SESSION_COOKIE);
  const csrfCookie = find(PORTAL_CSRF_COOKIE);
  return withCookieSession(
    { sessionToken: sessionCookie.value, csrfToken: csrfCookie.value, refreshToken: null },
    sessionCookie.secure,
  );
}

/**
 * A cookie session for an account that already exists, issued by the server's own
 * `issuePortalSession` — the function login calls — and not written into the table by hand, so a
 * test cannot drift from what a sign-in creates (the lock on the account, the version the row
 * starts from, the deadlines). The CSRF value is the server's `csrfTokenFor` of the new row's id.
 *
 * For the db tests that used to sign an access token for a user they had inserted: those tests are
 * about rights on a route, not about signing in, and a password login would cost an argon2 hash per
 * account for nothing. Each call is a NEW session of the account; the account's `auth_version` is
 * read under the lock at that moment, so a session issued after a scope change is not told that the
 * rights changed.
 *
 * The server modules are imported here, not at the top of the file: a db test sets its environment
 * first (the config validates it on import) and only then loads anything of the server.
 */
export async function sessionForUser(
  userId: string,
  ctx: { ip?: string; userAgent?: string } = {},
): Promise<CookieSession & { sessionId: string }> {
  const { issuePortalSession } = await import('../src/auth/sessions');
  const { csrfTokenFor } = await import('../src/lib/cookies');
  const { config } = await import('../src/config');
  const issued = await issuePortalSession(userId, ctx);
  return {
    ...withCookieSession(
      { sessionToken: issued.token, csrfToken: csrfTokenFor(issued.id) },
      config.isProd,
    ),
    // The row's id, for a test that reads or revokes the session itself.
    sessionId: issued.id,
  };
}

/** What `app.inject` takes for a new session of the account: `{ cookies, headers }`, to be spread. */
export async function authForUser(userId: string): Promise<RequestAuth> {
  return (await sessionForUser(userId)).auth();
}

/**
 * `auth()` folded into ONE header map: the session and CSRF cookies become a `cookie` header next to
 * the CSRF header. For a shared helper that takes the credential as plain headers (`{ ...auth,
 * ...extra }` in an `inject` call) and not as the `cookies` option, so that the many call sites of
 * such a helper need not learn a second shape. The server reads a `cookie` header exactly as it
 * reads the `cookies` option, which only builds that header.
 */
export function asHeaders(auth: RequestAuth): Record<string, string> {
  const cookie = Object.entries(auth.cookies)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('; ');
  return { ...(cookie ? { cookie } : {}), ...auth.headers };
}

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

/**
 * The vocabulary of the portal cookie session (ADR 0261) that the server and the portal share:
 * cookie names, header names and the codes of the refusals. One place, because a name spelled twice
 * diverges silently — a portal that echoes `X-Csrf` while the server reads `X-CSRF-Token` fails only
 * at the first write.
 */

/** The opaque session token. httpOnly: script never reads it. */
export const PORTAL_SESSION_COOKIE = 'technic_session';

/**
 * The CSRF cookie: `HMAC(CSRF_SECRET, session id)`, readable by script on purpose — the tab echoes
 * it in {@link CSRF_HEADER}.
 */
export const PORTAL_CSRF_COOKIE = 'technic_csrf';

/**
 * In production both cookies carry this prefix (and `Secure`); the stand and development serve
 * plain HTTP, where a `Secure` cookie would never come back, so they use the bare names.
 */
export const HOST_COOKIE_PREFIX = '__Host-';

/** The name a cookie has in an environment that is (`secure`) or is not production. */
export function portalCookieName(base: string, secure: boolean): string {
  return secure ? `${HOST_COOKIE_PREFIX}${base}` : base;
}

/**
 * Names under which the CSRF cookie may be stored, in the order the portal looks for them. The
 * portal does not know which environment it runs in, and the two names never coexist.
 */
export const PORTAL_CSRF_COOKIE_NAMES = [
  portalCookieName(PORTAL_CSRF_COOKIE, true),
  portalCookieName(PORTAL_CSRF_COOKIE, false),
] as const;

/** Echo of the CSRF cookie, required on every unsafe method of a cookie-authenticated request. */
export const CSRF_HEADER = 'X-CSRF-Token';

/**
 * Response header `1` when the account's rights changed since the tab was last told (the tab then
 * re-reads `/auth/me`, which reports the new version and stops the header).
 */
export const AUTH_CHANGED_HEADER = 'X-Auth-Changed';

/**
 * Request header carrying the id of the account the TAB shows. The session cookie is shared by every
 * tab of a browser, so a sign-in as another account in one tab silently turns every other open tab
 * into that account: its writes would go as the new one, and no other detector fires (no 401, no
 * `csrf_failed`, no `X-Auth-Changed`). The tab therefore says whom it believes it is and the server
 * compares it with the session's user; a mismatch answers `account_mismatch`. Absent means "no
 * claim" (old clients, and the identity discovery of `/auth/me`) and is not checked.
 */
export const EXPECTED_USER_HEADER = 'X-Expected-User';

/**
 * Request header `1` on requests nobody is waiting for (polling, batches, streams). The su10
 * session of stage 3 does not count them as activity, so an abandoned tab cannot keep it alive.
 */
export const BACKGROUND_HEADER = 'X-Background';

/**
 * Codes of the refusals that belong to the cookie session. Distinct on purpose: the portal reacts
 * to each differently (ADR 0261, decisions 3 and 9).
 */
export const PORTAL_SESSION_ERROR_CODES = {
  /** 403: the `Origin` is not `PUBLIC_ORIGIN`. Never retried; a drifted `PUBLIC_ORIGIN` shows up as this on every write. */
  originMismatch: 'origin_mismatch',
  /** 403: `X-CSRF-Token` missing or not the session's value. The tab re-reads `/auth/me` and retries once. */
  csrfFailed: 'csrf_failed',
  /** 403: `Sec-Fetch-Site` is present and is neither `same-origin` nor `none`. */
  crossSiteRefused: 'cross_site_refused',
  /**
   * 403: {@link EXPECTED_USER_HEADER} names another account than the session's. Another account
   * signed in in this browser since the tab loaded; nothing was written. The tab reloads as an
   * account switch and never retries.
   */
  accountMismatch: 'account_mismatch',
  /**
   * The refresh token was used (consumed by the exchange) less than 30 s ago by another tab of the
   * same browser, which has not seen the answer yet. Nothing is revoked or issued. It is a 401 from
   * the exchange: the new client retries with backoff (1, 2, 4, 8, 15 s) until 30 s have passed
   * since the first such answer, re-reading `/auth/me` before EACH retry and stopping on a 200
   * (ADR 0261, decisions 9 and 10).
   */
  refreshInFlight: 'refresh_in_flight',
  /** 401 from the exchange: there is no usable refresh cookie, so there is nothing to exchange. */
  noSession: 'no_session',
} as const;

/**
 * 401: the request carries `Authorization: Bearer`, which is no credential since stage 1b (ADR 0261,
 * decision 10). A code of its own, and not the plain `unauthorized`, so that the deploy smoke can
 * tell a 1b server from a 1a one by the code and not by the wording of a message.
 *
 * It sits NEXT to {@link PORTAL_SESSION_ERROR_CODES} and not inside it on purpose: the portal
 * imports that object whole and a bundler cannot drop one key of an object, so a key the portal
 * never reads would ship in its entry chunk and spend the byte budget of the bundle for nothing.
 * The portal never sends that header and has no branch for this code: a 401 of any code is the same
 * «look at the session» to it. Still one place, still this module: the server imports the constant,
 * and the string is spelled again only where the wire form itself is pinned (the tests of the
 * refusal) and in the runbook smoke, which greps it.
 */
export const BEARER_REFUSED_ERROR_CODE = 'bearer_refused' as const;

export type PortalSessionErrorCode =
  | (typeof PORTAL_SESSION_ERROR_CODES)[keyof typeof PORTAL_SESSION_ERROR_CODES]
  | typeof BEARER_REFUSED_ERROR_CODE;

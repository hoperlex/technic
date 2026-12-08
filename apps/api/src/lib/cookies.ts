import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  CSRF_HEADER,
  EXPECTED_USER_HEADER,
  PORTAL_CSRF_COOKIE,
  PORTAL_SESSION_COOKIE,
  portalCookieName,
} from '@technic/contracts';
import { config } from '../config';
import { err } from './errors';

export const REFRESH_COOKIE = 'refresh_token';
const REFRESH_PATH = '/api/v1/auth';

/**
 * The lifetime attributes of a cookie that dies at `deadline`: `Expires` AND `Max-Age`.
 *
 * `Expires` is an absolute date, and the browser compares it with its OWN clock. A device whose
 * clock runs far ahead of the server's (a phone that lost its time, a workstation set to a wrong
 * date) would read the deadline as already passed and drop the cookie the moment it arrives, and
 * the person would be signed out right after signing in, with nothing in the portal to say why.
 * `Max-Age` is a number of seconds from the moment the cookie was received, so it does not depend
 * on the browser's date; a browser that knows both uses `Max-Age`. `Expires` stays for the rest.
 *
 * Seconds are rounded down, and a deadline already in the past gives 0, which the browser reads as
 * «delete» — the right answer for a deadline that has passed.
 */
function lifetimeUntil(deadline: Date): { expires: Date; maxAge: number } {
  return {
    expires: deadline,
    maxAge: Math.max(0, Math.floor((deadline.getTime() - Date.now()) / 1000)),
  };
}

export function setRefreshCookie(reply: FastifyReply, token: string, expiresAt: Date): void {
  // The token is already opaque (32 bytes, base64url), so a separate HMAC signature is not needed.
  // `signed: true` broke refresh once: the base64 signature's "+" and "/" were mangled in the Cookie
  // header, unsign failed and every refresh answered 401.
  reply.setCookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: config.isProd,
    sameSite: 'lax',
    path: REFRESH_PATH,
    ...lifetimeUntil(expiresAt),
  });
}

export function clearRefreshCookie(reply: FastifyReply): void {
  reply.clearCookie(REFRESH_COOKIE, {
    path: REFRESH_PATH,
    secure: config.isProd,
    sameSite: 'lax',
  });
}

export function readRefreshCookie(req: FastifyRequest): string | null {
  const raw = req.cookies[REFRESH_COOKIE];
  if (!raw || typeof raw !== 'string') return null;
  return raw;
}

/*
 * Portal session cookies (ADR 0261, decisions 2 and 3).
 *
 * Two cookies, both `SameSite=Lax`, `Path=/`, `Secure` and `__Host-`-prefixed in production only (the
 * stand serves plain HTTP, where a `Secure` cookie would never come back):
 *
 *   - the session cookie, httpOnly: the opaque token of a `portal_sessions` row;
 *   - the CSRF cookie, readable by script on purpose: `HMAC(CSRF_SECRET, session id)`, which the tab
 *     echoes in `X-CSRF-Token`.
 *
 * Both die at `idle_expires_at` (`Expires` and `Max-Age`, see `lifetimeUntil`) and are set again
 * whenever the throttled slide of the row is written and on `GET /auth/me`. Without it the browser
 * would keep them only until the first deadline while the row lives on, and a person who works
 * every day would be signed out two weeks after login.
 */

const sessionCookieName = (): string => portalCookieName(PORTAL_SESSION_COOKIE, config.isProd);
const csrfCookieName = (): string => portalCookieName(PORTAL_CSRF_COOKIE, config.isProd);

/**
 * The value of the CSRF cookie for a session. The key is the secret, not the id: a cookie tossed by
 * a sibling subdomain (every `*.su10.ru` page is same-site) cannot forge a value for a session it
 * does not hold, and rotating `CSRF_SECRET` invalidates every CSRF cookie and no session.
 */
export function csrfTokenFor(sessionId: string): string {
  return createHmac('sha256', config.auth.csrfSecret).update(sessionId).digest('base64url');
}

export interface PortalCookieSession {
  /** `portal_sessions.id` — the input of the CSRF value. */
  id: string;
  /** The raw token: the one the browser sent or the one just created. */
  token: string;
  idleExpiresAt: Date;
}

export function setPortalSessionCookies(reply: FastifyReply, session: PortalCookieSession): void {
  const common = {
    secure: config.isProd,
    sameSite: 'lax',
    path: '/',
    ...lifetimeUntil(session.idleExpiresAt),
  } as const;
  reply.setCookie(sessionCookieName(), session.token, { ...common, httpOnly: true });
  // Not httpOnly: the tab has to read it to echo it.
  reply.setCookie(csrfCookieName(), csrfTokenFor(session.id), { ...common, httpOnly: false });
}

export function clearPortalSessionCookies(reply: FastifyReply): void {
  const common = { path: '/', secure: config.isProd, sameSite: 'lax' } as const;
  reply.clearCookie(sessionCookieName(), common);
  reply.clearCookie(csrfCookieName(), common);
}

/**
 * `req.cookies` is absent when the cookie plugin is not registered (a unit test that mounts the
 * guard alone), and "no cookie" is the right answer there.
 */
export function readPortalSessionCookie(req: FastifyRequest): string | null {
  const jar = req.cookies as Record<string, string | undefined> | null | undefined;
  const raw = jar?.[sessionCookieName()];
  return raw && typeof raw === 'string' ? raw : null;
}

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** CSRF protection is owed by everything that is not a read: the list is closed on the safe side. */
export function isUnsafeMethod(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

/**
 * Exact `Origin` check: in production the browser's `Origin` must be exactly `PUBLIC_ORIGIN`. It
 * guards `/auth/refresh`, `/auth/logout` and the exchange, and — since ADR 0261 — every unsafe
 * request authenticated by the session cookie.
 *
 * The comparison is strict, so `PUBLIC_ORIGIN` drifting from the address people actually open (a
 * server move that left the old or a nip.io host in `prod.env`) refuses EVERY write of the portal,
 * not only reload as before the cookie session. Reads, sign-in and the Bearer path of old tabs keep
 * working, so nothing else notices, and the refusal reads as a lost session. The code
 * `origin_mismatch` and the warning below name the cause on purpose: the warning carries both values
 * and is the only trace that tells this apart from a cookie that did not arrive; the values are
 * public, so logging them leaks nothing. The runbook's deploy smoke runs the same check from outside.
 *
 * It checks in production only: the stand and development have no stable `PUBLIC_ORIGIN` to compare
 * with. The CSRF token and `assertSameSiteFetch` hold everywhere.
 */
export function assertCookieOrigin(req: FastifyRequest): void {
  if (!config.isProd) return;
  const origin = req.headers.origin;
  if (origin && origin === config.publicOrigin) return;
  req.log.warn(
    { origin: origin ?? null, expected: config.publicOrigin },
    'Cookie-эндпоинт отбит: Origin запроса не равен PUBLIC_ORIGIN',
  );
  throw err.originMismatch();
}

/**
 * Fetch Metadata check for every cookie-authenticated request, whatever the method (ADR 0261,
 * decision 4). A GET is not safe here: some GET routes write (the print mark, audit rows), and the
 * Lax cookie rides a cross-site top-level navigation and any `*.su10.ru` page. `Sec-Fetch-Site` is
 * `same-origin` for the portal's own requests and `none` for a typed address or a bookmark; anything
 * else comes from another page.
 *
 * It needs no `PUBLIC_ORIGIN`, so it holds in every environment. A browser that sends no header
 * (Safari before 16.4) passes: that is the accepted gap of the ADR, not an oversight.
 */
export function assertSameSiteFetch(req: FastifyRequest): void {
  const site = req.headers['sec-fetch-site'];
  if (site === undefined || site === 'same-origin' || site === 'none') return;
  req.log.warn(
    { check: 'sec-fetch-site', site: String(site) },
    'Запрос по cookie-сессии отбит: Sec-Fetch-Site не same-origin',
  );
  throw err.crossSiteRefused();
}

/**
 * The tab's own idea of its account, checked against the session's (ADR 0261, decision 5). The
 * session cookie is shared by every tab of a browser, so a sign-in as another account in one tab
 * turns every other open tab into that account without a word: its writes would go as the new one,
 * and no other detector fires — no 401, no `csrf_failed` (the CSRF cookie is shared too), no
 * `X-Auth-Changed` (the new account's version is its own). A tab therefore names whom it believes it
 * is in `X-Expected-User`, and the server, which knows the session's user, compares; the tab's idea
 * cannot be inferred any other way.
 *
 * An absent header is no claim and is not checked: old clients, and the identity discovery of
 * `/auth/me`, which is how a tab learns whom it is. A present one that differs refuses the request
 * before anything is read or written. Both ids are logged: they are not secret, and "who thought
 * they were whom" is the whole diagnosis.
 */
export function assertExpectedUser(req: FastifyRequest, sessionUserId: string): void {
  const claimed = req.headers[EXPECTED_USER_HEADER.toLowerCase()];
  if (claimed === undefined) return;
  if (typeof claimed === 'string' && claimed.trim().toLowerCase() === sessionUserId) return;
  req.log.info(
    { check: 'expected-user', expected: String(claimed), actual: sessionUserId },
    'Запрос по cookie-сессии отбит: вкладка ждёт другую учётную запись',
  );
  throw err.accountMismatch();
}

/**
 * Double-submit check: the header must equal, in constant time, the value derived from the id of the
 * session row that was loaded from the cookie. Run after the lookup and before anything is written,
 * so a refusal is decided before the handler (the portal retries it once after `/auth/me`).
 *
 * The log names which input failed and never a value.
 */
export function assertCsrfToken(req: FastifyRequest, sessionId: string): void {
  const sent = req.headers[CSRF_HEADER.toLowerCase()];
  const expected = Buffer.from(csrfTokenFor(sessionId));
  const given = typeof sent === 'string' ? Buffer.from(sent) : null;
  // `timingSafeEqual` throws on different lengths; the length of the value is not a secret.
  if (given && given.length === expected.length && timingSafeEqual(given, expected)) return;
  req.log.warn(
    { check: 'csrf', reason: given ? 'mismatch' : 'missing', sessionId },
    'Запрос по cookie-сессии отбит: нет верного X-CSRF-Token',
  );
  throw err.csrfFailed();
}

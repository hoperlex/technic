/**
 * Session routes for scenario tests: how the server answers a tab that has a session and a tab that
 * has none.
 *
 * A tab learns about its session by one sequence (ADR 0261, decision 9): `GET /auth/me`, on a 401
 * one exchange `POST /auth/session`, and `GET /auth/me` again. Without this file every «tab without
 * a session» test would describe all three answers anew and get one of them wrong: a half-described
 * exchange is not noticed by the test itself — only the shared check after the run catches an
 * unmocked request.
 */
import { vi, type Mock } from 'vitest';
import {
  PORTAL_CSRF_COOKIE_NAMES,
  SSO_LOGIN_PATH,
  type AuthUser,
  type SsoConfigDto,
} from '@technic/contracts';
import { onExpired, onRefreshedUser, startSession } from '@shared/api';
import { apiError, json, type MockResponse, type RouteMap } from './http';

export const unauthorized = (): MockResponse =>
  apiError(401, { code: 'unauthorized', message: 'Требуется авторизация' });

/** The exchange's 401: the browser holds no refresh cookie, there is nothing to exchange. */
export const noSession = (): MockResponse =>
  apiError(401, { code: 'no_session', message: 'Сессии нет' });

/** The exchange's 401: another tab rotated the same refresh token a moment ago and has not stored the new one. */
export const refreshInFlight = (): MockResponse =>
  apiError(401, { code: 'refresh_in_flight', message: 'Обмен уже идёт в другой вкладке' });

/** The tab opens signed in: `/auth/me` answers with the account. */
export const signedInRoutes = (user: AuthUser): RouteMap => ({
  'GET /auth/me': () => json(user),
});

/** What the server says about su10; off unless a test turns it on. */
export const ssoConfig = (overrides: Partial<SsoConfigDto> = {}): SsoConfigDto => ({
  enabled: false,
  loginPath: SSO_LOGIN_PATH,
  entryOrigins: [],
  accountUrl: null,
  ...overrides,
});

/** `GET /auth/sso`, the public answer the login page asks for. */
export const ssoRoute = (overrides: Partial<SsoConfigDto> = {}): RouteMap => ({
  'GET /auth/sso': () => json(ssoConfig(overrides)),
});

/**
 * The tab opens with no session: `/auth/me` refuses and the exchange has nothing to swap. The login
 * page also asks whether su10 is on; here it is off, a test that needs it on adds `ssoRoute`.
 */
export const signedOutRoutes = (): RouteMap => ({
  'GET /auth/me': unauthorized,
  'POST /auth/session': noSession,
  ...ssoRoute(),
});

/**
 * Put the CSRF cookie the way the server does: readable by script, on the bare name (the `__Host-`
 * prefix needs `Secure`, which jsdom's plain-HTTP origin cannot carry).
 */
export function setCsrfCookie(value: string): void {
  document.cookie = `${PORTAL_CSRF_COOKIE_NAMES[1]}=${value}; path=/`;
}

/** The jar of the document outlives a test: the CSRF value of one must not leak into the next. */
export function clearCsrfCookie(): void {
  document.cookie = `${PORTAL_CSRF_COOKIE_NAMES[1]}=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

let restoreLocation: (() => void) | null = null;
let replaceSpy: Mock | null = null;
let assignSpy: Mock | null = null;

/**
 * Replace `window.location` with a copy whose `reload` and `replace` are spies. jsdom does not let
 * them be spied on, and a real call would only print «not implemented: navigation». The copy keeps
 * the values the transport reads (`origin`, `href`). Returns the `reload` spy; the `replace` spy of
 * the same stub is `pageReplace()`.
 */
export function stubPageReload(): () => void {
  const original = window.location;
  const reload = vi.fn();
  replaceSpy = vi.fn();
  assignSpy = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...original,
      origin: original.origin,
      href: original.href,
      reload,
      replace: replaceSpy,
      assign: assignSpy,
    },
  });
  restoreLocation = () => {
    Object.defineProperty(window, 'location', { configurable: true, value: original });
    restoreLocation = null;
    replaceSpy = null;
    assignSpy = null;
  };
  return reload;
}

/** The `replace` spy of the current `stubPageReload()`: the reload for an older server goes there. */
export function pageReplace(): Mock {
  return replaceSpy!;
}

/** The `assign` spy of the current `stubPageReload()`: leaving for su10 goes there. */
export function pageAssign(): Mock {
  return assignSpy!;
}

/** Called after each test by `setup.ts`: a stubbed location must not outlive the test that stubbed it. */
export function restorePageReload(): void {
  restoreLocation?.();
}

/**
 * Sign the tab in as `user` the way a sign-in does — the transport then knows whose session it
 * judges — and watch the two things the session announces: its end and a re-read account.
 */
export function signInTab(user: AuthUser) {
  startSession(user.id);
  const seen = { expired: 0, published: [] as unknown[] };
  onExpired(() => {
    seen.expired += 1;
  });
  onRefreshedUser((published) => seen.published.push(published));
  return seen;
}

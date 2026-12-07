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
import type { AuthUser } from '@technic/contracts';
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

/** The tab opens with no session: `/auth/me` refuses and the exchange has nothing to swap. */
export const signedOutRoutes = (): RouteMap => ({
  'GET /auth/me': unauthorized,
  'POST /auth/session': noSession,
});

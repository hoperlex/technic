/**
 * The su10 sign-in as the portal's browser and the session see it (ADR 0266, stage 3 of
 * `docs/sso-integration-plan.md`). The server answers these codes and the portal reacts to each one
 * on its own, so the vocabulary lives in one place: a code spelled twice diverges silently.
 * Stage 2's vocabulary (links, requests, the brake) is in `sso.ts`.
 */

/** Browser entry of the su10 sign-in (outside /api/v1, ADR 0266). */
export const SSO_LOGIN_PATH = '/api/auth/oidc/login';

/** GET /api/v1/auth/sso — public. */
export interface SsoConfigDto {
  enabled: boolean;
  loginPath: string;
  entryOrigins: string[];
  accountUrl: string | null;
}

/** How the session was opened: the portal password or the su10 single sign-on. */
export type SessionMethod = 'password' | 'sso';

/** 401: the su10 session ended (invalid_grant, sub mismatch, su10 config unset). */
export const SSO_SESSION_EXPIRED_ERROR_CODE = 'session_expired';

/** 403: the su10 token has no access role for this portal. */
export const SSO_NO_ACCESS_ERROR_CODE = 'no_access';

/** 401: a background request after the activity window; nothing is revoked. */
export const SSO_IDLE_ERROR_CODE = 'idle';

/** 503: Keycloak unreachable past OIDC_MAX_OFFLINE_SEC. */
export const SSO_UNAVAILABLE_ERROR_CODE = 'sso_unavailable';

/** Values of `/login?sso_error=`. */
export const SSO_LOGIN_ERRORS = [
  'state',
  'maintenance',
  'unavailable',
  'driver_closed',
  'access_denied',
  'failed',
] as const;
export type SsoLoginError = (typeof SSO_LOGIN_ERRORS)[number];

/** POST /api/v1/auth/logout and POST /api/v1/auth/logout-all answer this. */
export interface LogoutResultDto {
  ok: true;
  endSessionUrl?: string;
}

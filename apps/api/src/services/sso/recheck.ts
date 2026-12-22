import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import {
  SSO_IDLE_ERROR_CODE,
  SSO_NO_ACCESS_ERROR_CODE,
  SSO_SESSION_EXPIRED_ERROR_CODE,
  SSO_UNAVAILABLE_ERROR_CODE,
} from '@technic/contracts';
import { config } from '../../config';
import { db } from '../../db/client';
import { portalSessions } from '../../db/schema';
import { revokePortalSession, type PortalSessionRow } from '../../auth/portal-sessions';
import { writeAudit } from '../../lib/audit';
import { AppError } from '../../lib/errors';
import { logger } from '../../logger';
import { decryptSso, encryptSso } from './crypto';
import {
  breakerOpen,
  discoveryReached,
  ensureDiscovery,
  KcError,
  refreshGrant,
  verifyAccessToken,
  verifyIdToken,
} from './oidc';

/**
 * The recheck of a su10 session (ADR 0266, stage 3; prompt §2.4), run by `authenticate` for
 * `method = 'sso'` after the checks that need no database and before the principal is loaded.
 *
 * Keycloak has no backchannel logout, so a revoked access or a blocked account reaches the portal
 * only through this: once per `OIDC_RECHECK_SEC`, on the next request, the stored refresh token is
 * exchanged and the new access token is verified like the callback's.
 *
 * **No database client is held during the HTTP call.** The pool has ten clients, and a request that
 * waited five seconds on Keycloak with one in hand would, with ten such requests, starve every
 * other request into `db_unavailable` and the ADR 0233 self-restart. So the grant is bracketed by
 * two single statements: a LEASE taken by one atomic UPDATE (`kc_lease_until`, `kc_attempt_at`),
 * then the call with nothing open, then one UPDATE of the result. Concurrent requests that find the
 * lease taken, or the last attempt under 30 s old, do not wait: they are served on the current
 * state while that is still within `OIDC_MAX_OFFLINE_SEC`.
 *
 * What each answer does — the table of the standard:
 *
 *   `invalid_grant`            revoke, 401 `session_expired` (su10 session ended, account blocked,
 *                              logged out elsewhere)
 *   no access role             revoke, 403 `no_access`
 *   `sub` differs              revoke, 401 `session_expired`
 *   a token that fails checks  revoke, 401 `session_expired`
 *   Keycloak unreachable       serve until `kc_checked_at + OIDC_MAX_OFFLINE_SEC`, then 503
 *                              `sso_unavailable`; nothing is revoked
 *
 * **Not a failure of Keycloak** (it never opens the breaker, never sends a session to the outage
 * path): `invalid_grant` and a missing role are answers. Network errors, the 5 s timeout and 5xx are
 * failures.
 */

const LEASE_SECONDS = 10;
const RETRY_PACING_SECONDS = 30;

const sessionExpired = (): AppError =>
  new AppError(
    401,
    SSO_SESSION_EXPIRED_ERROR_CODE,
    'Сессия единого входа закончилась — войдите заново',
  );

/**
 * Serves the request on the current state while the last good check is younger than
 * `OIDC_MAX_OFFLINE_SEC`; past it, the portal answers 503 with a code of its own (the portal treats
 * `db_unavailable` as a blip to retry, and this one is a page with a way out).
 */
function serveOrUnavailable(row: PortalSessionRow, now: Date): void {
  const checkedAt = row.kcCheckedAt?.getTime() ?? row.createdAt.getTime();
  if (now.getTime() - checkedAt <= config.sso.oidc.maxOfflineSec * 1000) return;
  throw new AppError(
    503,
    SSO_UNAVAILABLE_ERROR_CODE,
    'Единый вход временно недоступен — войдите по паролю портала или повторите позже',
  );
}

async function revokeBecause(
  row: PortalSessionRow,
  reason: 'invalid_grant' | 'no_access' | 'subject_mismatch' | 'invalid_token' | 'undecryptable',
): Promise<void> {
  await revokePortalSession(row.id);
  await writeAudit({
    actorUserId: null,
    action: 'sso.recheck_denied',
    entityType: 'user',
    entityId: row.userId,
    metadata: { reason, sessionId: row.id },
  });
}

/**
 * Judges a su10 session for this request. Returns when it may be served; throws the `AppError` the
 * client must see otherwise. `background` is the `X-Background` mark of the request.
 */
export async function recheckSsoSession(
  row: PortalSessionRow,
  context: { now: Date; background: boolean; exemptFromIdle?: boolean },
): Promise<void> {
  const cfg = config.sso.oidc;
  // The rollback of su10 is unsetting the variables: nothing is left that could vouch for these
  // sessions, so they end for the browser (the rows are not touched — turning su10 back on finds
  // them still subject to the recheck).
  if (!cfg.configured) throw sessionExpired();

  const { now } = context;
  // A tab nobody is looking at must not keep the person's su10 session alive in every portal of the
  // contour for 30 days: past the activity window a background request is refused, and nothing is
  // revoked — the first real action wakes the session.
  // `exemptFromIdle`: the session check (`GET /auth/me`) is never told «idle» — see `authenticate`.
  if (
    context.background &&
    !context.exemptFromIdle &&
    now.getTime() - row.lastActivityAt.getTime() > cfg.activityWindowSec * 1000
  ) {
    throw new AppError(401, SSO_IDLE_ERROR_CODE, 'Нет действий — сессия приостановлена');
  }

  const checkedAt = row.kcCheckedAt?.getTime() ?? 0;
  if (now.getTime() - checkedAt < cfg.recheckSec * 1000) return;

  // Keycloak cannot be asked: the breaker is open, or discovery has not been reached (a restart in
  // an outage). Both count as «unreachable» (plan A8) — and a request must not wait to find out.
  if (breakerOpen() || !discoveryReached()) {
    if (!discoveryReached()) void ensureDiscovery();
    serveOrUnavailable(row, now);
    return;
  }

  const [leased] = await db
    .update(portalSessions)
    .set({
      kcLeaseUntil: sql`now() + ${LEASE_SECONDS}::double precision * interval '1 second'`,
      kcAttemptAt: sql`now()`,
    })
    .where(
      and(
        eq(portalSessions.id, row.id),
        isNull(portalSessions.revokedAt),
        or(isNull(portalSessions.kcLeaseUntil), lt(portalSessions.kcLeaseUntil, sql`now()`)),
        or(
          isNull(portalSessions.kcAttemptAt),
          lt(
            portalSessions.kcAttemptAt,
            sql`now() - ${RETRY_PACING_SECONDS}::double precision * interval '1 second'`,
          ),
        ),
      ),
    )
    .returning({
      refreshEnc: portalSessions.kcRefreshTokenEnc,
      idEnc: portalSessions.kcIdTokenEnc,
      subject: portalSessions.kcSubject,
    });

  if (!leased) {
    // Another request holds the grant: its answer is seconds away, and what this session was a
    // moment ago it still is. A lease that is not in flight means the last attempt failed within
    // the pacing window, and then the offline deadline applies.
    const inFlight = row.kcLeaseUntil !== null && row.kcLeaseUntil.getTime() > now.getTime();
    if (!inFlight) serveOrUnavailable(row, now);
    return;
  }

  const refreshToken = leased.refreshEnc ? decryptSso(leased.refreshEnc, row.id) : null;
  if (!refreshToken || !leased.subject) {
    await revokeBecause(row, 'undecryptable');
    throw sessionExpired();
  }

  try {
    const tokens = await refreshGrant(refreshToken);
    const claims = await verifyAccessToken(tokens.accessToken);
    if (claims.subject !== leased.subject.toLowerCase()) {
      await revokeBecause(row, 'subject_mismatch');
      throw sessionExpired();
    }
    if (!claims.hasAccess) {
      await revokeBecause(row, 'no_access');
      throw new AppError(
        403,
        SSO_NO_ACCESS_ERROR_CODE,
        'Доступ к порталу в едином входе отозван — обратитесь к администратору',
      );
    }
    // A new id_token keeps the logout's `id_token_hint` fresh; one that fails the checks is dropped
    // rather than stored, and the old one stays.
    let idEnc: string | null | undefined;
    if (tokens.idToken) {
      try {
        const id = await verifyIdToken(tokens.idToken, null);
        if (id.subject === leased.subject.toLowerCase()) idEnc = encryptSso(tokens.idToken, row.id);
      } catch {
        idEnc = undefined;
      }
    }
    await db
      .update(portalSessions)
      .set({
        kcCheckedAt: sql`now()`,
        kcLeaseUntil: null,
        ...(tokens.refreshToken
          ? { kcRefreshTokenEnc: encryptSso(tokens.refreshToken, row.id) }
          : {}),
        ...(idEnc ? { kcIdTokenEnc: idEnc } : {}),
      })
      .where(and(eq(portalSessions.id, row.id), isNull(portalSessions.revokedAt)));
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof KcError && error.kind === 'invalid_grant') {
      await revokeBecause(row, 'invalid_grant');
      throw sessionExpired();
    }
    if (error instanceof KcError && error.kind === 'invalid_token') {
      await revokeBecause(row, 'invalid_token');
      throw sessionExpired();
    }
    // Unreachable, or an answer the client cannot use: the session is neither confirmed nor
    // refuted. The lease is released so that the pacing alone decides the next attempt.
    logger.warn(
      { sessionId: row.id, reason: error instanceof KcError ? error.message : 'error' },
      'Единый вход: перепроверка сессии не удалась',
    );
    await db
      .update(portalSessions)
      .set({ kcLeaseUntil: null })
      .where(eq(portalSessions.id, row.id))
      .catch(() => undefined);
    serveOrUnavailable(row, now);
  }
}

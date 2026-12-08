import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { PORTAL_SESSION_ERROR_CODES } from '@technic/contracts';
import { config } from '../config';
import { db } from '../db/client';
import { refreshSessions, users } from '../db/schema';
import { AppError, err } from '../lib/errors';
import { randomToken, sha256hex } from '../lib/crypto';
import { logger } from '../logger';
import {
  createPortalSession,
  findPortalSessionByToken,
  revokePortalSession,
  revokePortalSessionsOfFamilyTx,
  revokePortalSessionsOfUsersTx,
  type IssuedPortalSession,
  type LockedUser,
} from './portal-sessions';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Refresh sessions and the paths that touch both session tables: issue, rotate, revoke.
 *
 * **One lock order: `users`, then `refresh_sessions`, then `portal_sessions`** (department sites
 * plan, R12; ADR 0261 for the third table). A scope change bumps `auth_version` in the account row
 * and, in the same transaction, revokes the account's sessions (`revokeAllForUsersTx`), so it locks
 * `users` first and the session tables after. Every path that issues or revokes sessions has to go
 * the same way, and this is why:
 *
 * - **Why touch `users` at all.** Without a lock on the account, rotation and sign-in are not
 *   serialized with a scope change: they work from a snapshot in which the account is still the old
 *   one and insert a new live session next to an `UPDATE ... SET revoked_at` that never saw that
 *   row. The revoke would report "all sessions revoked" while the person kept refreshing a session
 *   issued after the scope change;
 * - **Why the opposite order is bad.** A `FOR SHARE` on the account taken "as a single row" without
 *   touching anything else would land AFTER the `FOR UPDATE` on the session row, that is in the
 *   order "session, account", opposite to the scope change. Two transactions going toward each
 *   other wait for one another, PostgreSQL detects the mutual wait and breaks it by rolling one of
 *   them back — random 500s on sign-in and token refresh instead of an honest wait. The order has
 *   to be one for the whole module, so the owner of a token is looked up WITHOUT a lock, the
 *   account is taken `FOR SHARE`, and only then is the session re-read `FOR UPDATE`;
 * - **The same for the two session tables.** A path that updates both takes `refresh_sessions`
 *   first, then `portal_sessions`: sign-in inserts in that order, reuse detection and logout revoke
 *   in it, and the revoke-all helpers revoke in it. A path that went the other way would deadlock
 *   with them;
 * - **A session row of ANOTHER account is never touched while this account's `users` row is held.**
 *   The lock order of a path that touches two accounts is not defined, and the one existing path
 *   with the opposite shape — a directory import, which locks the members' `users` rows and then
 *   revokes their sessions in both tables, one transaction over many departments — would meet it
 *   head on. Sign-in and the exchange therefore revoke the browser's previous session in their
 *   transaction only when it is this account's own (`revokeReplacedPortalSession`).
 *
 * `FOR SHARE` and not `FOR UPDATE`: issuing a session does not change the account row, it only must
 * not let a scope change pass "through" it. A shared lock lets parallel sign-ins and rotations of
 * different sessions of one account run together and waits only for whoever really edits the
 * account.
 *
 * **One exception, old and unchanged.** `revokeAllForUser` runs after its caller's commit and does
 * not lock `users`: a sign-in whose password check ran before an administrator's password reset can
 * commit its session after that revoke. The cookie session inherits the race (ADR 0261, decision 1).
 */

export interface IssuedRefresh {
  token: string;
  sessionId: string;
  familyId: string;
  expiresAt: Date;
}

/**
 * The first step of every issuing path: a shared lock on the account row. The row is read for the
 * lock, not for its data — except the `auth_version` a new portal session starts from, which only
 * has a meaning when read under the lock. A missing row is not a separate error here: the account
 * either exists or the insert into the session table fails on the foreign key anyway, and a second
 * answer for the same state is not needed.
 */
export async function lockUserShared(tx: Tx, userId: string): Promise<LockedUser | null> {
  const [row] = await tx
    .select({ id: users.id, authVersion: users.authVersion })
    .from(users)
    .where(eq(users.id, userId))
    .for('share');
  // The one place a `LockedUser` is made: the brand has no runtime form, so this cast stands right
  // next to the `FOR SHARE` it vouches for.
  return row ? (row as LockedUser) : null;
}

/**
 * Ends the portal session the request's cookie still names, because the new cookies are about to
 * overwrite it: the browser's previous session on login, and on the exchange the session the new
 * cookies replace. Without it the old row would outlive its cookie as an orphan until its idle
 * deadline, 14 days.
 *
 * **What happens depends on whose session it is, and the reason is the lock order.** This runs
 * inside the sign-in or exchange transaction, which already holds the signing-in account's `users`
 * row `FOR SHARE`.
 *
 *  - The previous session belongs to the SAME account: it is revoked here, after the inserts (order
 *    `users`, `refresh_sessions`, `portal_sessions` holds). Nobody holding another account's rows is
 *    waiting for this one.
 *  - It belongs to ANOTHER account B: it is NOT touched here, its id is returned and the caller
 *    revokes it after the commit (`revokeOtherAccountSessionAfterCommit`). An update of B's portal
 *    row from inside would hold A's `users` row while it waits for B's portal row, and a directory
 *    import does the reverse: one transaction over many departments locks the members' `users` rows
 *    and revokes their sessions in both tables, so it can hold B's portal row and wait for A's
 *    `users` row. PostgreSQL breaks that cycle by rolling one side back, and the person sees a
 *    random 500 on sign-in. The wait of the revoke after the commit holds nothing.
 *
 * A dead or unknown cookie is ignored, and so is the session just created. The lookup is a plain
 * read: it locks nothing.
 */
async function revokeReplacedPortalSession(
  tx: Tx,
  rawToken: string | null | undefined,
  accountId: string,
  created: { id: string },
): Promise<string | null> {
  if (!rawToken) return null;
  const old = await findPortalSessionByToken(rawToken, tx);
  if (!old || old.id === created.id || old.revokedAt) return null;
  if (old.userId !== accountId) return old.id;
  await revokePortalSession(old.id, tx);
  return null;
}

/**
 * The second half of `revokeReplacedPortalSession`: the previous session of another account,
 * revoked as a separate one-row update after the sign-in or exchange committed, and NOT awaited. A
 * directory import can hold that row for as long as its transaction runs, and the person who just
 * signed in must not wait for it; the new cookies already overwrote the old ones in the browser, so
 * nothing but the row itself is left to end.
 *
 * What a failure costs: if the process dies between the commit and this update, or the update
 * fails, the row stays alive as an orphan nobody holds a cookie for, and it idles out after its
 * 14 days. That is the same orphan the revoke exists to avoid, only rare and harmless, which is why
 * a failure is logged and not raised.
 */
function revokeOtherAccountSessionAfterCommit(sessionId: string | null): void {
  if (!sessionId) return;
  revokePortalSession(sessionId).catch((error: unknown) => {
    logger.warn(
      { err: error, sessionId },
      'Прежняя сессия другой учётной записи не отозвана после входа: останется до простоя',
    );
  });
}

async function insertRefreshSession(
  tx: Tx,
  userId: string,
  ctx: { familyId?: string; ip?: string; userAgent?: string },
): Promise<IssuedRefresh> {
  const token = randomToken(32);
  const tokenHash = sha256hex(token);
  const familyId = ctx.familyId ?? randomUUID();
  const expiresAt = new Date(Date.now() + config.auth.refreshTtl * 1000);
  const [row] = await tx
    .insert(refreshSessions)
    .values({ userId, tokenHash, familyId, expiresAt, ip: ctx.ip, userAgent: ctx.userAgent })
    .returning({ id: refreshSessions.id });
  return { token, sessionId: row!.id, familyId, expiresAt };
}

/**
 * Issues a new refresh session (a rotation inserts its own).
 *
 * **Why a transaction and a lock on the account for a single inserted row.** The insert is atomic
 * by itself, but it competes not with another insert: it competes with a scope change, which counts
 * the account's sessions and revokes them. A sign-in that does not take the account row inserts its
 * session past that snapshot and stays alive with the old scope on the client. With `FOR SHARE` a
 * sign-in that started earlier commits before the scope change (and is revoked by it), and one that
 * started later waits for its commit and creates the session after the change, so the operation
 * becomes linear. This is not a redundant query: it keeps the promise "all refresh sessions are
 * revoked" (R12, point 5).
 */
export async function createRefreshSession(
  userId: string,
  ctx: { familyId?: string; ip?: string; userAgent?: string } = {},
): Promise<IssuedRefresh> {
  return db.transaction(async (tx) => {
    await lockUserShared(tx, userId);
    return insertRefreshSession(tx, userId, ctx);
  });
}

export interface IssuedSignIn {
  refresh: IssuedRefresh;
  portal: IssuedPortalSession;
}

/**
 * Sign-in (login and change-password): the refresh session for old tabs and the portal session for
 * the cookie, in ONE transaction in the lock order — `users`, `refresh_sessions`, `portal_sessions`.
 * The portal session records the new refresh family, so that reuse detection and a logout of an old
 * tab reach it (ADR 0261, decision 6).
 *
 * `replacesSessionToken` is the session cookie the sign-in request carried: login passes it, and the
 * session it names is revoked — in the same transaction when it is this account's own, after the
 * commit when it belongs to another account (see `revokeReplacedPortalSession`).
 */
export async function issueSignInSessions(
  userId: string,
  ctx: { ip?: string; userAgent?: string } = {},
  replacesSessionToken?: string | null,
): Promise<IssuedSignIn> {
  const { issued, otherAccountSessionId } = await db.transaction(async (tx) => {
    const locked = await lockUserShared(tx, userId);
    // The caller has just read the account, so only a deletion in between can get here.
    if (!locked) throw err.unauthorized('Сессия недействительна');
    const refresh = await insertRefreshSession(tx, userId, ctx);
    const portal = await createPortalSession(tx, locked, {
      refreshFamilyId: refresh.familyId,
      ...ctx,
    });
    const otherAccountSessionId = await revokeReplacedPortalSession(
      tx,
      replacesSessionToken,
      userId,
      portal,
    );
    return { issued: { refresh, portal }, otherAccountSessionId };
  });
  revokeOtherAccountSessionAfterCommit(otherAccountSessionId);
  return issued;
}

export interface RotationResult {
  token: string;
  sessionId: string;
  userId: string;
  expiresAt: Date;
}

/**
 * How long after a rotation its predecessor still counts as "replaced a moment ago" and not as
 * reuse (ADR 0261, decision 6, «The 30 s rule»). Another tab of the same browser rotated the token
 * in parallel and this one has not stored the successor yet; refusing it is right, revoking the
 * family is not. The price: a replay of a stolen token within this window is refused but not
 * detected.
 */
export const REPLACED_GRACE_SECONDS = 30;

/**
 * How a rotation attempt ended. `reused` and `in_flight` are outcomes and not exceptions because
 * the `reused` one must COMMIT its revoke while the answer going out is still a refusal, and
 * because the two callers (`/auth/refresh` and the exchange) answer the same outcome differently.
 * Everything that reads the token's verdict lives here, so the two routes cannot disagree on it.
 */
export type RotationOutcome =
  | { kind: 'rotated'; result: RotationResult; familyId: string }
  /** No row has this token. */
  | { kind: 'unknown' }
  | { kind: 'expired' }
  /** Revoked and not replaced a moment ago: a stolen token. The family and its portal sessions are revoked. */
  | { kind: 'reused' }
  /** Replaced less than {@link REPLACED_GRACE_SECONDS} ago. Nothing is revoked or issued. */
  | { kind: 'in_flight'; familyId: string };

/**
 * Was the token's successor born within the grace window? Measured by the database clock against
 * the successor's `created_at`, which is the moment of the rotation — the app clock of another
 * instance would add skew to a 30 s window.
 */
async function replacedRecently(tx: Tx, successorId: string): Promise<boolean> {
  const [row] = await tx
    .select({
      recent: sql<boolean>`${refreshSessions.createdAt} > now() - ${REPLACED_GRACE_SECONDS}::double precision * interval '1 second'`,
    })
    .from(refreshSessions)
    .where(eq(refreshSessions.id, successorId));
  return row?.recent === true;
}

/**
 * The rotation itself, inside the caller's transaction: validates the token, applies the 30 s rule,
 * and on success inserts the successor in the same family and marks the presented token replaced.
 * `rotateRefreshSession` runs it alone; the exchange runs it and creates the portal session in the
 * same transaction.
 *
 * Lock order `users` → `refresh_sessions` → `portal_sessions` (R12), see the comment at the top of
 * the file.
 */
async function rotateInTx(
  tx: Tx,
  rawToken: string,
  ctx: { ip?: string; userAgent?: string },
): Promise<RotationOutcome> {
  const tokenHash = sha256hex(rawToken);
  // Steps 1 and 2 in one query: the owner of the token is found without locking the session, and
  // `of users` leaves a shared lock on the account row only. That is why this is a join and not a
  // read of the session followed by a read of the account: the session row must not be taken at
  // this step — it is locked at the third step, after the account.
  const [owner] = await tx
    .select({ sessionId: refreshSessions.id, userId: users.id })
    .from(refreshSessions)
    .innerJoin(users, eq(users.id, refreshSessions.userId))
    .where(eq(refreshSessions.tokenHash, tokenHash))
    .for('share', { of: users });

  if (!owner) return { kind: 'unknown' };

  // Step 3: re-read the session with a FRESH query under `FOR UPDATE`. The row from the join must
  // not be used: while we waited for the account lock, a scope change (or the reuse protection of
  // a neighbouring request) could have set `revoked_at`, and the old snapshot would say the session
  // is alive. That is exactly what we waited for — reading after the wait what was read before it
  // is not taking the lock at all.
  const [session] = await tx
    .select()
    .from(refreshSessions)
    .where(eq(refreshSessions.id, owner.sessionId))
    .for('update');

  if (!session) return { kind: 'unknown' };

  if (session.revokedAt) {
    // A token replaced a moment ago is a parallel rotation, not a theft: refuse, revoke nothing. A
    // token revoked without a successor (a logout, a scope change) never gets this mercy.
    if (session.replacedBy && (await replacedRecently(tx, session.replacedBy))) {
      return { kind: 'in_flight', familyId: session.familyId };
    }
    // Reuse detected — a compromise: revoke the whole family, refresh sessions first and then the
    // portal sessions born with it (lock order). Without the second half a stolen refresh token,
    // caught as reused, would end the refresh path and leave alive a cookie session exchanged from
    // the same family.
    await tx
      .update(refreshSessions)
      .set({ revokedAt: new Date() })
      .where(
        and(eq(refreshSessions.familyId, session.familyId), isNull(refreshSessions.revokedAt)),
      );
    await revokePortalSessionsOfFamilyTx(tx, session.familyId);
    // The refusal is raised OUTSIDE the transaction by the caller. It used to be thrown here, and
    // the exception rolled back the revoke it had just made: the promise "a stolen token was
    // presented — the whole family is revoked" was never kept once, and the answer cannot tell the
    // difference — the 401 came in both cases. So this returns an outcome, the transaction commits,
    // and the refusal is born above it.
    return { kind: 'reused' };
  }

  if (session.expiresAt.getTime() < Date.now()) {
    // Like `unknown`, this writes nothing: the rollback only releases the shared lock.
    return { kind: 'expired' };
  }

  const newToken = randomToken(32);
  const newHash = sha256hex(newToken);
  const expiresAt = new Date(Date.now() + config.auth.refreshTtl * 1000);
  const [next] = await tx
    .insert(refreshSessions)
    .values({
      userId: session.userId,
      tokenHash: newHash,
      familyId: session.familyId,
      expiresAt,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    })
    .returning({ id: refreshSessions.id });
  await tx
    .update(refreshSessions)
    .set({ revokedAt: new Date(), replacedBy: next!.id })
    .where(eq(refreshSessions.id, session.id));

  return {
    kind: 'rotated',
    result: { token: newToken, sessionId: next!.id, userId: session.userId, expiresAt },
    familyId: session.familyId,
  };
}

/**
 * A refusal of the refresh token that is the TOKEN's fault. `/auth/refresh` may fall back to a live
 * session cookie after `unknown` and `expired`, never after `reused`, so the reason travels with
 * the error; the answer is a plain 401 either way.
 */
export class RefreshTokenRefused extends AppError {
  constructor(
    readonly reason: 'unknown' | 'expired' | 'reused',
    message: string,
  ) {
    super(401, 'unauthorized', message);
  }
}

/**
 * The token was replaced a moment ago (the 30 s rule). 503 and not 401, because the old client
 * keeps its session on 502, 503 and 504 and its next refresh carries the successor from the cookie
 * jar, while a 401 would sign the old tab out. The route may still turn it into an access token
 * minted from a portal session of this family, hence `familyId`.
 */
export class RefreshInFlightError extends AppError {
  constructor(readonly familyId: string) {
    super(
      503,
      PORTAL_SESSION_ERROR_CODES.refreshInFlight,
      'Токен только что обновлён в другой вкладке — повторите',
    );
  }
}

/**
 * Rotates a refresh token with reuse detection: a token that is already revoked is presented, so the
 * whole family is revoked (§13) — its refresh sessions and the portal sessions born with it — unless
 * it was replaced a moment ago (see {@link REPLACED_GRACE_SECONDS}).
 */
export async function rotateRefreshSession(
  rawToken: string,
  ctx: { ip?: string; userAgent?: string } = {},
): Promise<RotationResult> {
  const outcome = await db.transaction((tx) => rotateInTx(tx, rawToken, ctx));

  // The 401 still comes from `rotateRefreshSession`, and the caller (`POST /auth/refresh`) drops the
  // cookie on any refusal of the token, and only on that: a database failure is not a refusal.
  switch (outcome.kind) {
    case 'rotated':
      return outcome.result;
    case 'unknown':
      throw new RefreshTokenRefused('unknown', 'Недействительный refresh-токен');
    case 'expired':
      throw new RefreshTokenRefused('expired', 'refresh-токен истёк');
    case 'reused':
      throw new RefreshTokenRefused(
        'reused',
        'Повторное использование refresh-токена — сессии отозваны',
      );
    case 'in_flight':
      throw new RefreshInFlightError(outcome.familyId);
  }
}

export type ExchangeOutcome =
  | { kind: 'exchanged'; refresh: RotationResult; portal: IssuedPortalSession }
  | { kind: 'unknown' | 'expired' | 'reused' | 'in_flight' };

/**
 * The exchange of a refresh cookie for a portal session (ADR 0261, decision 6, rule 2): the same
 * rotation as `/auth/refresh` — a successor in the same family — and, in the SAME transaction, a
 * portal session bound to that family. The order is the lock order: `users`, `refresh_sessions`,
 * `portal_sessions`.
 *
 * Rotating, not just reading the token, is what keeps reuse detection whole: an attacker who
 * exchanged a stolen token before the victim's next rotation would otherwise hold a session in a
 * family that no reuse event ever reaches, while with the rotation the victim's later use of the old
 * token is reuse and ends the attacker's session with the family.
 *
 * `replacesSessionToken` is the session cookie of the request: when it names a live session, that
 * session is revoked, because the new cookies are about to overwrite it. The route has already ruled
 * out a live one of the same account (that makes the exchange a no-op), so in practice it belongs
 * to ANOTHER account and is revoked after the commit, as a separate update (see
 * `revokeReplacedPortalSession` for why not inside the transaction).
 */
export async function exchangeRefreshForPortalSession(
  rawToken: string,
  ctx: { ip?: string; userAgent?: string } = {},
  replacesSessionToken?: string | null,
): Promise<ExchangeOutcome> {
  const { outcome, otherAccountSessionId } = await db.transaction<{
    outcome: ExchangeOutcome;
    otherAccountSessionId: string | null;
  }>(async (tx) => {
    const rotation = await rotateInTx(tx, rawToken, ctx);
    if (rotation.kind !== 'rotated') {
      return { outcome: { kind: rotation.kind }, otherAccountSessionId: null };
    }
    // The rotation holds `FOR SHARE` on the account already; asking again is free and returns the
    // `auth_version` the new session starts from, read under that lock.
    const locked = await lockUserShared(tx, rotation.result.userId);
    if (!locked) throw err.unauthorized('Сессия недействительна');
    const portal = await createPortalSession(tx, locked, {
      refreshFamilyId: rotation.familyId,
      ...ctx,
    });
    const otherAccountSessionId = await revokeReplacedPortalSession(
      tx,
      replacesSessionToken,
      rotation.result.userId,
      portal,
    );
    return {
      outcome: { kind: 'exchanged', refresh: rotation.result, portal },
      otherAccountSessionId,
    };
  });
  revokeOtherAccountSessionAfterCommit(otherAccountSessionId);
  return outcome;
}

/**
 * The owner of a refresh token, found without any lock — a cheap first look for the exchange, which
 * must know whose token it was handed before it decides whether a live session cookie makes the
 * exchange unnecessary.
 */
export async function findRefreshTokenOwner(
  rawToken: string,
): Promise<{ userId: string; familyId: string } | null> {
  const [row] = await db
    .select({ userId: refreshSessions.userId, familyId: refreshSessions.familyId })
    .from(refreshSessions)
    .where(eq(refreshSessions.tokenHash, sha256hex(rawToken)));
  return row ?? null;
}

/**
 * Logout: ends what the browser presented — the refresh family of the refresh cookie (and the
 * portal sessions born with it, so an old tab's logout also ends the cookie session of the same
 * browser) and the portal session of the session cookie. Unknown tokens are ignored: the cookies are
 * cleared anyway.
 *
 * One transaction per ACCOUNT, `users` first, then the refresh table, then the portal table. The
 * two cookies normally belong to one account; when they do not (two accounts signed in one after
 * the other in the same browser), the accounts are handled one at a time rather than locking two
 * `users` rows in one transaction, which a scope change could turn into a deadlock.
 */
export async function revokeSessionsOnLogout(tokens: {
  refresh: string | null;
  portal: string | null;
}): Promise<void> {
  const targets = new Map<string, { familyIds: Set<string>; portalIds: Set<string> }>();
  const targetOf = (userId: string) => {
    let t = targets.get(userId);
    if (!t) {
      t = { familyIds: new Set(), portalIds: new Set() };
      targets.set(userId, t);
    }
    return t;
  };

  if (tokens.refresh) {
    const row = await findRefreshTokenOwner(tokens.refresh);
    if (row) targetOf(row.userId).familyIds.add(row.familyId);
  }
  if (tokens.portal) {
    const row = await findPortalSessionByToken(tokens.portal);
    if (row) targetOf(row.userId).portalIds.add(row.id);
  }

  for (const [userId, target] of targets) {
    await db.transaction(async (tx) => {
      await lockUserShared(tx, userId);
      for (const familyId of target.familyIds) {
        await tx
          .update(refreshSessions)
          .set({ revokedAt: new Date() })
          .where(and(eq(refreshSessions.familyId, familyId), isNull(refreshSessions.revokedAt)));
        await revokePortalSessionsOfFamilyTx(tx, familyId);
      }
      for (const id of target.portalIds) await revokePortalSession(id, tx);
    });
  }
}

/** Both session tables of the accounts, in the lock order; the caller owns the transaction. */
async function revokeSessionsOfUsersTx(tx: Tx, userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  await tx
    .update(refreshSessions)
    .set({ revokedAt: new Date() })
    .where(and(inArray(refreshSessions.userId, userIds), isNull(refreshSessions.revokedAt)));
  await revokePortalSessionsOfUsersTx(tx, userIds);
}

/**
 * Revokes all sessions of an account OUTSIDE the caller's transaction — the old path: an account
 * edit, a grant, a password change. It does not lock the account row, so it is not serialized with
 * sign-in (the exception in the comment at the top of the file); moving these callers onto the
 * transactional revoke is separate work (R6 is limited to the department path).
 *
 * The two tables go in one transaction so that a failure in between cannot leave the cookie session
 * alive after the refresh sessions were revoked.
 */
export async function revokeAllForUser(userId: string): Promise<void> {
  await db.transaction((tx) => revokeSessionsOfUsersTx(tx, [userId]));
}

/**
 * Revokes all sessions of several accounts INSIDE the caller's transaction (R6).
 *
 * **Why in the transaction and not after the commit.** A revoke after the commit is not guaranteed:
 * the scope edit is already written, the `UPDATE` of the sessions failed, and the live sessions
 * stayed — and a repeated run (a directory import) would see no change and revoke nothing. The
 * other side is true and desirable: rolling the transaction back rolls the revoke back, so if the
 * edit did not happen there is nothing to revoke.
 *
 * **Call order.** The account rows must already be locked by the edit (`auth_version + 1`) — `users`
 * first, then the session tables, see the comment at the top of the file. Rotation and sign-in go
 * the same way, so there are no counter-locks between them.
 *
 * An empty list is not a query: `inArray` over an empty set has no meaningful condition, and there
 * is nothing to revoke.
 */
export async function revokeAllForUsersTx(tx: Tx, userIds: string[]): Promise<void> {
  await revokeSessionsOfUsersTx(tx, userIds);
}

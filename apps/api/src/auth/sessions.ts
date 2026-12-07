import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../db/client';
import { refreshSessions, users } from '../db/schema';
import { err } from '../lib/errors';
import { randomToken, sha256hex } from '../lib/crypto';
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
 *   with them.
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
  return row ?? null;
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
 */
export async function issueSignInSessions(
  userId: string,
  ctx: { ip?: string; userAgent?: string } = {},
): Promise<IssuedSignIn> {
  return db.transaction(async (tx) => {
    const locked = await lockUserShared(tx, userId);
    // The caller has just read the account, so only a deletion in between can get here.
    if (!locked) throw err.unauthorized('Сессия недействительна');
    const refresh = await insertRefreshSession(tx, userId, ctx);
    const portal = await createPortalSession(tx, locked, { refreshFamilyId: refresh.familyId, ...ctx });
    return { refresh, portal };
  });
}

export interface RotationResult {
  token: string;
  sessionId: string;
  userId: string;
  expiresAt: Date;
}

/**
 * How the rotation transaction ended. A separate type exists for exactly one branch — reuse: its
 * result must COMMIT, while the answer going out is still a 401.
 */
type RotationOutcome = { kind: 'rotated'; result: RotationResult } | { kind: 'reused' };

/**
 * Rotates a refresh token with reuse detection: a token that is already revoked is presented, so the
 * whole family is revoked (§13) — its refresh sessions and the portal sessions born with it.
 *
 * Lock order `users` → `refresh_sessions` → `portal_sessions` (R12), see the comment at the top of
 * the file.
 */
export async function rotateRefreshSession(
  rawToken: string,
  ctx: { ip?: string; userAgent?: string } = {},
): Promise<RotationResult> {
  const tokenHash = sha256hex(rawToken);
  const outcome = await db.transaction<RotationOutcome>(async (tx) => {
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

    if (!owner) throw err.unauthorized('Недействительный refresh-токен');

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

    if (!session) throw err.unauthorized('Недействительный refresh-токен');

    if (session.revokedAt) {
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
      // The 401 is thrown OUTSIDE the transaction. It used to stand here, and the exception rolled
      // back the revoke it had just made: the promise "a stolen token was presented — the whole
      // family is revoked" was never kept once, and the answer cannot tell the difference — the 401
      // came in both cases. So the branch returns an outcome, the transaction commits, and the
      // refusal is born above it.
      return { kind: 'reused' };
    }

    if (session.expiresAt.getTime() < Date.now()) {
      // Here and in the refusals above, a `throw` inside the transaction is harmless: they write
      // nothing, so there is nothing to roll back — the rollback only releases the shared lock.
      throw err.unauthorized('refresh-токен истёк');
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
    };
  });

  // The signature outside is unchanged: the 401 still comes from `rotateRefreshSession`, and the
  // caller (`POST /auth/refresh`) does not know about the two outcomes. It drops the cookie on any
  // refusal of the token, and only on that: a database failure is not a refusal.
  if (outcome.kind === 'reused') {
    throw err.unauthorized('Повторное использование refresh-токена — сессии отозваны');
  }
  return outcome.result;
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
    const [row] = await db
      .select({ userId: refreshSessions.userId, familyId: refreshSessions.familyId })
      .from(refreshSessions)
      .where(eq(refreshSessions.tokenHash, sha256hex(tokens.refresh)));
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

export async function revokeRefreshByToken(rawToken: string): Promise<void> {
  const tokenHash = sha256hex(rawToken);
  await db
    .update(refreshSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshSessions.tokenHash, tokenHash), isNull(refreshSessions.revokedAt)));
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

import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../db/client';
import { portalSessions, refreshSessions, users } from '../db/schema';
import { err } from '../lib/errors';
import { randomToken, sha256hex } from '../lib/crypto';
import { logger } from '../logger';
import {
  createPortalSession,
  createSsoPortalSession,
  findPortalSessionByToken,
  revokePortalSession,
  revokePortalSessionsOfFamilyTx,
  revokePortalSessionsOfUsersTx,
  type CreateSsoSessionInput,
  type IssuedPortalSession,
  type LockedUser,
  type PortalSessionRow,
} from './portal-sessions';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Refresh sessions and the paths that touch both session tables: sign-in, the exchange (which
 * consumes a refresh token), logout and the revoke-all helpers.
 *
 * **Since stage 1b (ADR 0261, decision 10) nothing issues or rotates a refresh token.** What still
 * touches the table is work on tokens issued before 1b: the exchange consumes a token, sign-in
 * consumes the signing account's own live token, logout revokes the family and follows `replaced_by`
 * to the portal sessions exchanged from it, and the revoke-all helpers revoke an account's rows.
 * Stage 1c removes every one of those readers and writers (the 1c bullet of decision 10 lists them)
 * and 1d drops the table.
 *
 * **One lock order: `users`, then `refresh_sessions`, then `portal_sessions`** (department sites
 * plan, R12; ADR 0261 for the third table). A scope change bumps `auth_version` in the account row
 * and, in the same transaction, revokes the account's sessions (`revokeAllForUsersTx`), so it locks
 * `users` first and the session tables after. Every path that issues or revokes sessions has to go
 * the same way, and this is why:
 *
 * - **Why touch `users` at all.** Without a lock on the account, the exchange and sign-in are not
 *   serialized with a scope change: they work from a snapshot in which the account is still the old
 *   one and insert a new live session next to an `UPDATE ... SET revoked_at` that never saw that
 *   row. The revoke would report "all sessions revoked" while the person kept a session issued after
 *   the scope change;
 * - **Why the opposite order is bad.** A `FOR SHARE` on the account taken "as a single row" without
 *   touching anything else would land AFTER the `FOR UPDATE` on the session row, that is in the
 *   order "session, account", opposite to the scope change. Two transactions going toward each
 *   other wait for one another, PostgreSQL detects the mutual wait and breaks it by rolling one of
 *   them back — random 500s on sign-in and token refresh instead of an honest wait. The order has
 *   to be one for the whole module, so the owner of a token is looked up WITHOUT a lock, the
 *   account is taken `FOR SHARE`, and only then is the session re-read `FOR UPDATE`;
 * - **The same for the two session tables.** A path that touches both takes `refresh_sessions`
 *   first, then `portal_sessions`: the exchange locks the refresh row and then inserts the portal
 *   session, a sign-in that consumes the browser's own refresh token does the same, reuse detection
 *   and logout revoke in that order, and the revoke-all helpers revoke in it. A path that went the
 *   other way would deadlock with them;
 * - **A session row of ANOTHER account is never touched while this account's `users` row is held.**
 *   The lock order of a path that touches two accounts is not defined, and the one existing path
 *   with the opposite shape — a directory import, which locks the members' `users` rows and then
 *   revokes their sessions in both tables, one transaction over many departments — would meet it
 *   head on. Sign-in and the exchange therefore revoke the browser's previous session in their
 *   transaction only when it is this account's own (`revokeReplacedPortalSession`).
 *
 * `FOR SHARE` and not `FOR UPDATE`: issuing a session does not change the account row, it only must
 * not let a scope change pass "through" it. A shared lock lets parallel sign-ins and exchanges of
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
 * Issues a refresh session. **No route calls it since stage 1b**: the refresh token is gone from
 * sign-in. It stays as the one way to make the row a browser that did not visit during 1a still
 * holds — the exchange tests and the revoke tests need such rows — and goes with the table (1d).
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

/**
 * Sign-in (login and change-password): ONE portal session, since stage 1b (ADR 0261, decision 10).
 * No refresh session is issued any more and the new session is born without a refresh family
 * (`refresh_family_id` NULL); refresh rows are read here only to consume the account's own token
 * (`refreshToken` below), and those were issued before 1b. The lock order is kept all the same:
 * `users` first, then the refresh row (when one is consumed), then the inserts.
 *
 * `replacesSessionToken` is the session cookie the sign-in request carried: login passes it, and the
 * session it names is revoked — in the same transaction when it is this account's own, after the
 * commit when it belongs to another account (see `revokeReplacedPortalSession`).
 *
 * `refreshToken` is the refresh cookie the sign-in request carried (login passes it). A token of THIS
 * account that is still live is consumed here, `replaced_by` the new session: the person has just
 * proved who holds the browser, and a refresh token left alive in it would be a way back in for
 * whoever holds the browser next. A token of ANOTHER account is NOT touched — its row would have to
 * be locked while this account's `users` row is held, which the lock order forbids for foreign rows
 * (see `revokeReplacedPortalSession`); the route clears the cookie, and the row expires on its own.
 * The cleared cookie is what keeps that foreign token from being exchanged by the next 401 of the
 * new session.
 */
export async function issuePortalSession(
  userId: string,
  ctx: { ip?: string; userAgent?: string } = {},
  replacesSessionToken?: string | null,
  refreshToken?: string | null,
  /**
   * A refusal that must be decided under the lock on the account row (ADR 0266, owner decision D7:
   * password sign-in of an account whose su10 access was revoked). It runs right after `users FOR
   * SHARE` and before anything is inserted, so it reads the state a revocation changes under
   * `FOR UPDATE` on the same row: the two are serialized and neither can slip past the other.
   */
  beforeIssue?: (tx: Tx) => Promise<void>,
): Promise<IssuedPortalSession> {
  const { issued, otherAccountSessionId } = await db.transaction(async (tx) => {
    const locked = await lockUserShared(tx, userId);
    // The caller has just read the account, so only a deletion in between can get here.
    if (!locked) throw err.unauthorized('Сессия недействительна');
    if (beforeIssue) await beforeIssue(tx);
    const own = refreshToken ? await lockOwnRefreshRow(tx, refreshToken, userId) : null;
    const portal = await createPortalSession(tx, locked, ctx);
    if (own && !own.revokedAt && own.expiresAt.getTime() >= Date.now()) {
      await consume(tx, own.id, portal.id);
    }
    const otherAccountSessionId = await revokeReplacedPortalSession(
      tx,
      replacesSessionToken,
      userId,
      portal,
    );
    return { issued: portal, otherAccountSessionId };
  });
  revokeOtherAccountSessionAfterCommit(otherAccountSessionId);
  return issued;
}

/**
 * Opens a su10 session after the callback has verified the tokens and linked the account (ADR 0266,
 * stage 3). The same shape as {@link issuePortalSession}, and for the same reasons: the account row
 * is taken `FOR SHARE` first (lock order, `users` → session tables), `beforeIssue` runs under that
 * lock — the callback lifts a revocation mark and re-reads the link there, so a revocation racing
 * the sign-in either waits for it (and revokes the session this inserts) or came first (and is read)
 * — and the session the browser held is revoked in the same transaction when it is this account's
 * own, after the commit when it is another's (`revokeReplacedPortalSession`; session fixation: the
 * sign-in never inherits a session the browser already had).
 *
 * No refresh row is read or consumed: a su10 session is born without a family and a browser holding
 * a pre-1b refresh cookie gets it cleared by the route.
 */
export async function issueSsoSession(
  userId: string,
  input: Omit<CreateSsoSessionInput, 'ip' | 'userAgent'>,
  ctx: { ip?: string; userAgent?: string },
  replacesSessionToken: string | null | undefined,
  beforeIssue?: (tx: Tx) => Promise<void>,
): Promise<IssuedPortalSession> {
  const { issued, otherAccountSessionId } = await db.transaction(async (tx) => {
    const locked = await lockUserShared(tx, userId);
    if (!locked) throw err.unauthorized('Сессия недействительна');
    if (beforeIssue) await beforeIssue(tx);
    const portal = await createSsoPortalSession(tx, locked, { ...input, ...ctx });
    const otherAccountSessionId = await revokeReplacedPortalSession(
      tx,
      replacesSessionToken,
      userId,
      portal,
    );
    return { issued: portal, otherAccountSessionId };
  });
  revokeOtherAccountSessionAfterCommit(otherAccountSessionId);
  return issued;
}

/**
 * How long after a refresh token was consumed (or, for a row rotated by a 1a client, replaced) it
 * still counts as "used a moment ago" and not as reuse (ADR 0261, decision 6 «The 30 s rule»,
 * measured as decision 10 says). Another tab of the same browser presented the same cookie in
 * parallel and has not seen the answer yet; refusing it is right, revoking the family is not. The
 * price: a replay of a stolen token within this window is refused but not detected.
 */
export const REPLACED_GRACE_SECONDS = 30;

/**
 * How an exchange ended. `reused` and `in_flight` are outcomes and not exceptions because the
 * `reused` one must COMMIT its revoke while the answer going out is still a refusal.
 */
export type ExchangeOutcome =
  | { kind: 'exchanged'; portal: IssuedPortalSession }
  /** No row has this token. */
  | { kind: 'unknown' }
  | { kind: 'expired' }
  /** Revoked and not used a moment ago: a stolen token. The family and its portal sessions are revoked. */
  | { kind: 'reused' }
  /** Used less than {@link REPLACED_GRACE_SECONDS} ago. Nothing is revoked or issued. */
  | { kind: 'in_flight' };

type RefreshRow = typeof refreshSessions.$inferSelect;

/**
 * Finds the refresh row of a token and locks it, in the lock order: the owner is found WITHOUT
 * locking the session and the account is taken `FOR SHARE`, and only then is the session re-read
 * `FOR UPDATE`. `null` for an unknown token.
 *
 * Steps 1 and 2 are one query, a join with `of users`, so that the shared lock lands on the account
 * row only. The row of the join must not be used: while we waited for the account lock, a scope
 * change (or the reuse protection of a neighbouring request) could have set `revoked_at`, and the old
 * snapshot would say the session is alive. Hence the fresh `FOR UPDATE` read at step 3 — reading
 * after the wait what was read before it is not taking the lock at all.
 */
async function lockRefreshRow(tx: Tx, rawToken: string): Promise<RefreshRow | null> {
  const [owner] = await tx
    .select({ sessionId: refreshSessions.id })
    .from(refreshSessions)
    .innerJoin(users, eq(users.id, refreshSessions.userId))
    .where(eq(refreshSessions.tokenHash, sha256hex(rawToken)))
    .for('share', { of: users });
  if (!owner) return null;
  const [session] = await tx
    .select()
    .from(refreshSessions)
    .where(eq(refreshSessions.id, owner.sessionId))
    .for('update');
  return session ?? null;
}

/**
 * The refresh row of a token that belongs to THIS account, locked `FOR UPDATE`; `null` for an unknown
 * token or one of another account. The caller holds `users FOR SHARE` for the account already, so
 * no `users` row is taken here, and a row of another account is never locked — it is not even
 * selected `FOR UPDATE`, only compared by `user_id` in a plain read.
 */
async function lockOwnRefreshRow(
  tx: Tx,
  rawToken: string,
  userId: string,
): Promise<RefreshRow | null> {
  const [found] = await tx
    .select({ id: refreshSessions.id })
    .from(refreshSessions)
    .where(
      and(eq(refreshSessions.tokenHash, sha256hex(rawToken)), eq(refreshSessions.userId, userId)),
    );
  if (!found) return null;
  const [row] = await tx
    .select()
    .from(refreshSessions)
    .where(eq(refreshSessions.id, found.id))
    .for('update');
  return row ?? null;
}

/**
 * Was the token revoked within the grace window? Measured by the database clock against the row's own
 * `revoked_at`, which `consume` writes with `now()`: with no successor row to measure from (the
 * successor is a portal session, decision 10) the token's own revocation time is the moment it was
 * used, and the app clock of another instance would add skew to a 30 s window.
 */
async function revokedRecently(tx: Tx, sessionId: string): Promise<boolean> {
  const [row] = await tx
    .select({
      recent: sql<boolean>`${refreshSessions.revokedAt} > now() - ${REPLACED_GRACE_SECONDS}::double precision * interval '1 second'`,
    })
    .from(refreshSessions)
    .where(eq(refreshSessions.id, sessionId));
  return row?.recent === true;
}

/**
 * Marks a refresh row as used up: revoked now, `replaced_by` the portal session that took its
 * place. `replaced_by` is a bare uuid with no foreign key, so it can name a row of another table
 * (decision 10). The caller holds the row `FOR UPDATE`.
 */
async function consume(tx: Tx, sessionId: string, portalSessionId: string): Promise<void> {
  await tx
    .update(refreshSessions)
    .set({ revokedAt: sql`now()`, replacedBy: portalSessionId })
    .where(eq(refreshSessions.id, sessionId));
}

/**
 * The exchange of a refresh cookie for a portal session (ADR 0261, decision 10, stage 1b): the
 * token is CONSUMED — revoked, `replaced_by` the new portal session — and not rotated, so no
 * refresh successor is issued, and the session is born without a refresh family. The order is the
 * lock order: `users`, `refresh_sessions`, `portal_sessions`.
 *
 * What the 30 s rule and reuse detection do with a consumed token (they must not disagree with the
 * route, which answers from the outcome):
 *  - revoked less than {@link REPLACED_GRACE_SECONDS} ago and with a `replaced_by`: `in_flight`,
 *    nothing is revoked or issued. Another tab of the browser presented the same cookie and has not
 *    seen the answer yet;
 *  - revoked earlier, or revoked with no `replaced_by` (a logout, a scope change): `reused`. The
 *    family's refresh rows and the portal sessions born with the family (1a sessions) are revoked.
 *    The session this exchange created has no family and is NOT reached — the accepted price of
 *    decision 10: only tokens issued before 1b can still be consumed, they expire within 14 days,
 *    and stage 1c removes the exchange.
 *
 * `replacesSessionToken` is the session cookie of the request: when it names a live session of
 * ANOTHER account, that session is revoked after the commit (see `revokeReplacedPortalSession` for
 * why not inside the transaction). A live session of the SAME account makes the route skip the
 * exchange (`consumeRefreshToken`), so none arrives here.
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
    const session = await lockRefreshRow(tx, rawToken);
    if (!session) return { outcome: { kind: 'unknown' }, otherAccountSessionId: null };

    if (session.revokedAt) {
      // A token used a moment ago is a parallel exchange, not a theft: refuse, revoke nothing. A
      // token revoked without a successor (a logout, a scope change) never gets this mercy.
      if (session.replacedBy && (await revokedRecently(tx, session.id))) {
        return { outcome: { kind: 'in_flight' }, otherAccountSessionId: null };
      }
      // Reuse detected — a compromise: revoke the whole family, refresh sessions first and then the
      // portal sessions born with it (lock order). The refusal is raised OUTSIDE the transaction by
      // the caller: thrown here, it would roll back the revoke it had just made, and the answer
      // cannot tell the difference — the 401 comes in both cases.
      await tx
        .update(refreshSessions)
        .set({ revokedAt: new Date() })
        .where(
          and(eq(refreshSessions.familyId, session.familyId), isNull(refreshSessions.revokedAt)),
        );
      await revokePortalSessionsOfFamilyTx(tx, session.familyId);
      return { outcome: { kind: 'reused' }, otherAccountSessionId: null };
    }

    // Like `unknown`, this writes nothing: the rollback only releases the shared lock.
    if (session.expiresAt.getTime() < Date.now()) {
      return { outcome: { kind: 'expired' }, otherAccountSessionId: null };
    }

    // The lookup of the token took `FOR SHARE` on the account already; asking again is free and
    // returns the `auth_version` the new session starts from, read under that lock.
    const locked = await lockUserShared(tx, session.userId);
    if (!locked) throw err.unauthorized('Сессия недействительна');
    const portal = await createPortalSession(tx, locked, ctx);
    await consume(tx, session.id, portal.id);
    const otherAccountSessionId = await revokeReplacedPortalSession(
      tx,
      replacesSessionToken,
      session.userId,
      portal,
    );
    return { outcome: { kind: 'exchanged', portal }, otherAccountSessionId };
  });
  revokeOtherAccountSessionAfterCommit(otherAccountSessionId);
  return outcome;
}

/**
 * Consumes a refresh token without creating a session: the browser already holds a live session of
 * the same account (a parallel tab exchanged first), so the exchange is a no-op — but the token must
 * not outlive it. After stage 1b a refresh token is only theft surface, and the browser's copy is
 * cleared by the route. Same lock order as the exchange; `replaced_by` names the live session.
 *
 * A token that is already revoked or expired is left as it is: its state is somebody's verdict
 * (a logout, a scope change) and an earlier consume's `revoked_at` is what the 30 s rule measures
 * from. Nothing is judged here — this is no reuse detection, the live session of the same account
 * is the proof the browser is the owner's.
 */
export async function consumeRefreshToken(
  rawToken: string,
  portalSessionId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const session = await lockRefreshRow(tx, rawToken);
    if (!session || session.revokedAt || session.expiresAt.getTime() < Date.now()) return;
    await consume(tx, session.id, portalSessionId);
  });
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
 * Logout of a live portal session (ADR 0261, decision 10): revokes the session and, when it was
 * born with a refresh family (a session of stage 1a), the family's refresh rows, every portal
 * session of that family, and every portal session that was exchanged FROM a token of that family.
 * A session born from stage 1b on has no family and only itself is revoked.
 *
 * **The third part is what keeps decision 6's «the victim's own logout ends it».** An exchange
 * consumes a token and creates a session with no family (decision 10), so a thief who exchanged a
 * stolen pre-1b token holds a session no family reaches; the only link left is `replaced_by` of the
 * consumed row, which names that session. The victim's logout follows it. Rows rotated by a stage 1a
 * client name REFRESH rows there, which match no portal session and so revoke nothing. Reuse
 * detection does NOT follow the link: that would end the legitimate owner's session whenever the
 * stolen token is replayed, and decision 10 accepts that price instead.
 *
 * One transaction, `users` first, then the refresh table, then the portal table. The refresh cookie
 * of the request is NOT read: a cookie is a claim and the session row is the proof, and a family the
 * session was not born with is not this logout's business.
 */
export async function revokeSessionOnLogout(
  session: Pick<PortalSessionRow, 'id' | 'userId' | 'refreshFamilyId'>,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockUserShared(tx, session.userId);
    const familyId = session.refreshFamilyId;
    if (familyId) {
      await tx
        .update(refreshSessions)
        .set({ revokedAt: new Date() })
        .where(and(eq(refreshSessions.familyId, familyId), isNull(refreshSessions.revokedAt)));
      await revokePortalSessionsOfFamilyTx(tx, familyId);
      await tx
        .update(portalSessions)
        .set({ revokedAt: new Date() })
        .where(
          and(
            isNull(portalSessions.revokedAt),
            sql`${portalSessions.id} IN (
              SELECT ${refreshSessions.replacedBy} FROM ${refreshSessions}
               WHERE ${refreshSessions.familyId} = ${familyId}
                 AND ${refreshSessions.replacedBy} IS NOT NULL
            )`,
          ),
        );
    }
    await revokePortalSession(session.id, tx);
  });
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
 * first, then the session tables, see the comment at the top of the file. The exchange and sign-in go
 * the same way, so there are no counter-locks between them.
 *
 * An empty list is not a query: `inArray` over an empty set has no meaningful condition, and there
 * is nothing to revoke.
 */
export async function revokeAllForUsersTx(tx: Tx, userIds: string[]): Promise<void> {
  await revokeSessionsOfUsersTx(tx, userIds);
}

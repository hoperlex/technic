import { and, eq, gt, inArray, isNull, lt } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../db/client';
import { portalSessions } from '../db/schema';
import { randomToken, sha256hex } from '../lib/crypto';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Portal sessions (ADR 0261): the row behind the session cookie. The module is a leaf — it knows
 * nothing of refresh sessions — and the paths that need BOTH tables (sign-in, reuse detection,
 * logout, the revoke-all helpers) live in `sessions.ts`, which owns the lock order.
 *
 * **Lock order: `users` → `refresh_sessions` → `portal_sessions`.** A scope change bumps
 * `users.auth_version` and, in the same transaction, revokes the account's sessions, so it locks
 * `users` first. Whoever creates a session must therefore take `users` `FOR SHARE` before it
 * inserts, or it works from a snapshot in which the account is still the old one and inserts a live
 * session next to a revoke that never saw it. The opposite order deadlocks with a scope change and
 * reaches the person as a random 500. This module cannot take that lock without a cycle with
 * `sessions.ts`, so creation demands a proof of it: a {@link LockedUser}, which only
 * `lockUserShared` hands out.
 *
 * **Why the slide is throttled.** Every request on the cookie path extends the idle deadline, but a
 * write per request would put a row update on the hottest path of the portal, and the portal polls.
 * One minute of slack on a 14-day deadline costs nothing, so the write happens at most once a
 * minute per session, as a conditional UPDATE (`last_activity_at` older than the throttle), which
 * keeps concurrent requests from writing it twice.
 */

/** A password session lives as long as today's refresh token: 14 days of idle, no absolute cap. */
const IDLE_TTL_MS = () => config.auth.refreshTtl * 1000;

/** The slide is written at most this often per session. */
export const TOUCH_THROTTLE_MS = 60_000;

declare const lockedUserBrand: unique symbol;

/**
 * The account row, locked `FOR SHARE` in the current transaction. Created only by
 * `lockUserShared`; it carries the one fact creation needs from that row, read under the lock.
 *
 * The brand is a type-level proof and exists nowhere at runtime: no object literal is assignable
 * to this type, so a caller cannot make one up to skip the lock, and the single cast that produces
 * it stands next to the `FOR SHARE` it vouches for.
 */
export interface LockedUser {
  readonly [lockedUserBrand]: true;
  readonly id: string;
  readonly authVersion: number;
}

export interface IssuedPortalSession {
  /** `portal_sessions.id` — the input of the CSRF value. */
  id: string;
  /** The raw token for the cookie; only its hash is stored. */
  token: string;
  idleExpiresAt: Date;
}

export interface CreatePortalSessionInput {
  /** The refresh family the session is born with: login and the exchange (ADR 0261, decision 1). */
  refreshFamilyId?: string | null;
  ip?: string;
  userAgent?: string;
}

/**
 * Creates a password session. Must run in the transaction that holds `locked` (see the header).
 * `reported_auth_version` starts at the version read under the lock: the tab that is being signed
 * in has just been told the current rights.
 */
export async function createPortalSession(
  tx: Tx,
  locked: LockedUser,
  input: CreatePortalSessionInput = {},
): Promise<IssuedPortalSession> {
  const token = randomToken(32);
  const idleExpiresAt = new Date(Date.now() + IDLE_TTL_MS());
  const [row] = await tx
    .insert(portalSessions)
    .values({
      userId: locked.id,
      tokenHash: sha256hex(token),
      method: 'password',
      idleExpiresAt,
      // NULL: today's refresh token slides without an end, and so does this session.
      absoluteExpiresAt: null,
      refreshFamilyId: input.refreshFamilyId ?? null,
      reportedAuthVersion: locked.authVersion,
      ip: input.ip,
      userAgent: input.userAgent,
    })
    .returning({ id: portalSessions.id });
  return { id: row!.id, token, idleExpiresAt };
}

export type PortalSessionRow = typeof portalSessions.$inferSelect;

/** `executor` is the caller's transaction when the lookup must be part of it. */
export async function findPortalSessionByToken(
  rawToken: string,
  executor: Pick<Tx, 'select'> = db,
): Promise<PortalSessionRow | undefined> {
  const [row] = await executor
    .select()
    .from(portalSessions)
    .where(eq(portalSessions.tokenHash, sha256hex(rawToken)));
  return row;
}

/** Why a session row cannot serve a request; `null` when it can. */
export type PortalSessionRefusal = 'revoked' | 'idle' | 'absolute' | 'method';

/**
 * A `sso` row cannot exist before stage 3, and the code that must handle it (its recheck, its idle
 * answer) does not exist yet: serving it as a password session would skip all of that, so it is
 * refused.
 */
export function portalSessionRefusal(
  row: PortalSessionRow,
  now: Date,
): PortalSessionRefusal | null {
  if (row.revokedAt) return 'revoked';
  if (row.method !== 'password') return 'method';
  if (row.idleExpiresAt.getTime() <= now.getTime()) return 'idle';
  if (row.absoluteExpiresAt && row.absoluteExpiresAt.getTime() <= now.getTime()) return 'absolute';
  return null;
}

/**
 * Slides the idle deadline, at most once a minute (see the header). Returns the new deadline when
 * this call wrote it, `null` when the session was touched recently (or was revoked or expired in
 * the meantime) — the caller re-sets the cookies only when it gets a date back.
 *
 * Takes the row the request has already read and answers from it when it was touched within the
 * throttle: most requests pay no round trip for the slide. The row is a snapshot, so the conditional
 * UPDATE below stays as the guard against two concurrent requests that both saw an old one — only
 * one of them matches.
 */
export async function touchPortalSession(
  session: Pick<PortalSessionRow, 'id' | 'lastActivityAt'>,
  now: Date,
): Promise<Date | null> {
  if (now.getTime() - session.lastActivityAt.getTime() < TOUCH_THROTTLE_MS) return null;
  const idleExpiresAt = new Date(now.getTime() + IDLE_TTL_MS());
  const [row] = await db
    .update(portalSessions)
    .set({ lastActivityAt: now, idleExpiresAt })
    .where(
      and(
        eq(portalSessions.id, session.id),
        isNull(portalSessions.revokedAt),
        gt(portalSessions.idleExpiresAt, now),
        lt(portalSessions.lastActivityAt, new Date(now.getTime() - TOUCH_THROTTLE_MS)),
      ),
    )
    .returning({ idleExpiresAt: portalSessions.idleExpiresAt });
  return row ? row.idleExpiresAt : null;
}

/**
 * Records the rights version the tab was last told about. Monotonic, and a write only when the
 * version really is newer: a slow `/auth/me` that read an older version must not move the mark back
 * and make the header fire again, and an unchanged version needs no row update at all.
 */
export async function markReportedAuthVersion(id: string, authVersion: number): Promise<void> {
  await db
    .update(portalSessions)
    .set({ reportedAuthVersion: authVersion })
    .where(and(eq(portalSessions.id, id), lt(portalSessions.reportedAuthVersion, authVersion)));
}

/**
 * Revokes one session. A single statement that locks only its own row, so it has no order to keep
 * of its own; a caller already inside a transaction passes it as `executor`.
 */
export async function revokePortalSession(
  id: string,
  executor: Pick<Tx, 'update'> = db,
): Promise<void> {
  await executor
    .update(portalSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(portalSessions.id, id), isNull(portalSessions.revokedAt)));
}

/**
 * Revokes the sessions born with a refresh family — the other half of reuse detection and of
 * revoking a family. Inside the caller's transaction, AFTER it updated `refresh_sessions` (lock
 * order, see the header).
 */
export async function revokePortalSessionsOfFamilyTx(tx: Tx, familyId: string): Promise<void> {
  await tx
    .update(portalSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(portalSessions.refreshFamilyId, familyId), isNull(portalSessions.revokedAt)));
}

/**
 * Revokes every session of the accounts. Inside the caller's transaction, AFTER `refresh_sessions`;
 * an empty list is not a query (`inArray` over nothing has no meaningful condition).
 */
export async function revokePortalSessionsOfUsersTx(tx: Tx, userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  await tx
    .update(portalSessions)
    .set({ revokedAt: new Date() })
    .where(and(inArray(portalSessions.userId, userIds), isNull(portalSessions.revokedAt)));
}

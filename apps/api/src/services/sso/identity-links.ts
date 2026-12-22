import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  IDENTITY_AUTO_DECIDED_BY,
  SSO_ACCESS_REVOKED_ERROR_CODE,
  SSO_ACCESS_REVOKED_MESSAGE,
  permissionsFor,
  type IdentityLinkSource,
  type IdentityRequestOrigin,
  type Role,
  type UserIdentityDto,
} from '@technic/contracts';
import { config } from '../../config';
import { db } from '../../db/client';
import {
  identityLinks,
  identityRequests,
  identityRevocationHolds,
  portalSessions,
  refreshSessions,
  users,
} from '../../db/schema';
import { revokeAllForUsersTx } from '../../auth/sessions';
import { writeAuditTx } from '../../lib/audit';
import { AppError } from '../../lib/errors';

/**
 * Links between portal accounts and su10 identities (ADR 0266, stage 2): the writes that the sync,
 * the administrator's actions and the account lifecycle share.
 *
 * **One lock order for all of them: `users`, then `identity_requests` / `identity_links`, and for a
 * revocation the session tables after that** (`auth/sessions.ts`: `users` → `refresh_sessions` →
 * `portal_sessions`). A path that took the account row last would deadlock with sign-in (which holds
 * it `FOR SHARE`) and with a scope change, and the person would see a random 500. Linking takes the
 * account `FOR SHARE` (it changes nothing in the row, it must only not let an archive pass through
 * it); revoking and unlinking take it `FOR UPDATE` because they bump `auth_version`.
 *
 * Every function takes the caller's transaction: the state change and its audit row are one fact,
 * and the audit is written strictly (`writeAuditTx`) — a link is a grant of access, the same reason
 * the account's own access events are strict.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Tx | typeof db;

/** Mail address as the sync and the sign-in compare it: trimmed, lower-case. */
export function normalizeEmail(raw: string | null | undefined): string {
  return (raw ?? '').trim().toLowerCase();
}

/** The person's name as su10 knows it, for the request list and the account card. */
export function memberFullName(member: {
  firstName: string | null;
  lastName: string | null;
  username: string | null;
}): string {
  const name = [member.lastName, member.firstName]
    .map((part) => part?.trim() ?? '')
    .filter(Boolean)
    .join(' ');
  return name || (member.username?.trim() ?? '');
}

// ── Reading ──

/**
 * The su10 block of the account cards, for many accounts at once (one query for a page of the list).
 *
 * `accessRevokedAt` is reported only while the group sync is configured: with it off, the mark is
 * stale (nothing lifts it) and password sign-in ignores it, so showing the card «доступ отозван»
 * would describe a state the portal no longer enforces.
 */
export async function identityBlocksByUserIds(
  reader: Reader,
  userIds: readonly string[],
): Promise<Map<string, UserIdentityDto>> {
  const result = new Map<string, UserIdentityDto>();
  if (userIds.length === 0) return result;
  const rows = await reader
    .select({
      userId: identityLinks.userId,
      source: identityLinks.source,
      kcEmail: identityLinks.kcEmail,
      kcFullName: identityLinks.kcFullName,
      accessRevokedAt: identityLinks.accessRevokedAt,
    })
    .from(identityLinks)
    .where(inArray(identityLinks.userId, [...userIds]))
    // An account has one link per issuer; a realm change could leave two, and the newest speaks.
    .orderBy(desc(identityLinks.linkedAt));
  for (const row of rows) {
    if (result.has(row.userId)) continue;
    result.set(row.userId, {
      linked: true,
      source: row.source,
      kcEmail: row.kcEmail,
      kcFullName: row.kcFullName,
      accessRevokedAt:
        config.sso.sync.enabled && row.accessRevokedAt ? row.accessRevokedAt.toISOString() : null,
    });
  }
  return result;
}

// ── The auto-link rule ──

/**
 * An account that may manage accounts is never linked by an address alone. `users.manage` is not
 * grantable (ADR 0106): the role matrix alone says who holds it, so the predicate asks the matrix
 * and does not name `admin` — a role that gains the right later is covered without an edit here.
 */
export function isPrivilegedAccount(role: Role | null): boolean {
  return permissionsFor({
    role,
    counterpartyType: null,
    addons: [],
    grantPermissions: [],
  }).includes('users.manage');
}

export type AutoLinkTarget =
  | { kind: 'link'; userId: string }
  /** Active, but already linked to another `sub`: no link, `sso.link_conflict`. */
  | { kind: 'conflict'; userId: string }
  | { kind: 'none'; reason: 'no_address' | 'no_match' | 'privileged' };

/**
 * THE rule of the e-mail auto-link, in one place: the sync and the sign-in callback both call it.
 * Whom an address points at, when nobody decided:
 *
 *  - exactly one ACTIVE non-archived account with the same `lower(trim(email))`. An account that is
 *    not active (a pending password registration) is a hint, never a link (plan A6);
 *  - **never an account that holds `users.manage`**, whatever the address says: such a match is a
 *    hint for the administrator and nothing more (`isPrivilegedAccount`);
 *  - an active account already linked to another `sub` is a conflict, not a second link.
 *
 * **su10's `email_verified` is deliberately not asked** (owner's decision 22.12.2026, ADR 0266
 * decision 5). In su10 only an administrator sets or changes an address, there is no
 * self-registration, and an address is unique in the realm; the flag is `false` merely because su10
 * has no SMTP and never sent a confirmation letter (the auth team's answer A1). Requiring it made
 * nobody safer and sent almost every person to «Заявки на доступ» instead of linking them. The
 * address is trusted exactly as far as su10's administrators are, so the `users.manage` exclusion
 * above stays: that account is worth a human decision whoever typed the address.
 */
export async function findAutoLinkTarget(
  reader: Reader,
  issuer: string,
  email: string,
): Promise<AutoLinkTarget> {
  if (!email) return { kind: 'none', reason: 'no_address' };
  const rows = await reader
    .select({
      id: users.id,
      isActive: users.isActive,
      role: users.role,
      linkedSubject: identityLinks.subject,
    })
    .from(users)
    .leftJoin(
      identityLinks,
      and(eq(identityLinks.userId, users.id), eq(identityLinks.issuer, issuer)),
    )
    .where(and(isNull(users.deletedAt), sql`lower(btrim(${users.email}::text)) = ${email}`));
  const active = rows.filter((r) => r.isActive);
  if (active.length !== 1) return { kind: 'none', reason: 'no_match' };
  const target = active[0]!;
  if (isPrivilegedAccount(target.role)) return { kind: 'none', reason: 'privileged' };
  return { kind: target.linkedSubject ? 'conflict' : 'link', userId: target.id };
}

// ── Linking ──

/**
 * Which state of the request the link may proceed from. `auto` is the e-mail auto-link rule: no
 * request at all, or a pending one that no administrator decided and no unlink blocked. `pending` is
 * the administrator's «Привязать» / «Создать пользователя», where the request exists and waits.
 */
export type LinkGuard = 'auto' | 'pending';

export type LinkRefusal =
  /** The account is archived, deleted, or not active where an active one is required. */
  | 'account_unavailable'
  /** The automatic link may not take an account that holds `users.manage` (`isPrivilegedAccount`). */
  | 'account_privileged'
  /** The account already has an su10 link. */
  | 'account_linked'
  /** The su10 identity is already linked to an account. */
  | 'identity_linked'
  /** The request is not in the state the guard needs. */
  | 'request_closed';

export type LinkAccountResult =
  { ok: true; linkId: string; requestId: string } | { ok: false; reason: LinkRefusal };

export interface LinkAccountInput {
  issuer: string;
  subject: string;
  userId: string;
  source: IdentityLinkSource;
  /** The administrator; `null` for the automatic link of the sync. */
  actorUserId: string | null;
  /** Where the link came from, for the audit row: `kc_sync` for the sync, the action otherwise. */
  via: 'kc_sync' | 'link' | 'create_user' | 'login';
  guard: LinkGuard;
  /** The automatic link and the sync demand an active account; a hand link may take a registrant. */
  requireActive: boolean;
  /** What su10 told about the person; seeds the `kc_*` view of the link. */
  view: { email: string; fullName: string; enabled: boolean };
  /** Used only when no request exists yet (the automatic link before any request was written). */
  seed: { origin: IdentityRequestOrigin; inGroup: boolean };
}

/**
 * Ties the account to the identity and closes the request as `linked`, in the caller's transaction.
 * Returns a refusal, never throws, for every state a parallel writer may have changed since the
 * caller looked: the answer of the sync is «skip», of an action «409».
 */
export async function linkAccountTx(tx: Tx, input: LinkAccountInput): Promise<LinkAccountResult> {
  const refused = (reason: LinkRefusal): LinkAccountResult => ({ ok: false, reason });

  // The account first, `FOR SHARE`: an archive that began earlier has already changed the row and
  // we see it; one that begins later waits for this transaction and then removes the link we make.
  const [account] = await tx
    .select({ isActive: users.isActive, deletedAt: users.deletedAt, role: users.role })
    .from(users)
    .where(eq(users.id, input.userId))
    .for('share');
  if (!account || account.deletedAt || (input.requireActive && !account.isActive)) {
    return refused('account_unavailable');
  }
  // The last line of the rule `findAutoLinkTarget` states: the role is read here under the lock, so a
  // role granted since the address was looked at is seen.
  if (input.guard === 'auto' && isPrivilegedAccount(account.role))
    return refused('account_privileged');

  const [request] = await tx
    .select()
    .from(identityRequests)
    .where(
      and(eq(identityRequests.issuer, input.issuer), eq(identityRequests.subject, input.subject)),
    )
    .for('update');
  if (input.guard === 'auto') {
    if (
      request &&
      !(
        request.status === 'pending' &&
        request.decidedBy === null &&
        request.autoLinkBlockedAt === null
      )
    ) {
      return refused('request_closed');
    }
  } else if (!request || request.status !== 'pending') {
    return refused('request_closed');
  }

  const [byAccount] = await tx
    .select({ id: identityLinks.id })
    .from(identityLinks)
    .where(and(eq(identityLinks.issuer, input.issuer), eq(identityLinks.userId, input.userId)));
  if (byAccount) return refused('account_linked');
  const [bySubject] = await tx
    .select({ id: identityLinks.id })
    .from(identityLinks)
    .where(and(eq(identityLinks.issuer, input.issuer), eq(identityLinks.subject, input.subject)));
  if (bySubject) return refused('identity_linked');

  const [link] = await tx
    .insert(identityLinks)
    .values({
      issuer: input.issuer,
      subject: input.subject,
      userId: input.userId,
      source: input.source,
      linkedBy: input.actorUserId,
      kcEmail: input.view.email,
      kcFullName: input.view.fullName,
      kcEnabled: input.view.enabled,
      kcSeenAt: sql`now()`,
    })
    // A parallel writer that got in between the reads above wins; the unique indexes decide.
    .onConflictDoNothing()
    .returning({ id: identityLinks.id });
  if (!link) return refused('identity_linked');

  const decidedBy = input.actorUserId ?? IDENTITY_AUTO_DECIDED_BY;
  let requestId: string;
  if (request) {
    await tx
      .update(identityRequests)
      .set({
        status: 'linked',
        decidedBy,
        decidedAt: sql`now()`,
        linkedUserId: input.userId,
        // A hand link overrides an earlier unlink's block; the next unlink sets it again.
        autoLinkBlockedAt: null,
      })
      .where(eq(identityRequests.id, request.id));
    requestId = request.id;
  } else {
    const [created] = await tx
      .insert(identityRequests)
      .values({
        issuer: input.issuer,
        subject: input.subject,
        email: input.view.email,
        fullName: input.view.fullName,
        status: 'linked',
        origin: input.seed.origin,
        firstSeenAt: input.seed.origin === 'login' ? sql`now()` : null,
        lastSeenAt: input.seed.origin === 'login' ? sql`now()` : null,
        decidedBy,
        decidedAt: sql`now()`,
        linkedUserId: input.userId,
        inGroup: input.seed.inGroup,
      })
      // A request written in parallel (the sign-in of stage 3 creates one for a person it does not
      // know) is not an error: its row is re-read below and judged by the same guard.
      .onConflictDoNothing()
      .returning({ id: identityRequests.id });
    if (created) {
      requestId = created.id;
    } else {
      const [raced] = await tx
        .select()
        .from(identityRequests)
        .where(
          and(
            eq(identityRequests.issuer, input.issuer),
            eq(identityRequests.subject, input.subject),
          ),
        )
        .for('update');
      const open =
        raced &&
        raced.status === 'pending' &&
        raced.decidedBy === null &&
        raced.autoLinkBlockedAt === null;
      if (!raced || !open) {
        // The link made above must not outlive a refusal: this transaction commits what it holds.
        await tx.delete(identityLinks).where(eq(identityLinks.id, link.id));
        return refused('request_closed');
      }
      await tx
        .update(identityRequests)
        .set({
          status: 'linked',
          decidedBy,
          decidedAt: sql`now()`,
          linkedUserId: input.userId,
        })
        .where(eq(identityRequests.id, raced.id));
      requestId = raced.id;
    }
  }

  await writeAuditTx(tx, {
    actorUserId: input.actorUserId,
    action: 'sso.link',
    entityType: 'user',
    entityId: input.userId,
    metadata: { source: input.source, via: input.via, subject: input.subject, requestId },
  });
  return { ok: true, linkId: link.id, requestId };
}

// ── Unlinking ──

export interface UnlinkOptions {
  /** The administrator; `null` when the account lifecycle does it. */
  actorUserId: string | null;
  via: 'admin' | 'archive' | 'purge' | 'reject_registration' | 'heal';
  /**
   * Set `auto_link_blocked_at` on the request, so that neither the sync nor the callback links it by
   * e-mail again. Only the administrator's unlink blocks: an archived account's request must be able
   * to link a new account with the same address.
   */
  block: boolean;
  /**
   * Lock the account row and end its sessions here (the administrator's unlink). The lifecycle
   * callers have updated the row already and revoke after their own commit.
   */
  endSessions: boolean;
}

/**
 * Removes the account's link and returns its request to `pending`, in the caller's transaction.
 * `null` when the account had no link — the callers do not tell «had none» from an error.
 *
 * The request's decision fields are cleared: the decision was about a link that no longer exists,
 * and leaving `decided_by` would make the sync treat the returned request as an administrator's
 * matter forever (no auto-link, never withdrawn).
 */
export async function unlinkAccountTx(
  tx: Tx,
  userId: string,
  options: UnlinkOptions,
): Promise<{ requestId: string; subject: string } | null> {
  if (options.endSessions) {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
  }
  const links = await tx.delete(identityLinks).where(eq(identityLinks.userId, userId)).returning();
  if (links.length === 0) return null;
  let result: { requestId: string; subject: string } | null = null;
  for (const link of links) {
    const [request] = await tx
      .update(identityRequests)
      .set({
        status: 'pending',
        linkedUserId: null,
        decidedBy: null,
        decidedAt: null,
        ...(options.block ? { autoLinkBlockedAt: sql`now()` } : {}),
      })
      .where(
        and(eq(identityRequests.issuer, link.issuer), eq(identityRequests.subject, link.subject)),
      )
      .returning({ id: identityRequests.id });
    let requestId = request?.id;
    if (!requestId) {
      // A link with no request cannot be made by this code, but a request that was never written
      // would leave the person unlisted and unreachable for the administrator.
      const [created] = await tx
        .insert(identityRequests)
        .values({
          issuer: link.issuer,
          subject: link.subject,
          email: link.kcEmail ?? '',
          fullName: link.kcFullName ?? '',
          origin: 'kc_sync',
          inGroup: link.kcEnabled !== false,
          ...(options.block ? { autoLinkBlockedAt: sql`now()` } : {}),
        })
        .returning({ id: identityRequests.id });
      requestId = created!.id;
    }
    await writeAuditTx(tx, {
      actorUserId: options.actorUserId,
      action: 'sso.unlink',
      entityType: 'user',
      entityId: userId,
      metadata: {
        via: options.via,
        source: link.source,
        subject: link.subject,
        requestId,
        wasRevoked: link.accessRevokedAt !== null,
      },
    });
    result = { requestId, subject: link.subject };
  }
  if (options.endSessions) {
    await tx
      .update(users)
      .set({ authVersion: sql`${users.authVersion} + 1` })
      .where(eq(users.id, userId));
    await revokeAllForUsersTx(tx, [userId]);
  }
  return result;
}

/**
 * Archive, rejection of a registration and purge: the account leaves the portal's live set, so its
 * link goes (a link to an archived account counts as absent everywhere) and the request returns to
 * `pending`, ready to link a new account with the same address. Restore does not bring the link back.
 */
export async function releaseIdentityOfUserTx(
  tx: Tx,
  userId: string,
  via: 'archive' | 'purge' | 'reject_registration',
  actorUserId: string | null,
): Promise<void> {
  await unlinkAccountTx(tx, userId, { actorUserId, via, block: false, endSessions: false });
}

// ── Revocation (owner decision D7) ──

export type RevokeVia = 'kc_sync' | 'hold_apply' | 'sweep';

/**
 * Revokes one link's access, in the caller's transaction: the revocation mark, `auth_version + 1`
 * and every session of the account, in the lock order. `false` when there was nothing to do — the
 * link is gone, already revoked, or (for `requireHeld`) no longer held — so a repeated pass is a no-op.
 *
 * `users` is locked `FOR UPDATE` first. A password sign-in racing this holds the same row
 * `FOR SHARE` for the whole of its transaction (`issuePortalSession`): it either committed before
 * the lock was granted — and its session is revoked below — or waits, and then reads the mark and is
 * refused. Nothing in between.
 */
export async function revokeLinkTx(
  tx: Tx,
  link: { id: string; userId: string },
  context: { actorUserId: string | null; via: RevokeVia; requireHeld: boolean },
): Promise<boolean> {
  const [locked] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, link.userId))
    .for('update');
  if (!locked) return false;
  const [current] = await tx
    .select({ id: identityLinks.id, accessRevokedAt: identityLinks.accessRevokedAt })
    .from(identityLinks)
    .where(and(eq(identityLinks.id, link.id), eq(identityLinks.userId, link.userId)))
    .for('update');
  if (!current || current.accessRevokedAt) return false;
  const [hold] = await tx
    .select({ state: identityRevocationHolds.state })
    .from(identityRevocationHolds)
    .where(eq(identityRevocationHolds.linkId, link.id))
    .for('update');
  // A hold exists: only the administrator's «Применить отзыв» may revoke it. A pass that finds a
  // hold row now lost a race with the pass that wrote it, and must not undo the brake.
  if (context.requireHeld ? hold?.state !== 'held' : hold) return false;

  await tx
    .update(identityLinks)
    .set({ accessRevokedAt: sql`now()` })
    .where(eq(identityLinks.id, link.id));
  await tx
    .update(users)
    .set({ authVersion: sql`${users.authVersion} + 1` })
    .where(eq(users.id, link.userId));
  await revokeAllForUsersTx(tx, [link.userId]);
  await tx.delete(identityRevocationHolds).where(eq(identityRevocationHolds.linkId, link.id));
  await writeAuditTx(tx, {
    actorUserId: context.actorUserId,
    action: 'sso.revoke',
    entityType: 'user',
    entityId: link.userId,
    metadata: { via: context.via },
  });
  return true;
}

/**
 * Users whose link is revoked and who still have a live session — one that slipped through between
 * the revocation and a sign-in the lock could not stop (a session of a path that does not lock the
 * account, see the exception in `auth/sessions.ts`). Only those are listed, so a quiet pass locks
 * nobody.
 */
export async function usersWithSessionsOnRevokedLinks(issuer: string): Promise<string[]> {
  const result = await db.execute<{ user_id: string }>(sql`
    SELECT l.user_id
      FROM identity_links l
     WHERE l.issuer = ${issuer}
       AND l.access_revoked_at IS NOT NULL
       AND (
         EXISTS (
           SELECT 1 FROM portal_sessions s
            WHERE s.user_id = l.user_id AND s.revoked_at IS NULL
              AND s.idle_expires_at > now()
              AND (s.absolute_expires_at IS NULL OR s.absolute_expires_at > now())
         )
         OR EXISTS (
           SELECT 1 FROM refresh_sessions r
            WHERE r.user_id = l.user_id AND r.revoked_at IS NULL AND r.expires_at > now()
         )
       )
     ORDER BY l.user_id
  `);
  return result.rows.map((row) => row.user_id);
}

/** Ends the sessions that slipped through on a revoked link; `false` when none is left by now. */
export async function sweepRevokedLinkSessionsTx(tx: Tx, userId: string): Promise<boolean> {
  const [locked] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .for('update');
  if (!locked) return false;
  const [stillRevoked] = await tx
    .select({ id: identityLinks.id })
    .from(identityLinks)
    .where(
      and(eq(identityLinks.userId, userId), sql`${identityLinks.accessRevokedAt} IS NOT NULL`),
    );
  if (!stillRevoked) return false;
  const [live] = await tx
    .select({ id: portalSessions.id })
    .from(portalSessions)
    .where(
      and(
        eq(portalSessions.userId, userId),
        sql`${portalSessions.revokedAt} IS NULL AND ${portalSessions.idleExpiresAt} > now()`,
      ),
    )
    .limit(1);
  const [liveRefresh] = live
    ? [undefined]
    : await tx
        .select({ id: refreshSessions.id })
        .from(refreshSessions)
        .where(
          and(
            eq(refreshSessions.userId, userId),
            sql`${refreshSessions.revokedAt} IS NULL AND ${refreshSessions.expiresAt} > now()`,
          ),
        )
        .limit(1);
  if (!live && !liveRefresh) return false;
  await tx
    .update(users)
    .set({ authVersion: sql`${users.authVersion} + 1` })
    .where(eq(users.id, userId));
  await revokeAllForUsersTx(tx, [userId]);
  await writeAuditTx(tx, {
    actorUserId: null,
    action: 'sso.revoke',
    entityType: 'user',
    entityId: userId,
    metadata: { via: 'sweep' satisfies RevokeVia },
  });
  return true;
}

/** Lifts the revocation of a link whose person is back among the enabled members. */
export async function restoreLinkTx(
  tx: Tx,
  link: { id: string; userId: string },
  via: 'kc_sync' | 'login' = 'kc_sync',
): Promise<boolean> {
  const [lifted] = await tx
    .update(identityLinks)
    .set({ accessRevokedAt: null })
    .where(and(eq(identityLinks.id, link.id), sql`${identityLinks.accessRevokedAt} IS NOT NULL`))
    .returning({ id: identityLinks.id });
  if (!lifted) return false;
  await writeAuditTx(tx, {
    actorUserId: null,
    action: 'sso.restore',
    entityType: 'user',
    entityId: link.userId,
    metadata: { via },
  });
  return true;
}

// ── Password sign-in under D7 ──

/**
 * Refuses a password sign-in of an account whose link su10 revoked (owner decision D7). Runs inside
 * the sign-in transaction right after the account row is taken `FOR SHARE`, so it reads the mark
 * under the lock a revocation needs — see `revokeLinkTx`. Enforced only while the group sync is
 * configured: without it the marks are stale, nothing lifts them, and a stale mark must not lock
 * somebody out of the portal (plan, rollback of su10).
 */
export async function assertPasswordSignInAllowedTx(tx: Tx, userId: string): Promise<void> {
  if (!config.sso.sync.enabled) return;
  const [link] = await tx
    .select({ accessRevokedAt: identityLinks.accessRevokedAt })
    .from(identityLinks)
    .where(eq(identityLinks.userId, userId));
  if (link?.accessRevokedAt) {
    throw new AppError(403, SSO_ACCESS_REVOKED_ERROR_CODE, SSO_ACCESS_REVOKED_MESSAGE);
  }
}

import { and, asc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import type { IdentitySyncCountsDto } from '@technic/contracts';
import { db, pool } from '../../db/client';
import { identityLinks, identityRequests, identityRevocationHolds, users } from '../../db/schema';
import { writeAuditTx } from '../../lib/audit';
import { AppError } from '../../lib/errors';
import { pgErrorOf } from '../../lib/pg-error';
import { logger } from '../../logger';
import type { KcMember } from './kc-admin';
import {
  findAutoLinkTarget,
  linkAccountTx,
  unlinkAccountTx,
  memberFullName,
  normalizeEmail,
  restoreLinkTx,
  revokeLinkTx,
  sweepRevokedLinkSessionsTx,
  usersWithSessionsOnRevokedLinks,
} from './identity-links';

/**
 * The apply phase of the su10 group sync (ADR 0266, stage 2; plan sections 5 and A5): what the
 * result of a COMPLETE read of the access group does to links, requests and sessions.
 *
 * **The read is not here.** `sync-runner.ts` reads every page of the group first, holding no
 * database client, and calls this only with a finished list. A failed or partial read never gets
 * here, which is the whole guarantee that an Admin API outage changes nothing. An HTTP wait must
 * never hold a pool client (A5): the pool has ten.
 *
 * **One pass at a time, across instances.** A session-level advisory lock on one dedicated client
 * (`acquireSyncLock`); a busy lock means another instance is applying, and this pass is skipped.
 * Inside, every account is its own short transaction, so nothing here holds a lock across accounts.
 *
 * **Idempotent.** A repeated pass with the same members writes nothing new: links, requests and
 * revocations are all guarded by the state they check, and the quiet pass counts zero.
 */

/**
 * First half of the `(int, int)` advisory lock key: 266 is the ADR. The second half is a hash of the
 * issuer, because everything a pass reads and writes is scoped by it — passes for two realms (a realm
 * change, or two test files sharing a database) have nothing to wait for and must not skip each other.
 */
const LOCK_NAMESPACE = 266;

/** A pass revokes at most this many links on its own; more (and over 20 %) is held for a person. */
const BRAKE_MIN_LINKS = 5;
const BRAKE_SHARE = 0.2;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ApplyOutcome =
  { outcome: 'busy' } | { outcome: 'applied'; counts: IdentitySyncCountsDto };

export interface SyncLock {
  release: () => Promise<void>;
}

/**
 * Takes the session-level lock on a client of its own, or `null` when another instance holds it.
 *
 * A session lock belongs to the connection, so the client must go back to the pool only after the
 * unlock. When the unlock itself fails the client is destroyed instead of released: closing the
 * session is what frees the lock, and a pooled client with a stray lock would block every later pass
 * of this instance until it happened to be recycled.
 */
export async function acquireSyncLock(issuer: string): Promise<SyncLock | null> {
  const client = await pool.connect();
  let locked = false;
  try {
    const res = await client.query<{ ok: boolean }>(
      'SELECT pg_try_advisory_lock($1, hashtext($2)) AS ok',
      [LOCK_NAMESPACE, issuer],
    );
    locked = res.rows[0]?.ok === true;
  } catch (e) {
    client.release(e instanceof Error ? e : new Error(String(e)));
    throw e;
  }
  if (!locked) {
    client.release();
    return null;
  }
  return {
    release: async () => {
      try {
        await client.query('SELECT pg_advisory_unlock($1, hashtext($2))', [LOCK_NAMESPACE, issuer]);
        client.release();
      } catch (e) {
        client.release(e instanceof Error ? e : new Error(String(e)));
      }
    },
  };
}

function zeroCounts(): IdentitySyncCountsDto {
  return {
    created: 0,
    linked: 0,
    updated: 0,
    withdrawn: 0,
    revoked: 0,
    restored: 0,
    conflicts: 0,
    held: 0,
    failed: 0,
    failedPhases: [],
  };
}

/** The criteria of a request the cleanup may delete: nobody has looked at it, and it is not decided. */
function withdrawable(issuer: string) {
  return and(
    eq(identityRequests.issuer, issuer),
    eq(identityRequests.status, 'pending'),
    eq(identityRequests.origin, 'kc_sync'),
    isNull(identityRequests.firstSeenAt),
    isNull(identityRequests.decidedBy),
    isNull(identityRequests.autoLinkBlockedAt),
  );
}

/**
 * Whether a pass over this read would DESTROY anything on the strength of a person's absence: revoke
 * a live, unheld link, or withdraw an unseen request, whose `sub` is not among the enabled members.
 * A plain read with no lock, asked BEFORE the lock is taken: the runner reads the group a second
 * time only when the answer is yes (`applyAccessSync`, `confirm`).
 */
export async function needsConfirmation(
  issuer: string,
  members: readonly KcMember[],
): Promise<boolean> {
  const present = enabledSubjects(members);
  const links = await db
    .select({ subject: identityLinks.subject })
    .from(identityLinks)
    .innerJoin(users, eq(users.id, identityLinks.userId))
    .leftJoin(identityRevocationHolds, eq(identityRevocationHolds.linkId, identityLinks.id))
    .where(
      and(
        eq(identityLinks.issuer, issuer),
        isNull(users.deletedAt),
        isNull(identityLinks.accessRevokedAt),
        isNull(identityRevocationHolds.linkId),
      ),
    );
  if (links.some((row) => !present.has(row.subject))) return true;
  const requests = await db
    .select({ subject: identityRequests.subject })
    .from(identityRequests)
    .where(withdrawable(issuer));
  return requests.some((row) => !present.has(row.subject));
}

/** Whether «Применить отзыв» would revoke a held link on this read (same reason as above). */
export async function hasHeldAbsent(
  issuer: string,
  members: readonly KcMember[],
): Promise<boolean> {
  const present = enabledSubjects(members);
  const rows = await db
    .select({ subject: identityLinks.subject })
    .from(identityRevocationHolds)
    .innerJoin(identityLinks, eq(identityLinks.id, identityRevocationHolds.linkId))
    .where(and(eq(identityRevocationHolds.state, 'held'), eq(identityLinks.issuer, issuer)));
  return rows.some((row) => !present.has(row.subject));
}

/**
 * The result of a complete read of the access group, applied under the lock.
 *
 * `confirm` is a SECOND complete read, made by the caller when the first one would revoke or withdraw someone:
 * Keycloak pages by offset, so a member removed from the group while the pages are read can shift
 * a neighbour out of every page and make a present person look absent. A link is revoked only when
 * its person is absent from BOTH reads; one that is in either is left for the next pass to judge.
 */
export async function applyAccessSync(
  issuer: string,
  members: readonly KcMember[],
  confirm?: readonly KcMember[],
): Promise<ApplyOutcome> {
  const lock = await acquireSyncLock(issuer);
  if (!lock) return { outcome: 'busy' };
  try {
    return { outcome: 'applied', counts: await applyLocked(issuer, members, confirm) };
  } finally {
    await lock.release();
  }
}

interface NormalizedMember {
  id: string;
  email: string;
  fullName: string;
  enabled: boolean;
  emailVerified: boolean;
}

function normalizeMembers(members: readonly KcMember[]): NormalizedMember[] {
  const result: NormalizedMember[] = [];
  let skipped = 0;
  for (const member of members) {
    // The `sub` is the link key and a column of type uuid: a member without one cannot be linked.
    if (!UUID_RE.test(member.id)) {
      skipped += 1;
      continue;
    }
    result.push({
      id: member.id.toLowerCase(),
      email: normalizeEmail(member.email),
      fullName: memberFullName(member),
      enabled: member.enabled,
      emailVerified: member.emailVerified,
    });
  }
  if (skipped > 0) logger.warn({ skipped }, 'Сверка su10: участники группы без UUID пропущены');
  return result;
}

/** What an error may say about itself in the log: its class and codes, never a message or a body. */
function errorDetails(e: unknown): Record<string, unknown> {
  const pg = pgErrorOf(e);
  return {
    name: e instanceof Error ? e.name : 'error',
    ...(pg ? { code: pg.code, constraint: pg.constraint, table: pg.table } : {}),
    ...(e instanceof AppError ? { code: e.code } : {}),
  };
}

/**
 * Runs one account's — or one phase's — work so that its failure is a log line and not the end of
 * the pass. A constraint nobody foresaw on one person's row must not stop the revocation of the
 * others: before this, the first error aborted the whole pass and D7 with it, every five minutes,
 * until somebody noticed. The line names the phase and the ids and what the database said by code
 * and constraint, never by message (a message may carry the offending row).
 */
async function attempt(
  counts: IdentitySyncCountsDto,
  phase: string,
  refs: { userId?: string; linkId?: string; subject?: string },
  run: () => Promise<void>,
): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (e) {
    // Counted, and named in the result: a pass with a failure is not a successful pass, and the
    // runner reports it as failed (`failed` and `failedPhases` of `IdentitySyncCountsDto`).
    counts.failed += 1;
    if (!counts.failedPhases.includes(phase)) counts.failedPhases.push(phase);
    logger.warn(
      { phase, ...refs, ...errorDetails(e) },
      'Сверка su10: сбой на одной записи, проход продолжается',
    );
    return false;
  }
}

async function applyLocked(
  issuer: string,
  rawMembers: readonly KcMember[],
  confirm?: readonly KcMember[],
): Promise<IdentitySyncCountsDto> {
  const counts = zeroCounts();
  const members = normalizeMembers(rawMembers);
  const enabled = members.filter((m) => m.enabled);
  const enabledIds = new Set(enabled.map((m) => m.id));
  const memberById = new Map(members.map((m) => [m.id, m]));
  // Who counts as present: in either read (only the first when no second was made). A person who is
  // in the second read only was shifted out of the first by the paging, and neither revoking them nor
  // deleting their request nor marking them «not in the group» would be true.
  const present = new Set([...enabledIds, ...(confirm ? enabledSubjects(confirm) : [])]);

  // The order is the order of consequence: what keeps access closed comes first, so a failure in
  // the bookkeeping that follows (requests, hints) cannot delay a revocation — and every phase and
  // every account inside it is guarded on its own (`attempt`).
  await attempt(counts, 'refresh_links', {}, () =>
    refreshLinksInGroup(issuer, enabledIds, memberById, counts),
  );
  // Fail closed: a pass whose revocation phase failed does not clean up either.
  let suspicious = true;
  await attempt(counts, 'revoke', {}, async () => {
    suspicious = await revokeOutsideGroup(issuer, enabledIds, present, counts);
  });
  await attempt(counts, 'members', {}, () => processUnlinkedMembers(issuer, enabled, counts));
  // The cleanup of requests stays suspended while ANY link of the issuer is held, not for one pass
  // only: a hold means the group is not to be trusted yet, and the requests it would delete are the
  // ones nobody has looked at (ADR 0266, decision 7).
  if (!suspicious && !(await anyHeld(issuer))) {
    await attempt(counts, 'withdraw', {}, () => withdrawGoneRequests(issuer, present, counts));
  }
  await attempt(counts, 'in_group', {}, () => refreshInGroup(issuer, present));
  await attempt(counts, 'sweep', {}, () => sweepSessionsOfRevokedLinks(issuer, counts));

  counts.held = await heldCount(issuer);
  return counts;
}

async function heldCount(issuer: string): Promise<number> {
  const [held] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(identityRevocationHolds)
    .innerJoin(identityLinks, eq(identityLinks.id, identityRevocationHolds.linkId))
    .where(and(eq(identityRevocationHolds.state, 'held'), eq(identityLinks.issuer, issuer)));
  return held?.n ?? 0;
}

async function anyHeld(issuer: string): Promise<boolean> {
  return (await heldCount(issuer)) > 0;
}

// ── Links of people who are in the group ──

async function refreshLinksInGroup(
  issuer: string,
  enabledIds: ReadonlySet<string>,
  memberById: ReadonlyMap<string, NormalizedMember>,
  counts: IdentitySyncCountsDto,
): Promise<void> {
  const links = await db
    .select({
      id: identityLinks.id,
      userId: identityLinks.userId,
      subject: identityLinks.subject,
      accessRevokedAt: identityLinks.accessRevokedAt,
      kcEmail: identityLinks.kcEmail,
      kcFullName: identityLinks.kcFullName,
      kcEnabled: identityLinks.kcEnabled,
    })
    .from(identityLinks)
    .innerJoin(users, eq(users.id, identityLinks.userId))
    // A link to an archived account counts as absent (archive removes it; a stray one is ignored).
    .where(and(eq(identityLinks.issuer, issuer), isNull(users.deletedAt)));

  for (const link of links) {
    const member = memberById.get(link.subject);
    if (!member) continue;
    // The su10 view of the person (owner decision D5) follows su10, including a person who is in the
    // group but disabled: the card should say what su10 says. A write only when something differs.
    if (
      link.kcEmail !== member.email ||
      link.kcFullName !== member.fullName ||
      link.kcEnabled !== member.enabled
    ) {
      await attempt(counts, 'refresh_view', { linkId: link.id }, async () => {
        await db
          .update(identityLinks)
          .set({ kcEmail: member.email, kcFullName: member.fullName, kcEnabled: member.enabled })
          .where(eq(identityLinks.id, link.id));
      });
    }
  }

  // «Seen» for everyone in the group in one statement: a write per link every five minutes is noise.
  if (enabledIds.size > 0) {
    await db
      .update(identityLinks)
      .set({ kcSeenAt: sql`now()` })
      .where(
        and(eq(identityLinks.issuer, issuer), inArray(identityLinks.subject, [...enabledIds])),
      );
  }

  // The membership of a held or dismissed link changed — the person is back — so the brake's record
  // of it ends. A later disappearance is judged afresh.
  const returning = links.filter((l) => enabledIds.has(l.subject)).map((l) => l.id);
  if (returning.length > 0) {
    await db
      .delete(identityRevocationHolds)
      .where(inArray(identityRevocationHolds.linkId, returning));
  }

  // Back among the enabled members: lift the revocation (owner decision D7), one account at a time.
  for (const link of links) {
    if (!enabledIds.has(link.subject) || !link.accessRevokedAt) continue;
    await attempt(counts, 'restore', { linkId: link.id, userId: link.userId }, async () => {
      const lifted = await db.transaction((tx) => restoreLinkTx(tx, link));
      if (lifted) counts.restored += 1;
    });
  }
}

// ── Enabled members without a link ──

async function processUnlinkedMembers(
  issuer: string,
  enabled: readonly NormalizedMember[],
  counts: IdentitySyncCountsDto,
): Promise<void> {
  const linked = new Set(
    (
      await db
        .select({ subject: identityLinks.subject })
        .from(identityLinks)
        .innerJoin(users, eq(users.id, identityLinks.userId))
        .where(and(eq(identityLinks.issuer, issuer), isNull(users.deletedAt)))
    ).map((row) => row.subject),
  );
  const requests = new Map(
    (await db.select().from(identityRequests).where(eq(identityRequests.issuer, issuer))).map(
      (row) => [row.subject, row],
    ),
  );

  for (const member of enabled) {
    if (linked.has(member.id)) continue;
    await attempt(counts, 'member', { subject: member.id }, () =>
      processUnlinkedMember(issuer, member, requests.get(member.id), counts),
    );
  }
}

type RequestRow = typeof identityRequests.$inferSelect;

async function processUnlinkedMember(
  issuer: string,
  member: NormalizedMember,
  existing: RequestRow | undefined,
  counts: IdentitySyncCountsDto,
): Promise<void> {
  let request = existing;

  // Two loose ends the sync can close. (1) A link to an ARCHIVED account (one archived by a path that
  // does not release the link) counts as absent everywhere, yet its row still holds the `sub`: no new
  // link can be made and the request cannot move. It is released here, like an archive would have.
  // (2) A request that says `linked` for a person with no link at all: nothing could act on it (the
  // sync skips requests that are not pending and no route takes one), so it goes back to `pending`.
  const healed = await db.transaction(async (tx) => {
    const [stray] = await tx
      .select({ userId: identityLinks.userId, deletedAt: users.deletedAt })
      .from(identityLinks)
      .innerJoin(users, eq(users.id, identityLinks.userId))
      .where(and(eq(identityLinks.issuer, issuer), eq(identityLinks.subject, member.id)));
    if (stray) {
      // A live account holds it: not a loose end (the caller only comes here for links of archived
      // accounts, but a link made since must not be touched).
      if (!stray.deletedAt) return 'live' as const;
      await unlinkAccountTx(tx, stray.userId, {
        actorUserId: null,
        via: 'heal',
        block: false,
        endSessions: false,
      });
      return 'released' as const;
    }
    if (request?.status !== 'linked') return 'none' as const;
    const rows = await tx
      .update(identityRequests)
      .set({ status: 'pending', linkedUserId: null, decidedBy: null, decidedAt: null })
      .where(and(eq(identityRequests.id, request.id), eq(identityRequests.status, 'linked')))
      .returning({ id: identityRequests.id });
    return rows.length > 0 ? ('reopened' as const) : ('live' as const);
  });
  if (healed === 'live') return;
  if (healed !== 'none') {
    counts.updated += 1;
    const [fresh] = await db
      .select()
      .from(identityRequests)
      .where(and(eq(identityRequests.issuer, issuer), eq(identityRequests.subject, member.id)));
    request = fresh;
  }

  // Rejected requests are the administrator's word: untouched.
  if (request && request.status !== 'pending') return;

  const mayAutoLink =
    !request || (request.decidedBy === null && request.autoLinkBlockedAt === null);
  let conflictUserId: string | null = null;
  if (mayAutoLink) {
    const target = await findAutoLinkTarget(db, issuer, member.email, member.emailVerified);
    if (target.kind === 'link') {
      const result = await db.transaction((tx) =>
        linkAccountTx(tx, {
          issuer,
          subject: member.id,
          userId: target.userId,
          source: 'email',
          actorUserId: null,
          via: 'kc_sync',
          guard: 'auto',
          requireActive: true,
          view: { email: member.email, fullName: member.fullName, enabled: true },
          seed: { origin: 'kc_sync', inGroup: true },
        }),
      );
      if (result.ok) {
        counts.linked += 1;
        return;
      }
      // Lost a race (the account was archived or linked, the request decided): fall through and
      // let the request be written or refreshed as pending; the next pass decides again.
    } else if (target.kind === 'conflict') {
      conflictUserId = target.userId;
    }
  }

  if (request) {
    if (request.email !== member.email || request.fullName !== member.fullName) {
      await db
        .update(identityRequests)
        .set({ email: member.email, fullName: member.fullName })
        .where(and(eq(identityRequests.id, request.id), eq(identityRequests.status, 'pending')));
      counts.updated += 1;
    }
    return;
  }

  const created = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(identityRequests)
      .values({
        issuer,
        subject: member.id,
        email: member.email,
        fullName: member.fullName,
        origin: 'kc_sync',
      })
      // A parallel writer (a sign-in of the same person) is not an error: its row stands.
      .onConflictDoNothing()
      .returning({ id: identityRequests.id });
    if (!row) return null;
    if (conflictUserId) {
      // The audit row names the account the address points at, so the administrator reading it
      // can open the card that already carries another su10 identity.
      await writeAuditTx(tx, {
        actorUserId: null,
        action: 'sso.link_conflict',
        entityType: 'user',
        entityId: conflictUserId,
        metadata: { subject: member.id, requestId: row.id },
      });
      counts.conflicts += 1;
    }
    await writeAuditTx(tx, {
      actorUserId: null,
      action: 'sso.request.create',
      entityType: 'identity_request',
      entityId: row.id,
      metadata: { origin: 'kc_sync', subject: member.id },
    });
    return row.id;
  });
  if (created) counts.created += 1;
}

// ── Links of people who are not (D7, the brake) ──

/**
 * Revokes the links whose person is outside the group (not a member, or disabled there — plan A10),
 * unless the brake holds the pass. Returns whether the pass was «suspicious», which also stops the
 * withdraw cleanup.
 *
 * The brake: a pass that would newly revoke more than five links AND more than 20 % of the live
 * links, or that reads an empty group while live links exist. An empty or re-created group is also a
 * «complete successful read», and applying it would cut every linked employee off, password
 * included, in one pass. The links of such a pass go to the held set; later passes skip those and
 * act on everybody else, so one held event freezes nobody else.
 */
async function revokeOutsideGroup(
  issuer: string,
  enabledIds: ReadonlySet<string>,
  present: ReadonlySet<string>,
  counts: IdentitySyncCountsDto,
): Promise<boolean> {
  const links = await db
    .select({
      id: identityLinks.id,
      userId: identityLinks.userId,
      subject: identityLinks.subject,
      accessRevokedAt: identityLinks.accessRevokedAt,
      held: identityRevocationHolds.state,
    })
    .from(identityLinks)
    .innerJoin(users, eq(users.id, identityLinks.userId))
    .leftJoin(identityRevocationHolds, eq(identityRevocationHolds.linkId, identityLinks.id))
    .where(and(eq(identityLinks.issuer, issuer), isNull(users.deletedAt)))
    .orderBy(asc(identityLinks.userId));

  const live = links.filter((l) => !l.accessRevokedAt);
  // Absent from every read made, and not held: a person in the second read only is not revoked now.
  const candidates = live.filter((l) => !present.has(l.subject) && !l.held);
  const emptyGroup = enabledIds.size === 0 && live.length > 0;
  const mass = candidates.length > BRAKE_MIN_LINKS && candidates.length > live.length * BRAKE_SHARE;

  if (emptyGroup || mass) {
    if (candidates.length > 0) {
      await db
        .insert(identityRevocationHolds)
        .values(
          candidates.map((l) => ({
            linkId: l.id,
            reason: emptyGroup ? ('empty_group' as const) : ('mass' as const),
          })),
        )
        .onConflictDoNothing();
    }
    logger.warn(
      { held: candidates.length, live: live.length, reason: emptyGroup ? 'empty_group' : 'mass' },
      'Сверка su10: отзыв доступа придержан до решения администратора',
    );
    return true;
  }

  // Ascending `user_id`, one short transaction each: the order the scope-change paths use, so two
  // of them never wait for each other in a cycle.
  for (const link of candidates) {
    await attempt(counts, 'revoke_link', { userId: link.userId, linkId: link.id }, async () => {
      const revoked = await db.transaction((tx) =>
        revokeLinkTx(tx, link, { actorUserId: null, via: 'kc_sync', requireHeld: false }),
      );
      if (revoked) counts.revoked += 1;
    });
  }
  return false;
}

// ── Requests of people who left the group ──

/**
 * Deletes requests nobody has looked at that su10 withdrew: still pending, found by the sync,
 * never signed in with, whose `sub` is not among the enabled members (access was granted and
 * revoked before anybody sorted it out). Never a request with a sign-in, a decision or an unlink's
 * block: deleting such a request would let the next e-mail auto-link undo the administrator.
 */
async function withdrawGoneRequests(
  issuer: string,
  enabledIds: ReadonlySet<string>,
  counts: IdentitySyncCountsDto,
): Promise<void> {
  const untouched = and(
    withdrawable(issuer),
    enabledIds.size > 0 ? notInArray(identityRequests.subject, [...enabledIds]) : undefined,
  );
  const candidates = await db
    .select({ id: identityRequests.id })
    .from(identityRequests)
    .where(untouched)
    .orderBy(asc(identityRequests.id));
  for (const candidate of candidates) {
    await attempt(counts, 'withdraw_request', {}, async () => {
      const withdrawn = await db.transaction(async (tx) => {
        // The same predicates again: an administrator may have decided it since the list was read.
        const [row] = await tx
          .delete(identityRequests)
          .where(and(eq(identityRequests.id, candidate.id), untouched))
          .returning({ id: identityRequests.id, subject: identityRequests.subject });
        if (!row) return false;
        await writeAuditTx(tx, {
          actorUserId: null,
          action: 'sso.request.withdraw',
          entityType: 'identity_request',
          entityId: row.id,
          metadata: { subject: row.subject },
        });
        return true;
      });
      if (withdrawn) counts.withdrawn += 1;
    });
  }
}

/** `in_group` of every request, so the tab's badge counts only people su10 still lets in. */
async function refreshInGroup(issuer: string, enabledIds: ReadonlySet<string>): Promise<void> {
  const ids = [...enabledIds];
  if (ids.length > 0) {
    await db
      .update(identityRequests)
      .set({ inGroup: true })
      .where(
        and(
          eq(identityRequests.issuer, issuer),
          eq(identityRequests.inGroup, false),
          inArray(identityRequests.subject, ids),
        ),
      );
  }
  await db
    .update(identityRequests)
    .set({ inGroup: false })
    .where(
      and(
        eq(identityRequests.issuer, issuer),
        eq(identityRequests.inGroup, true),
        ids.length > 0 ? notInArray(identityRequests.subject, ids) : undefined,
      ),
    );
}

async function sweepSessionsOfRevokedLinks(
  issuer: string,
  counts: IdentitySyncCountsDto,
): Promise<void> {
  for (const userId of await usersWithSessionsOnRevokedLinks(issuer)) {
    await attempt(counts, 'sweep_user', { userId }, async () => {
      const swept = await db.transaction((tx) => sweepRevokedLinkSessionsTx(tx, userId));
      if (swept) counts.revoked += 1;
    });
  }
}

// ── The brake's two buttons ──

/**
 * The `sub` of every ENABLED member in the result of a complete read, in the form the links are
 * keyed by (lower-case UUID). Shared by a pass and by «Применить отзыв», which must agree on who
 * counts as «in the group».
 */
export function enabledSubjects(members: readonly KcMember[]): Set<string> {
  return new Set(
    normalizeMembers(members)
      .filter((m) => m.enabled)
      .map((m) => m.id),
  );
}

/**
 * «Применить отзыв»: revokes the links the brake held — judged against a FRESH, complete read of
 * the group, which the caller makes first and passes in (`members`). A held link whose person is
 * absent from that read is revoked; one whose person is back among the enabled members is released
 * instead (its hold row goes, nothing is revoked): the administrator pressed the button on what the
 * banner showed minutes ago, and the group may have been put right since. A failed read never gets
 * here, so it applies nothing.
 *
 * Under the same lock as a pass (a pass and an apply must not both walk the held set). `busy` — a
 * pass is running; the caller asks the administrator to retry in a minute.
 */
export async function applyHeldRevocations(
  actorUserId: string,
  issuer: string,
  members: readonly KcMember[],
  confirm?: readonly KcMember[],
): Promise<{ outcome: 'busy' } | { outcome: 'applied'; count: number; released: number }> {
  const lock = await acquireSyncLock(issuer);
  if (!lock) return { outcome: 'busy' };
  try {
    // Present in either read — the paging argument of `applyAccessSync`.
    const present = new Set([
      ...enabledSubjects(members),
      ...(confirm ? enabledSubjects(confirm) : []),
    ]);
    const held = await db
      .select({
        id: identityLinks.id,
        userId: identityLinks.userId,
        subject: identityLinks.subject,
      })
      .from(identityRevocationHolds)
      .innerJoin(identityLinks, eq(identityLinks.id, identityRevocationHolds.linkId))
      .where(and(eq(identityRevocationHolds.state, 'held'), eq(identityLinks.issuer, issuer)))
      .orderBy(asc(identityLinks.userId));
    let count = 0;
    let released = 0;
    for (const link of held) {
      if (present.has(link.subject)) {
        const gone = await db
          .delete(identityRevocationHolds)
          .where(
            and(
              eq(identityRevocationHolds.linkId, link.id),
              eq(identityRevocationHolds.state, 'held'),
            ),
          )
          .returning({ linkId: identityRevocationHolds.linkId });
        released += gone.length;
        continue;
      }
      const revoked = await db.transaction((tx) =>
        revokeLinkTx(tx, link, { actorUserId, via: 'hold_apply', requireHeld: true }),
      );
      if (revoked) count += 1;
    }
    return { outcome: 'applied', count, released };
  } finally {
    await lock.release();
  }
}

/**
 * «Отклонить»: the held links stay unrevoked until their membership changes again — the pass that
 * sees the person back deletes the row, and a later disappearance is judged afresh.
 */
export async function dismissHeldRevocations(actorUserId: string, issuer: string): Promise<number> {
  return db.transaction(async (tx) => {
    const dismissed = await tx
      .update(identityRevocationHolds)
      .set({ state: 'dismissed', decidedBy: actorUserId, decidedAt: sql`now()` })
      .where(
        and(
          eq(identityRevocationHolds.state, 'held'),
          inArray(
            identityRevocationHolds.linkId,
            tx
              .select({ id: identityLinks.id })
              .from(identityLinks)
              .where(eq(identityLinks.issuer, issuer)),
          ),
        ),
      )
      .returning({ linkId: identityRevocationHolds.linkId });
    if (dismissed.length === 0) return 0;
    const links = await tx
      .select({ userId: identityLinks.userId })
      .from(identityLinks)
      .where(
        inArray(
          identityLinks.id,
          dismissed.map((d) => d.linkId),
        ),
      )
      .orderBy(asc(identityLinks.userId));
    for (const link of links) {
      await writeAuditTx(tx, {
        actorUserId,
        action: 'sso.hold_dismiss',
        entityType: 'user',
        entityId: link.userId,
        metadata: {},
      });
    }
    return dismissed.length;
  });
}

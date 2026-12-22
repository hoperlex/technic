import { and, eq, isNull, sql } from 'drizzle-orm';
import { isPersonScopedRole } from '@technic/contracts';
import { config } from '../../config';
import { db } from '../../db/client';
import { identityLinks, identityRequests, persons, users } from '../../db/schema';
import { issueSsoSession } from '../../auth/sessions';
import type { IssuedPortalSession } from '../../auth/portal-sessions';
import { writeAuditTx } from '../../lib/audit';
import { findAutoLinkTarget, linkAccountTx, restoreLinkTx } from './identity-links';

/**
 * What the callback does with a verified su10 identity (ADR 0266, stage 3; plan §6): finds or makes
 * the link, applies the portal's own checks, and opens the session. The HTTP side (cookies,
 * redirects, the tokens) is `routes/oidc.ts`; everything here is the database and decides one of
 * four outcomes.
 *
 * **Auto-link is the sync's rule, not a copy of it.** `findAutoLinkTarget` and `linkAccountTx` are
 * the functions the group sync calls, and the rule lives there alone: a VERIFIED address (here the
 * token's `email_verified` claim is the flag), exactly one ACTIVE non-archived account with the same
 * `lower(trim(email))`, never an account that holds `users.manage`, no administrator decision on the
 * request, no unlink block (plan A6, owner's decision of 21.12.2026). Anything else is a pending
 * request, not a refusal: a person who typed somebody else's address into a realm that does not
 * verify it takes nobody's portal account and waits for the administrator.
 *
 * **Every refusal lands on a page that does not bounce back to su10** (`/no-access`,
 * `/access-requested`, `/login?sso_error=driver_closed`): the person's su10 session is alive, and a
 * redirect to the login entry would send them in a circle.
 */

export interface VerifiedIdentity {
  subject: string;
  email: string;
  emailVerified: boolean;
  fullName: string;
  sid: string | null;
}

export type SignInOutcome =
  | { kind: 'session'; session: IssuedPortalSession; userId: string }
  | { kind: 'no_access' }
  | { kind: 'access_requested' }
  | { kind: 'driver_closed' };

/** Thrown inside the session transaction when a state the pre-read saw has changed under the lock. */
class Refusal extends Error {
  constructor(readonly outcome: 'no_access' | 'driver_closed' | 'relink') {
    super(outcome);
  }
}

interface LinkedAccount {
  linkId: string;
  userId: string;
}

/** The link of this identity, when its account is alive. A link to an archived account is absent. */
async function findLink(issuer: string, subject: string): Promise<LinkedAccount | null> {
  const [row] = await db
    .select({ linkId: identityLinks.id, userId: identityLinks.userId })
    .from(identityLinks)
    .innerJoin(users, eq(users.id, identityLinks.userId))
    .where(
      and(
        eq(identityLinks.issuer, issuer),
        eq(identityLinks.subject, subject),
        isNull(users.deletedAt),
      ),
    );
  return row ?? null;
}

export interface SignInInput {
  identity: VerifiedIdentity;
  refreshToken: string;
  idToken: string | null;
  ctx: { ip?: string; userAgent?: string };
  /** The session cookie the browser held: revoked by the new session (fixation). */
  replacesSessionToken: string | null;
}

export async function signInWithIdentity(input: SignInInput): Promise<SignInOutcome> {
  const issuer = config.sso.oidc.issuer;
  const { identity } = input;

  let link = await findLink(issuer, identity.subject);
  if (!link) {
    const resolved = await resolveWithoutLink(issuer, identity);
    if (resolved.kind !== 'linked') return resolved;
    link = resolved.link;
  }
  return openSession(issuer, link, input, true);
}

type Resolved =
  { kind: 'linked'; link: LinkedAccount } | { kind: 'no_access' } | { kind: 'access_requested' };

/** No link: the e-mail auto-link, or a request for the administrator (prompt §3.2). */
async function resolveWithoutLink(issuer: string, identity: VerifiedIdentity): Promise<Resolved> {
  const [request] = await db
    .select()
    .from(identityRequests)
    .where(
      and(eq(identityRequests.issuer, issuer), eq(identityRequests.subject, identity.subject)),
    );

  // Rejected is the administrator's word; only the administrator reopens it. The sign-in is still
  // noted, so the tab shows that the person tried.
  if (request?.status === 'rejected') {
    await touchRequest(request.id, identity);
    return { kind: 'no_access' };
  }

  const mayAutoLink =
    !request ||
    (request.status === 'pending' &&
      request.decidedBy === null &&
      request.autoLinkBlockedAt === null);
  let conflictUserId: string | null = null;
  if (mayAutoLink) {
    const target = await findAutoLinkTarget(
      db,
      issuer,
      identity.email.trim().toLowerCase(),
      identity.emailVerified,
    );
    if (target.kind === 'link') {
      const result = await db.transaction((tx) =>
        linkAccountTx(tx, {
          issuer,
          subject: identity.subject,
          userId: target.userId,
          source: 'email',
          actorUserId: null,
          via: 'login',
          guard: 'auto',
          requireActive: true,
          view: { email: identity.email, fullName: identity.fullName, enabled: true },
          seed: { origin: 'login', inGroup: true },
        }),
      );
      if (result.ok)
        return { kind: 'linked', link: { linkId: result.linkId, userId: target.userId } };
      // Lost a race (the account was archived or linked, the request decided): it is a request now.
    } else if (target.kind === 'conflict') {
      conflictUserId = target.userId;
    }
  }

  await upsertLoginRequest(issuer, identity, request?.id ?? null, conflictUserId);
  return { kind: 'access_requested' };
}

async function touchRequest(requestId: string, identity: VerifiedIdentity): Promise<void> {
  await db
    .update(identityRequests)
    .set({
      firstSeenAt: sql`coalesce(${identityRequests.firstSeenAt}, now())`,
      lastSeenAt: sql`now()`,
      // The person's current su10 view, so the administrator reads who is knocking, not who was.
      ...(identity.email ? { email: identity.email } : {}),
      ...(identity.fullName ? { fullName: identity.fullName } : {}),
    })
    .where(eq(identityRequests.id, requestId));
}

/**
 * The pending request of this sign-in: refreshed when it exists (the sync may have made it before
 * the person ever signed in), written when it does not. The insert tolerates a parallel writer — the
 * sync, or the same person in two tabs — and re-reads: the unique index decides, and the row that
 * won is the row to touch.
 */
async function upsertLoginRequest(
  issuer: string,
  identity: VerifiedIdentity,
  existingId: string | null,
  conflictUserId: string | null,
): Promise<void> {
  if (existingId) {
    await touchRequest(existingId, identity);
    return;
  }
  const created = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(identityRequests)
      .values({
        issuer,
        subject: identity.subject,
        email: identity.email,
        fullName: identity.fullName,
        origin: 'login',
        firstSeenAt: sql`now()`,
        lastSeenAt: sql`now()`,
      })
      .onConflictDoNothing()
      .returning({ id: identityRequests.id });
    if (!row) return null;
    if (conflictUserId) {
      await writeAuditTx(tx, {
        actorUserId: null,
        action: 'sso.link_conflict',
        entityType: 'user',
        entityId: conflictUserId,
        metadata: { subject: identity.subject, requestId: row.id },
      });
    }
    await writeAuditTx(tx, {
      actorUserId: null,
      action: 'sso.request.create',
      entityType: 'identity_request',
      entityId: row.id,
      metadata: { origin: 'login', subject: identity.subject },
    });
    return row.id;
  });
  if (created) return;
  const [winner] = await db
    .select({ id: identityRequests.id })
    .from(identityRequests)
    .where(
      and(eq(identityRequests.issuer, issuer), eq(identityRequests.subject, identity.subject)),
    );
  if (winner) await touchRequest(winner.id, identity);
}

/**
 * The session itself. The portal's own checks run INSIDE the sign-in transaction, after the account
 * row is held `FOR SHARE`: the pre-read that chose this path may be stale by now (an archive, a
 * deactivation, an unlink), and a revocation of access racing this sign-in must either wait for it —
 * and then end the session this inserts — or come first and be read here.
 */
async function openSession(
  issuer: string,
  link: LinkedAccount,
  input: SignInInput,
  mayRetry: boolean,
): Promise<SignInOutcome> {
  const { identity } = input;
  try {
    const session = await issueSsoSession(
      link.userId,
      {
        kcSubject: identity.subject,
        kcSid: identity.sid,
        refreshToken: input.refreshToken,
        idToken: input.idToken,
      },
      input.ctx,
      input.replacesSessionToken,
      async (tx) => {
        const [account] = await tx
          .select({
            isActive: users.isActive,
            deletedAt: users.deletedAt,
            role: users.role,
            personId: users.personId,
            personDeletedAt: persons.deletedAt,
          })
          .from(users)
          .leftJoin(persons, eq(persons.id, users.personId))
          .where(eq(users.id, link.userId));
        if (!account || account.deletedAt || !account.isActive) throw new Refusal('no_access');
        // A dismissed driver does not sign in (ADR 0102): the card was closed, the account was not
        // touched, and the su10 session of this person is perfectly alive.
        if (isPersonScopedRole(account.role) && (!account.personId || account.personDeletedAt)) {
          throw new Refusal('driver_closed');
        }

        // The request first, the link second: the order `linkAccountTx` takes them in.
        await tx
          .update(identityRequests)
          .set({
            firstSeenAt: sql`coalesce(${identityRequests.firstSeenAt}, now())`,
            lastSeenAt: sql`now()`,
          })
          .where(
            and(
              eq(identityRequests.issuer, issuer),
              eq(identityRequests.subject, identity.subject),
            ),
          );
        const [current] = await tx
          .select({
            id: identityLinks.id,
            userId: identityLinks.userId,
            accessRevokedAt: identityLinks.accessRevokedAt,
          })
          .from(identityLinks)
          .where(
            and(
              eq(identityLinks.issuer, issuer),
              eq(identityLinks.subject, identity.subject),
              eq(identityLinks.userId, link.userId),
            ),
          )
          .for('update');
        // Unlinked between the pre-read and the lock: the identity is nobody's again.
        if (!current) throw new Refusal('relink');
        // Owner decision D7: a token that carries the access role is the proof the person is back
        // in the group, so the mark is lifted now and not at the next sync.
        if (current.accessRevokedAt) await restoreLinkTx(tx, current, 'login');
        await tx
          .update(identityLinks)
          .set({
            lastLoginAt: sql`now()`,
            // Owner decision D5: su10's view of the person follows su10; the portal's own e-mail and
            // name are never overwritten.
            kcEnabled: true,
            kcSeenAt: sql`now()`,
            ...(identity.email ? { kcEmail: identity.email } : {}),
            ...(identity.fullName ? { kcFullName: identity.fullName } : {}),
          })
          .where(eq(identityLinks.id, current.id));
        await writeAuditTx(tx, {
          actorUserId: link.userId,
          action: 'sso.login',
          entityType: 'user',
          entityId: link.userId,
          metadata: { subject: identity.subject },
        });
      },
    );
    return { kind: 'session', session, userId: link.userId };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    if (error.outcome === 'relink') {
      // The link vanished under us. Resolve again from the top, once: the request path answers, or
      // the e-mail rule links the identity afresh.
      const resolved = await resolveWithoutLink(issuer, identity);
      if (resolved.kind !== 'linked') return resolved;
      return mayRetry
        ? openSession(issuer, resolved.link, input, false)
        : { kind: 'access_requested' };
    }
    return { kind: error.outcome };
  }
}

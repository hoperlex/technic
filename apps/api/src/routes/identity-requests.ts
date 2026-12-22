import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  IDENTITY_AUTO_DECIDED_BY,
  IDENTITY_EMAIL_TAKEN_ERROR_CODE,
  IDENTITY_LINK_CONFLICT_ERROR_CODE,
  IDENTITY_REQUEST_STATE_ERROR_CODE,
  IDENTITY_REQUEST_FILTERS,
  KC_SYNC_BUSY_ERROR_CODE,
  type IdentityEmailTakenDetailsDto,
  type IdentityHintMatch,
  type IdentityHoldActionResult,
  type IdentityHoldApplyResult,
  type IdentityHoldDto,
  type IdentityRequestActionResult,
  type IdentityRequestCreateUserResult,
  type IdentityRequestDto,
  type IdentityRequestFilter,
  type IdentityRequestListDto,
  type IdentityUnlinkResultDto,
  type IdentityUserHintDto,
  type MailOutcome,
  type Role,
} from '@technic/contracts';
import { requirePrincipal } from '../auth/plugin';
import { config } from '../config';
import { db } from '../db/client';
import {
  identityLinks,
  identityRequests,
  identityRevocationHolds,
  portalSessions,
  users,
} from '../db/schema';
import { writeAuditTx } from '../lib/audit';
import { err } from '../lib/errors';
import { createUserAccount, createUserBodySchema } from './users';
import { queueSsoAccessGranted } from '../services/sso/access-mail';
import { dismissHeldRevocations } from '../services/sso/access-sync';
import {
  linkAccountTx,
  normalizeEmail,
  unlinkAccountTx,
  type LinkRefusal,
} from '../services/sso/identity-links';
import { applyHeldOnDemand, syncAccessOnDemand } from '../services/sso/sync-runner';

/**
 * The admin side of the su10 single sign-on (ADR 0266, stage 2): the tab «Заявки на доступ», the
 * actions on a request, the brake's two buttons, and the unlink of an account.
 *
 * Every route is behind `users.manage` — the right that already means «manage accounts» — and the
 * cookie guard's CSRF check, and every state change writes its audit row in the same transaction.
 * The request list works without Keycloak: only `POST /identity-requests/sync` needs it.
 */

const idParams = z.object({ id: z.string().uuid() });

/**
 * The query and the body of this file's routes are validated by schemas that live HERE and not in
 * `packages/contracts`: the portal never validates them, and a module-level schema call in a
 * contracts module the entry chunk reaches costs first-screen bytes. The shapes the portal needs are
 * the plain types `IdentityRequestListQuery` and `IdentityRequestLinkInput` in `sso.ts`. The body of
 * «Создать пользователя» is `createUserBodySchema` of `routes/users.ts` itself — the one schema of
 * the account form, the driver's person fields included, not a copy of it.
 */
const identityRequestListQuerySchema = z
  .object({ status: z.enum(IDENTITY_REQUEST_FILTERS).default('pending') })
  .strict();
const identityRequestLinkSchema = z.object({ userId: z.string().uuid() }).strict();

/**
 * Shortest e-mail local part that still counts as a hint. A shorter one («ivn», «a.b») matches half
 * the company and drowns the matches that mean something.
 */
const HINT_LOCAL_PART_MIN = 4;

/** The temporary password of an account created from a request stops working after this long. */
const TEMP_PASSWORD_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** «Похожий пользователь»: more than a handful is a list nobody reads. */
const HINTS_PER_REQUEST = 5;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type RequestRow = typeof identityRequests.$inferSelect;

/**
 * The realm the portal is set up for. The tab lists only its requests and holds: a request of an
 * earlier realm (the issuer was changed) is history, not work. Without a configured issuer there is
 * nothing to narrow by, and the tab shows whatever the tables hold.
 */
function issuerScope(): SQL | undefined {
  const issuer = config.sso.oidc.issuer;
  return issuer ? eq(identityRequests.issuer, issuer) : undefined;
}

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

/** The filter of the tab as a condition. `pending` is exactly what the badge counts. */
function filterCondition(filter: IdentityRequestFilter): SQL | undefined {
  switch (filter) {
    case 'pending':
      return and(eq(identityRequests.status, 'pending'), eq(identityRequests.inGroup, true));
    case 'withdrawn-from-group':
      return and(eq(identityRequests.status, 'pending'), eq(identityRequests.inGroup, false));
    case 'linked':
      return eq(identityRequests.status, 'linked');
    case 'auto':
      return and(
        eq(identityRequests.status, 'linked'),
        eq(identityRequests.decidedBy, IDENTITY_AUTO_DECIDED_BY),
      );
    case 'rejected':
      return eq(identityRequests.status, 'rejected');
  }
}

/** Unlinked, non-archived accounts that look like the people of the given requests. */
/** The name as hints compare it: spaces collapsed, lower case, «ё» read as «е». */
function nameKeyOf(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase().replace(/ё/g, 'е');
}

/** The same normalisation in SQL (`[[:space:]]` and not `\s`: a backslash does not survive the template). */
function sqlNameKey(expression: SQL): SQL {
  return sql`replace(lower(regexp_replace(${expression}, '[[:space:]]+', ' ', 'g')), 'ё', 'е')`;
}

async function hintsFor(
  requests: readonly RequestRow[],
): Promise<Map<string, IdentityUserHintDto[]>> {
  const result = new Map<string, IdentityUserHintDto[]>();
  const keys = requests.map((r) => {
    const email = normalizeEmail(r.email);
    return {
      id: r.id,
      email,
      name: nameKeyOf(r.fullName),
      local:
        email.includes('@') && email.split('@')[0]!.length >= HINT_LOCAL_PART_MIN
          ? email.split('@')[0]!
          : '',
    };
  });
  const emails = [...new Set(keys.map((k) => k.email).filter(Boolean))];
  const names = [...new Set(keys.map((k) => k.name).filter(Boolean))];
  const locals = [...new Set(keys.map((k) => k.local).filter(Boolean))];
  const conditions: SQL[] = [];
  const emailKey = sql<string>`lower(btrim(${users.email}::text))`;
  // su10 knows «Фамилия Имя»; the portal keeps «Фамилия Имя Отчество». Both forms of the account are
  // compared with the request's name — the short one is what su10's name looks like — after the same
  // normalisation: spaces collapsed, lower case, «ё» as «е» (the two spellings of one surname).
  const nameShortKey = sql<string>`${sqlNameKey(sql`btrim(${users.lastName} || ' ' || ${users.firstName})`)}`;
  const nameFullKey = sql<string>`${sqlNameKey(sql`btrim(${users.fullName})`)}`;
  const localKey = sql<string>`split_part(lower(btrim(${users.email}::text)), '@', 1)`;
  if (emails.length > 0) conditions.push(inArray(emailKey, emails));
  if (names.length > 0) {
    conditions.push(inArray(nameShortKey, names));
    conditions.push(inArray(nameFullKey, names));
  }
  if (locals.length > 0) conditions.push(inArray(localKey, locals));
  if (conditions.length === 0) return result;

  const rows = await db
    .select({
      id: users.id,
      fullName: users.fullName,
      email: users.email,
      role: users.role,
      isActive: users.isActive,
      emailKey,
      nameShortKey,
      nameFullKey,
      localKey,
    })
    .from(users)
    // «Unlinked» as a join that finds nothing, not as a correlated `NOT EXISTS`: in a single-table
    // select drizzle writes the outer column without its table, and the subquery would compare with
    // its own `id`.
    .leftJoin(identityLinks, eq(identityLinks.userId, users.id))
    .where(and(isNull(users.deletedAt), isNull(identityLinks.id), or(...conditions)));

  // The last sign-in is the newest portal session. A separate query by the ids found, and not a
  // subquery correlated to `users`: in a single-table select drizzle writes the column without its
  // table, and `s.user_id = id` would compare with the session's own `id` and quietly find nothing.
  const lastLogin = new Map<string, Date | string>();
  if (rows.length > 0) {
    const sessions = await db
      .select({
        userId: portalSessions.userId,
        at: sql<Date | string>`max(${portalSessions.createdAt})`,
      })
      .from(portalSessions)
      .where(
        inArray(
          portalSessions.userId,
          rows.map((row) => row.id),
        ),
      )
      .groupBy(portalSessions.userId);
    for (const session of sessions) lastLogin.set(session.userId, session.at);
  }

  for (const key of keys) {
    const hints: IdentityUserHintDto[] = [];
    for (const row of rows) {
      const matchedBy: IdentityHintMatch[] = [];
      if (key.email && row.emailKey === key.email) matchedBy.push('email');
      if (key.name && (row.nameShortKey === key.name || row.nameFullKey === key.name)) {
        matchedBy.push('name');
      }
      if (key.local && row.localKey === key.local) matchedBy.push('emailLocalPart');
      if (matchedBy.length === 0) continue;
      hints.push({
        userId: row.id,
        fullName: row.fullName,
        email: row.email,
        role: row.role as Role | null,
        isActive: row.isActive,
        lastLoginAt: iso(lastLogin.get(row.id) ?? null),
        matchedBy,
      });
    }
    // The strongest match first: the same address says «this is the person», a shared name or local
    // part says «have a look».
    hints.sort((a, b) => b.matchedBy.length - a.matchedBy.length);
    result.set(key.id, hints.slice(0, HINTS_PER_REQUEST));
  }
  return result;
}

async function toRequestDtos(rows: readonly RequestRow[]): Promise<IdentityRequestDto[]> {
  const userIds = new Set<string>();
  for (const row of rows) {
    if (row.linkedUserId) userIds.add(row.linkedUserId);
    if (row.decidedBy && UUID_RE.test(row.decidedBy)) userIds.add(row.decidedBy);
  }
  const refs =
    userIds.size > 0
      ? await db
          .select({ id: users.id, fullName: users.fullName, email: users.email })
          .from(users)
          .where(inArray(users.id, [...userIds]))
      : [];
  const byId = new Map(refs.map((r) => [r.id, r]));
  const hints = await hintsFor(rows.filter((r) => r.status === 'pending'));

  // «Отвязать» of a linked request asks for a different confirmation when su10 revoked the account
  // (the unlink then gives its password back, D13). Shown only while the sync group is configured,
  // like the card's mark: without it a stale mark is not enforced and must not be advertised.
  const linkedIds = [...new Set(rows.flatMap((r) => (r.linkedUserId ? [r.linkedUserId] : [])))];
  const revokedAt = new Map<string, Date>();
  if (config.sso.sync.enabled && linkedIds.length > 0) {
    const marks = await db
      .select({ userId: identityLinks.userId, at: identityLinks.accessRevokedAt })
      .from(identityLinks)
      .where(inArray(identityLinks.userId, linkedIds));
    for (const mark of marks) if (mark.at) revokedAt.set(mark.userId, mark.at);
  }

  return rows.map((row) => {
    const linked = row.linkedUserId ? byId.get(row.linkedUserId) : undefined;
    const decider = row.decidedBy ? byId.get(row.decidedBy) : undefined;
    return {
      id: row.id,
      subject: row.subject,
      email: row.email,
      fullName: row.fullName,
      status: row.status,
      origin: row.origin,
      createdAt: row.createdAt.toISOString(),
      firstSeenAt: iso(row.firstSeenAt),
      lastSeenAt: iso(row.lastSeenAt),
      decidedBy: row.decidedBy,
      decidedByName: decider?.fullName ?? null,
      decidedAt: iso(row.decidedAt),
      linkedUser: linked ? { id: linked.id, fullName: linked.fullName, email: linked.email } : null,
      linkedAccessRevokedAt: iso(
        row.linkedUserId ? (revokedAt.get(row.linkedUserId) ?? null) : null,
      ),
      autoLinkBlockedAt: iso(row.autoLinkBlockedAt),
      inGroup: row.inGroup,
      linkedAutomatically: row.decidedBy === IDENTITY_AUTO_DECIDED_BY,
      hints: hints.get(row.id) ?? [],
    };
  });
}

/** The banner of the revocation brake: the links waiting for «Применить отзыв» / «Отклонить». */
async function holdBanner(): Promise<IdentityHoldDto | null> {
  const rows = await db
    .select({
      userId: users.id,
      fullName: users.fullName,
      email: users.email,
      reason: identityRevocationHolds.reason,
      heldAt: identityRevocationHolds.heldAt,
    })
    .from(identityRevocationHolds)
    .innerJoin(identityLinks, eq(identityLinks.id, identityRevocationHolds.linkId))
    .innerJoin(users, eq(users.id, identityLinks.userId))
    .where(
      and(
        eq(identityRevocationHolds.state, 'held'),
        config.sso.oidc.issuer ? eq(identityLinks.issuer, config.sso.oidc.issuer) : undefined,
      ),
    )
    .orderBy(identityRevocationHolds.heldAt, users.fullName);
  if (rows.length === 0) return null;
  return {
    reason: rows[0]!.reason,
    heldAt: rows[0]!.heldAt.toISOString(),
    links: rows.map((r) => ({
      userId: r.userId,
      fullName: r.fullName,
      email: r.email,
      state: 'held' as const,
    })),
  };
}

async function loadRequest(id: string): Promise<RequestRow> {
  const [row] = await db.select().from(identityRequests).where(eq(identityRequests.id, id));
  if (!row) throw err.notFound('Заявка не найдена');
  return row;
}

async function requestDto(id: string): Promise<IdentityRequestDto> {
  return (await toRequestDtos([await loadRequest(id)]))[0]!;
}

const stateConflict = (message: string) =>
  err.conflict(message, { code: IDENTITY_REQUEST_STATE_ERROR_CODE });

/** What a refused link means to the administrator. */
function linkRefusal(reason: LinkRefusal) {
  switch (reason) {
    case 'account_unavailable':
      return err.conflict('Учётная запись удалена или в архиве — выберите другую', {
        code: IDENTITY_LINK_CONFLICT_ERROR_CODE,
      });
    case 'account_privileged':
      // Only the automatic link refuses this, and no route uses it; named so the switch stays total.
      return err.conflict(
        'Учётная запись с правом управления учётками привязывается только вручную',
        {
          code: IDENTITY_LINK_CONFLICT_ERROR_CODE,
        },
      );
    case 'account_linked':
      return err.conflict('У этой учётной записи уже есть связь с единым входом', {
        code: IDENTITY_LINK_CONFLICT_ERROR_CODE,
      });
    case 'identity_linked':
      return err.conflict('Эта учётка единого входа уже привязана к другой учётной записи', {
        code: IDENTITY_LINK_CONFLICT_ERROR_CODE,
      });
    case 'request_closed':
      return stateConflict('Заявка уже разобрана — обновите список');
  }
}

export default async function identityRequestsRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const guards = { preHandler: [app.authenticate, app.requirePermission('users.manage')] };

  r.get(
    '/identity-requests',
    { ...guards, schema: { querystring: identityRequestListQuerySchema } },
    async (req): Promise<IdentityRequestListDto> => {
      const rows = await db
        .select()
        .from(identityRequests)
        .where(and(filterCondition(req.query.status), issuerScope()))
        .orderBy(desc(identityRequests.createdAt));
      return { items: await toRequestDtos(rows), hold: await holdBanner() };
    },
  );

  /**
   * The badge: pending requests of people su10 still lets in. A separate route and not a field of
   * the list, like `/users/pending-count`: the badge is drawn on every page of the portal.
   */
  r.get('/identity-requests/pending-count', guards, async () => {
    const [pending] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(identityRequests)
      .where(and(filterCondition('pending'), issuerScope()));
    const [held] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(identityRevocationHolds)
      .innerJoin(identityLinks, eq(identityLinks.id, identityRevocationHolds.linkId))
      .where(
        and(
          eq(identityRevocationHolds.state, 'held'),
          config.sso.oidc.issuer ? eq(identityLinks.issuer, config.sso.oidc.issuer) : undefined,
        ),
      );
    return { count: pending?.n ?? 0, held: held?.n ?? 0 };
  });

  /**
   * «Проверить доступы»: reads the access group now (409 `kc_sync_unavailable` without the `KC_*`
   * group, 503 `kc_sync_failed` with a text when Keycloak could not be read). Calls within 15 s of
   * the last run, and a call made while one runs, are answered from that run — one round to Keycloak.
   */
  r.post('/identity-requests/sync', guards, async () => syncAccessOnDemand());

  r.post(
    '/identity-requests/:id/create-user',
    { ...guards, schema: { params: idParams, body: createUserBodySchema } },
    async (req, reply): Promise<IdentityRequestCreateUserResult> => {
      const actor = requirePrincipal(req);
      const request = await loadRequest(req.params.id);
      if (request.status !== 'pending')
        throw stateConflict('Заявка уже разобрана — обновите список');

      // The address is taken by a live account: the administrator should link to it instead. The
      // answer names that account so that the form can offer exactly this one.
      const [taken] = await db
        .select({ id: users.id, fullName: users.fullName })
        .from(users)
        .where(and(eq(users.email, req.body.email), isNull(users.deletedAt)));
      if (taken) {
        throw err.conflict(
          `Адрес занят учётной записью «${taken.fullName}» — привяжите заявку к ней`,
          {
            code: IDENTITY_EMAIL_TAKEN_ERROR_CODE,
            details: { userId: taken.id } satisfies IdentityEmailTakenDetailsDto,
          },
        );
      }

      const created = await createUserAccount(actor, req.body, {
        // Owner decision D10: a temporary password with a forced change, and — since the person
        // signs in through su10 and may never change it — an expiry that only this kind of account has.
        mustChangePassword: true,
        tempPasswordExpiresAt: new Date(Date.now() + TEMP_PASSWORD_TTL_MS),
        // Owner decision D11: the person gets «Доступ открыт», not «Для вас заведена учётная запись».
        suppressAccountCreatedMail: true,
        auditExtra: { identityRequestId: request.id },
        afterInsert: async (tx, account) => {
          const link = await linkAccountTx(tx, {
            issuer: request.issuer,
            subject: request.subject,
            userId: account.id,
            source: 'request',
            actorUserId: actor.id,
            via: 'create_user',
            guard: 'pending',
            requireActive: false,
            view: { email: request.email, fullName: request.fullName, enabled: request.inGroup },
            seed: { origin: request.origin, inGroup: request.inGroup },
          });
          // The request was decided by somebody else since it was read: the whole account rolls back.
          if (!link.ok) throw linkRefusal(link.reason);
          await writeAuditTx(tx, {
            actorUserId: actor.id,
            action: 'sso.request.decide',
            entityType: 'identity_request',
            entityId: request.id,
            metadata: { decision: 'create_user', userId: account.id },
          });
          const notified = await queueSsoAccessGranted(tx, {
            requested: account.isActive && req.body.notifyUser,
            linkId: link.linkId,
            userId: account.id,
            email: account.email,
          });
          return { notified };
        },
      });
      reply.code(201);
      return {
        user: created.user,
        request: await requestDto(request.id),
        notified: created.extra.notified,
      };
    },
  );

  r.post(
    '/identity-requests/:id/link',
    { ...guards, schema: { params: idParams, body: identityRequestLinkSchema } },
    async (req): Promise<IdentityRequestActionResult> => {
      const actor = requirePrincipal(req);
      const request = await loadRequest(req.params.id);
      if (request.status !== 'pending')
        throw stateConflict('Заявка уже разобрана — обновите список');

      const notified = await db.transaction(async (tx): Promise<MailOutcome> => {
        const link = await linkAccountTx(tx, {
          issuer: request.issuer,
          subject: request.subject,
          userId: req.body.userId,
          source: 'admin',
          actorUserId: actor.id,
          via: 'link',
          guard: 'pending',
          // A pending registration may be linked by hand (plan A6): only the automatic link needs an
          // active account.
          requireActive: false,
          view: { email: request.email, fullName: request.fullName, enabled: request.inGroup },
          seed: { origin: request.origin, inGroup: request.inGroup },
        });
        if (!link.ok) throw linkRefusal(link.reason);
        await writeAuditTx(tx, {
          actorUserId: actor.id,
          action: 'sso.request.decide',
          entityType: 'identity_request',
          entityId: request.id,
          metadata: { decision: 'link', userId: req.body.userId },
        });
        const [account] = await tx
          .select({ email: users.email, isActive: users.isActive })
          .from(users)
          .where(eq(users.id, req.body.userId));
        return queueSsoAccessGranted(tx, {
          requested: account?.isActive === true,
          linkId: link.linkId,
          userId: req.body.userId,
          email: account?.email ?? '',
        });
      });
      return { request: await requestDto(request.id), notified };
    },
  );

  r.post(
    '/identity-requests/:id/reject',
    // No body schema, on purpose: the route takes none (see `IdentityRequestActionResult`).
    { ...guards, schema: { params: idParams } },
    async (req): Promise<IdentityRequestActionResult> => {
      const actor = requirePrincipal(req);
      await db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(identityRequests)
          .where(eq(identityRequests.id, req.params.id))
          .for('update');
        if (!row) throw err.notFound('Заявка не найдена');
        if (row.status !== 'pending') throw stateConflict('Заявка уже разобрана — обновите список');
        await tx
          .update(identityRequests)
          .set({ status: 'rejected', decidedBy: actor.id, decidedAt: sql`now()` })
          .where(eq(identityRequests.id, row.id));
        await writeAuditTx(tx, {
          actorUserId: actor.id,
          action: 'sso.request.decide',
          entityType: 'identity_request',
          entityId: row.id,
          metadata: { decision: 'reject' },
        });
      });
      // No letter: a rejection tells the person nothing, they just do not get in (owner decision D11).
      return { request: await requestDto(req.params.id), notified: 'not_requested' as MailOutcome };
    },
  );

  r.post(
    '/identity-requests/:id/reopen',
    { ...guards, schema: { params: idParams } },
    async (req): Promise<IdentityRequestActionResult> => {
      const actor = requirePrincipal(req);
      await db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(identityRequests)
          .where(eq(identityRequests.id, req.params.id))
          .for('update');
        if (!row) throw err.notFound('Заявка не найдена');
        if (row.status !== 'rejected') {
          throw stateConflict('Открыть заново можно только отклонённую заявку');
        }
        // The decision fields stay: a reopened request is still an administrator's matter, so the sync
        // neither links it by e-mail behind their back nor deletes it when the person leaves the group.
        await tx
          .update(identityRequests)
          .set({ status: 'pending' })
          .where(eq(identityRequests.id, row.id));
        await writeAuditTx(tx, {
          actorUserId: actor.id,
          action: 'sso.request.decide',
          entityType: 'identity_request',
          entityId: row.id,
          metadata: { decision: 'reopen' },
        });
      });
      return { request: await requestDto(req.params.id), notified: 'not_requested' as MailOutcome };
    },
  );

  /**
   * «Применить отзыв» of the brake's banner. It reads the whole group afresh and revokes only the
   * held links still absent from it; the rest of the hold is released. A failed read applies nothing
   * (503 `kc_sync_failed`), and without the sync group there is nothing to read (409
   * `kc_sync_unavailable`).
   */
  r.post(
    '/identity-requests/holds/apply',
    guards,
    async (req): Promise<IdentityHoldApplyResult> => {
      const result = await applyHeldOnDemand(requirePrincipal(req).id);
      if (result.outcome === 'busy') {
        throw err.conflict('Идёт сверка доступов — повторите через минуту', {
          code: KC_SYNC_BUSY_ERROR_CODE,
        });
      }
      return { count: result.count, released: result.released };
    },
  );

  /** «Отклонить» of the brake's banner: the held links stay as they are until their membership changes. */
  r.post(
    '/identity-requests/holds/dismiss',
    guards,
    async (req): Promise<IdentityHoldActionResult> => ({
      count: await dismissHeldRevocations(requirePrincipal(req).id, config.sso.oidc.issuer),
    }),
  );

  /**
   * Unlinks an account from su10 (also a wrong auto-link) and ends its sessions. The request returns
   * to «Ожидают» with `auto_link_blocked_at`, so neither the sync nor a sign-in links it by e-mail
   * again — only «Привязать» or «Создать пользователя» does.
   *
   * It is also «Снять блокировку единого входа» (owner decision D13): the account becomes a
   * password-only account like a driver's, D7 no longer applies to it, and the next sync cannot
   * revoke it again. The audit row (`sso.unlink` with `wasRevoked`) is what the SSO administrator is
   * told about.
   */
  r.delete(
    '/users/:id/identity',
    { ...guards, schema: { params: idParams } },
    async (req): Promise<IdentityUnlinkResultDto> => {
      const actor = requirePrincipal(req);
      const result = await db.transaction((tx) =>
        unlinkAccountTx(tx, req.params.id, {
          actorUserId: actor.id,
          via: 'admin',
          block: true,
          endSessions: true,
        }),
      );
      if (!result) throw err.notFound('У учётной записи нет связи с единым входом');
      return { ok: true, requestId: result.requestId };
    },
  );
}

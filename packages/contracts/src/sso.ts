import type { Role } from './enums';
import type { CreateUserBody, MailOutcome, UserAccountDto } from './users';

/**
 * The vocabulary of the su10 single sign-on that the server and the portal share (ADR 0266, stage 2
 * of `docs/sso-integration-plan.md`): links between portal accounts and su10 identities, the access
 * requests of people su10 let in, the revocation brake, and the refusals of password sign-in that
 * owner decision D7 and the temporary password add. One place, because a code or a filter spelled
 * twice diverges silently.
 *
 * Stage 3 (the sign-in itself) adds its own pieces next to these and does not change them.
 *
 * **Types and constants only — no zod schema lives here.** The bodies and the query of the admin
 * routes are validated by schemas that sit next to the routes (`apps/api/src/routes/`): the portal
 * never validates them, and a module-level schema call in a module the entry chunk reaches costs
 * bytes in the first-screen bundle for nothing. `identity_email_taken` below is the one place the
 * portal reads a body-shaped detail, and it is a plain type.
 */

// ── Error codes ──
// Separate named exports, like `BEARER_REFUSED_ERROR_CODE`: the portal reacts to each one on its
// own, and the text of an answer is for people while the code is the contract.

/** 409: the on-demand sync was asked for while the group `OIDC_ISSUER` + `KC_*` is not configured. */
export const KC_SYNC_UNAVAILABLE_ERROR_CODE = 'kc_sync_unavailable';

/**
 * 503: the Admin API could not be read (unreachable, 401/403, group not found, a malformed answer).
 * The tab shows it quietly — it works without Keycloak — and nothing was changed by the pass.
 */
export const KC_SYNC_FAILED_ERROR_CODE = 'kc_sync_failed';

/** 409 on the brake's «Применить отзыв»: a sync pass is being applied right now; retry in a minute. */
export const KC_SYNC_BUSY_ERROR_CODE = 'kc_sync_busy';

/**
 * 403 on password sign-in: the account is linked and su10 revoked its access (owner decision D7).
 * The password is still right; the person needs the administrator.
 */
export const SSO_ACCESS_REVOKED_ERROR_CODE = 'sso_access_revoked';

/**
 * 403 on password sign-in: the temporary password of an account created from an access request
 * expired unchanged (14 days). The administrator's «Сбросить пароль» issues one that does not.
 */
export const TEMPORARY_PASSWORD_EXPIRED_ERROR_CODE = 'temporary_password_expired';

/**
 * 409 on «Создать пользователя» from a request: the address is taken by a live account, so the
 * administrator should «Привязать к существующему». `details` carries the id of that account.
 */
export const IDENTITY_EMAIL_TAKEN_ERROR_CODE = 'identity_email_taken';

/** The `details` of the 409 `identity_email_taken`: the account the address already belongs to. */
export interface IdentityEmailTakenDetailsDto {
  /** The live account that holds the address — the one to offer «Привязать к существующему» for. */
  userId: string;
}

/** 409: the request is not in the state the action needs (already linked, not pending, not rejected). */
export const IDENTITY_REQUEST_STATE_ERROR_CODE = 'identity_request_state';

/** 409: the account already has an su10 link, or the request's identity is linked to another account. */
export const IDENTITY_LINK_CONFLICT_ERROR_CODE = 'identity_link_conflict';

/** Texts of the two password refusals: one place for the server and for tests and the portal. */
export const SSO_ACCESS_REVOKED_MESSAGE =
  'Доступ отозван в едином входе — обратитесь к администратору';
export const TEMPORARY_PASSWORD_EXPIRED_MESSAGE =
  'Временный пароль истёк — попросите администратора сбросить пароль';

// ── Vocabularies ──

/** How a link was made. The standard's `link_file` is not here: this portal has no link file. */
export const IDENTITY_LINK_SOURCES = ['email', 'request', 'admin'] as const;
export type IdentityLinkSource = (typeof IDENTITY_LINK_SOURCES)[number];

export const identityLinkSourceLabels: Record<IdentityLinkSource, string> = {
  email: 'по совпадению адреса',
  request: 'создана из заявки',
  admin: 'привязана администратором',
};

export const IDENTITY_REQUEST_STATUSES = ['pending', 'linked', 'rejected'] as const;
export type IdentityRequestStatus = (typeof IDENTITY_REQUEST_STATUSES)[number];

/** `kc_sync`: found in the access group before the first sign-in; `login`: the person signed in. */
export const IDENTITY_REQUEST_ORIGINS = ['login', 'kc_sync'] as const;
export type IdentityRequestOrigin = (typeof IDENTITY_REQUEST_ORIGINS)[number];

export const identityRequestOriginLabels: Record<IdentityRequestOrigin, string> = {
  kc_sync: 'доступ выдан',
  login: 'вход',
};

/** `decided_by` of a request the sync linked by e-mail. */
export const IDENTITY_AUTO_DECIDED_BY = 'auto:email';

/**
 * The filters of the tab «Заявки на доступ». `pending` is the list the badge counts (pending AND
 * still in the group); `auto` is «Привязаны автоматически» (with «Отвязать»); `withdrawn-from-group`
 * is a request of a person su10 no longer lets in that the sync kept (it carries a decision or a
 * sign-in), shown as «доступ снят в su10» and outside the badge.
 */
export const IDENTITY_REQUEST_FILTERS = [
  'pending',
  'linked',
  'rejected',
  'auto',
  'withdrawn-from-group',
] as const;
export type IdentityRequestFilter = (typeof IDENTITY_REQUEST_FILTERS)[number];

export const identityRequestFilterLabels: Record<IdentityRequestFilter, string> = {
  pending: 'Ожидают',
  linked: 'Привязанные',
  rejected: 'Отклонённые',
  auto: 'Привязаны автоматически',
  'withdrawn-from-group': 'Доступ снят в su10',
};

/** Why the brake held a pass: more than five links and 20 %, or the group was read empty. */
export const IDENTITY_HOLD_REASONS = ['mass', 'empty_group'] as const;
export type IdentityHoldReason = (typeof IDENTITY_HOLD_REASONS)[number];

export const identityHoldReasonLabels: Record<IdentityHoldReason, string> = {
  mass: 'Доступ сразу у многих сотрудников снят в su10',
  empty_group: 'Группа доступа в su10 пуста',
};

// ── Account card ──

/**
 * The su10 block of an account card (`UserAccountDto.identity`). `null` there means the account has
 * no link. `kcEmail` and `kcFullName` are the su10 view of the person (owner decision D5): the
 * portal's own e-mail and name are never overwritten, and the card shows these when they differ.
 * `accessRevokedAt` set means su10 revoked the access and password sign-in refuses (D7).
 */
export interface UserIdentityDto {
  /** Always `true` when the block is present; kept so a reader of the block alone need not guess. */
  linked: true;
  source: IdentityLinkSource;
  kcEmail: string | null;
  kcFullName: string | null;
  accessRevokedAt: string | null;
}

// ── Requests ──

/**
 * An unlinked account that looks like the person of a request. `emailLocalPart` — the part of the
 * address before the `@` is the same, and at least four characters long: a shorter one («ivn»,
 * «a.b») matches half the company.
 */
export type IdentityHintMatch = 'email' | 'name' | 'emailLocalPart';

/** «Похожий пользователь»: an unlinked, non-archived account the administrator may link by hand. */
export interface IdentityUserHintDto {
  userId: string;
  fullName: string;
  email: string;
  role: Role | null;
  /** An inactive account (a pending password registration) is a hint, never an automatic link. */
  isActive: boolean;
  /** The latest portal session of the account; `null` — never signed in. */
  lastLoginAt: string | null;
  matchedBy: IdentityHintMatch[];
}

export interface IdentityRequestUserRefDto {
  id: string;
  fullName: string;
  email: string;
}

export interface IdentityRequestDto {
  id: string;
  /** The `sub` of the su10 account. */
  subject: string;
  email: string;
  fullName: string;
  status: IdentityRequestStatus;
  origin: IdentityRequestOrigin;
  createdAt: string;
  /** `null` until the person first signed in: «ещё не входил(а)». */
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  /** `auto:email` or an administrator's id; `null` — nobody decided. */
  decidedBy: string | null;
  /** The deciding administrator's name; `null` for an automatic decision or none. */
  decidedByName: string | null;
  decidedAt: string | null;
  /** The account the request is linked to (`status` linked). */
  linkedUser: IdentityRequestUserRefDto | null;
  /**
   * When su10 revoked the access of the linked account (owner decision D7); `null` when it did not,
   * when the request is not linked, and while the group sync is not configured (a stale mark is not
   * shown, as in `UserIdentityDto.accessRevokedAt`). It tells «Отвязать» which confirmation to show:
   * unlinking a revoked account gives its password back (D13).
   */
  linkedAccessRevokedAt: string | null;
  /** Set by an administrator's unlink: the sync no longer links this request by e-mail. */
  autoLinkBlockedAt: string | null;
  /** Whether su10 still lets the person in; `false` — «доступ снят в su10», outside the badge. */
  inGroup: boolean;
  /** `decidedBy === 'auto:email'`, spelled out for the filter «Привязаны автоматически». */
  linkedAutomatically: boolean;
  /** Filled for requests that wait for a decision; empty otherwise. */
  hints: IdentityUserHintDto[];
}

/** A link held by the brake: who it is, so the banner can name them. */
export interface IdentityHeldLinkDto {
  userId: string;
  fullName: string;
  email: string;
  state: 'held' | 'dismissed';
}

/**
 * The banner of the revocation brake. Only `held` links are listed and counted: `dismissed` ones are
 * kept unrevoked and need no more attention until their membership changes.
 */
export interface IdentityHoldDto {
  reason: IdentityHoldReason;
  heldAt: string;
  links: IdentityHeldLinkDto[];
}

/** `GET /identity-requests?status=`; absent means `pending`. */
export interface IdentityRequestListQuery {
  status?: IdentityRequestFilter;
}

export interface IdentityRequestListDto {
  items: IdentityRequestDto[];
  /** The brake banner; `null` when nothing is held. Sent whatever the filter is. */
  hold: IdentityHoldDto | null;
}

export interface IdentityRequestPendingCountDto {
  /** Pending requests of people still in the group — what the tab's badge shows. */
  count: number;
  /** Links held by the brake, so the badge may flag a decision waiting. */
  held: number;
}

// ── Sync ──

/**
 * What one pass did. `conflicts` and `held` are in addition to the standard's `{ created, linked,
 * updated, withdrawn, revoked }` plus `restored` (D7: a link that came back). The same numbers go to
 * the application log and nowhere in the audit (plan A9).
 */
export interface IdentitySyncCountsDto {
  created: number;
  linked: number;
  updated: number;
  withdrawn: number;
  revoked: number;
  restored: number;
  conflicts: number;
  /** Links held by the brake after this pass (`held` state), not only the ones this pass added. */
  held: number;
  /**
   * How many accounts or phases of the pass failed and were skipped (each one is a log line with the
   * phase and the database's code). A pass with `failed > 0` is not a successful «Проверить доступы»:
   * the on-demand route answers 503 `kc_sync_failed` with the names, and the loop logs it as failed.
   */
  failed: number;
  /** The distinct phases that failed, by their short names (`revoke`, `members`, …); empty when none did. */
  failedPhases: string[];
}

/**
 * `applied` — this call read the group and applied it; `throttled` — the previous call was less than
 * 15 s ago and its counts are returned without a second round to Keycloak; `busy` — another instance
 * is applying a pass right now, whose result the list will show.
 */
export type IdentitySyncOutcome = 'applied' | 'throttled' | 'busy';

export interface IdentityRequestSyncResultDto extends IdentitySyncCountsDto {
  outcome: IdentitySyncOutcome;
}

// ── Actions ──

/**
 * The body of «Создать пользователя» from a request: the body of `POST /users` — today's account
 * form, with the driver's person fields (ADR 0102, `personId` and `confirmNameMismatch`) — prefilled
 * from the request. The server validates it with the same extended schema as `POST /users`
 * (`createUserBodySchema` in `routes/users.ts`), not with a copy.
 *
 * **`email` is the portal's e-mail** (owner decision D5): it may differ from the one su10 knows, and
 * the link is made by the `sub` of the request, never by this address. The server sets
 * `mustChangePassword` and the 14-day expiry on the temporary `password` (D10) and links the new
 * account with source `request`. `notifyUser` here means the letter «Доступ открыт», not «Для вас
 * заведена учётная запись»: the person signs in through su10.
 *
 * A taken address answers 409 `identity_email_taken` with {@link IdentityEmailTakenDetailsDto}.
 */
export type IdentityRequestCreateUserInput = CreateUserBody & {
  /** `null` and absence mean the same here (a new account has no person to unlink). */
  personId?: string | null;
  /** «Это один человек» — confirms a surname mismatch with the person card (ADR 0102, Р30). */
  confirmNameMismatch?: boolean;
};

/** The body of «Привязать»: the portal account to tie the request's `sub` to. */
export interface IdentityRequestLinkInput {
  userId: string;
}

/**
 * The answer of «Привязать», «Отклонить» and «Открыть заново», and the base of the answer of
 * «Создать пользователя».
 *
 * «Отклонить» (`POST …/:id/reject`) and «Открыть заново» (`POST …/:id/reopen`) take NO body — send
 * none, and no `Content-Type`: nothing is asked of the administrator, and neither sends a letter, so
 * their `notified` is always `not_requested`. Both answer the request in its new state; a request in
 * another state answers 409 `identity_request_state`.
 */
export interface IdentityRequestActionResult {
  request: IdentityRequestDto;
  /** The letter «Доступ открыт»: `queued`, `mail_disabled`, or `not_requested` (also when su10 sign-in is off). */
  notified: MailOutcome;
}

/** The answer of «Создать пользователя» (201): the new account, with its su10 block already filled. */
export interface IdentityRequestCreateUserResult extends IdentityRequestActionResult {
  user: UserAccountDto;
}

/**
 * The answer of `DELETE /users/:id/identity` (the unlink, also «Снять блокировку единого входа»).
 * The request returned to «Ожидают» with its block; a 404 means the account had no link.
 */
export interface IdentityUnlinkResultDto {
  ok: true;
  /** The request the link went back to. */
  requestId: string;
}

/** The answer of the brake's «Отклонить». */
export interface IdentityHoldActionResult {
  /** How many held links the call dismissed. */
  count: number;
}

/**
 * The answer of the brake's «Применить отзыв». The call first reads the whole group again: only held
 * links whose person is still absent are revoked (`count`), the rest of the hold is released
 * (`released`) — their person is back, or the read shows the hold no longer stands. A failed read
 * applies nothing and answers 503 `kc_sync_failed`; without the sync group, 409
 * `kc_sync_unavailable`.
 */
export interface IdentityHoldApplyResult extends IdentityHoldActionResult {
  /** How many held links were released instead of revoked. */
  released: number;
}

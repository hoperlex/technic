import type {
  IdentityHoldActionResult,
  IdentityHoldApplyResult,
  IdentityRequestActionResult,
  IdentityRequestCreateUserInput,
  IdentityRequestCreateUserResult,
  IdentityRequestFilter,
  IdentityRequestLinkInput,
  IdentityRequestListDto,
  IdentityRequestPendingCountDto,
  IdentityRequestSyncResultDto,
  IdentityUnlinkResultDto,
} from '@technic/contracts';
import { apiFetch } from '@shared/api';

/**
 * Handles of su10 access requests (ADR 0266, `docs/sso-integration-plan.md` §5).
 *
 * Every write here needs `users.manage`; the portal does not mirror the check, it simply does not
 * offer the tab without it. Reject and reopen carry no body: the decision is the path.
 */
export const identityRequestsApi = {
  list: (status: IdentityRequestFilter) =>
    apiFetch<IdentityRequestListDto>('/identity-requests', { query: { status } }),
  pendingCount: () => apiFetch<IdentityRequestPendingCountDto>('/identity-requests/pending-count'),
  /** One pass over the su10 access group; throttled and locked on the server. */
  sync: () => apiFetch<IdentityRequestSyncResultDto>('/identity-requests/sync', { method: 'POST' }),
  /** The account form prefilled from the request; the server links the new account to it. */
  createUser: (id: string, body: IdentityRequestCreateUserInput) =>
    apiFetch<IdentityRequestCreateUserResult>(`/identity-requests/${id}/create-user`, {
      method: 'POST',
      body,
    }),
  link: (id: string, userId: string) =>
    apiFetch<IdentityRequestActionResult>(`/identity-requests/${id}/link`, {
      method: 'POST',
      body: { userId } satisfies IdentityRequestLinkInput,
    }),
  // Neither takes a body (nothing is asked of the administrator), so the transport sends no
  // `Content-Type` either: the server rejects an empty JSON body.
  reject: (id: string) =>
    apiFetch<IdentityRequestActionResult>(`/identity-requests/${id}/reject`, { method: 'POST' }),
  reopen: (id: string) =>
    apiFetch<IdentityRequestActionResult>(`/identity-requests/${id}/reopen`, { method: 'POST' }),
  /**
   * Unlink an account from its su10 identity (D13) — also «Снять блокировку единого входа»: the
   * account becomes password-only, so su10's revocation no longer applies to it. The server ends
   * its sessions and returns the request to the pending list with the e-mail auto-link blocked,
   * so a wrong automatic link stays undone.
   *
   * It lives here, not in the account slice, although the path is the account's: the account slice
   * is on the first screen (the menu badge reads it), and a method added to it is paid for by every
   * page, while only the administration tabs unlink anything.
   */
  unlinkUser: (userId: string) =>
    apiFetch<IdentityUnlinkResultDto>(`/users/${userId}/identity`, { method: 'DELETE' }),
  /**
   * The brake: revoke the held links as D7 would have done. The server reads the group again first:
   * `count` were revoked, `released` were let go because their person is back.
   */
  applyHolds: () =>
    apiFetch<IdentityHoldApplyResult>('/identity-requests/holds/apply', { method: 'POST' }),
  /** The brake: keep the held links unrevoked until their membership changes again. */
  dismissHolds: () =>
    apiFetch<IdentityHoldActionResult>('/identity-requests/holds/dismiss', { method: 'POST' }),
};

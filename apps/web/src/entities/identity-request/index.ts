/**
 * su10 single sign-on access requests (ADR 0266): people su10 let into «АВТО», whom a portal
 * administrator links to an account, creates an account for, or rejects.
 *
 * The slice holds the handles, the keys and the questions to the server — nothing else. The request
 * card (`IdentityRequestDto`) lives in the contracts and pages take it from there, like the account
 * card. The actions, their wording and the hints live in `@features/identity-request-actions`.
 *
 * It is kept this small on purpose: the administration page asks the tab's badge before the tab is
 * opened, so this slice is on that page's first download, and every helper added to it is paid for
 * there by every tab of the page.
 *
 * The keys share one root with the tab's badge: a decision changes both the list and the number.
 */
export { identityRequestKeys } from './api/keys';
export { identityRequestsApi } from './api/identityRequestsApi';
export { identityRequestListQuery, identityRequestPendingCountQuery } from './api/queries';

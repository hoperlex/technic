import type { IdentityRequestFilter } from '@technic/contracts';
import { createQueryKeys } from '@shared/api';

/**
 * Query keys of su10 access requests (ADR 0266).
 *
 * The list and the tab's badge share one root on purpose: every decision on a request moves a row
 * between filters AND changes the pending count, so a single drop of the root must take both away.
 * A separate root for the badge would hold the number until the first reopening of the tab and send
 * the administrator to a queue that has already been handled.
 */
export const identityRequestKeys = createQueryKeys('identity-requests', {
  /** One cache cell per filter: the filters show disjoint sets, and a cell must not serve another. */
  list: (status: IdentityRequestFilter) => ['list', status],
  /** Pending requests of people still in the group; the same number is the tab's badge. */
  pendingCount: () => ['pending-count'],
});

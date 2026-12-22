import { queryOptions } from '@tanstack/react-query';
import type { IdentityRequestFilter } from '@technic/contracts';
import { QUERY_PROFILE } from '@shared/config';
import { identityRequestKeys } from './keys';
import { identityRequestsApi } from './identityRequestsApi';

/** One filter of the tab; the answer also carries the brake banner whatever the filter is. */
export const identityRequestListQuery = (status: IdentityRequestFilter) =>
  queryOptions({
    queryKey: identityRequestKeys.list(status),
    queryFn: () => identityRequestsApi.list(status),
  });

/** The tab's badge: asked before the tab is opened, so it follows the SIGNAL freshness. */
export const identityRequestPendingCountQuery = () =>
  queryOptions({
    ...QUERY_PROFILE.SIGNAL,
    queryKey: identityRequestKeys.pendingCount(),
    queryFn: () => identityRequestsApi.pendingCount(),
  });

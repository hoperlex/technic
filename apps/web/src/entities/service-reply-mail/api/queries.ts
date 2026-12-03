import { queryOptions } from '@tanstack/react-query';
import { serviceReplyMailApi } from './serviceReplyMailApi';
import { serviceReplyMailKeys } from './keys';

/**
 * What the tab reads to decide whether it exists and what its badge says: one cheap request the
 * server answers with `{ count, intakeSeen }`. Asked only by a person the contracts' predicate lets
 * in (`canHandleUnmatchedServiceMail`), so a refused one never sends it.
 */
export const unmatchedMailSummaryQuery = () =>
  queryOptions({
    queryKey: serviceReplyMailKeys.summary(),
    queryFn: () => serviceReplyMailApi.summary(),
  });

export const unmatchedMailListQuery = (page: number, pageSize: number) =>
  queryOptions({
    queryKey: serviceReplyMailKeys.list(page, pageSize),
    queryFn: () => serviceReplyMailApi.list({ page, pageSize }),
  });

export const unmatchedMailLetterQuery = (id: string) =>
  queryOptions({
    queryKey: serviceReplyMailKeys.letter(id),
    queryFn: () => serviceReplyMailApi.get(id),
  });

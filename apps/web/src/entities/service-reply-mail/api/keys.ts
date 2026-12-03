import { createQueryKeys } from '@shared/api';

/**
 * Keys of the list of unmatched reply letters (ADR 0258). Its own root: the letters belong to no
 * request, so deciding one must not refresh the request lists — and the tab's badge, the list and an
 * open letter are one family that a decision invalidates together.
 */
export const serviceReplyMailKeys = createQueryKeys('service-reply-mail', {
  summary: () => ['summary'],
  list: (page: number, pageSize: number) => ['list', page, pageSize],
  letter: (id: string) => ['letter', id],
});

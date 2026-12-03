import type {
  ServiceReplyMailAttachInput,
  ServiceReplyMailAttachResultDto,
  ServiceReplyMailDiscardInput,
  ServiceReplyMailLetterDto,
  ServiceReplyMailLetterPageDto,
  ServiceReplyMailSummaryDto,
} from '@technic/contracts';
import { apiFetch } from '@shared/api';

const PATH = '/service-reply-mail/letters';

/**
 * The list of unmatched reply letters (ADR 0258). Not `createListApi`: the list has no sorting or
 * filters to offer — the server orders it newest first — and the factory would hand out parameters
 * the route does not read.
 */
export const serviceReplyMailApi = {
  summary: () => apiFetch<ServiceReplyMailSummaryDto>(`${PATH}/summary`),
  list: (query: { page: number; pageSize: number }) =>
    apiFetch<ServiceReplyMailLetterPageDto>(PATH, { query }),
  get: (id: string) => apiFetch<ServiceReplyMailLetterDto>(`${PATH}/${id}`),
  attach: (id: string, body: ServiceReplyMailAttachInput) =>
    apiFetch<ServiceReplyMailAttachResultDto>(`${PATH}/${id}/attach`, { method: 'POST', body }),
  discard: (id: string, body: ServiceReplyMailDiscardInput) =>
    apiFetch<{ id: string }>(`${PATH}/${id}/discard`, { method: 'POST', body }),
};

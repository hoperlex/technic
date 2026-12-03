/**
 * The list of unmatched reply letters (ADR 0258): data and keys only. The decisions on a letter —
 * attach it to a request, discard it — are the feature `@features/service-reply-mail-review`.
 *
 * Outside the slice take `@entities/service-reply-mail`: its inner modules are not visible, and the
 * boundaries lint forbids the deep path.
 */
export { serviceReplyMailApi } from './api/serviceReplyMailApi';
export { serviceReplyMailKeys } from './api/keys';
export {
  unmatchedMailLetterQuery,
  unmatchedMailListQuery,
  unmatchedMailSummaryQuery,
} from './api/queries';

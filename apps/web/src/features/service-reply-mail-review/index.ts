/**
 * Decisions on the unmatched reply letters (ADR 0258): attach a letter to a request by number, or
 * throw it away. The data and the keys are `@entities/service-reply-mail`; this slice owns what a
 * decision makes stale and how its outcome is told.
 */
export { MailLetterModal } from './ui/MailLetterModal';
export {
  attachSummary,
  invalidateAfterMailLetterDecision,
  useAttachMailLetter,
  useDiscardMailLetter,
} from './model/actions';

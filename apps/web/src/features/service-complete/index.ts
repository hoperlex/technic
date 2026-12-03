/**
 * Closing the works by the executor (ADR 0085, §9.3; ADR 0257, section 3): a date and optional
 * words for a repair, the issued fact for consumables. A scenario, not an entity — the window knows
 * the request's kind and the warehouse step that the closing of consumables carries.
 *
 * Three modes, not more: a repair (date and comment — the estimate rows, the act discount and the
 * closing-document override left with the estimate circle), consumables from our own shelf (what
 * was issued), and consumables of a contractor (only the hand-over to acceptance).
 */
export { ServiceCompleteModal } from './ui/ServiceCompleteModal';

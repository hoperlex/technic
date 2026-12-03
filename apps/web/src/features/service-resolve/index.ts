/**
 * «Решена» by hand (ADR 0257, section 3): one required reason, no completion window.
 *
 * A slice of its own, not a prompt over the shared `ReasonModal`: the dialog carries what this one
 * transition does that a cancel or a hold does not — it closes the request the work of which
 * happened elsewhere, and names that to the person before the click. The reason is checked by the
 * contracts' schema of the door, so the field and the server cannot disagree about its length.
 */
export { ServiceResolveModal } from './ui/ServiceResolveModal';

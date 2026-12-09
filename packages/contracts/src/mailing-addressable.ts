import type { Permission } from './permissions';

/**
 * WHY THIS IS NOT IN `mailings.ts`. The account window and the grant picker of the administration
 * (`entities/grant`) ask `isMailingAddressable`, and they sit in the chunk graph of every
 * administration tab. `mailings.ts` builds zod schemas at the top level, so a bundler cannot drop
 * the module once one name of it is used, and it drags `mail-log.ts` and `mail-accounts.ts` along:
 * about 3 KB gzip landed in the administration routes for a one-line predicate (measured against
 * the budget on 09.12.2026). Keep this file free of runtime imports so that asking the predicate
 * stays as cheap as the predicate.
 */

/**
 * Permissions a mailing may NOT be addressed by — the one exception to ADR 0111's rule that a
 * schedule may ask for every permission of the dictionary (owner decision of 07.12.2026, O16).
 *
 * `directories.readLimited` is held by every external executor account through its counterparty
 * type and by no internal role but the administrator: one address would reach every waste operator,
 * lessor and service company at once. A digest is written for the company's own people, so such an
 * address is a mistake waiting to be clicked, not an audience.
 *
 * One list for the form and the server: the picker offers only addressable permissions
 * (`isMailingAddressable`), and the schedule body and the candidates query refuse the rest by the
 * same predicate, so an older or hand-made request cannot address what the form never shows.
 */
export const MAILING_NON_ADDRESSABLE_PERMISSIONS = [
  'directories.readLimited',
] as const satisfies readonly Permission[];

const MAILING_NON_ADDRESSABLE_SET: ReadonlySet<Permission> = new Set(
  MAILING_NON_ADDRESSABLE_PERMISSIONS,
);

/** Whether a schedule may be addressed by this permission. */
export function isMailingAddressable(permission: Permission): boolean {
  return !MAILING_NON_ADDRESSABLE_SET.has(permission);
}

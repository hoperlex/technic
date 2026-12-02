/**
 * Site choices of the office-equipment screens: the NAME is the label, the code is only searchable
 * (customer remark 2, ADR 0253). The code stays out of what people read because the portal's other
 * modules use it as a working key and this module's users do not; it stays in the search because
 * those who do know a site by its code must still reach it by typing it.
 *
 * Mapped from the raw records instead of changing the shared `objectOptionsQuery`: its «code —
 * name» label serves the vehicle, waste and mechanization forms, where the code is wanted. A select
 * built from these options must search by `FILTER_OPTION_SEARCH_PROPS` (`@shared/ui`), or the
 * `searchText` is never consulted and the code stops finding the site.
 *
 * Two sites with the same name look alike in a list; the customer asked for this knowingly, and the
 * code in the search is the way to tell them apart.
 */
export function officeEquipmentObjectChoices(records: {
  items: readonly { id: string; code: string; name: string }[];
}): { value: string; label: string; searchText: string }[] {
  return records.items.map((o) => ({ value: o.id, label: o.name, searchText: o.code }));
}

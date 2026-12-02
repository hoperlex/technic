import { useEffect, useRef } from 'react';
import { SERVICE_REQUEST_FILTER_STATUSES, serviceRequestStatusLabels } from '@technic/contracts';

/**
 * The status filter of the request list as a SET (ADR 0252, customer remark 1).
 *
 * The parameter travels as one comma-joined string, the form the server parses
 * (`serviceRequestListQuerySchema.status`) and the saved filters keep (ADR 0139: values are plain
 * strings). A single value is a set of one, so snapshots written before the filter took a set are
 * read as they stand.
 */

/**
 * What the filter offers: the live states plus the derived «Назначена», in the order a request
 * travels. The list comes from contracts, so a status added there shows up here without a second
 * edit — and the retired ones (`it_approved`, `diagnostics`, `estimate_review`) never do.
 */
export const serviceStatusOptions = SERVICE_REQUEST_FILTER_STATUSES.map((value) => ({
  value,
  label: serviceRequestStatusLabels[value],
}));

const OFFERED: readonly string[] = SERVICE_REQUEST_FILTER_STATUSES;

export function parseStatusSet(value: string | undefined): string[] {
  return value
    ? value
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part !== '')
    : [];
}

/**
 * Canonical form of a set: de-duplicated and in the order the options are offered, not in the order
 * the person clicked. The string is a cache key and a saved value, so one set must have one spelling —
 * two spellings would be two requests for the same answer and two snapshots that look different.
 *
 * An empty set is `undefined`: for the server «no filter» and «empty filter» are the same, and an
 * extra parameter is only an extra cache key.
 */
export function serializeStatusSet(values: readonly string[]): string | undefined {
  const unique = [...new Set(values)];
  if (unique.length === 0) return undefined;
  const rank = (v: string) => {
    const at = OFFERED.indexOf(v);
    return at === -1 ? OFFERED.length : at;
  };
  return unique.sort((a, b) => rank(a) - rank(b)).join(',');
}

/**
 * Drop the saved statuses the filter no longer offers, value by value.
 *
 * A restored set may outlive a status (ADR 0139): the three retired ones sit in snapshots saved
 * while they were still choices, and the server answers them with an empty page. The directory-based
 * filters are cleared whole by `usePruneMissingFilters`; a set must be cut per member, or one stale
 * word would erase the two good ones next to it. The list of statuses is a constant, so there is
 * nothing to wait for and the cut happens on the first render.
 */
export function useStatusSetPrune(
  value: string | undefined,
  apply: (next: string | undefined) => void,
): void {
  const values = parseStatusSet(value);
  const kept = values.filter((v) => OFFERED.includes(v));
  // A string, not the array: the array is rebuilt on every render and would restart the effect.
  const cut = kept.length === values.length ? null : (serializeStatusSet(kept) ?? '');
  // The callback is a fresh closure on every render; reading it through a ref keeps the cut itself
  // the only trigger, the way `usePruneMissingFilters` does.
  const applyRef = useRef(apply);
  applyRef.current = apply;
  useEffect(() => {
    if (cut !== null) applyRef.current(cut === '' ? undefined : cut);
  }, [cut]);
}

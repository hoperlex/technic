import type { ServiceListFilters } from './serviceRequestFilters';

/**
 * Filters the phone does not have (customer remark 6, ADR 0252): «Ждут меня» (a queue is an entry
 * into work, and the phone list is one), «Тип техники» and «Предмет заявки». The filter set of the
 * desktop and the phone is ONE and the same (ADR 0139: the storage key has no mode), so hiding the
 * field in the sheet is not enough: a value set at the desk would ride along in the phone's query
 * INVISIBLY, and the person would get a narrowed list with no sign of why.
 */
const PHONE_HIDDEN_PARAMS = ['waitingOnMe', 'equipmentTypeId', 'candidateStatus'] as const;

/**
 * The phone's list query: the hidden filters are removed. REMOVED FROM THE QUERY, NOT FROM THE
 * STORAGE — the set is shared, and erasing a value from the phone would lose the slice the person
 * set up at the desk. Called before the «предыдущие» mode (`serviceRepeatQuery`): that one counts any
 * set filter as busy, and a hidden `waitingOnMe` would silently switch the mode off.
 */
export function withoutPhoneHiddenParams<T extends ServiceListFilters>(params: T): T {
  if (PHONE_HIDDEN_PARAMS.every((key) => params[key] === undefined)) return params;
  const next = { ...params };
  for (const key of PHONE_HIDDEN_PARAMS) next[key] = undefined;
  return next;
}

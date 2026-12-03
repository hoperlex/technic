import { SERVICE_FILTER_FIELDS } from './serviceRequestFilters';

/**
 * The settings the request list hands to `useListParams`: search, filter keys and the saved set
 * (ADR 0139).
 *
 * Only the settings live here, not the hook call: `quality.mjs` wants every `useListParams` owner
 * to hold its `listQueryOptions` query in the same function, so a server list cannot lose the
 * previous-rows placeholder unnoticed. The call therefore stays in `RequestsTab`, next to its query.
 */
export function serviceRequestListSettings(userId: string | undefined) {
  return {
    // Search lives in the «Что ищем?» box above the table, not in a column loupe: the server
    // searches the number, the unit, the requester, the author, the executors, the service and
    // the object at once (ADR 0252), and no single column owns that search. The empty key list
    // tells the hook to leave the search string alone on a sort change — otherwise every click
    // on a header would erase it.
    searchKeys: [],
    filterKeys: SERVICE_FILTER_FIELDS,
    /*
     * The filter set survives a reload and the morning login (ADR 0139): the operator works not
     * with the list at large but with a slice of their own — their site, their contractor — and
     * must not set it up anew after every `F5`.
     *
     * The queue preset above the table is saved together with the filters: they are the same
     * parameters (`waitingOnMe`, `urgent`), and separating them would mean an exception. The
     * chosen queue is always visible in the switch — «why do I not see everything» is answered
     * by the screen, not by guessing. The set is shared by the desktop and the phone; what the
     * phone does not show it does not send (`withoutPhoneHiddenParams`).
     */
    persist: { scope: 'service-requests', userId },
  };
}

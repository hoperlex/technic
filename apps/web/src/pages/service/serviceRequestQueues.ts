import { useEffect, type Dispatch, type SetStateAction } from 'react';
import { useSearchParams } from 'react-router';
import { useIsMobile, type BaseParams } from '@shared/lib';
import type { ServiceListFilters } from './serviceRequestFilters';

/**
 * Queue presets above the request table (§9.2): the operator and the service start their work here.
 *
 * BOTH HALVES OF A PRESET LIVE IN ONE PLACE, and that is the whole module. There are two halves:
 * which queues exist and who is entitled to which, and how the chosen queue lands in the request
 * parameters. They used to live apart — the list next to the filters (the same `waitingOnMe` and
 * `urgent` parameters), the layout in the page itself — and the link between them rested on
 * attentiveness: a queue added without its row in the layout becomes a button that toggles and
 * changes nothing, and only eyes can notice it.
 *
 * The neighbourhood with the filters is kept: the list still sits next to `serviceRequestFilters`,
 * the file that answers the same question about filters.
 */

/** A ready queue switch: the options, the chosen one and the write of the choice into the list parameters. */
export interface ServiceQueueControl {
  options: { value: string; label: string }[];
  value: string;
  onChange: (value: string | number) => void;
}

/**
 * The write of a chosen queue into the list parameters. Exactly one queue at a time: choosing a
 * preset clears the neighbouring parameter instead of adding a second one — «Срочные» on top of
 * «Требуют решения» would be a conjunction nobody asked for. Module-level so that the effect which
 * reads the menu badge's address can use it without a dependency on a per-render closure.
 */
const choose = (next: string | number) => (p: BaseParams & ServiceListFilters) => ({
  ...p,
  waitingOnMe: next === 'waiting' ? 'true' : undefined,
  urgent: next === 'urgent' ? 'true' : undefined,
  page: 1,
});

export function useServiceQueue({
  params,
  setParams,
}: {
  params: BaseParams & ServiceListFilters;
  setParams: Dispatch<SetStateAction<BaseParams & ServiceListFilters>>;
}): ServiceQueueControl {
  /*
   * There are two queues: «Ожидаются документы» is gone (ADR 0252). The closing document stopped being
   * a gate of acceptance, and a queue of «what is missing» would answer a question nobody asks any
   * more. The server still accepts the `awaitingDocuments` parameter — from old tabs — but the portal
   * neither sends nor remembers it.
   */
  const options = [
    { value: 'all', label: 'Все заявки' },
    { value: 'waiting', label: 'Требуют решения' },
    // «Срочные» is an entry, not a filter: the day starts there, and hiding it in the sheet would hide
    // the work itself (modernization plan, Р56).
    { value: 'urgent', label: 'Срочные' },
  ];

  /**
   * THE CHOSEN QUEUE IS READ FROM THE PARAMETERS, not stored beside them: a second state for the same
   * fact would drift from the first — the set survives a reload (ADR 0139), and after it the switch
   * would show «Все заявки» above a list selected by yesterday's queue.
   */
  const value =
    params.waitingOnMe === 'true' ? 'waiting' : params.urgent === 'true' ? 'urgent' : 'all';

  const onChange = (next: string | number) => setParams(choose(next));

  /*
   * `?waitingOnMe=true` is the address of the gold badge in the menu (`AppLayout`): arriving with it
   * puts the list into the «Требуют решения» queue, exactly as the switch above would. Before this
   * the list read nothing from the address but `chat` and `repeatFor`, so the badge opened the
   * section unfiltered and the number in the circle disagreed with the rows.
   *
   * The parameter is dropped from the address once read, like `?chat=1` and `?repeatFor=`: left in
   * place, a reload would re-apply a queue the person has since switched off, and pressing the badge
   * a second time would not change the address and so would not re-read it.
   *
   * The phone does not apply it but drops it all the same: it has no queues (ADR 0252), so there is
   * no switch to show the choice and no way to clear it, and a parameter left in the address would be
   * applied by the very first rotation of the screen to a desktop width.
   */
  const phone = useIsMobile();
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get('waitingOnMe') === 'true';
  useEffect(() => {
    if (!requested) return;
    if (!phone) setParams(choose('waiting'));
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('waitingOnMe');
        return next;
      },
      { replace: true },
    );
  }, [requested, phone, setParams, setSearchParams]);

  return { options, value, onChange };
}

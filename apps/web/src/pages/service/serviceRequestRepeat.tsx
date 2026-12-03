import { useEffect, useRef, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { Button, Space, Tag, Typography } from 'antd';
import { LinkOutlined } from '@ant-design/icons';
import { useSearchParams } from 'react-router';
import type { ServiceRequestDto } from '@technic/contracts';
import { serviceRepeatSummary } from '@entities/service-request';
import { formatDate, type BaseParams } from '@shared/lib';
import { EntityLink, ROW_NOTICE, type CardTone, type ViewField } from '@shared/ui';
import { SERVICE_FILTER_FIELDS, type ServiceListFilters } from './serviceRequestFilters';

/**
 * The neighbours link of the mark «+N по аппарату» and the list mode it leads to (ADR 0170 decision
 * 11, ADR 0259; the identifiers keep their first names — `repeatFor` is on the wire for old bundles).
 *
 * A MODULE OF ITS OWN, BECAUSE IT IS ONE DECISION SPREAD OVER TWO SCREENS: the line of the card
 * promises "so many requests within so many days", and the list has to show exactly them. Keep the
 * halves apart — in the card and in the tab — and the first divergence («+3», yet one row in the
 * list) would read as the portal lying, while the leftover filter was to blame.
 *
 * A MODE, NOT A FILTER, AND THE DIFFERENCE IS THE MAIN THING HERE. The server accepts `repeatFor`
 * ONLY ALONE: beside any filter it answers 422 (`serviceRequestListQuerySchema`). The portal cannot
 * and does not try to assemble a "similar" filter — the window is per row, and the neighbours are
 * counted in the viewer's scope, so a client-side `equipmentId + dates` would show a number other
 * than the one the person just saw in the tag. The mode shows neighbours filed before AND after.
 */

/**
 * The address of the neighbours list — the very requests the tag counted.
 *
 * Here, not in a navigation wrapper: those have a SECOND half — the right to the target. This one
 * has none. The mark arrives from the server already counted in the reader's own scope, and the
 * link leads into the same request list it is looked at from; an invisible request is closed by the
 * server's common 404, not by the portal falling silent.
 */
export const serviceRepeatPath = (requestId: string): string =>
  `/office-equipment?tab=requests&repeatFor=${requestId}`;

/**
 * The card line «Другие заявки по аппарату» — an observation and the way into checking it (ADR 0259).
 *
 * No line at `count: 0` and none when the mark is absent: in the first case nothing was found, in
 * the second nothing was counted (the window is off, no unit, cancelled or archived). Showing
 * "0 in 30 days" would put a line in the card that half of the requests have and that says nothing.
 *
 * The date of the newest neighbour stands beside the number, not instead of it: "the last one was
 * filed on 12.08.2026" answers the first question asked on seeing the mark.
 */
export function serviceRepeatFields(request: ServiceRequestDto): ViewField[] {
  const repeat = request.repeat;
  if (!repeat || repeat.count <= 0) return [];
  return [
    {
      key: 'repeat',
      label: 'Другие заявки по аппарату',
      full: true,
      children: (
        <Space size={8} wrap>
          <span>{serviceRepeatSummary(repeat)}</span>
          {repeat.lastAt && (
            <Typography.Text type="secondary">
              последняя заведена {formatDate(repeat.lastAt)}
            </Typography.Text>
          )}
          {/* A real link, not a button: the list is also opened in a neighbouring tab, so as not to
              lose the card the person came from. */}
          <EntityLink
            to={serviceRepeatPath(request.id)}
            title="Показать другие заявки по этому аппарату в пределах окна"
          >
            Показать эти заявки
          </EntityLink>
        </Space>
      ),
    },
  ];
}

/**
 * The highlight of a request that has neighbours: the table row class and the phone card tone.
 *
 * One predicate for both, because the two screens are one list: a row lit on a desktop and a card
 * left plain on the phone would be two answers to one question. Lit exactly when the tag stands
 * (`count > 0`); a request with no mark or with a zero is drawn as before.
 */
export function repeatRowClass(request: ServiceRequestDto): string | undefined {
  return (request.repeat?.count ?? 0) > 0 ? ROW_NOTICE : undefined;
}

export function repeatCardTone(request: ServiceRequestDto): CardTone | undefined {
  return (request.repeat?.count ?? 0) > 0 ? 'notice' : undefined;
}

/**
 * A FILTER SWITCHES THE MODE OFF RATHER THAN ARGUE WITH IT, and it is decided in ONE place — here,
 * where the query is assembled.
 *
 * The list has more doors to a filter than the filter panel: the «Что ищем?» search line (the bar
 * above the list on the phone) stays in place in the mode as well. Were the combination checked
 * anywhere else — by list state, by an effect — one render would fit between the press and the
 * repair, that is, a real request refused by the server (422) on every letter typed into the
 * search. Here the combination never reaches the network: the mode yields to the filter silently,
 * and the person gets what he asked for — the found.
 */
export function serviceRepeatQuery(
  query: BaseParams & ServiceListFilters,
): BaseParams & ServiceListFilters {
  return query.repeatFor && repeatBusy(query) ? { ...query, repeatFor: undefined } : query;
}

/** Whether the list has any filter at all — what the neighbours mode does not combine with. */
function repeatBusy(params: BaseParams & ServiceListFilters): boolean {
  return !!params.search || SERVICE_FILTER_FIELDS.some((key) => params[key] !== undefined);
}

export interface ServiceRepeatMode {
  /** The list shows the neighbours. In this state it has no filter at all — the server forbids it. */
  active: boolean;
  /** What the list is selected by and how to leave it. Stands INSTEAD of the filter panel and presets. */
  banner: ReactNode;
}

/**
 * The neighbours mode of the request list: entered by the address, switched off by a filter and by
 * the button.
 *
 * THE EARLIER FILTERS ARE REMOVED WHOLE, AND THAT IS NOT POLITENESS. Lists remember their filters
 * between sessions (ADR 0139): a person who yesterday picked "my site" and "only urgent" would
 * follow the link today and get a 422 — or, had the server tolerated the filter, a list that does
 * not match the number in the tag. So entering the mode is the only parameter update that clears
 * every `SERVICE_FILTER_FIELDS` and the search line at once.
 *
 * THE MODE HAS NOTHING TO BE REMEMBERED BY: `repeatFor` lives in the list parameters but is not in
 * `SERVICE_FILTER_FIELDS` — otherwise in the morning a person would open the tab in yesterday's
 * list of neighbours with no trace of where it came from.
 *
 * THE ADDRESS PARAMETER IS REMOVED AFTER IT IS READ, like the neighbouring `?chat=1`: left in
 * place, it would not let the same link enter the mode a second time — the address would not
 * change, so there would be no reason to read it again. Nobody asks the tab: `repeatFor` is
 * addressed to exactly one list, unlike `?open=`, which all the tabs of the section take at once.
 */
export function useServiceRepeatMode({
  params,
  setParams,
  onEnter,
}: {
  params: BaseParams & ServiceListFilters;
  setParams: Dispatch<SetStateAction<BaseParams & ServiceListFilters>>;
  /** Close the card the person came from: the link is pressed inside it, and leads into the list under it. */
  onEnter: () => void;
}): ServiceRepeatMode {
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get('repeatFor');

  // The handler arrives as a new function on every render of the page; as a dependency of the
  // effect it would re-enter the mode on every repaint of the list.
  const onEnterRef = useRef(onEnter);
  onEnterRef.current = onEnter;

  useEffect(() => {
    if (!requested) return;
    setParams((prev) => {
      const next = { ...prev, page: 1, search: undefined, repeatFor: requested };
      for (const key of SERVICE_FILTER_FIELDS) next[key] = undefined;
      return next;
    });
    onEnterRef.current();
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('repeatFor');
        return next;
      },
      { replace: true },
    );
  }, [requested, setParams, setSearchParams]);

  /*
   * A mode switched off by a filter (`serviceRepeatQuery`) is removed from the list state too —
   * otherwise a filter the person cleared would revive it on its own, while the banner above the
   * table kept promising neighbours that are no longer in the query.
   */
  const busy = repeatBusy(params);
  useEffect(() => {
    if (!params.repeatFor || !busy) return;
    setParams((prev) => ({ ...prev, repeatFor: undefined }));
  }, [params.repeatFor, busy, setParams]);

  // The mode is shown exactly when it is applied to the query: a banner above a list selected by
  // something else would be a second answer to the same question — and the one that lies.
  const active = !!params.repeatFor && !busy;
  const banner = active ? (
    <Space wrap>
      <Tag color="orange" icon={<LinkOutlined />} style={{ marginInlineEnd: 0 }}>
        Заявки по одному аппарату
      </Tag>
      {/* Why this list has neither filters nor queues is said in words: a list that lost half of its
          header would otherwise read as broken. */}
      <Typography.Text type="secondary">
        Показаны заявки, которые посчитала метка «по аппарату»: отборы к ним не применяются.
      </Typography.Text>
      <Button size="small" onClick={() => setParams((prev) => ({ ...prev, repeatFor: undefined }))}>
        Показать все заявки
      </Button>
    </Space>
  ) : null;

  return { active, banner };
}

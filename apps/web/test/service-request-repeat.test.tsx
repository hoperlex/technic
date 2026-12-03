import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import type { AuthUser, ServiceRequestDto } from '@technic/contracts';
import { json, mockHttp, type HttpMock, type RouteMap } from './http';
import { renderWithUser } from './render';
import { observedQueryKeys } from './query';
import { emptyList, list } from './factories/common';
import { serviceOperator, serviceRequest } from './factories/service';
import { objectDto } from './factories/waste';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import { RequestsTab } from '../src/pages/service/RequestsTab';
import { serviceRepeatHint } from '@entities/service-request';
import { serviceRepeatQuery } from '../src/pages/service/serviceRequestRepeat';

/**
 * The mark "other requests on the same unit within the window" (ADR 0259): the tag «+N по
 * аппарату» at the number, the same tag in the phone card, the highlight of the row and of the
 * card, the line of the card with its link and the list filter «Есть другие за N дней».
 *
 * THE MAIN THING PROVED HERE IS THAT THE PORTAL READS THE MARK AND DOES NOT COUNT IT. So the
 * fixtures describe a whole server answer: the window is per row and neighbours are counted in the
 * viewer's scope — a portal that assembled a "similar" filter from the unit and dates would show
 * not the number the person just saw in the tag, and this test would not notice it.
 *
 * THERE ARE THREE STATES AND THEY ARE KEPT APART ON PURPOSE: no mark at all (the window is switched
 * off), `count: 0` ("counted, none") and `count > 0`. There is no tag in the first two, but the
 * filter must work at zero — merge the two cases and the portal would hide a working filter or
 * offer a switched-off one.
 *
 * THE WORDS ARE PART OF THE CONTRACT WITH THE OWNER: no «Повтор», «закрытые» or «предыдущие» may
 * appear on the screen — the mark never compared what broke, and neighbours are counted in both
 * directions and in any status but cancelled.
 */

const OPERATOR: AuthUser = serviceOperator();

/** Two other requests on the unit within the window of 30 days; the newest was filed on 12.08.2026. */
const repeated = (over: Partial<ServiceRequestDto> = {}): ServiceRequestDto =>
  serviceRequest({
    repeat: { count: 2, windowDays: 30, lastAt: '2026-08-12T09:00:00.000Z' },
    ...over,
  });

function renderTab(
  items: ServiceRequestDto[],
  viewport?: Viewport,
  over: RouteMap = {},
): HttpMock & { queryClient: QueryClient } {
  const http = mockHttp({
    'GET /service-requests': () => json(list(items)),
    // The static path is described before `:id`, or the parametrised template would catch it too.
    'GET /service-requests/executor-candidates': () => json(emptyList()),
    // The card asks for the request itself, drawing from the list row only while a fresh one travels.
    'GET /service-requests/:id': ({ params }) =>
      json(items.find((r) => r.id === params.id) ?? items[0]!),
    'GET /service-requests/:id/history': () => json([]),
    'GET /objects': () => json(list([objectDto()])),
    'GET /departments': () => json(emptyList()),
    'GET /counterparties': () => json(emptyList()),
    'GET /office-equipment': () => json(emptyList()),
    'GET /office-equipment-types': () => json(emptyList()),
    ...over,
  });
  const { queryClient } = renderWithUser(<RequestsTab />, { user: OPERATOR, viewport });
  return { ...http, queryClient };
}

describe('the tag «+N по аппарату» in the list', () => {
  it('stands at the number and names the period in the hint', async () => {
    renderTab([repeated()]);

    const tag = await screen.findByText('+2 по аппарату');
    /*
     * The hint is checked together with the tag, not apart: «+2» with no period is a statement with
     * nothing to argue against. The text is spelled in full and so guards the words too: the hint
     * promises OTHER REQUESTS ON THE UNIT, not "closed ones" and not a "repeated failure" — whether
     * the same thing broke the mark does not know at all.
     */
    fireEvent.mouseEnter(tag);
    expect(
      await screen.findByText('По этому аппарату есть другие заявки в пределах 30 дней'),
    ).toBeDefined();
    expect(screen.queryByText(/Повтор|закрыт|предыдущ/)).toBeNull();
  });

  it('the hint declines the period: 1 день, 21 дня, 11 дней', () => {
    const hint = (windowDays: number) => serviceRepeatHint({ count: 1, windowDays, lastAt: null });
    expect(hint(1)).toBe('По этому аппарату есть другие заявки в пределах 1 дня');
    expect(hint(21)).toBe('По этому аппарату есть другие заявки в пределах 21 дня');
    expect(hint(11)).toBe('По этому аппарату есть другие заявки в пределах 11 дней');
    expect(hint(30)).toBe('По этому аппарату есть другие заявки в пределах 30 дней');
  });

  it('none found — no tag, but the filter stays: the mark works', async () => {
    renderTab([serviceRequest({ repeat: { count: 0, windowDays: 30, lastAt: null } })]);
    await screen.findByText('СО-14');

    expect(screen.queryByText(/по аппарату/)).toBeNull();
    // Zero is "counted, none found", and selecting by the mark over the whole list is allowed.
    expect(screen.getByLabelText('Есть другие за 30 дней')).toBeDefined();
  });

  it('the mark is off — neither the tag nor the filter', async () => {
    // The row has no `repeat` field at all: the window is switched off, or the request has no unit
    // or is cancelled. The portal has to tell this from zero — the states differ.
    renderTab([serviceRequest()]);
    await screen.findByText('СО-14');

    expect(screen.queryByText(/по аппарату/)).toBeNull();
    expect(screen.queryByLabelText(/Есть другие за/)).toBeNull();
    // The filter panel stays in place: what vanished is the mark's filter, not the whole header.
    expect(screen.getByLabelText('Только срочные')).toBeDefined();
  });

  it('on the phone the same tag stands in the badges of the list card', async () => {
    renderTab([repeated()], MOBILE_VIEWPORT);
    await screen.findByText('СО-14');

    // There is no table on the phone at all (ADR 0030): the tag found is in the card.
    expect(document.querySelector('.ant-table')).toBeNull();
    expect(screen.getByText('+2 по аппарату')).toBeDefined();
  });

  it('the filter label follows the window of the server, not a hard-coded number', async () => {
    renderTab([repeated({ repeat: { count: 1, windowDays: 14, lastAt: null } })]);
    await screen.findByText('СО-14');

    expect(screen.getByLabelText('Есть другие за 14 дней')).toBeDefined();
    expect(screen.queryByLabelText('Есть другие за 30 дней')).toBeNull();
  });
});

describe('the highlight of a request with neighbours', () => {
  it('lights the table row, and only the row with the mark', async () => {
    renderTab([
      repeated({ id: 'sr-1', displayNumber: 'СО-14' }),
      serviceRequest({
        id: 'sr-2',
        displayNumber: 'СО-15',
        repeat: { count: 0, windowDays: 30, lastAt: null },
      }),
      serviceRequest({ id: 'sr-3', displayNumber: 'СО-16' }),
    ]);
    const lit = (await screen.findByText('СО-14')).closest('tr');
    const zero = (await screen.findByText('СО-15')).closest('tr');
    const none = (await screen.findByText('СО-16')).closest('tr');

    expect(lit?.classList.contains('data-row--notice')).toBe(true);
    // A zero and a missing mark are drawn as before: the highlight stands exactly where the tag does.
    expect(zero?.classList.contains('data-row--notice')).toBe(false);
    expect(none?.classList.contains('data-row--notice')).toBe(false);
    // The row stays clickable: the opt-in class adds to the existing one instead of replacing it.
    expect(lit?.classList.contains('data-row--clickable')).toBe(true);
  });

  it('lights the phone card the same way', async () => {
    renderTab(
      [
        repeated({ id: 'sr-1', displayNumber: 'СО-14' }),
        serviceRequest({ id: 'sr-3', displayNumber: 'СО-16' }),
      ],
      MOBILE_VIEWPORT,
    );
    const lit = (await screen.findByText('СО-14')).closest('.list-card');
    const plain = (await screen.findByText('СО-16')).closest('.list-card');

    expect(lit?.classList.contains('list-card--notice')).toBe(true);
    expect(plain?.classList.contains('list-card--notice')).toBe(false);
  });
});

describe('the list filter «Есть другие за N дней»', () => {
  it('goes to the server as the flag', async () => {
    const http = renderTab([repeated()]);
    await screen.findByText('СО-14');

    fireEvent.click(screen.getByLabelText('Есть другие за 30 дней'));

    // The filter goes as a parameter instead of being assembled by the portal from the unit and
    // dates: the rule is one and lives on the server (`serviceRequestRepeatWhere`). The parameter
    // keeps its first name — bundles of the previous contract send it too.
    await waitFor(() =>
      expect(http.lastCall('GET /service-requests')?.query.get('repeat')).toBe('true'),
    );
  });
});

describe('the link «Показать эти заявки» from the card', () => {
  /** Open the card the way a person does: by pressing a list row. */
  const openCard = async (): Promise<void> => {
    fireEvent.click(await screen.findByText('СО-14'));
    await screen.findByText('Другие заявки по аппарату');
  };

  it('leads into a list with a single `repeatFor` — the earlier filter is off', async () => {
    const http = renderTab([repeated()]);
    await screen.findByText('СО-14');

    /*
     * The filter is set BEFORE, and that is the point of the case: lists remember their filters
     * between sessions (ADR 0139), so a person comes to the link with a list that is not clean. Had
     * the filter stayed, the server would answer 422 (`repeatFor` combines with nothing), and had it
     * tolerated the filter, the list would not match the number in the tag, and «+2 по аппарату»
     * would read as the portal lying.
     */
    fireEvent.click(screen.getByLabelText('Только срочные'));
    await waitFor(() =>
      expect(http.lastCall('GET /service-requests')?.query.get('urgent')).toBe('true'),
    );

    await openCard();
    const link = screen.getByText('Показать эти заявки');
    // A real link with an address, not a button: the list is also opened in a neighbouring tab,
    // so as not to lose the card the person came from.
    expect(link.getAttribute('href')).toBe('/office-equipment?tab=requests&repeatFor=sr-1');

    fireEvent.click(link);

    await waitFor(() => {
      const last = http.lastCall('GET /service-requests');
      expect(last?.query.get('repeatFor')).toBe('sr-1');
      expect(last?.query.get('urgent')).toBeNull();
    });
    // The only substantive parameter is the mode itself: not a single filter went beside it.
    const last = http.lastCall('GET /service-requests');
    expect(last?.query.get('search')).toBeNull();
    expect(last?.query.get('status')).toBeNull();
    expect(last?.query.get('page')).toBe('1');
  });

  it('in the neighbours mode there are no filters or queues on the screen, and the way out is named', async () => {
    renderTab([repeated()]);
    await screen.findByText('СО-14');
    await openCard();

    fireEvent.click(screen.getByText('Показать эти заявки'));

    // The banner explains why the list is incomplete: a list whose header silently lost half of
    // itself reads as broken.
    expect(await screen.findByText('Заявки по одному аппарату')).toBeDefined();
    // The banner names the mark in words: a literal placeholder «+N» must never reach the screen.
    expect(screen.getByText(/метка «по аппарату»/)).toBeDefined();
    expect(screen.queryByText(/\+N/)).toBeNull();
    /*
     * The filters and queues are removed not for looks: the server does not accept them beside
     * `repeatFor`, and «Отметить все прочитанными» applies the set WITHOUT the mode — it would
     * clear not what is on the screen but the whole scope of the reader.
     */
    expect(screen.queryByLabelText('Только срочные')).toBeNull();
    expect(screen.queryByText('Отметить все прочитанными')).toBeNull();
  });

  it('«Показать все заявки» brings the usual list back', async () => {
    const http = renderTab([repeated()]);
    const LIST = ['service-requests', 'list'];
    await screen.findByText('СО-14');
    const usual = observedQueryKeys(http.queryClient, LIST);
    expect(usual).toHaveLength(1);
    expect(http.lastCall('GET /service-requests')?.query.get('repeatFor')).toBeNull();
    await openCard();
    fireEvent.click(screen.getByText('Показать эти заявки'));
    await waitFor(() =>
      expect(http.lastCall('GET /service-requests')?.query.get('repeatFor')).toBe('sr-1'),
    );

    fireEvent.click(screen.getByText('Показать все заявки'));

    /*
     * The usual list has to come back under the very key the tab opened with, whose request
     * carried no `repeatFor`. While that entry is younger than the LIVE term, the production
     * client shows it from the cache and sends nothing, so the return is read from the observed
     * key, not from the request log.
     */
    await waitFor(() => expect(observedQueryKeys(http.queryClient, LIST)).toEqual(usual));
    // The header came back whole: the mode ended rather than stayed half on.
    expect(screen.getByLabelText('Только срочные')).toBeDefined();
  });
});

/**
 * The server meets a mode combined with a filter by a refusal (422), and the portal must not bring
 * it to that.
 *
 * The check stands on the assembly of the query itself, not on the screen, because the list has more
 * doors to a filter than the filter panel: the «Что ищем?» search line (the bar above the list on
 * the phone) stays in place in the mode as well. The rule is one and lives in one place — it is
 * presented there.
 */
describe('the neighbours mode and a filter never meet in one query', () => {
  const base = { page: 1, pageSize: 20, sortOrder: 'asc' as const, repeatFor: 'sr-1' };

  it('alone it goes; together with a search or a filter the mode yields', () => {
    expect(serviceRepeatQuery({ ...base }).repeatFor).toBe('sr-1');
    // A typed search wins: the person asked to find, not to show neighbours.
    expect(serviceRepeatQuery({ ...base, search: 'Kyocera' }).repeatFor).toBeUndefined();
    expect(serviceRepeatQuery({ ...base, urgent: 'true' }).repeatFor).toBeUndefined();
    // A cleared filter does not revive the mode — by then the parameter is gone from the list state too.
    expect(serviceRepeatQuery({ ...base, urgent: undefined }).repeatFor).toBe('sr-1');
  });
});

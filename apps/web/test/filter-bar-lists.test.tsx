import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { serviceRequestStatusLabels, type AuthUser } from '@technic/contracts';
import { json, mockHttp, type HttpMock, type RouteMap } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList, list } from './factories/common';
import { mechLessorRental, mechRequest, mechSummary } from './factories/mech';
import { serviceOperator, serviceRequest } from './factories/service';
import {
  clickStripCheckbox,
  pickInStrip,
  stripShape,
  typeStripRange,
  type StripControl,
} from './filterStrip';
import { RequestsTab as ServiceRequestsTab } from '../src/pages/service/RequestsTab';
import { WarrantiesTab } from '../src/pages/service/WarrantiesTab';
import { MechRequestsPage } from '../src/pages/mech/MechRequestsPage';
import { AutoPartReceiptsTab } from '../src/pages/garage/AutoPartReceiptsTab';

/**
 * Characterization of the desktop filter strips drawn from filter descriptors (FSD §3.3).
 *
 * Every list here draws its strip from the same descriptors its phone sheet reads, and the strips
 * moved from three diverging renderers to one shared `FilterBar`. Pinned per list: the controls of
 * the strip in their order with the widths, placeholders and states people see, and the query
 * parameters a choice in each kind of control sends. Written against the base before the move; a
 * difference after it is a change of the list, not of its rendering.
 */

const empty = () => json(emptyList());

/** The list's request as the server received it last. */
const lastQuery = (http: HttpMock, route: string) => http.lastCall(route)?.query;

/** Wait until the strip has drawn its first select: the strip renders with the list. */
async function stripReady(): Promise<void> {
  await waitFor(() => {
    if (!document.querySelector('.page-layout__filters .ant-select')) {
      throw new Error('полоса фильтров ещё не нарисована');
    }
  });
}

const RESET: StripControl = { kind: 'button', text: 'Сбросить' };

beforeEach(() => {
  localStorage.clear();
});

describe('Оргтехника: заявки', () => {
  const ROUTE = 'GET /service-requests';
  const routes: RouteMap = {
    [ROUTE]: () => json(list([serviceRequest()])),
    'GET /objects': empty,
    'GET /departments': empty,
    'GET /counterparties': empty,
    'GET /office-equipment': empty,
    'GET /office-equipment-types': empty,
    'GET /service-requests/executor-candidates': empty,
  };
  const select = (placeholder: string): StripControl => ({
    kind: 'select',
    placeholder,
    width: '200px',
    searchable: true,
  });
  const checkbox = (text: string, checked = false): StripControl => ({
    kind: 'checkbox',
    text,
    checked,
  });

  /** The strip as an unfiltered list opens: the longest strip of all, so pinned once here. */
  const INITIAL: StripControl[] = [
    {
      kind: 'multiSelect',
      placeholder: 'Все статусы',
      width: '260px',
      searchable: true,
    },
    checkbox('Ждут меня'),
    checkbox('Только срочные'),
    select('Все объекты'),
    select('Все отделы'),
    select('Все исполнители'),
    select('Все типы'),
    checkbox('Мои заявки'),
    checkbox('Только гарантийные'),
    checkbox('Расхождение по объекту'),
    select('Любой предмет'),
    { kind: 'range', placeholder: ['Начальная дата', 'Конечная дата'] },
  ];

  /** The list under the service operator, ready once its first page is on screen. */
  async function renderList(): Promise<HttpMock> {
    const http = mockHttp(routes);
    renderWithUser(<ServiceRequestsTab />, { user: serviceOperator() });
    await screen.findByText('СО-14');
    return http;
  }

  // Two tests and not one: the whole scenario outgrew the 20 s budget on a loaded host.
  it('полоса', async () => {
    await renderList();
    expect(stripShape()).toEqual(INITIAL);
  });

  it('параметры запроса и сброс', async () => {
    const http = await renderList();

    await pickInStrip('Все статусы', serviceRequestStatusLabels.in_work);
    await waitFor(() => expect(lastQuery(http, ROUTE)?.get('status')).toBe('in_work'));

    clickStripCheckbox('Только срочные');
    await waitFor(() => expect(lastQuery(http, ROUTE)?.get('urgent')).toBe('true'));

    typeStripRange('01.11.2026', '30.11.2026');
    await waitFor(() => {
      expect(lastQuery(http, ROUTE)?.get('createdFrom')).toBe('2026-11-01');
      expect(lastQuery(http, ROUTE)?.get('createdTo')).toBe('2026-11-30');
    });
    expect(lastQuery(http, ROUTE)?.get('status')).toBe('in_work');

    // The reset closes the strip, after the last filter.
    const shape = stripShape();
    expect(shape.at(-1)).toEqual(RESET);
    expect(shape[2]).toEqual(checkbox('Только срочные', true));

    // Back to the unfiltered key: the list answers from the cache, so the claim is the strip's
    // own state — every control empty again and the reset gone.
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить' }));
    await waitFor(() => expect(stripShape()).toEqual(INITIAL));
  });
});

describe('Оргтехника: гарантии', () => {
  const ROUTE = 'GET /service-requests/warranties';

  it('полоса и параметры запроса', async () => {
    const http = mockHttp({
      [ROUTE]: empty,
      'GET /objects': empty,
      'GET /departments': empty,
      'GET /office-equipment': empty,
      'GET /office-equipment-types': empty,
    });
    renderWithUser(<WarrantiesTab />, {});
    await stripReady();
    await waitFor(() => expect(http.countOf(ROUTE)).toBeGreaterThan(0));

    const select = (placeholder: string): StripControl => ({
      kind: 'select',
      placeholder,
      width: '200px',
      searchable: true,
    });
    expect(stripShape()).toEqual([
      select('Техника и ремонты'),
      select('Все объекты'),
      select('Все отделы'),
      select('Все типы'),
      { kind: 'checkbox', text: 'Истекает в 30 дней', checked: false },
    ]);

    await pickInStrip('Техника и ремонты', 'Только ремонты');
    await waitFor(() => expect(lastQuery(http, ROUTE)?.get('kind')).toBe('repair'));

    clickStripCheckbox('Истекает в 30 дней');
    await waitFor(() => expect(lastQuery(http, ROUTE)?.get('expiring')).toBe('true'));
    expect(stripShape().at(-1)).toEqual(RESET);
  });
});

/** The office's mechanization tabs share one descriptor set and one strip. */
describe('Механизация', () => {
  const routes: RouteMap = {
    'GET /mech-requests': () => json(list([mechRequest()])),
    'GET /mech-requests/summary': () => json(mechSummary()),
    'GET /mech-requests/rentals': empty,
    'GET /mech-requests/history': empty,
    'GET /mech-requests/history/summary': () =>
      json({ closed: 0, rentals: 0, cancelled: 0, days: 0, hours: 0, shifts: 0, cost: '0.00' }),
    'GET /objects': empty,
    'GET /departments': empty,
    'GET /counterparties': empty,
    'GET /mech-models': empty,
  };
  const select = (placeholder: string): StripControl => ({
    kind: 'select',
    placeholder,
    width: '200px',
    searchable: true,
  });
  const period: StripControl = { kind: 'range', placeholder: ['Аренда с', 'по'], width: '250px' };
  const num: StripControl = { kind: 'input', placeholder: 'Поиск по № заявки', width: '160px' };
  const overdue = (checked = false): StripControl => ({
    kind: 'checkbox',
    text: 'Просрочен возврат',
    checked,
  });

  /**
   * The route each tab asks, read from the calls rather than assumed: «В аренде» and the journal
   * have their own doors, and the claim is about the parameters that reach the tab's own one.
   */
  function tabRoute(http: HttpMock, tab: string): string {
    if (tab === 'history') return 'GET /mech-requests/history';
    const rentals = http.countOf('GET /mech-requests/rentals') > 0;
    return tab === 'rentals' && rentals ? 'GET /mech-requests/rentals' : 'GET /mech-requests';
  }

  it('«Заявки»: полоса и параметры запроса', async () => {
    const http = mockHttp(routes);
    renderWithUser(<MechRequestsPage />, { route: '/mech?tab=requests' });
    await stripReady();

    expect(stripShape()).toEqual([
      select('Все заявители'),
      select('Все площадки'),
      select('Любая модель'),
      select('Все статусы'),
      select('Все арендодатели'),
      period,
      select('Любая'),
      select('Счёт: любой'),
      overdue(),
      num,
    ]);

    const route = tabRoute(http, 'requests');
    await pickInStrip('Любая', 'Ждёт визы');
    await waitFor(() => expect(lastQuery(http, route)?.get('approved')).toBe('false'));

    clickStripCheckbox('Просрочен возврат');
    await waitFor(() => expect(lastQuery(http, route)?.get('overdue')).toBe('true'));

    typeStripRange('01.11.2026', '30.11.2026');
    await waitFor(() => {
      expect(lastQuery(http, route)?.get('periodFrom')).toBe('2026-11-01');
      expect(lastQuery(http, route)?.get('periodTo')).toBe('2026-11-30');
    });

    // The number search stands after the filters, the reset after the search.
    const shape = stripShape();
    expect(shape.slice(-3)).toEqual([overdue(true), num, RESET]);
  });

  it('«В аренде»: полоса без статуса и параметры запроса', async () => {
    const http = mockHttp(routes);
    renderWithUser(<MechRequestsPage />, { route: '/mech?tab=rentals' });
    await stripReady();

    expect(stripShape()).toEqual([
      select('Все заявители'),
      select('Все площадки'),
      select('Любая модель'),
      select('Все арендодатели'),
      period,
      select('Любая'),
      select('Счёт: любой'),
      overdue(),
      num,
    ]);

    const route = tabRoute(http, 'rentals');
    await pickInStrip('Счёт: любой', 'ждёт визы');
    await waitFor(() => expect(lastQuery(http, route)?.get('lessorReceipt')).toBe('pending'));
    expect(stripShape().at(-1)).toEqual(RESET);
  });

  it('«История»: полоса с выгрузкой и параметры запроса', async () => {
    const http = mockHttp(routes);
    renderWithUser(<MechRequestsPage />, { route: '/mech?tab=history' });
    await stripReady();

    const exportButton: StripControl = { kind: 'button', text: 'Выгрузить' };
    expect(stripShape()).toEqual([
      select('Все заявители'),
      select('Все площадки'),
      select('Любая модель'),
      select('Выполненные и отменённые'),
      select('Все арендодатели'),
      period,
      select('Любая'),
      select('Счёт: любой'),
      num,
      exportButton,
    ]);

    const route = tabRoute(http, 'history');
    await pickInStrip('Любая', 'Есть');
    await waitFor(() => expect(lastQuery(http, route)?.get('approved')).toBe('true'));

    // The export stays last: it downloads exactly the slice set to its left.
    expect(stripShape().slice(-3)).toEqual([num, RESET, exportButton]);
  });
});

describe('Механизация: аренды арендодателя', () => {
  const ROUTE = 'GET /mech-requests/lessor-rentals';
  const lessor: AuthUser = authUser({
    id: 'user-lessor',
    role: 'operator',
    counterpartyType: 'mech_lessor',
    counterpartyId: 'cp-mech-7',
  });

  it('полоса и параметры запроса', async () => {
    const http = mockHttp({ [ROUTE]: () => json(list([mechLessorRental()])) });
    renderWithUser(<MechRequestsPage />, { route: '/mech', user: lessor });
    await stripReady();

    const search: StripControl = {
      kind: 'input',
      placeholder: 'Номер, модель, площадка, адрес',
      width: '240px',
    };
    expect(stripShape()).toEqual([
      { kind: 'range', placeholder: ['Аренда с', 'по'], width: '250px' },
      { kind: 'select', placeholder: 'Счёт: любой', width: '200px', searchable: true },
      search,
    ]);

    await pickInStrip('Счёт: любой', 'нет');
    await waitFor(() => expect(lastQuery(http, ROUTE)?.get('lessorReceipt')).toBe('missing'));

    typeStripRange('01.11.2026', '30.11.2026');
    await waitFor(() => {
      expect(lastQuery(http, ROUTE)?.get('periodFrom')).toBe('2026-11-01');
      expect(lastQuery(http, ROUTE)?.get('periodTo')).toBe('2026-11-30');
    });
    expect(stripShape().slice(-2)).toEqual([search, RESET]);
  });
});

describe('Гараж: чеки автозапчастей', () => {
  const ROUTE = 'GET /auto-part-receipts';

  it('полоса и параметры запроса', async () => {
    const http = mockHttp({
      [ROUTE]: () => json({ items: [], total: 0, page: 1, pageSize: 50 }),
      'GET /auto-part-receipts/summary': () => json({}),
      'GET /vehicles': empty,
    });
    renderWithUser(<AutoPartReceiptsTab />, {});
    await stripReady();

    const search: StripControl = {
      kind: 'input',
      placeholder: 'Продавец, номер или наименование',
      width: '280px',
    };
    const initial = stripShape();
    expect(initial).toEqual([
      { kind: 'range', placeholder: ['Чеки с', 'по'], width: '260px' },
      { kind: 'select', placeholder: 'Вся техника', width: '260px', searchable: true },
      { kind: 'checkbox', text: 'Помеченные к удалению', checked: false },
      search,
    ]);

    clickStripCheckbox('Помеченные к удалению');
    await waitFor(() => expect(lastQuery(http, ROUTE)?.get('deletionMarked')).toBe('true'));

    typeStripRange('01.08.2026', '31.08.2026');
    await waitFor(() => {
      expect(lastQuery(http, ROUTE)?.get('from')).toBe('2026-08-01');
      expect(lastQuery(http, ROUTE)?.get('to')).toBe('2026-08-31');
    });
    expect(stripShape().slice(-2)).toEqual([search, RESET]);

    // Back to the unfiltered key: the list answers from the cache, so the claim is the strip's
    // own state — every control empty again and the reset gone.
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить' }));
    await waitFor(() => expect(stripShape()).toEqual(initial));
  });
});

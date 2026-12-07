import { beforeEach, describe, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import type { GarageDriverListDto, GarageVehicleListDto } from '@technic/contracts';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList, list } from './factories/common';
import { objectDto } from './factories/waste';
import { MOBILE_VIEWPORT } from './viewport';
import { panelSearch, pickInStrip, sheetShape, stripShape } from './filterStrip';
import { GaragePage } from '../src/pages/garage';
import { AsyncContent } from '@shared/ui';

/**
 * Characterization of the garage day-slice filters before and after their move to one description
 * (FSD §3.3, owner survey 07.12.2026): the desktop strip, the phone sheet and panel search, and
 * what the list request carries. The name and plate searches stay in the column headers on the
 * desktop (19.10 decision); the set filters' own request shape is pinned by garage-filters.test.
 */

const ON_DATE = '2026-07-24';
const NORTH = objectDto({ id: '11111111-1111-4111-8111-111111111111', name: 'ЖК Северный' });

const page = { items: [], total: 0, page: 1, pageSize: 50, onDate: ON_DATE };

function renderPage(tab: 'vehicles' | 'drivers', mobile = false): HttpMock {
  const http = mockHttp({
    'GET /garage/vehicles': () => json(page satisfies GarageVehicleListDto),
    'GET /garage/vehicles/summary': () =>
      json({
        total: 0,
        free: 0,
        onRoute: 0,
        onSite: 0,
        unavailable: 0,
        routesWithoutDriver: 0,
        onDate: ON_DATE,
      }),
    'GET /garage/drivers': () => json(page satisfies GarageDriverListDto),
    'GET /garage/drivers/summary': () =>
      json({ total: 0, free: 0, assigned: 0, documentsIncomplete: 0, onDate: ON_DATE }),
    'GET /objects': () => json(list([NORTH])),
    'GET /vehicle-classifications': () => json(emptyList()),
    'GET /vehicle-maintenance/snapshot': ({ query }) =>
      json({ on: query.get('on') ?? '', items: [] }),
    'GET /auto-part-receipts/vehicles/snapshot': ({ query }) =>
      json({ to: query.get('to') ?? '', items: [] }),
  });
  renderWithUser(
    <AsyncContent>
      <GaragePage />
    </AsyncContent>,
    {
      user: authUser({ role: 'admin' }),
      route: `/garage?tab=${tab}&date=${ON_DATE}`,
      viewport: mobile ? MOBILE_VIEWPORT : undefined,
    },
  );
  return http;
}

beforeEach(() => localStorage.clear());

describe('Гараж, водители: отборы', () => {
  const ROUTE = 'GET /garage/drivers';

  it('полоса десктопа и параметры запроса', async () => {
    const http = renderPage('drivers');
    await waitFor(() => expect(http.countOf(ROUTE)).toBeGreaterThan(0));
    await waitFor(() => expect(stripShape()).toHaveLength(4));

    expect(stripShape()).toEqual([
      { kind: 'select', placeholder: 'Любое состояние', width: '180px', searchable: false },
      { kind: 'select', placeholder: 'Любые документы', width: '190px', searchable: false },
      { kind: 'multiSelect', placeholder: 'Все объекты', width: '300px', searchable: true },
      // No search among three forms (owner, 07.12.2026): a multiple select searches by default,
      // so the descriptor says so explicitly.
      { kind: 'multiSelect', placeholder: 'Все бланки', width: '220px', searchable: false },
    ]);

    await pickInStrip('Любое состояние', 'свободен');
    await waitFor(() => expect(http.lastCall(ROUTE)?.query.get('state')).toBe('free'));
    await pickInStrip('Любые документы', 'Есть пробелы');
    await waitFor(() => expect(http.lastCall(ROUTE)?.query.get('documents')).toBe('incomplete'));
    expect(http.lastCall(ROUTE)?.query.get('state')).toBe('free');
  });

  it('шит и поиск телефона', async () => {
    renderPage('drivers', true);
    expect(await waitFor(() => panelSearch())).toEqual({
      placeholder: 'ФИО или табельный номер',
      submit: false,
    });
    expect(await sheetShape()).toEqual([
      { label: 'Состояние', kind: 'select', placeholder: 'Любое состояние' },
      { label: 'Документы', kind: 'select', placeholder: 'Любые документы' },
      { label: 'Объект', kind: 'multiSelect', placeholder: 'Все объекты' },
      { label: 'Бланк', kind: 'multiSelect', placeholder: 'Все бланки' },
    ]);
  });
});

describe('Гараж, техника: отборы', () => {
  const ROUTE = 'GET /garage/vehicles';

  it('полоса десктопа и параметры запроса', async () => {
    const http = renderPage('vehicles');
    await waitFor(() => expect(http.countOf(ROUTE)).toBeGreaterThan(0));
    await waitFor(() => expect(stripShape()).toHaveLength(4));

    expect(stripShape()).toEqual([
      { kind: 'select', placeholder: 'Любое состояние', width: '190px', searchable: false },
      { kind: 'select', placeholder: 'Показания: любые', width: '200px', searchable: false },
      { kind: 'multiSelect', placeholder: 'Любой тип ТС', width: '320px', searchable: true },
      { kind: 'multiSelect', placeholder: 'Все объекты', width: '300px', searchable: true },
    ]);

    await pickInStrip('Любое состояние', 'свободна');
    await waitFor(() => expect(http.lastCall(ROUTE)?.query.get('state')).toBe('free'));
    await pickInStrip('Показания: любые', 'Показания не сданы');
    await waitFor(() => expect(http.lastCall(ROUTE)?.query.get('readings')).toBe('pending'));
    expect(http.lastCall(ROUTE)?.query.get('state')).toBe('free');
  });

  it('шит и поиск телефона', async () => {
    renderPage('vehicles', true);
    expect(await waitFor(() => panelSearch())).toEqual({
      placeholder: 'Госномер, марка или гаражный номер',
      submit: false,
    });
    expect(await sheetShape()).toEqual([
      { label: 'Состояние', kind: 'select', placeholder: 'Любое состояние' },
      { label: 'Показания', kind: 'select', placeholder: 'Любые' },
      { label: 'Тип/категория ТС', kind: 'multiSelect', placeholder: 'Любой тип ТС' },
      { label: 'Объект', kind: 'multiSelect', placeholder: 'Все объекты' },
    ]);
  });
});

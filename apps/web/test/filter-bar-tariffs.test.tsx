import { beforeEach, describe, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList, list } from './factories/common';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import { pickInStrip, sheetShape, stripShape } from './filterStrip';
import { WasteTariffsTab } from '../src/pages/directories/WasteTariffsTab';

/**
 * Characterization of the waste tariffs filters before and after their move to one description
 * (FSD §3.3, owner survey 07.12.2026): the desktop strip, the phone sheet and what the grid request
 * carries. No owner decision changes anything visible here.
 */

const ROUTE = 'GET /waste-tariffs';

function renderTab(viewport?: Viewport): HttpMock {
  const http = mockHttp({
    [ROUTE]: () => json(emptyList()),
    'GET /waste-types': () =>
      json(
        list([
          {
            id: 'waste-soil',
            code: 'soil',
            name: 'Чистый грунт',
            description: '',
            sortOrder: 10,
            isActive: true,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ]),
      ),
    'GET /container-types': () => json(emptyList()),
    'GET /counterparties': () => json(emptyList()),
  });
  renderWithUser(<WasteTariffsTab />, {
    user: authUser({ id: 'user-admin', role: 'admin' }),
    viewport,
  });
  return http;
}

beforeEach(() => localStorage.clear());

describe('Цены вывоза: отборы', () => {
  it('полоса десктопа и параметры запроса', async () => {
    const http = renderTab();
    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));
    await waitFor(() => expect(stripShape()).toHaveLength(2));

    expect(stripShape()).toEqual([
      { kind: 'select', placeholder: 'Все типы мусора', width: '280px', searchable: true },
      { kind: 'select', placeholder: 'Все цены', width: '200px', searchable: false },
    ]);

    await pickInStrip('Все типы мусора', 'Чистый грунт');
    await waitFor(() => expect(http.lastCall(ROUTE)?.query.get('wasteTypeId')).toBe('waste-soil'));
    await pickInStrip('Все цены', 'Только отключённые');
    await waitFor(() => expect(http.lastCall(ROUTE)?.query.get('isActive')).toBe('false'));
    expect(http.lastCall(ROUTE)?.query.get('wasteTypeId')).toBe('waste-soil');
  });

  it('шит телефона', async () => {
    renderTab(MOBILE_VIEWPORT);
    expect(await sheetShape()).toEqual([
      { label: 'Тип мусора', kind: 'select', placeholder: 'Все типы мусора' },
      { label: 'Действие цены', kind: 'select', placeholder: 'Все цены' },
    ]);
  });
});

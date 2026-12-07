import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, waitFor } from '@testing-library/react';
import type { VehicleKindDto } from '@technic/contracts';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { emptyList, list } from './factories/common';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import { panelSearch, pickInStrip, sheetShape, stripShape } from './filterStrip';
import { VehicleTypesTab } from '../src/pages/directories/VehicleTypesTab';

/**
 * Characterization of the vehicle classification filters before and after their move to one
 * description (FSD §3.3, owner survey 07.12.2026): the desktop strip, the phone sheet and panel
 * search, and what the list request carries.
 */

const ROUTE = 'GET /vehicle-classifications';
const SEARCH = 'Поиск (код, тип, категория)';

const kind: VehicleKindDto = {
  id: 'kind-1',
  code: 'special_equipment',
  name: 'Спецтехника',
  sortOrder: 10,
  isActive: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function renderTab(viewport?: Viewport): HttpMock {
  const http = mockHttp({
    [ROUTE]: () => json(emptyList()),
    'GET /vehicle-types': () => json(emptyList()),
    'GET /vehicle-kinds': () => json(list([kind])),
    'GET /vehicle-categories': () => json(emptyList()),
  });
  renderWithUser(<VehicleTypesTab />, { viewport });
  return http;
}

const query = (http: HttpMock) => http.lastCall(ROUTE)?.query;

beforeEach(() => localStorage.clear());

describe('Типы ТС: отборы', () => {
  it('полоса десктопа и параметры запроса', async () => {
    const http = renderTab();
    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));

    expect(stripShape()).toEqual([
      { kind: 'input', placeholder: SEARCH, width: '220px' },
      { kind: 'select', placeholder: 'Вид', width: '200px', searchable: false },
      { kind: 'select', placeholder: 'Активность', width: '150px', searchable: false },
    ]);

    await pickInStrip('Вид', 'Спецтехника');
    await waitFor(() => expect(query(http)?.get('kindId')).toBe('kind-1'));
    await pickInStrip('Активность', 'Неактивные');
    await waitFor(() => expect(query(http)?.get('isActive')).toBe('false'));

    // The search waits for Enter, not for a pause in typing (owner, 07.12.2026, X4).
    const input = document.querySelector<HTMLInputElement>(`input[placeholder="${SEARCH}"]`)!;
    fireEvent.change(input, { target: { value: 'кран' } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(query(http)?.get('search')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', charCode: 13 });
    await waitFor(() => expect(query(http)?.get('search')).toBe('кран'));
    expect(query(http)?.get('kindId')).toBe('kind-1');
  });

  it('шит и поиск телефона', async () => {
    renderTab(MOBILE_VIEWPORT);
    // Enter applies the search on the phone too (X4).
    expect(await waitFor(() => panelSearch())).toEqual({
      placeholder: 'Код, тип, категория',
      submit: true,
    });
    expect(await sheetShape()).toEqual([
      { label: 'Вид техники', kind: 'select', placeholder: 'Любой вид' },
      { label: 'Активность', kind: 'select', placeholder: 'Все' },
    ]);
  });
});

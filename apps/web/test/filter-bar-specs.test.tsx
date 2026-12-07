import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, waitFor } from '@testing-library/react';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { emptyList } from './factories/common';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import { panelSearch, pickInStrip, sheetShape, stripShape } from './filterStrip';
import { VehicleSpecsTab } from '../src/pages/directories/VehicleSpecsTab';

/**
 * Characterization of the vehicle spec filters before and after their move to one description
 * (FSD §3.3, owner survey 07.12.2026): the desktop strip, the phone sheet and panel search, and
 * what the list request carries.
 */

const ROUTE = 'GET /vehicle-specs';
const SEARCH = 'Поиск (код/название/ед.)';

function renderTab(viewport?: Viewport): HttpMock {
  const http = mockHttp({ [ROUTE]: () => json(emptyList()) });
  renderWithUser(<VehicleSpecsTab />, { viewport });
  return http;
}

const query = (http: HttpMock) => http.lastCall(ROUTE)?.query;

beforeEach(() => localStorage.clear());

describe('ТТХ: отборы', () => {
  it('полоса десктопа и параметры запроса', async () => {
    const http = renderTab();
    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));

    expect(stripShape()).toEqual([
      { kind: 'input', placeholder: SEARCH, width: '240px' },
      { kind: 'select', placeholder: 'Активность', width: '150px', searchable: false },
    ]);

    await pickInStrip('Активность', 'Неактивные');
    await waitFor(() => expect(query(http)?.get('isActive')).toBe('false'));

    // The search waits for Enter, not for a pause in typing (owner, 07.12.2026, X4).
    const input = document.querySelector<HTMLInputElement>(`input[placeholder="${SEARCH}"]`)!;
    fireEvent.change(input, { target: { value: 'масса' } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(query(http)?.get('search')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', charCode: 13 });
    await waitFor(() => expect(query(http)?.get('search')).toBe('масса'));
    expect(query(http)?.get('isActive')).toBe('false');
  });

  it('шит и поиск телефона', async () => {
    renderTab(MOBILE_VIEWPORT);
    // Enter applies the search on the phone too (X4).
    expect(await waitFor(() => panelSearch())).toEqual({
      placeholder: 'Код, название, единица',
      submit: true,
    });
    expect(await sheetShape()).toEqual([
      { label: 'Активность', kind: 'select', placeholder: 'Все' },
    ]);
  });
});

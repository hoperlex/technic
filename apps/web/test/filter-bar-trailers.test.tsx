import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList } from './factories/common';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import {
  clickStripCheckbox,
  panelSearch,
  PAST_SEARCH_PAUSE_MS,
  pickInStrip,
  pressEnterInStrip,
  sheetShape,
  stripShape,
  typeInStrip,
  type StripControl,
} from './filterStrip';
import { TrailersTab } from '../src/pages/directories/TrailersTab';

/**
 * Characterization of the trailers filters before and after their move to one description (FSD
 * §3.3, owner survey 07.12.2026): the desktop strip, the phone sheet and panel search, and what
 * the list request carries.
 */

const ROUTE = 'GET /vehicle-trailers';

function renderTab(viewport?: Viewport): HttpMock {
  const http = mockHttp({ [ROUTE]: () => json(emptyList()) });
  renderWithUser(<TrailersTab />, {
    user: authUser({ id: 'user-admin', role: 'admin' }),
    viewport,
  });
  return http;
}

const query = (http: HttpMock) => http.lastCall(ROUTE)?.query;

beforeEach(() => localStorage.clear());

describe('Прицепы: отборы', () => {
  it('полоса десктопа и параметры запроса', async () => {
    const http = renderTab();
    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));

    // The search follows the filters in the strip's search slot (owner, 07.12.2026, X3).
    const initial: StripControl[] = [
      { kind: 'select', placeholder: 'Все типы', width: '170px', searchable: false },
      { kind: 'select', placeholder: 'Все состояния', width: '180px', searchable: false },
      { kind: 'checkbox', text: 'Показать архив', checked: false },
      { kind: 'input', placeholder: 'Госномер / марка / VIN / ПТС', width: '280px' },
    ];
    expect(stripShape()).toEqual(initial);

    await pickInStrip('Все типы', 'Полуприцеп');
    await waitFor(() => expect(query(http)?.get('kind')).toBe('semi_trailer'));
    await pickInStrip('Все состояния', 'Обслуживание');
    await waitFor(() => expect(query(http)?.get('status')).toBe('maintenance'));
    // The search waits for Enter, not for a pause in typing (owner, 07.12.2026, X4).
    typeInStrip('Госномер / марка / VIN / ПТС', 'АВ 1234');
    await new Promise((resolve) => setTimeout(resolve, PAST_SEARCH_PAUSE_MS));
    expect(query(http)?.get('search')).toBeNull();
    pressEnterInStrip('Госномер / марка / VIN / ПТС');
    await waitFor(() => expect(query(http)?.get('search')).toBe('АВ 1234'));
    clickStripCheckbox('Показать архив');
    await waitFor(() => expect(query(http)?.get('includeDeleted')).toBe('true'));
    expect(query(http)?.get('kind')).toBe('semi_trailer');

    // «Сбросить» (owner, 07.12.2026) clears the filters but not the search, as the phone sheet does.
    expect(stripShape().at(-1)).toEqual({ kind: 'button', text: 'Сбросить' });
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить' }));
    await waitFor(() => expect(query(http)?.get('includeDeleted')).toBeNull());
    expect(query(http)?.get('kind')).toBeNull();
    expect(query(http)?.get('search')).toBe('АВ 1234');
    expect(stripShape()).toEqual(initial);
  });

  it('шит и поиск телефона', async () => {
    renderTab(MOBILE_VIEWPORT);
    // Enter applies the search on the phone too (X4).
    expect(await waitFor(() => panelSearch())).toEqual({
      placeholder: 'Госномер, марка, ПТС',
      submit: true,
    });
    expect(await sheetShape()).toEqual([
      { label: 'Тип ТС', kind: 'select', placeholder: 'Все типы' },
      { label: 'Состояние', kind: 'select', placeholder: 'Все состояния' },
      { label: 'Показать архив', kind: 'switch' },
    ]);
  });
});

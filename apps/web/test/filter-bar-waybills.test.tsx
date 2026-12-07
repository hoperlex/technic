import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, waitFor } from '@testing-library/react';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList, list } from './factories/common';
import { objectDto } from './factories/waste';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import {
  panelSearch,
  PAST_SEARCH_PAUSE_MS,
  pickInStrip,
  sheetShape,
  stripShape,
  typeStripRange,
  type StripControl,
} from './filterStrip';
import { WaybillsPage } from '../src/pages/waybills';

/**
 * Characterization of the waybill journal filters before and after their move to one description
 * (FSD §3.3, owner survey 07.12.2026): the desktop strip, the phone sheet and panel search, and
 * what the journal request carries.
 */

const ROUTE = 'GET /waybills';
const SEARCH = 'Номер листа';

function renderPage(viewport?: Viewport, route?: string): HttpMock {
  const http = mockHttp({
    [ROUTE]: () => json(emptyList()),
    'GET /vehicles': () => json(emptyList()),
    'GET /drivers': () => json(emptyList()),
    'GET /objects': () => json(list([objectDto()])),
  });
  renderWithUser(<WaybillsPage />, { user: authUser({ role: 'admin' }), viewport, route });
  return http;
}

const query = (http: HttpMock) => http.lastCall(ROUTE)?.query;

const select = (placeholder: string, width: string, searchable = true): StripControl => ({
  kind: 'select',
  placeholder,
  width,
  searchable,
});

beforeEach(() => localStorage.clear());

describe('Путевые листы: отборы', () => {
  it('полоса десктопа и параметры запроса', async () => {
    const http = renderPage();
    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));

    expect(stripShape()).toEqual([
      { kind: 'input', placeholder: SEARCH, width: '220px' },
      select('Все бланки', '260px', false),
      select('Все статусы', '160px', false),
      select('Все площадки', '260px'),
      select('Вся техника', '220px'),
      select('Все водители', '220px'),
      { kind: 'range', placeholder: ['На дату с', 'по'], width: '250px' },
      select('Все листы', '190px', false),
    ]);

    await pickInStrip('Все статусы', 'Аннулирован');
    await waitFor(() => expect(query(http)?.get('status')).toBe('cancelled'));
    await pickInStrip('Все листы', 'Без коррекций');
    await waitFor(() => expect(query(http)?.get('correction')).toBe('false'));
    typeStripRange('01.11.2026', '30.11.2026');
    await waitFor(() => expect(query(http)?.get('dateTo')).toBe('2026-11-30'));
    expect(query(http)?.get('dateFrom')).toBe('2026-11-01');

    // The number applies on Enter only (not after a pause in typing), trimmed.
    const input = document.querySelector<HTMLInputElement>(`input[placeholder="${SEARCH}"]`)!;
    fireEvent.change(input, { target: { value: ' 4897 ' } });
    await new Promise((resolve) => setTimeout(resolve, PAST_SEARCH_PAUSE_MS));
    expect(query(http)?.get('search')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', charCode: 13 });
    await waitFor(() => expect(query(http)?.get('search')).toBe('4897'));
    expect(query(http)?.get('status')).toBe('cancelled');
  });

  it('номер из ссылки ?number= виден в поле поиска и уходит в запрос', async () => {
    // The route and the sheet-card links open the journal narrowed to one number: the field must
    // say what narrows the list, or it would look filtered by nothing.
    const http = renderPage(undefined, '/waybills?number=4897');
    await waitFor(() => expect(query(http)?.get('search')).toBe('4897'));
    const input = document.querySelector<HTMLInputElement>(`input[placeholder="${SEARCH}"]`)!;
    await waitFor(() => expect(input.value).toBe('4897'));
  });

  it('шит и поиск телефона', async () => {
    renderPage(MOBILE_VIEWPORT);
    // Enter applies the search on the phone too (X4).
    expect(await waitFor(() => panelSearch())).toEqual({ placeholder: SEARCH, submit: true });
    expect(await sheetShape()).toEqual([
      { label: 'Бланк', kind: 'select', placeholder: 'Все бланки' },
      { label: 'Статус', kind: 'select', placeholder: 'Все статусы' },
      { label: 'Площадка', kind: 'select', placeholder: 'Все площадки' },
      { label: 'Техника', kind: 'select', placeholder: 'Вся техника' },
      { label: 'Водитель', kind: 'select', placeholder: 'Все водители' },
      // The desktop order wins: the date before the corrections (owner, 07.12.2026).
      { label: 'На дату', kind: 'range' },
      { label: 'Коррекции', kind: 'select', placeholder: 'Все листы' },
    ]);
  });
});

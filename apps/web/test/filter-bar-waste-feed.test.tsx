import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList, list } from './factories/common';
import { objectDto, operator, wasteSummary, wasteType } from './factories/waste';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import {
  panelSearch,
  pickInStrip,
  sheetOptions,
  sheetShape,
  stripSelectValues,
  stripShape,
  type StripControl,
} from './filterStrip';
import { WasteRequestsPage } from '../src/pages/waste';

/**
 * Characterization of the waste request feed filters before and after their move to one
 * description (FSD §3.3, owner survey 07.12.2026): the desktop strip, the phone sheet and panel
 * search, and what the feed request carries. The comment search stays in its column header on the
 * desktop (19.10 decision).
 */

const ROUTE = 'GET /waste-requests';
const NUM = 'Поиск по № заявки';

function renderFeed(viewport?: Viewport): HttpMock {
  const http = mockHttp({
    [ROUTE]: () => json(emptyList()),
    'GET /waste-requests/summary': () => json(wasteSummary({})),
    'GET /waste-requests/capabilities': () => json({ capabilities: [] }),
    'GET /waste-requests/ticket-recognition/health': () =>
      json({ state: 'ok', since: null, code: '', attempts: 0, failed: 0, waiting: 0 }),
    'GET /objects': () => json(list([objectDto()])),
    'GET /container-types': () => json(emptyList()),
    'GET /waste-types': () => json(list([wasteType()])),
    'GET /counterparties': () => json(list([operator()])),
  });
  renderWithUser(<WasteRequestsPage />, { user: authUser({ role: 'admin' }), viewport });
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

describe('Вывоз, заявки: отборы', () => {
  it('полоса десктопа и параметры запроса', async () => {
    const http = renderFeed();
    await waitFor(() => expect(http.countOf(ROUTE)).toBeGreaterThan(0));
    await waitFor(() => expect(stripShape()).toHaveLength(8));

    expect(stripShape()).toEqual([
      { kind: 'select', width: '240px', searchable: true },
      select('Все типы заявок', '190px', false),
      select('Все статусы', '150px', false),
      select('Контейнер / машина', '200px'),
      { kind: 'range', placeholder: ['Подача с', 'по'], width: '250px' },
      select('Все операторы', '200px'),
      { kind: 'button', text: 'Требуют разбора' },
      { kind: 'input', placeholder: NUM, width: '160px' },
    ]);
    // «Все объекты» is a chosen option, not an empty field (X5).
    expect(stripSelectValues()[0]).toBe('Все объекты');

    await pickInStrip('Все статусы', 'Новая');
    await waitFor(() => expect(query(http)?.get('status')).toBe('new'));
    // The review button keeps its tooltip (owner, 07.12.2026): a strip checkbox would lose it.
    const review = screen.getByRole('button', { name: 'Требуют разбора' });
    fireEvent.mouseEnter(review);
    expect(
      await screen.findByText(
        'Заявки, где талоны ждут человека: не подтверждены, спорны, не прочитаны или расходятся с закрытием',
      ),
    ).toBeDefined();
    fireEvent.click(review);
    await waitFor(() => expect(query(http)?.get('ticketReview')).toBe('pending'));

    const num = document.querySelector<HTMLInputElement>(`input[placeholder="${NUM}"]`)!;
    fireEvent.change(num, { target: { value: 'М-128' } });
    await waitFor(() => expect(query(http)?.get('num')).toBe('128'));
    expect(query(http)?.get('status')).toBe('new');
  });

  it('шит и поиск телефона', async () => {
    renderFeed(MOBILE_VIEWPORT);
    expect(await waitFor(() => panelSearch())).toEqual({
      placeholder: 'Комментарий или объект',
      submit: false,
    });
    expect(await sheetShape()).toEqual([
      { label: 'Объект', kind: 'select', placeholder: 'Все объекты' },
      { label: 'Тип заявки', kind: 'select', placeholder: 'Все типы заявок' },
      { label: 'Статус', kind: 'select', placeholder: 'Все статусы' },
      { label: 'Контейнер / машина', kind: 'select', placeholder: 'Любой' },
      { label: 'Период подачи', kind: 'range' },
      { label: 'Оператор вывоза', kind: 'select', placeholder: 'Все операторы' },
      // The desktop order wins: «Требуют разбора» before the number (owner, 07.12.2026).
      { label: 'Требуют разбора', kind: 'switch' },
      { label: '№ заявки', kind: 'input', placeholder: 'Например, М-128' },
    ]);
    // The sheet lists the sites only: «Все объекты» is the strip's stand-in (X5), the sheet's way
    // back to «all» is its clear cross, as before.
    const options = await sheetOptions('Объект');
    expect(options).toHaveLength(1);
    expect(options).not.toContain('Все объекты');
  });
});

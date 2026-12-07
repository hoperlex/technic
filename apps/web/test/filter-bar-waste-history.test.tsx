import { beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList, list } from './factories/common';
import { objectDto, operator } from './factories/waste';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import { pickInStrip, sheetShape, stripShape, typeStripRange } from './filterStrip';
import { WasteHistoryTab } from '../src/pages/waste/WasteHistoryTab';

/**
 * Characterization of the waste journal filters before and after their move to one description
 * (FSD §3.3, owner survey 07.12.2026): the desktop strip, the phone sheet, and what the journal
 * request carries.
 */

const ROUTE = 'GET /waste-requests/history';

function renderTab(viewport?: Viewport): HttpMock {
  const http = mockHttp({
    [ROUTE]: () => json(emptyList()),
    'GET /waste-requests/history/summary': () =>
      json({ total: 0, completed: 0, cancelled: 0, totalCost: 0, volumeM3: 0, weightTons: 0 }),
    'GET /waste-requests/capabilities': () => json({ capabilities: [] }),
    'GET /objects': () => json(list([objectDto()])),
    'GET /counterparties': () => json(list([operator()])),
  });
  renderWithUser(<WasteHistoryTab />, {
    user: authUser({ id: 'user-admin', role: 'admin' }),
    viewport,
  });
  return http;
}

const query = (http: HttpMock) => http.lastCall(ROUTE)?.query;

/** An account with exactly one site: the journal opens with that site chosen (ADR 0039). */
function renderSoleSite(viewport?: Viewport): HttpMock {
  const http = mockHttp({
    [ROUTE]: () => json(emptyList()),
    'GET /waste-requests/history/summary': () =>
      json({ total: 0, completed: 0, cancelled: 0, totalCost: 0, volumeM3: 0, weightTons: 0 }),
    'GET /waste-requests/capabilities': () => json({ capabilities: [] }),
    'GET /objects': () => json(list([objectDto()])),
    'GET /counterparties': () => json(list([operator()])),
  });
  renderWithUser(<WasteHistoryTab />, {
    user: authUser({ role: 'shtab', constructionObjectIds: ['obj-1'] }),
    viewport,
  });
  return http;
}

/** The filter keys of the last journal request; page size and sorting differ by device. */
function filterParams(http: HttpMock): Record<string, string> {
  const keys = [
    'objectId',
    'requestType',
    'status',
    'operatorCounterpartyId',
    'num',
    'deliveryFrom',
    'deliveryTo',
  ];
  const q = query(http)!;
  return Object.fromEntries(keys.filter((key) => q.has(key)).map((key) => [key, q.get(key)!]));
}

beforeEach(() => localStorage.clear());

describe('Вывоз, журнал: отборы', () => {
  it('полоса десктопа и параметры запроса', async () => {
    const http = renderTab();
    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));

    expect(stripShape()).toEqual([
      { kind: 'select', placeholder: 'Все площадки', width: '240px', searchable: true },
      { kind: 'select', placeholder: 'Все типы заявок', width: '220px', searchable: false },
      {
        kind: 'select',
        placeholder: 'Завершённые и отменённые',
        width: '215px',
        searchable: false,
      },
      { kind: 'select', placeholder: 'Все исполнители', width: '220px', searchable: true },
      { kind: 'range', placeholder: ['Подача с', 'по'], width: '250px' },
      // One hint for the number on both sides (owner, 07.12.2026).
      { kind: 'input', placeholder: 'Например, М-128', width: '180px' },
    ]);

    await pickInStrip('Завершённые и отменённые', 'Отменена');
    await waitFor(() => expect(query(http)?.get('status')).toBe('cancelled'));
    typeStripRange('01.11.2026', '30.11.2026');
    await waitFor(() => expect(query(http)?.get('deliveryFrom')).toBeTruthy());
    expect(query(http)?.get('deliveryTo')).toBeTruthy();

    // The typed number stays as typed; the request carries the parsed one.
    const num = document.querySelector<HTMLInputElement>('input[placeholder="Например, М-128"]')!;
    fireEvent.change(num, { target: { value: 'М-128' } });
    await waitFor(() => expect(query(http)?.get('num')).toBe('128'));
    expect(num.value).toBe('М-128');
    expect(query(http)?.get('status')).toBe('cancelled');

    // «Сбросить» (owner, 07.12.2026) clears every filter, the typed number included.
    expect(stripShape().at(-1)).toEqual({ kind: 'button', text: 'Сбросить' });
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить' }));
    await waitFor(() => expect(num.value).toBe(''));
    expect(stripShape().at(-1)).toEqual({
      kind: 'input',
      placeholder: 'Например, М-128',
      width: '180px',
    });
  });

  it('шит телефона', async () => {
    const http = renderTab(MOBILE_VIEWPORT);
    expect(await sheetShape()).toEqual([
      { label: 'Площадка', kind: 'select', placeholder: 'Все площадки' },
      { label: 'Тип заявки', kind: 'select', placeholder: 'Все типы заявок' },
      { label: 'Чем закончилась', kind: 'select', placeholder: 'Завершённые и отменённые' },
      { label: 'Исполнитель', kind: 'select', placeholder: 'Все исполнители' },
      { label: 'Период подачи', kind: 'range' },
      { label: '№ заявки', kind: 'input', placeholder: 'Например, М-128' },
    ]);

    const num = () =>
      document.querySelector<HTMLInputElement>(
        '.filter-sheet input[placeholder="Например, М-128"]',
      )!;
    fireEvent.change(num(), { target: { value: 'М-128' } });
    fireEvent.click(screen.getByRole('button', { name: 'Применить' }));
    await waitFor(() => expect(query(http)?.get('num')).toBe('128'));

    // The sheet shows the number as typed, as the desktop does (owner, 07.12.2026).
    fireEvent.click(screen.getByRole('button', { name: /Фильтры/ }));
    await waitFor(() => expect(num().value).toBe('М-128'));
  });
  it('«Сбросить» десктопа и шита телефона шлют один запрос у учётки с одной площадкой', async () => {
    // Opening: the sole site is chosen for the account, and it is no filter yet — no reset button.
    const desktop = renderSoleSite();
    await waitFor(() => expect(filterParams(desktop)).toEqual({ objectId: 'obj-1' }));
    expect(stripShape().at(-1)).toMatchObject({ kind: 'input' });

    const typed = document.querySelector<HTMLInputElement>('input[placeholder="Например, М-128"]')!;
    fireEvent.change(typed, { target: { value: 'М-128' } });
    await waitFor(() => expect(filterParams(desktop)).toEqual({ objectId: 'obj-1', num: '128' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить' }));
    await waitFor(() => expect(filterParams(desktop)).toEqual({}));
    // Nothing left to reset: the button is gone again, and a clear on the phone leaves it hidden too.
    expect(stripShape().at(-1)).toMatchObject({ kind: 'input' });
    const afterDesktopReset = filterParams(desktop);
    cleanup();

    const phone = renderSoleSite(MOBILE_VIEWPORT);
    await waitFor(() => expect(filterParams(phone)).toEqual({ objectId: 'obj-1' }));
    await sheetShape();
    fireEvent.change(
      document.querySelector<HTMLInputElement>(
        '.filter-sheet input[placeholder="Например, М-128"]',
      )!,
      { target: { value: 'М-128' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Применить' }));
    await waitFor(() => expect(filterParams(phone)).toEqual({ objectId: 'obj-1', num: '128' }));
    fireEvent.click(screen.getByRole('button', { name: /Фильтры/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Сбросить' }));
    fireEvent.click(screen.getByRole('button', { name: 'Применить' }));
    await waitFor(() => expect(filterParams(phone)).toEqual({}));
    expect(filterParams(phone)).toEqual(afterDesktopReset);
  });
});

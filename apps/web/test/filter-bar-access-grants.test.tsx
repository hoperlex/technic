import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, waitFor } from '@testing-library/react';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList } from './factories/common';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import {
  panelSearch,
  pickInStrip,
  sheetOptions,
  sheetShape,
  stripSelectValues,
  stripShape,
} from './filterStrip';
import { AccessGrantsTab } from '../src/pages/admin/AccessGrantsTab';

/**
 * Characterization of the access grant catalog filters before and after their move to one
 * description (FSD §3.3, owner survey 07.12.2026): the desktop strip with the summary above it,
 * the phone sheet and panel search, and what the catalog request carries.
 */

const ROUTE = 'GET /grants';
const SEARCH = 'Название или код набора';

function renderTab(viewport?: Viewport): HttpMock {
  const http = mockHttp({
    [ROUTE]: () => json(emptyList()),
    'GET /users': () => json(emptyList()),
  });
  renderWithUser(<AccessGrantsTab />, { user: authUser({ role: 'admin' }), viewport });
  return http;
}

const query = (http: HttpMock) => http.lastCall(ROUTE)?.query;

/** The count on the phone's «Фильтры» button; `null` while it shows none. */
const badge = () =>
  document.querySelector('.list-toolbar .ant-badge-count')?.getAttribute('title') ?? null;

beforeEach(() => localStorage.clear());

describe('Полномочия: отборы', () => {
  it('полоса десктопа и параметры запроса', async () => {
    const http = renderTab();
    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));
    await waitFor(() => expect(stripShape()[0]?.text).toContain('Найдено: 0'));

    // The summary and the fields share the header's left block: the summary first, then the
    // fields' own row. The «Класс набора» caption is gone (owner, 07.12.2026).
    expect(stripShape()).toEqual([
      { kind: 'other', text: 'ПолномочийНайдено: 0Показано: 0' },
      { kind: 'input', placeholder: SEARCH },
      { kind: 'input', placeholder: SEARCH, width: '260px' },
      { kind: 'select', width: '200px', searchable: false },
    ]);
    // «Все наборы» is a chosen option, not an empty field (X5).
    expect(stripSelectValues()).toEqual(['Все наборы']);
    expect(query(http)?.get('kind')).toBe('all');

    await pickInStrip('Все наборы', 'Системные');
    await waitFor(() => expect(query(http)?.get('kind')).toBe('system'));

    // The search applies after a pause in typing.
    const input = document.querySelector<HTMLInputElement>(`input[placeholder="${SEARCH}"]`)!;
    fireEvent.change(input, { target: { value: 'топливо' } });
    await waitFor(() => expect(query(http)?.get('search')).toBe('топливо'));
    expect(query(http)?.get('kind')).toBe('system');
  });

  it('шит и поиск телефона', async () => {
    renderTab(MOBILE_VIEWPORT);
    expect(await waitFor(() => panelSearch())).toEqual({
      placeholder: 'Название или код',
      submit: false,
    });
    // The stand-in «all» is no filter, so the badge stays empty (X5).
    expect(badge()).toBeNull();
    expect(await sheetShape()).toEqual([{ label: 'Класс набора', kind: 'select' }]);
    // As before the move, the sheet's own list names «all» too: the same three choices as the strip.
    expect(await sheetOptions('Класс набора')).toEqual([
      'Все наборы',
      'Системные',
      'Пользовательские',
    ]);
  });
});

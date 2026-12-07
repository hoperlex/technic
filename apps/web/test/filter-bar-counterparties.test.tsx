import { beforeEach, describe, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import { COUNTERPARTY_TYPES, counterpartyTypeLabels } from '@technic/contracts';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList } from './factories/common';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import {
  clickStripCheckbox,
  panelSearch,
  pickInStrip,
  sheetOptions,
  sheetShape,
  stripSelectValues,
  stripShape,
} from './filterStrip';
import { CounterpartiesTab } from '@pages/directories';

/**
 * Characterization of the counterparty filters before and after their move to one description
 * (FSD §3.3, owner survey 07.12.2026): the desktop strip, the phone sheet and panel search, and
 * what the list request carries. Activity and the name search stay in the column headers on the
 * desktop (19.10 decision), so the strip holds only the type and the archive.
 */

const ROUTE = 'GET /counterparties';

function renderTab(viewport?: Viewport): HttpMock {
  const http = mockHttp({
    [ROUTE]: () => json(emptyList()),
    'GET /objects': () => json(emptyList()),
  });
  renderWithUser(<CounterpartiesTab />, {
    user: authUser({ id: 'user-admin', role: 'admin' }),
    viewport,
  });
  return http;
}

const query = (http: HttpMock) => http.lastCall(ROUTE)?.query;

beforeEach(() => localStorage.clear());

describe('Контрагенты: отборы', () => {
  it('полоса десктопа и параметры запроса', async () => {
    const http = renderTab();
    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));

    // «Все типы» is a chosen option, not an empty field (X5): the select has no clear cross.
    expect(stripShape()).toEqual([
      { kind: 'select', width: '260px', searchable: false },
      { kind: 'checkbox', text: 'Показать архив', checked: false },
    ]);
    expect(stripSelectValues()).toEqual(['Все типы']);
    expect(query(http)?.has('type')).toBe(false);

    await pickInStrip('Все типы', 'Подрядчик');
    await waitFor(() => expect(query(http)?.get('type')).toBe('contractor'));
    expect(stripSelectValues()).toEqual(['Подрядчик']);
    // Back to «Все типы»: the unfiltered key answers from the cache, so the next request shows it.
    await pickInStrip('Подрядчик', 'Все типы');
    await waitFor(() => expect(stripSelectValues()).toEqual(['Все типы']));

    clickStripCheckbox('Показать архив');
    await waitFor(() => expect(query(http)?.get('includeDeleted')).toBe('true'));
    expect(query(http)?.has('type')).toBe(false);
  });

  it('шит и поиск телефона', async () => {
    renderTab(MOBILE_VIEWPORT);
    expect(await waitFor(() => panelSearch())).toEqual({
      placeholder: 'Наименование или ИНН',
      submit: false,
    });
    expect(await sheetShape()).toEqual([
      { label: 'Тип контрагента', kind: 'select', placeholder: 'Все типы' },
      { label: 'Активность', kind: 'select', placeholder: 'Все' },
      { label: 'Показать архив', kind: 'switch' },
    ]);
    // The sheet lists the types only: «Все типы» is the strip's stand-in (X5), the sheet's way back
    // to «all» is its clear cross, as before.
    const options = await sheetOptions('Тип контрагента');
    expect(options).toEqual(COUNTERPARTY_TYPES.map((type) => counterpartyTypeLabels[type]));
    expect(options).not.toContain('Все типы');
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList, list } from './factories/common';
import { objectDto } from './factories/waste';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import {
  clickStripCheckbox,
  panelSearch,
  pickInStrip,
  sheetShape,
  stripShape,
  type StripControl,
} from './filterStrip';
import { OfficeEquipmentTab } from '../src/pages/directories/OfficeEquipmentTab';

/**
 * Characterization of the office equipment directory filters before and after their move to one
 * description (FSD §3.3, owner survey 07.12.2026): the desktop strip, the phone sheet and panel
 * search, and what the list request carries. Activity and the model search stay in the column
 * headers on the desktop (19.10 decision).
 */

const ROUTE = 'GET /office-equipment';

const TYPE_MFU = {
  id: 'oet-1',
  code: 'mfp',
  name: 'МФУ',
  sortOrder: 1,
  isActive: true,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
};

function renderTab(viewport?: Viewport): HttpMock {
  const http = mockHttp({
    [ROUTE]: () => json(emptyList()),
    'GET /office-equipment-types': () => json(list([TYPE_MFU])),
    'GET /objects': () => json(list([objectDto()])),
    'GET /departments': () => json(emptyList()),
    'GET /office-equipment-models': () => json(emptyList()),
  });
  renderWithUser(<OfficeEquipmentTab />, {
    user: authUser({ id: 'user-admin', role: 'admin' }),
    viewport,
  });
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

describe('Оргтехника, справочник: отборы', () => {
  it('полоса десктопа и параметры запроса', async () => {
    const http = renderTab();
    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));

    expect(stripShape()).toEqual([
      select('Все объекты', '240px'),
      select('Все типы', '180px'),
      select('Все отделы', '220px'),
      { kind: 'checkbox', text: 'Без владельца', checked: false },
      select('Любая гарантия', '200px', false),
    ]);

    await pickInStrip('Все типы', 'МФУ');
    await waitFor(() => expect(query(http)?.get('equipmentTypeId')).toBe('oet-1'));
    await pickInStrip('Любая гарантия', 'Истекла');
    await waitFor(() => expect(query(http)?.get('warranty')).toBe('expired'));

    // «Без владельца» and a department are one question: the box locks the department field.
    clickStripCheckbox('Без владельца');
    await waitFor(() => expect(query(http)?.get('unassignedDepartment')).toBe('true'));
    expect(stripShape()[2]).toEqual({ ...select('Все отделы', '220px'), disabled: true });
    expect(query(http)?.get('equipmentTypeId')).toBe('oet-1');
  });

  it('шит и поиск телефона', async () => {
    renderTab(MOBILE_VIEWPORT);
    expect(await waitFor(() => panelSearch())).toEqual({
      placeholder: 'Модель, серийный или инвентарный номер',
      submit: false,
    });
    expect(await sheetShape()).toEqual([
      { label: 'Объект', kind: 'select', placeholder: 'Все объекты' },
      { label: 'Тип', kind: 'select', placeholder: 'Все типы' },
      { label: 'Отдел', kind: 'select', placeholder: 'Все отделы' },
      { label: 'Без владельца', kind: 'switch' },
      { label: 'Гарантия', kind: 'select', placeholder: 'Любая' },
      { label: 'Активность', kind: 'select', placeholder: 'Все' },
    ]);
  });
});

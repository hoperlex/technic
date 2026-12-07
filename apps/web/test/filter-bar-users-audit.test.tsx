import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, waitFor } from '@testing-library/react';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList } from './factories/common';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import {
  panelSearch,
  PAST_SEARCH_PAUSE_MS,
  pickInStrip,
  sheetOptions,
  sheetShape,
  stripSelectValues,
  stripShape,
  type StripControl,
} from './filterStrip';
import { UsersAuditTab } from '@widgets/user-audit';

/**
 * Characterization of the account change-log filters before and after their move to one
 * description (FSD §3.3, owner survey 07.12.2026): the desktop strip, the phone sheet and panel
 * search, and what the log request carries.
 */

const ROUTE = 'GET /audit';
const SEARCH = 'ФИО или адрес';

function renderTab(viewport?: Viewport): HttpMock {
  const http = mockHttp({
    [ROUTE]: () => json(emptyList()),
    'GET /users': () => json(emptyList()),
    'GET /objects': () => json(emptyList()),
    'GET /departments': () => json(emptyList()),
    'GET /counterparties': () => json(emptyList()),
  });
  renderWithUser(<UsersAuditTab />, { user: authUser({ role: 'admin' }), viewport });
  return http;
}

const query = (http: HttpMock) => http.lastCall(ROUTE)?.query;

const badge = () =>
  document.querySelector('.list-toolbar .ant-badge-count')?.getAttribute('title') ?? null;

const select = (placeholder: string, width: string, searchable = true): StripControl => ({
  kind: 'select',
  placeholder,
  width,
  searchable,
});

beforeEach(() => localStorage.clear());

describe('Аудит учётных записей: отборы', () => {
  it('полоса десктопа и параметры запроса', async () => {
    const http = renderTab();
    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));

    expect(stripShape()).toEqual([
      { kind: 'input', placeholder: SEARCH, width: '220px' },
      { kind: 'range', placeholder: ['Действия с', 'по'], width: '250px' },
      { kind: 'multiSelect', placeholder: 'Все действия', width: '260px', searchable: true },
      select('Любой администратор', '220px'),
      select('Любая учётная запись', '240px'),
      select('Любая роль', '180px', false),
      select('Любой доступ', '160px', false),
      select('Любой объект', '220px'),
      select('Любой отдел', '200px'),
      select('Любой контрагент', '220px'),
      { kind: 'select', width: '190px', searchable: false },
    ]);
    // «Любые учётки» is a chosen option, not an empty field (X5).
    expect(stripSelectValues().at(-1)).toBe('Любые учётки');

    await pickInStrip('Любой доступ', 'Доступ закрыт');
    await waitFor(() => expect(query(http)?.get('targetIsActive')).toBe('false'));
    await pickInStrip('Любые учётки', 'Только из архива');
    await waitFor(() => expect(query(http)?.get('targetArchive')).toBe('only'));

    const input = document.querySelector<HTMLInputElement>(`input[placeholder="${SEARCH}"]`)!;
    // The search applies on Enter only, not after a pause in typing (owner, 07.12.2026, X4).
    fireEvent.change(input, { target: { value: 'Иванов' } });
    await new Promise((resolve) => setTimeout(resolve, PAST_SEARCH_PAUSE_MS));
    expect(query(http)?.get('search')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', charCode: 13 });
    await waitFor(() => expect(query(http)?.get('search')).toBe('Иванов'));
    expect(query(http)?.get('targetIsActive')).toBe('false');
  });

  it('шит и поиск телефона', async () => {
    renderTab(MOBILE_VIEWPORT);
    // Enter applies the search on the phone too (X4).
    expect(await waitFor(() => panelSearch())).toEqual({ placeholder: SEARCH, submit: true });
    // The stand-in «include» is no filter, so the badge stays empty (X5).
    expect(badge()).toBeNull();
    expect(await sheetShape()).toEqual([
      { label: 'Действия за период', kind: 'range' },
      { label: 'Действия', kind: 'multiSelect', placeholder: 'Все действия' },
      { label: 'Администратор', kind: 'select', placeholder: 'Любой администратор' },
      { label: 'Учётная запись', kind: 'select', placeholder: 'Любая учётная запись' },
      { label: 'Роль учётной записи', kind: 'select', placeholder: 'Любая роль' },
      { label: 'Доступ', kind: 'select', placeholder: 'Любой доступ' },
      { label: 'Объект', kind: 'select', placeholder: 'Любой объект' },
      { label: 'Отдел', kind: 'select', placeholder: 'Любой отдел' },
      { label: 'Контрагент', kind: 'select', placeholder: 'Любой контрагент' },
      { label: 'Архивные учётки', kind: 'select' },
    ]);
    // As before the move, the sheet's own list names the stand-in «include» too (X5).
    expect(await sheetOptions('Архивные учётки')).toEqual([
      'Любые учётки',
      'Только действующие',
      'Только из архива',
    ]);
  });
});

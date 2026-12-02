import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useLocation } from 'react-router';
import {
  serviceRequestStatusLabels,
  type AuthUser,
  type ServiceRequestDto,
} from '@technic/contracts';
import { json, mockHttp, type HttpMock, type RouteMap } from './http';
import { renderWithUser } from './render';
import { emptyList, list } from './factories/common';
import { assignedServiceRequest, serviceOperator, serviceRequest } from './factories/service';
import { objectDto } from './factories/waste';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import { RequestsTab } from '../src/pages/service/RequestsTab';
import { withoutPhoneHiddenParams } from '../src/pages/service/serviceRequestFilters';
import {
  parseStatusSet,
  serializeStatusSet,
  serviceStatusOptions,
} from '../src/pages/service/serviceStatusFilter';

/**
 * The request list's search box, status set and phone layout (ADR 0252, customer remarks 1, 2, 6).
 *
 * The claims are about WHAT GOES TO THE SERVER and what the person is shown: one search parameter
 * from one box, a status set as one comma-joined string, no retired status among the choices, the
 * derived word «Назначена», and a phone that neither shows nor silently applies the filters the
 * customer removed from it. Rendered markup is checked only where it is the claim itself.
 */

const OPERATOR: AuthUser = serviceOperator();

/** The saved-filters key of this list for this user (ADR 0139): the scope is a stored name. */
const savedKey = (user: AuthUser) => `technic:list-params:${user.id}:service-requests`;

/** The address the list is left at: the one-shot parameters are claimed to be taken off it. */
function LocationSpy() {
  const { search } = useLocation();
  return <div data-testid="location">{search}</div>;
}

function renderTab(
  items: ServiceRequestDto[] = [serviceRequest()],
  over: RouteMap = {},
  viewport?: Viewport,
  route?: string,
): HttpMock {
  const http = mockHttp({
    'GET /service-requests': () => json(list(items)),
    'GET /objects': () =>
      json(list([objectDto({ id: 'obj-1', code: 'ЖК-77', name: 'ЖК Северный' })])),
    'GET /departments': () => json(emptyList()),
    'GET /counterparties': () => json(emptyList()),
    'GET /office-equipment': () => json(emptyList()),
    'GET /office-equipment-types': () => json(emptyList()),
    'GET /service-requests/executor-candidates': () => json(emptyList()),
    ...over,
  });
  renderWithUser(
    <>
      <RequestsTab />
      <LocationSpy />
    </>,
    { user: OPERATOR, viewport, route },
  );
  return http;
}

const lastQuery = (http: HttpMock) => http.lastCall('GET /service-requests')?.query;

/** Seed the saved filters as an earlier session would have left them. */
function saveFilters(filters: Record<string, string>): void {
  localStorage.setItem(
    savedKey(OPERATOR),
    JSON.stringify({ v: 1, savedAt: Date.now(), filters, pageSize: {} }),
  );
}

/** The select of the filter strip by its placeholder: the strip has no form labels. */
function stripSelect(placeholder: string): HTMLElement {
  const found = [...document.querySelectorAll('.ant-select-placeholder')].find(
    (el) => el.textContent === placeholder,
  );
  if (!found) throw new Error(`поля с подсказкой «${placeholder}» на экране нет`);
  return found.closest('.ant-select') as HTMLElement;
}

/** The open dropdown's option nodes (closed dropdowns of other fields stay in the document). */
function openOptions(): HTMLElement[] {
  const dropdown = [...document.querySelectorAll('.ant-select-dropdown')].find(
    (d) => !d.classList.contains('ant-select-dropdown-hidden'),
  );
  return [...(dropdown?.querySelectorAll<HTMLElement>('.ant-select-item-option') ?? [])];
}

async function openStrip(placeholder: string): Promise<HTMLElement[]> {
  const field = stripSelect(placeholder);
  fireEvent.mouseDown(field.querySelector('.ant-select-content') ?? field);
  return await waitFor(() => {
    const options = openOptions();
    if (options.length === 0) throw new Error('список пуст');
    return options;
  });
}

beforeEach(() => {
  localStorage.clear();
});

describe('поиск одной строкой «Что ищем?»', () => {
  it('набранное уходит в запрос одним параметром, а у столбца «Техника» своей лупы нет', async () => {
    const http = renderTab();
    await screen.findByText('СО-14');

    const input = screen.getByPlaceholderText('Что ищем?');
    fireEvent.change(input, { target: { value: 'Кузнецов' } });
    await waitFor(() => expect(lastQuery(http)?.get('search')).toBe('Кузнецов'));

    const heading = [...document.querySelectorAll<HTMLElement>('th')].find((th) =>
      th.textContent?.includes('Техника'),
    );
    expect(heading).toBeTruthy();
    expect(heading!.querySelector('.ant-table-filter-trigger')).toBeNull();
  });

  it('сортировка по столбцу строку поиска не стирает', async () => {
    const http = renderTab();
    await screen.findByText('СО-14');
    fireEvent.change(screen.getByPlaceholderText('Что ищем?'), { target: { value: 'Кузнецов' } });
    await waitFor(() => expect(lastQuery(http)?.get('search')).toBe('Кузнецов'));

    // The «Объект» column header is sortable; a click sends the order change with empty filters.
    const header = [...document.querySelectorAll<HTMLElement>('th')].find(
      (th) => th.textContent === 'Объект',
    );
    fireEvent.click(header!);

    await waitFor(() => expect(lastQuery(http)?.get('sortBy')).toBe('object'));
    expect(lastQuery(http)?.get('search')).toBe('Кузнецов');
  });
});

describe('порядок по умолчанию', () => {
  it('номер по убыванию, пока человек ничего не выбирал', async () => {
    const http = renderTab();
    await screen.findByText('СО-14');
    expect(lastQuery(http)?.get('sortBy')).toBe('num');
    expect(lastQuery(http)?.get('sortOrder')).toBe('desc');
  });

  it('выбранная человеком сортировка сильнее умолчания', async () => {
    const http = renderTab();
    await screen.findByText('СО-14');
    const header = [...document.querySelectorAll<HTMLElement>('th')].find(
      (th) => th.textContent === 'Объект',
    );
    fireEvent.click(header!);
    await waitFor(() => expect(lastQuery(http)?.get('sortBy')).toBe('object'));
    expect(lastQuery(http)?.get('sortOrder')).toBe('asc');
  });
});

describe('набор статусов', () => {
  it('в выборе нет мёртвых статусов, а «Назначена» есть — в порядке цикла', async () => {
    renderTab();
    await screen.findByText('СО-14');
    const labels = (await openStrip('Все статусы')).map((o) => o.textContent);
    expect(labels).toEqual([
      'Новая',
      'Назначена',
      'В работе',
      'Отложена',
      'Решена',
      'Закрыта',
      'Отменена',
    ]);
    for (const retired of ['it_approved', 'diagnostics', 'estimate_review'] as const) {
      expect(labels).not.toContain(serviceRequestStatusLabels[retired]);
    }
  });

  it('несколько статусов уходят одной строкой через запятую, в порядке выбора не зависимом', async () => {
    const http = renderTab();
    await screen.findByText('СО-14');
    const options = await openStrip('Все статусы');
    // Chosen out of order on purpose: the canonical string does not depend on the click order.
    fireEvent.click(options.find((o) => o.textContent === 'В работе')!);
    await waitFor(() => expect(lastQuery(http)?.get('status')).toBe('in_work'));
    fireEvent.click(openOptions().find((o) => o.textContent === 'Новая')!);
    await waitFor(() => expect(lastQuery(http)?.get('status')).toBe('new,in_work'));
  });

  it('сохранённое старое значение читается набором из одного и восстанавливается', async () => {
    saveFilters({ status: 'in_work' });
    const http = renderTab();
    await screen.findByText('СО-14');
    expect(lastQuery(http)?.get('status')).toBe('in_work');
  });

  it('устаревшее слово снимается из набора по одному, годные остаются', async () => {
    saveFilters({ status: 'in_work,it_approved,diagnostics' });
    const http = renderTab();
    await screen.findByText('СО-14');
    await waitFor(() => expect(lastQuery(http)?.get('status')).toBe('in_work'));
  });

  it('набор из одних мёртвых слов снимается целиком: параметр не уходит вовсе', async () => {
    saveFilters({ status: 'estimate_review' });
    const http = renderTab();
    await screen.findByText('СО-14');
    await waitFor(() => expect(lastQuery(http)?.has('status')).toBe(false));
  });
});

describe('набор статусов как значение', () => {
  it('канонизируется: без повторов и в порядке выбора, а не нажатия', () => {
    expect(serializeStatusSet(['in_work', 'new', 'in_work'])).toBe('new,in_work');
    expect(serializeStatusSet([])).toBeUndefined();
    expect(parseStatusSet('new, in_work ,')).toEqual(['new', 'in_work']);
    expect(parseStatusSet(undefined)).toEqual([]);
  });

  it('предлагает ровно живые статусы контрактов и «Назначена»', () => {
    expect(serviceStatusOptions.map((o) => o.value)).toEqual([
      'new',
      'assigned',
      'in_work',
      'on_hold',
      'done',
      'accepted',
      'cancelled',
    ]);
  });
});

describe('«Назначена» — слово для «Новой» с исполнителями', () => {
  it('поимённый исполнитель или сервисная компания делают «Новую» «Назначена»', async () => {
    renderTab([
      serviceRequest({ id: 'a', num: 1, displayNumber: 'СО-1' }),
      assignedServiceRequest({ id: 'b', num: 2, displayNumber: 'СО-2', service: null }),
      serviceRequest({
        id: 'c',
        num: 3,
        displayNumber: 'СО-3',
        service: { id: 'cp-1', name: 'КопиЛайт' } as ServiceRequestDto['service'],
      }),
    ]);
    await screen.findByText('СО-1');
    const row = (number: string) => screen.getByText(number).closest('tr')!;
    expect(within(row('СО-1')).getByText(/^Новая/)).toBeDefined();
    expect(within(row('СО-2')).getByText(/^Назначена/)).toBeDefined();
    expect(within(row('СО-3')).getByText(/^Назначена/)).toBeDefined();
  });

  it('с «В работе» слово не подменяется: исполнители есть, но статус говорит больше', async () => {
    renderTab([assignedServiceRequest({ status: 'in_work' })]);
    await screen.findByText('СО-14');
    expect(screen.queryAllByText(/^Назначена/)).toHaveLength(0);
    expect(screen.queryAllByText(/^В работе/).length).toBeGreaterThan(0);
  });
});

describe('фильтр по объекту', () => {
  it('в списке стоит название без кода, а по коду всё равно находится', async () => {
    renderTab();
    await screen.findByText('СО-14');
    const field = stripSelect('Все объекты');
    fireEvent.mouseDown(field.querySelector('.ant-select-content') ?? field);
    const options = await waitFor(() => {
      const found = openOptions();
      if (found.length === 0) throw new Error('список пуст');
      return found;
    });
    expect(options.map((o) => o.textContent)).toEqual(['ЖК Северный']);

    // The code is not in the label, but the search by it answers — people are used to finding a site that way.
    fireEvent.change(field.querySelector('input')!, { target: { value: 'жк-77' } });
    await waitFor(() => expect(openOptions().map((o) => o.textContent)).toEqual(['ЖК Северный']));
    fireEvent.change(field.querySelector('input')!, { target: { value: 'нет такого' } });
    await waitFor(() => expect(openOptions()).toHaveLength(0));
  });
});

describe('телефон: один список и короткие фильтры', () => {
  /** The render helper owns the viewport: a call made before it would be reset to the desktop. */
  const renderPhone = (over: RouteMap = {}, items?: ServiceRequestDto[]) =>
    renderTab(items, over, MOBILE_VIEWPORT);

  async function openSheet(): Promise<HTMLElement> {
    fireEvent.click(await screen.findByRole('button', { name: /Фильтры/ }));
    const sheet = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.filter-sheet');
      if (!found) throw new Error('шит фильтров не открылся');
      return found;
    });
    return sheet;
  }

  it('очередей над списком нет, поиск подсказывает новые источники', async () => {
    renderPhone();
    await screen.findByText('СО-14');
    expect(document.querySelector('.ant-segmented')).toBeNull();
    const hint = (await screen.findByPlaceholderText(/заявитель/)) as HTMLInputElement;
    expect(hint.placeholder).toMatch(/исполнитель/);
    expect(hint.placeholder).toMatch(/объект/);
  });

  it('в шите статусы и переключатели — флажки; четырёх лишних фильтров нет', async () => {
    renderPhone();
    await screen.findByText('СО-14');
    const sheet = await openSheet();

    // Statuses as a column of checkboxes, toggles as checkboxes, not switches.
    for (const label of ['Новая', 'Назначена', 'В работе', 'Отложена', 'Решена', 'Закрыта']) {
      expect(within(sheet).getByRole('checkbox', { name: label }), label).toBeDefined();
    }
    expect(within(sheet).getByRole('checkbox', { name: 'Только срочные' })).toBeDefined();
    expect(within(sheet).getByRole('checkbox', { name: 'Мои заявки' })).toBeDefined();
    expect(sheet.querySelector('.ant-switch')).toBeNull();

    for (const gone of ['Ждут меня', 'Тип техники', 'Ожидаются документы', 'Предмет заявки']) {
      expect(within(sheet).queryByText(gone), gone).toBeNull();
    }
  });

  it('отмеченные флажками статусы уходят набором после «Применить»', async () => {
    const http = renderPhone();
    await screen.findByText('СО-14');
    const sheet = await openSheet();

    fireEvent.click(within(sheet).getByRole('checkbox', { name: 'В работе' }));
    fireEvent.click(within(sheet).getByRole('checkbox', { name: 'Назначена' }));
    fireEvent.click(screen.getByRole('button', { name: 'Применить' }));

    await waitFor(() => expect(lastQuery(http)?.get('status')).toBe('assigned,in_work'));
  });

  it('скрытые отборы, оставшиеся с десктопа, в запрос телефона не уходят — и из набора не стираются', async () => {
    saveFilters({
      waitingOnMe: 'true',
      equipmentTypeId: '11111111-1111-4111-8111-111111111111',
      candidateStatus: 'pending',
      urgent: 'true',
    });
    const http = renderPhone();
    await screen.findByText('СО-14');

    const query = lastQuery(http)!;
    expect(query.get('waitingOnMe')).toBeNull();
    expect(query.get('equipmentTypeId')).toBeNull();
    expect(query.get('candidateStatus')).toBeNull();
    // A filter visible on the phone stays: only the invisible ones are dropped silently.
    expect(query.get('urgent')).toBe('true');

    // The set is shared: the phone does not erase a value set at the desk.
    const stored = JSON.parse(localStorage.getItem(savedKey(OPERATOR))!) as {
      filters: Record<string, string>;
    };
    expect(stored.filters.waitingOnMe).toBe('true');
  });
});

describe('бейдж меню ведёт в очередь «Требуют решения» (ссылка waitingOnMe)', () => {
  const FROM_BADGE = '/office-equipment?tab=requests&waitingOnMe=true';

  it('на десктопе адрес включает очередь один раз и снимается: перезагрузка её не вернёт', async () => {
    const http = renderTab(undefined, {}, undefined, FROM_BADGE);
    await screen.findByText('СО-14');

    await waitFor(() => expect(lastQuery(http)?.get('waitingOnMe')).toBe('true'));
    // The switch shows the queue the address asked for — the screen, not a guess, answers «why not all».
    expect(document.querySelector('.ant-segmented-item-selected')?.textContent).toBe(
      'Требуют решения',
    );
    // Taken off the address, the rest of it kept: the tab must stay the one the link named.
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?tab=requests'));
  });

  it('на телефоне очереди нет: параметр в запрос не уходит, но и в адресе не остаётся', async () => {
    const http = renderTab(undefined, {}, MOBILE_VIEWPORT, FROM_BADGE);
    await screen.findByText('СО-14');

    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?tab=requests'));
    expect(lastQuery(http)?.get('waitingOnMe')).toBeNull();
  });

  it('без параметра очередь не включается сама', async () => {
    const http = renderTab(undefined, {}, undefined, '/office-equipment?tab=requests');
    await screen.findByText('СО-14');

    expect(lastQuery(http)?.get('waitingOnMe')).toBeNull();
    expect(document.querySelector('.ant-segmented-item-selected')?.textContent).toBe('Все заявки');
  });
});

describe('десктоп хранит то, что телефон прячет', () => {
  it('ждущие меня и тип техники остаются в запросе десктопа', async () => {
    saveFilters({ waitingOnMe: 'true' });
    const http = renderTab();
    await screen.findByText('СО-14');
    expect(lastQuery(http)?.get('waitingOnMe')).toBe('true');
  });

  it('снятие скрытых отборов — чистая функция: исходный набор не меняется', () => {
    const params = { waitingOnMe: 'true', urgent: 'true' };
    expect(withoutPhoneHiddenParams(params)).toEqual({ waitingOnMe: undefined, urgent: 'true' });
    expect(params.waitingOnMe).toBe('true');
    const clean = { urgent: 'true' };
    expect(withoutPhoneHiddenParams(clean)).toBe(clean);
  });
});

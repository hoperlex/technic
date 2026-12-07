import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { DataTable, PageTableLayout, type CardConfig, type TableChange } from '../src/shared/ui';
import { FilterSheet } from '../src/shared/ui';
import { DeferredSearchInput, ListToolbar } from '../src/shared/ui';
import type { FilterDefinition } from '../src/shared/ui';
import { activeFilterCount, sortOptionsFrom } from '../src/shared/ui';
import { ApprovalCell } from '../src/widgets/vehicle-request-feed';
import { DESKTOP_VIEWPORT, MOBILE_VIEWPORT, setViewport } from './viewport';

/**
 * Список на телефоне (ADR 0030). Проверяется не вид, а то, что функциональность списка никуда
 * не делась: действия строки доступны, фильтры уходят в параметры одним заходом, а листание
 * не сбрасывает ни сортировку, ни фильтры.
 */

interface Row {
  id: string;
  num: number;
  objectName: string;
}

const rows: Row[] = [
  { id: 'a', num: 128, objectName: 'ЖК Северный' },
  { id: 'b', num: 129, objectName: 'ЖК Южный' },
];

const columns = [
  { key: 'num', title: '№', dataIndex: 'num', sorter: true, width: 90 },
  { key: 'objectName', title: 'Объект', dataIndex: 'objectName', sorter: true },
  { key: 'actions', title: 'Действия', fixed: 'right' as const, width: 120 },
];

function renderList(card: CardConfig<Row> | undefined, onChange = vi.fn()) {
  return render(
    <DataTable<Row>
      columns={columns}
      card={card}
      data={rows}
      total={2}
      page={1}
      pageSize={50}
      sortBy="num"
      sortOrder="desc"
      onChange={onChange}
    />,
  );
}

describe('представление списка', () => {
  it('на телефоне с описанием карточки строки показываются карточками', () => {
    setViewport(MOBILE_VIEWPORT);
    renderList({ title: (r) => `№ ${r.num}`, primary: (r) => r.objectName });
    expect(screen.getByText('№ 128')).toBeDefined();
    expect(screen.getByText('ЖК Северный')).toBeDefined();
    expect(document.querySelector('.ant-table')).toBeNull();
  });

  it('на телефоне без описания карточки остаётся таблица с прокруткой', () => {
    setViewport(MOBILE_VIEWPORT);
    renderList(undefined);
    expect(document.querySelector('.ant-table')).not.toBeNull();
  });

  it('на десктопе таблица остаётся всегда', () => {
    setViewport(DESKTOP_VIEWPORT);
    renderList({ title: (r) => `№ ${r.num}` });
    expect(document.querySelector('.ant-table')).not.toBeNull();
  });
});

describe('действия карточки', () => {
  const cardWith = (onOpen: () => void, onEdit: () => void): CardConfig<Row> => ({
    title: (r) => `№ ${r.num}`,
    onOpen,
    actions: () => [
      { key: 'edit', label: 'Редактировать', onClick: onEdit },
      { key: 'delete', label: 'Удалить', danger: true, onClick: vi.fn() },
    ],
  });

  it('касание по карточке открывает запись', () => {
    setViewport(MOBILE_VIEWPORT);
    const onOpen = vi.fn();
    renderList(cardWith(onOpen, vi.fn()));
    fireEvent.click(screen.getByText('№ 128'));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('касание по меню не открывает запись заодно', () => {
    setViewport(MOBILE_VIEWPORT);
    const onOpen = vi.fn();
    renderList(cardWith(onOpen, vi.fn()));
    fireEvent.click(screen.getAllByLabelText('Действия')[0]!);
    expect(onOpen).not.toHaveBeenCalled();
    // Действия названы словами: подсказка на иконке по касанию не открывается.
    expect(screen.getByText('Редактировать')).toBeDefined();
    expect(screen.getByText('Удалить')).toBeDefined();
  });

  it('пункт меню выполняет своё действие', () => {
    setViewport(MOBILE_VIEWPORT);
    const onEdit = vi.fn();
    renderList(cardWith(vi.fn(), onEdit));
    fireEvent.click(screen.getAllByLabelText('Действия')[0]!);
    fireEvent.click(screen.getByText('Редактировать'));
    expect(onEdit).toHaveBeenCalledTimes(1);
  });
});

describe('листание на телефоне', () => {
  it('не сбрасывает сортировку и не трогает фильтры', () => {
    setViewport(MOBILE_VIEWPORT);
    const onChange = vi.fn<(change: TableChange) => void>();
    render(
      <DataTable<Row>
        columns={columns}
        card={{ title: (r) => `№ ${r.num}` }}
        data={rows}
        total={120}
        page={1}
        pageSize={50}
        sortBy="num"
        sortOrder="asc"
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByTitle('Next Page'));
    expect(onChange).toHaveBeenCalledWith({
      page: 2,
      pageSize: 50,
      sortBy: 'num',
      sortOrder: 'asc',
    });
    // filters отсутствует — значит «не менялись»: иначе поиск по столбцу терялся бы на второй
    // странице.
    expect(onChange.mock.calls[0]?.[0].filters).toBeUndefined();
  });
});

describe('шит фильтров', () => {
  const build = (onObject: (v?: string) => void, onStatus: (v?: string) => void) =>
    [
      {
        kind: 'select',
        key: 'objectId',
        label: 'Объект',
        value: 'obj-1',
        options: [
          { value: 'obj-1', label: 'ЖК Северный' },
          { value: 'obj-2', label: 'ЖК Южный' },
        ],
        disabled: true,
        onChange: onObject,
      },
      {
        kind: 'select',
        key: 'status',
        label: 'Статус',
        value: undefined,
        options: [
          { value: 'new', label: 'Новая' },
          { value: 'done', label: 'Выполнена' },
        ],
        onChange: onStatus,
      },
    ] satisfies FilterDefinition[];

  function openSheet(filters: FilterDefinition[]) {
    setViewport(MOBILE_VIEWPORT);
    return render(<FilterSheet open onClose={vi.fn()} filters={filters} />);
  }

  it('выбор значения не уходит в список до «Применить»', () => {
    const onStatus = vi.fn();
    openSheet(build(vi.fn(), onStatus));

    // Первый список — объект (он заблокирован), второй — статус.
    const selects = document.querySelectorAll('.ant-select-content');
    fireEvent.mouseDown(selects[1]!);
    fireEvent.click(screen.getByText('Выполнена'));
    expect(onStatus).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Применить'));
    expect(onStatus).toHaveBeenCalledWith('done');
  });

  it('«Применить» не трогает фильтры, которые не меняли', () => {
    const onObject = vi.fn();
    const onStatus = vi.fn();
    openSheet(build(onObject, onStatus));
    fireEvent.click(screen.getByText('Применить'));
    expect(onObject).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalled();
  });

  it('an «all» stand-in of empty text is no change on Apply (X5)', () => {
    const onType = vi.fn();
    openSheet([
      {
        kind: 'select',
        key: 'type',
        label: 'Тип',
        value: '',
        options: [
          { value: '', label: 'Все типы' },
          { value: 'operator', label: 'Оператор' },
        ],
        clearable: false,
        onChange: onType,
      },
    ]);
    fireEvent.click(screen.getByText('Применить'));
    expect(onType).not.toHaveBeenCalled();
  });

  it('переключатель уходит в список только по «Применить»', () => {
    const onToggle = vi.fn();
    setViewport(MOBILE_VIEWPORT);
    render(
      <FilterSheet
        open
        onClose={vi.fn()}
        filters={[
          {
            kind: 'toggle',
            key: 'includeDeleted',
            label: 'Показывать архив',
            value: false,
            onChange: onToggle,
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('switch'));
    expect(onToggle).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Применить'));
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it('«Сбросить» не снимает фильтр, зафиксированный ролью', () => {
    const onObject = vi.fn();
    const onStatus = vi.fn();
    openSheet(build(onObject, onStatus));
    fireEvent.click(screen.getByText('Сбросить'));
    fireEvent.click(screen.getByText('Применить'));
    // Объект у штаба остаётся выбранным, а пустой статус и был пустым — менять нечего.
    expect(onObject).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalled();
  });

  /** Набор значений в шите: несколько позиций одного справочника одной выдачей. */
  const classifications = (onChange: (value: string[]) => void, value: string[] = []) =>
    [
      {
        kind: 'multiSelect',
        key: 'classifications',
        label: 'Тип ТС',
        value,
        placeholder: 'Любой тип ТС',
        options: [
          { value: 't-crane', label: 'Автокраны' },
          { value: 't-dump', label: 'Самосвалы' },
        ],
        onChange,
      },
    ] satisfies FilterDefinition[];

  /** Отметить вариант набора. Ищем строго в выпадающем списке: он остаётся открытым, а подпись
      отмеченного появляется ещё и тегом — по тексту нашлись бы оба. */
  function pickOption(label: string) {
    fireEvent.click(document.querySelector(`.ant-select-item-option[title="${label}"]`)!);
  }

  it('набор копится в черновике и уходит в список одним вызовом', () => {
    const onTypes = vi.fn();
    openSheet(classifications(onTypes));

    fireEvent.mouseDown(document.querySelector('.ant-select-content')!);
    pickOption('Автокраны');
    pickOption('Самосвалы');
    expect(onTypes).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Применить'));
    // Один вызов на весь набор, а не по вызову на позицию: иначе список перезапрашивался бы
    // столько раз, сколько галок поставили.
    expect(onTypes).toHaveBeenCalledTimes(1);
    expect(onTypes).toHaveBeenCalledWith(['t-crane', 't-dump']);
  });

  it('«Применить» не трогает набор, который не меняли', () => {
    const onTypes = vi.fn();
    const { rerender } = openSheet(classifications(onTypes, ['t-crane']));
    // Страница перерисовалась при открытом шите и пересобрала описания: состав набора тот же,
    // а массив уже другой. Сравнение по ссылке здесь дёрнуло бы список и сбросило его на первую
    // страницу, хотя человек ничего не выбирал.
    rerender(
      <FilterSheet open onClose={vi.fn()} filters={classifications(onTypes, ['t-crane'])} />,
    );
    fireEvent.click(screen.getByText('Применить'));
    expect(onTypes).not.toHaveBeenCalled();
  });

  it('«Сбросить» чистит набор', () => {
    const onTypes = vi.fn();
    openSheet(classifications(onTypes, ['t-crane', 't-dump']));
    fireEvent.click(screen.getByText('Сбросить'));
    fireEvent.click(screen.getByText('Применить'));
    expect(onTypes).toHaveBeenCalledWith([]);
  });

  it('preserves a mandatory period when optional filters are reset', () => {
    const onRange = vi.fn();
    openSheet([
      {
        kind: 'dateRange',
        key: 'range',
        label: 'Период рейсов',
        from: '2026-10-10',
        to: '2026-10-12',
        required: true,
        onChange: onRange,
      },
    ]);

    expect(document.querySelector('.ant-picker-clear')).toBeNull();
    fireEvent.click(screen.getByText('Сбросить'));
    expect(
      [...document.querySelectorAll<HTMLInputElement>('.ant-picker-input input')].map(
        (input) => input.value,
      ),
    ).toEqual(['10.10.2026', '12.10.2026']);
    fireEvent.click(screen.getByText('Применить'));
    expect(onRange).not.toHaveBeenCalled();
  });

  it('applies a changed mandatory period from the phone calendar', async () => {
    const onRange = vi.fn();
    openSheet([
      {
        kind: 'dateRange',
        key: 'range',
        label: 'Период рейсов',
        from: '2026-10-10',
        to: '2026-10-12',
        required: true,
        onChange: onRange,
      },
    ]);
    fireEvent.click(document.querySelector('.ant-picker-input input')!);
    await waitFor(() => expect(document.querySelector('.ant-picker-dropdown')).toBeTruthy());
    fireEvent.click(document.querySelector('.ant-picker-cell[title="2026-10-14"]')!);
    fireEvent.click(document.querySelector('.ant-picker-cell[title="2026-10-16"]')!);
    fireEvent.click(screen.getByText('Сбросить'));
    fireEvent.click(screen.getByText('Применить'));
    expect(onRange).toHaveBeenCalledWith('2026-10-14', '2026-10-16');
  });

  it('счётчик фильтров считает непустой набор один раз, а пустой не считает', () => {
    expect(activeFilterCount(classifications(vi.fn()))).toBe(0);
    expect(activeFilterCount(classifications(vi.fn(), ['t-crane', 't-dump']))).toBe(1);
  });
});

describe('виза в карточке заявки ТС', () => {
  it('нажатие на кнопку визы не открывает карточку заодно', () => {
    setViewport(MOBILE_VIEWPORT);
    const onApprove = vi.fn();
    const onOpen = vi.fn();
    render(
      <DataTable<Row>
        columns={columns}
        card={{
          title: (r) => `№ ${r.num}`,
          onOpen,
          lines: [
            () => (
              <ApprovalCell
                status="new"
                deleted={false}
                approved={false}
                approvedByName={null}
                approvedAt={null}
                canApprove
                pending={false}
                onChange={onApprove}
              />
            ),
          ],
        }}
        data={[rows[0]!]}
        total={1}
        page={1}
        pageSize={50}
        onChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Согласовать' }));
    expect(onApprove).toHaveBeenCalledWith(true);
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe('поля сортировки', () => {
  it('берутся из сортируемых колонок', () => {
    expect(sortOptionsFrom(columns)).toEqual([
      { key: 'num', label: '№' },
      { key: 'objectName', label: 'Объект' },
    ]);
  });

  it('заголовок-разметка заменяется подписью, а без подписи поле пропускается', () => {
    const withNode = [
      { key: 'createdAt', title: <div>Дата</div>, sorter: true },
      { key: 'other', title: <div>Другое</div>, sorter: true },
    ];
    expect(sortOptionsFrom(withNode, { createdAt: 'Дата создания' })).toEqual([
      { key: 'createdAt', label: 'Дата создания' },
    ]);
  });
});

/**
 * Поиск в панели списка (ADR 0042). На телефоне лупы в заголовке столбца нет — до неё там не
 * дотянуться, — поэтому строка поиска стоит на виду и уходит в параметры сама, с задержкой.
 */
describe('поиск в панели списка', () => {
  it('набранное уходит в список после паузы, а не по каждой букве', async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    render(<ListToolbar search={{ value: undefined, onChange }} />);

    const field = screen.getByPlaceholderText('Поиск');
    fireEvent.change(field, { target: { value: 'ЖК' } });
    fireEvent.change(field, { target: { value: 'ЖК Сев' } });
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('ЖК Сев');
    vi.useRealTimers();
  });

  it('Enter отправляет сразу, а пустая строка снимает поиск', () => {
    const onChange = vi.fn();
    render(<ListToolbar search={{ value: 'ЖК', onChange }} />);

    const field = screen.getByDisplayValue('ЖК');
    fireEvent.change(field, { target: { value: '   ' } });
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 13 });
    fireEvent.keyUp(field, { key: 'Enter', keyCode: 13 });

    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it('панель без единого контрола не рисуется', () => {
    const { container } = render(<ListToolbar />);
    expect(container.querySelector('.list-toolbar')).toBeNull();
  });
});

describe('deferred desktop search', () => {
  it('submits one query after typing, keeps a trailing space, flushes Enter, and accepts an external reset', async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const { rerender } = render(<DeferredSearchInput value={undefined} onChange={onChange} />);
    const field = screen.getByRole('textbox');

    fireEvent.change(field, { target: { value: 'М' } });
    fireEvent.change(field, { target: { value: 'М-128' } });
    await act(async () => vi.advanceTimersByTime(299));
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(onChange).toHaveBeenCalledExactlyOnceWith('М-128');

    rerender(<DeferredSearchInput value="М-128" onChange={onChange} />);
    fireEvent.change(field, { target: { value: 'М-128 ' } });
    await act(async () => vi.advanceTimersByTime(300));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect((field as HTMLInputElement).value).toBe('М-128 ');

    fireEvent.change(field, { target: { value: 'М-128 7' } });
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 13 });
    fireEvent.keyUp(field, { key: 'Enter', keyCode: 13 });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith('М-128 7');
    await act(async () => vi.advanceTimersByTime(300));
    expect(onChange).toHaveBeenCalledTimes(2);

    rerender(<DeferredSearchInput value="другой отбор" onChange={onChange} />);
    expect((field as HTMLInputElement).value).toBe('другой отбор');
    vi.useRealTimers();
  });
});

/**
 * Search applied on the submit key (owner, 07.12.2026, X4): the typed text waits for Enter or the
 * search button, never for a pause, and clearing applies at once. The same field serves the
 * desktop strip and the phone panel, so both are pinned here.
 */
describe('search applied on submit', () => {
  it('waits for Enter, sends the trimmed text once, applies a clear at once, follows the list', async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const { rerender } = render(
      <DeferredSearchInput value={undefined} onChange={onChange} applyOn="enter" />,
    );
    const field = screen.getByRole('searchbox');

    fireEvent.change(field, { target: { value: 'ЕК 123 ' } });
    await act(async () => vi.advanceTimersByTime(1000));
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.keyDown(field, { key: 'Enter', keyCode: 13 });
    expect(onChange).toHaveBeenCalledExactlyOnceWith('ЕК 123');

    rerender(<DeferredSearchInput value="ЕК 123" onChange={onChange} applyOn="enter" />);
    fireEvent.change(field, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith(undefined);

    rerender(<DeferredSearchInput value="сброшено списком" onChange={onChange} applyOn="enter" />);
    expect((field as HTMLInputElement).value).toBe('сброшено списком');
    vi.useRealTimers();
  });

  it('the phone panel shows a search button and applies on it', () => {
    setViewport(MOBILE_VIEWPORT);
    const onChange = vi.fn();
    render(<ListToolbar search={{ value: undefined, onChange, applyOn: 'enter' }} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ПТС' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(document.querySelector('.ant-input-search-btn')!);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('ПТС');
    setViewport(DESKTOP_VIEWPORT);
  });
});

/**
 * Шапка списка на телефоне (ADR 0030) — и та её особенность, из-за которой действие пропадает с
 * узкого экрана молча.
 *
 * Десктопный слот `extra` на телефоне не рисуется вовсе: полоса кнопок заняла бы там весь экран.
 * Поэтому страница, у которой есть мобильное описание, обязана продублировать свои действия в
 * нём — главное круглой кнопкой (`primaryAction`), прочие рядом с фильтрами
 * (`secondaryActions`). Забыв это, страница теряет действие на телефоне и не ломает ни один тест:
 * на десктопе всё на месте. Ровно так пропадали окна перечней у вкладки «Оргтехника».
 *
 * Проверка держит обе стороны договора: слот на телефоне молчит, а оба мобильных входа работают.
 */
describe('шапка списка на телефоне', () => {
  const extra = <button type="button">Модели аппаратов</button>;

  it('слот `extra` на телефоне не рисуется — действия обязаны быть продублированы', () => {
    setViewport(MOBILE_VIEWPORT);
    render(
      <PageTableLayout extra={extra} mobile={{ search: { value: '', onChange: vi.fn() } }}>
        <div>список</div>
      </PageTableLayout>,
    );

    expect(screen.queryByText('Модели аппаратов')).toBeNull();
    setViewport(DESKTOP_VIEWPORT);
  });

  it('главное действие на телефоне живёт круглой кнопкой, а прочие — рядом с фильтрами', () => {
    setViewport(MOBILE_VIEWPORT);
    const openModels = vi.fn();
    const create = vi.fn();
    render(
      <PageTableLayout
        extra={extra}
        mobile={{
          primaryAction: { label: 'Добавить технику', onClick: create },
          secondaryActions: [{ label: 'Модели аппаратов', onClick: openModels }],
        }}
      >
        <div>список</div>
      </PageTableLayout>,
    );

    // Круглая кнопка безымянна на вид: её подпись живёт в `aria-label`.
    fireEvent.click(screen.getByLabelText('Добавить технику'));
    expect(create).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('Модели аппаратов'));
    expect(openModels).toHaveBeenCalledTimes(1);
    setViewport(DESKTOP_VIEWPORT);
  });

  it('на десктопе действия остаются в шапке, а мобильных входов нет', () => {
    render(
      <PageTableLayout
        extra={extra}
        mobile={{
          primaryAction: { label: 'Добавить технику', onClick: vi.fn() },
          secondaryActions: [{ label: 'Модели аппаратов', onClick: vi.fn() }],
        }}
      >
        <div>список</div>
      </PageTableLayout>,
    );

    // Одна кнопка, а не три: мобильное описание на широком экране не рисуется вовсе.
    expect(screen.getByText('Модели аппаратов')).toBeTruthy();
    expect(screen.queryByLabelText('Добавить технику')).toBeNull();
  });
});

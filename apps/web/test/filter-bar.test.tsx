import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { Button } from 'antd';
import type { FilterDefinition } from '../src/shared/ui';
import { FilterBar } from '../src/features/filter-bar';
import { stripShape } from './filterStrip';

/**
 * The shared desktop strip's own options (owner survey 07.12.2026): what a descriptor can ask of
 * the strip beyond the five kinds. Each option is pinned by what a person sees — the search box,
 * the clear cross, the hint and the place of each slot — not by the props handed to antd.
 */

const noop = () => {};

function select(
  over: Partial<Extract<FilterDefinition, { kind: 'select' }>> = {},
): FilterDefinition {
  return {
    kind: 'select',
    key: 'kind',
    label: 'Вид техники',
    value: undefined,
    options: [
      { value: 'a', label: 'Автокраны' },
      { value: 'b', label: 'Самосвалы' },
    ],
    placeholder: 'Любой вид',
    onChange: noop,
    ...over,
  };
}

function strip(props: Parameters<typeof FilterBar>[0]): void {
  render(
    <div className="page-layout__filters">
      <FilterBar {...props} />
    </div>,
  );
}

describe('FilterBar: options of a descriptor', () => {
  it('a select searches unless the descriptor says searchable: false (X1)', () => {
    strip({ filters: [select(), select({ key: 'other', searchable: false })] });
    const [searching, plain] = stripShape();
    expect(searching).toMatchObject({ kind: 'select', searchable: true });
    expect(plain).toMatchObject({ kind: 'select', searchable: false });
  });

  it('a multi-select drops its search box the same way', () => {
    strip({
      filters: [
        {
          kind: 'multiSelect',
          key: 'forms',
          label: 'Бланк',
          value: [],
          options: [{ value: 'esm2', label: 'ЭСМ-2' }],
          searchable: false,
          onChange: noop,
        },
      ],
    });
    expect(stripShape()).toEqual([
      { kind: 'multiSelect', placeholder: 'Бланк', width: '260px', searchable: false },
    ]);
  });

  it('clearable: false leaves no clear cross on a chosen value (X5)', () => {
    const { container } = render(
      <div>
        <FilterBar filters={[select({ value: 'a' })]} />
        <FilterBar filters={[select({ key: 'all', value: 'a', clearable: false })]} />
      </div>,
    );
    const [clearable, fixed] = [...container.querySelectorAll('.ant-select')];
    expect(clearable!.querySelector('.ant-select-clear')).not.toBeNull();
    expect(fixed!.querySelector('.ant-select-clear')).toBeNull();
  });

  it('the desktop hint wins over the sheet hint, which wins over the caption (X6)', () => {
    strip({
      filters: [
        select({ desktopPlaceholder: 'Вид' }),
        select({ key: 'p' }),
        select({ key: 'l', placeholder: undefined }),
        {
          kind: 'text',
          key: 'num',
          label: '№ заявки',
          value: undefined,
          placeholder: 'Например, М-128',
          desktopPlaceholder: 'Поиск по № заявки',
          onChange: noop,
        },
      ],
    });
    expect(stripShape().map((control) => control.placeholder)).toEqual([
      'Вид',
      'Любой вид',
      'Вид техники',
      'Поиск по № заявки',
    ]);
  });
});

describe('FilterBar: slots', () => {
  it('leading, filters, search, reset, extra — in this order (X3)', () => {
    strip({
      leading: <Button>Поиск первым</Button>,
      filters: [select()],
      search: <Button>Поиск по номеру</Button>,
      reset: { active: true, onClick: noop },
      extra: <Button>Выгрузить</Button>,
    });
    expect(stripShape().map((control) => control.text ?? control.kind)).toEqual([
      'Поиск первым',
      'select',
      'Поиск по номеру',
      'Сбросить',
      'Выгрузить',
    ]);
  });

  it('an inactive reset takes no place, and absent slots add nothing', () => {
    strip({ filters: [select()], reset: { active: false, onClick: noop } });
    expect(stripShape()).toHaveLength(1);
  });
});

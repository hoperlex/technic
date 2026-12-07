import type { ReactNode } from 'react';
import { Checkbox, DatePicker, Input, Select, Space } from 'antd';
import dayjs from 'dayjs';
import { FILTER_OPTION_SEARCH_PROPS, FilterReset, type FilterDefinition } from '@shared/ui';

const DATE = 'YYYY-MM-DD';

/**
 * The kinds' own widths in the strip. A descriptor's `width` overrides them where the list needs
 * room for longer values; the phone sheet never reads either, its fields take the sheet's width.
 */
const WIDTH = { select: 200, multiSelect: 260, text: 180 } as const;

/**
 * One filter in the desktop strip. A plain function, not a component: it is called straight from
 * the strip's markup and has no state of its own — a component declared inside would be recreated
 * on every render and lose the field's focus while typing.
 */
function renderFilter(filter: FilterDefinition): ReactNode {
  switch (filter.kind) {
    case 'select':
      return (
        <Select
          key={filter.key}
          allowClear={filter.clearable !== false}
          showSearch={filter.searchable !== false}
          optionFilterProp={FILTER_OPTION_SEARCH_PROPS}
          style={{ width: filter.width ?? WIDTH.select }}
          placeholder={filter.desktopPlaceholder ?? filter.placeholder ?? filter.label}
          options={filter.allOption ? [filter.allOption, ...filter.options] : filter.options}
          loading={filter.loading}
          disabled={filter.disabled}
          value={filter.value}
          onOpenChange={(open) => open && filter.onOpen?.()}
          onChange={(v) => filter.onChange(v)}
        />
      );
    case 'multiSelect':
      return (
        <Select
          key={filter.key}
          mode="multiple"
          allowClear
          showSearch={filter.searchable !== false}
          optionFilterProp={FILTER_OPTION_SEARCH_PROPS}
          // Wider than a single select: the chosen values show as tags, and `responsive` folds the
          // overflow into «+N» by the room the strip really has instead of a fixed count.
          style={{ width: filter.width ?? WIDTH.multiSelect }}
          maxTagCount="responsive"
          maxCount={filter.maxCount}
          placeholder={filter.placeholder ?? filter.label}
          options={filter.options}
          loading={filter.loading}
          disabled={filter.disabled}
          value={filter.value}
          onOpenChange={(open) => open && filter.onOpen?.()}
          onChange={(v: string[]) => filter.onChange(v)}
        />
      );
    case 'text':
      return (
        <Input
          key={filter.key}
          allowClear
          style={{ width: filter.width ?? WIDTH.text }}
          placeholder={filter.desktopPlaceholder ?? filter.placeholder ?? filter.label}
          disabled={filter.disabled}
          value={filter.value}
          onChange={(e) => filter.onChange(e.target.value || undefined)}
        />
      );
    case 'toggle':
      // A checkbox, not the sheet's switch: in the strip it stands in one row with the fields, and
      // its label must read left to right with them.
      return (
        <Checkbox
          key={filter.key}
          checked={filter.value}
          disabled={filter.disabled}
          onChange={(e) => filter.onChange(e.target.checked)}
        >
          {filter.label}
        </Checkbox>
      );
    case 'dateRange':
      return (
        <DatePicker.RangePicker
          key={filter.key}
          format="DD.MM.YYYY"
          style={filter.width ? { width: filter.width } : undefined}
          // The same rule as the sheet's: a mandatory period cannot be emptied here either.
          allowClear={!filter.required}
          allowEmpty={filter.required ? [false, false] : [true, true]}
          placeholder={filter.placeholder}
          disabled={filter.disabled}
          value={[filter.from ? dayjs(filter.from) : null, filter.to ? dayjs(filter.to) : null]}
          onChange={(range) =>
            filter.onChange(
              range?.[0] ? range[0].format(DATE) : undefined,
              range?.[1] ? range[1].format(DATE) : undefined,
            )
          }
        />
      );
  }
}

/**
 * The desktop filter strip, drawn from the same descriptors the phone sheet reads (ADR 0030, FSD
 * plan §3.3). One renderer for every list that describes its filters once: three copies of it
 * drifted apart in search props, widths and handled kinds, and a list moved between them changed
 * its look without anyone deciding so.
 *
 * The order is fixed, because each slot answers to the one before it: `leading` (a directory's
 * search, which people reach for before any filter — ADR 0262, decision 4), the filters, then
 * `search` (a one-off question to the list, not a slice to work in), then the reset of the whole
 * set (ADR 0139; a list passes `reset` when it wants the button, and without it there is none —
 * trailers and the waste journal keep their filters for one session and still carry it, ADR 0262,
 * decision 11), then `extra` — an
 * action over the very slice set to its left, such as an export, which away from the fields would
 * read as «everything». Not only actions: a list may put there a control that a descriptor cannot
 * draw but the desktop order wants after the fields. The waste feed does: its «Требуют разбора»
 * button with a tooltip and its request-number search stand in `extra`, while the phone sheet
 * gets both as descriptors.
 */
export function FilterBar({
  leading,
  filters,
  search,
  reset,
  extra,
}: {
  leading?: ReactNode;
  filters: FilterDefinition[];
  search?: ReactNode;
  reset?: { active: boolean; onClick: () => void };
  extra?: ReactNode;
}) {
  return (
    <Space wrap>
      {leading}
      {filters.map(renderFilter)}
      {search}
      {reset ? <FilterReset {...reset} /> : null}
      {extra}
    </Space>
  );
}

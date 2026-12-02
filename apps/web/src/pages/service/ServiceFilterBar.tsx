import type { ReactNode } from 'react';
import { Checkbox, DatePicker, Input, Select, Space } from 'antd';
import dayjs from 'dayjs';
import { FILTER_OPTION_SEARCH_PROPS, FilterReset, type FilterDefinition } from '@shared/ui';

const DATE = 'YYYY-MM-DD';

/**
 * THE DESKTOP FILTER STRIP — drawing from the same descriptors that go into the phone sheet (§9.2).
 *
 * A SEPARATE FILE FROM THE DESCRIPTORS THEMSELVES, and not to split lines. There is not one decision
 * here about WHICH filters the request list has and who is entitled to which: the file knows nothing
 * about permissions, directories or requests — it can draw five kinds of descriptor and the reset
 * button. The decisions live in `serviceRequestFilters.tsx`, which is exactly why «one description for
 * desktop and phone» stayed whole: what can diverge is no longer drawing against drawing, but
 * description against description, and the description is still one.
 *
 * Both readers (`RequestsTab`, `WarrantiesTab`) take a ready strip from here and assemble nothing in
 * markup themselves.
 */
/**
 * One filter in the desktop strip. A plain function, not a component: it is called straight from the
 * strip's markup and has no state of its own — a component declared inside would be recreated on
 * every render and lose the field's focus while typing.
 */
function renderFilter(filter: FilterDefinition): ReactNode {
  switch (filter.kind) {
    case 'select':
      return (
        <Select
          key={filter.key}
          allowClear
          showSearch
          optionFilterProp={FILTER_OPTION_SEARCH_PROPS}
          style={{ width: 200 }}
          placeholder={filter.placeholder ?? filter.label}
          options={filter.options}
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
          showSearch
          optionFilterProp={FILTER_OPTION_SEARCH_PROPS}
          // Wider than a single select: the chosen statuses show as tags, and `responsive` folds the
          // overflow into «+N» by the room the strip really has instead of a fixed count.
          style={{ width: 260 }}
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
          style={{ width: 180 }}
          placeholder={filter.placeholder ?? filter.label}
          value={filter.value}
          onChange={(e) => filter.onChange(e.target.value || undefined)}
        />
      );
    case 'toggle':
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
          allowEmpty={[true, true]}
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
 * The desktop filter strip from the same descriptors that go into the phone sheet.
 *
 * `reset` is the one-motion way out of a set (ADR 0139). Absent — no button: a list whose filters
 * live for one session is unpicked with the same crosses it was assembled with.
 */
export function ServiceFilterBar({
  filters,
  reset,
}: {
  filters: FilterDefinition[];
  reset?: { active: boolean; onClick: () => void };
}) {
  return (
    <Space wrap>
      {filters.map(renderFilter)}
      {reset ? <FilterReset {...reset} /> : null}
    </Space>
  );
}

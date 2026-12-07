import type { ReactNode } from 'react';
import dayjs from 'dayjs';
import {
  WAYBILL_FORM_CODES,
  WAYBILL_STATUSES,
  waybillFormLabels,
  waybillStatusLabels,
} from '@technic/contracts';
import { FilterBar } from '@features/filter-bar';
import { DeferredSearchInput, type FilterDefinition, type FilterOption } from '@shared/ui';

/**
 * Waybill journal filters (ADR 0079): one description draws the desktop strip and the phone sheet
 * (ADR 0030, FSD plan §3.3).
 *
 * A separate file so the journal's own logic (printing, cancellation, batch selection) is not
 * buried under the filters in the page.
 */

/**
 * Filter values the journal sends to the server, without paging and sorting.
 *
 * The index signature matches the list params (`BaseParams`): values come straight from them and
 * go back as a patch, and without it the two descriptions of one set would not type-check.
 */
export interface WaybillFilterValues {
  search?: string;
  formCode?: string;
  status?: string;
  objectId?: string;
  vehicleId?: string;
  driverPersonId?: string;
  /**
   * Corrections (ADR 0101 item 20) as the string `'true'`/`'false'`, like other portal list flags:
   * filter values go into the request URL as is, and a boolean would need converting both ways.
   */
  correction?: string;
  [key: string]: unknown;
}

/** Both bounds are optional: people look a sheet up by number without knowing its date. */
export type WaybillDateRange = [dayjs.Dayjs | null, dayjs.Dayjs | null] | null;

/**
 * Options of a directory-backed filter. `null` means the filter is absent altogether: the reader
 * has no right to the directory, and a filter answering with an empty list is worse than none —
 * it reads as "there are no drivers/sites in the portal".
 */
type DirectoryFilter = { options: FilterOption[]; loading: boolean; onOpen: () => void } | null;

interface Options {
  values: WaybillFilterValues;
  onChange: (patch: WaybillFilterValues) => void;
  range: WaybillDateRange;
  onRangeChange: (range: WaybillDateRange) => void;
  vehicles: NonNullable<DirectoryFilter>;
  /** Holders of the "view and print" grant have no `drivers.read` (ADR 0192). */
  drivers: DirectoryFilter;
  /** Sites of the orders the sheet serves; `null` without `directories.read`. */
  objects: DirectoryFilter;
}

const DATE = 'YYYY-MM-DD';

const formOptions = WAYBILL_FORM_CODES.map((code) => ({
  value: code,
  label: waybillFormLabels[code],
}));
const statusOptions = WAYBILL_STATUSES.map((status) => ({
  value: status,
  label: waybillStatusLabels[status],
}));

/** Two-sided on purpose (ADR 0101 item 20): "ordinary only" is asked as often as the reverse. */
const correctionOptions = [
  { value: 'true', label: 'Только коррекции' },
  { value: 'false', label: 'Без коррекций' },
];

/**
 * The desktop strip: the sheet number leads, as it did before the move (ADR 0262, decision 4), and
 * applies on Enter, as on the phone (decision 5). The field follows the list's own search, so a
 * number arriving by a `?number=…` link shows in it and the journal never looks narrowed by
 * nothing.
 */
export function waybillFiltersBar(o: Options): ReactNode {
  return (
    <FilterBar
      leading={
        <DeferredSearchInput
          applyOn="enter"
          // Matches both the full number and its tail: "00000004897" is called "4897" on paper.
          placeholder="Номер листа"
          style={{ width: 220 }}
          value={o.values.search}
          onChange={(search) => o.onChange({ search })}
        />
      }
      filters={waybillFilters(o)}
    />
  );
}

export function waybillFilters(o: Options): FilterDefinition[] {
  return [
    {
      kind: 'select',
      key: 'formCode',
      label: 'Бланк',
      value: o.values.formCode,
      options: formOptions,
      placeholder: 'Все бланки',
      width: 260,
      searchable: false,
      onChange: (v) => o.onChange({ formCode: v }),
    },
    {
      kind: 'select',
      key: 'status',
      label: 'Статус',
      value: o.values.status,
      options: statusOptions,
      placeholder: 'Все статусы',
      width: 160,
      searchable: false,
      onChange: (v) => o.onChange({ status: v }),
    },
    ...(o.objects
      ? [
          {
            kind: 'select' as const,
            key: 'objectId',
            label: 'Площадка',
            value: o.values.objectId,
            options: o.objects.options,
            placeholder: 'Все площадки',
            width: 260,
            loading: o.objects.loading,
            onOpen: o.objects.onOpen,
            onChange: (v: string | undefined) => o.onChange({ objectId: v }),
          },
        ]
      : []),
    {
      kind: 'select',
      key: 'vehicleId',
      label: 'Техника',
      value: o.values.vehicleId,
      options: o.vehicles.options,
      placeholder: 'Вся техника',
      width: 220,
      loading: o.vehicles.loading,
      onOpen: o.vehicles.onOpen,
      onChange: (v) => o.onChange({ vehicleId: v }),
    },
    ...(o.drivers
      ? [
          {
            kind: 'select' as const,
            key: 'driverPersonId',
            label: 'Водитель',
            value: o.values.driverPersonId,
            options: o.drivers.options,
            placeholder: 'Все водители',
            width: 220,
            loading: o.drivers.loading,
            onOpen: o.drivers.onOpen,
            onChange: (v: string | undefined) => o.onChange({ driverPersonId: v }),
          },
        ]
      : []),
    {
      kind: 'dateRange',
      key: 'range',
      label: 'На дату',
      from: o.range?.[0]?.format(DATE),
      to: o.range?.[1]?.format(DATE),
      placeholder: ['На дату с', 'по'],
      width: 250,
      onChange: (from, to) =>
        o.onRangeChange(from || to ? [from ? dayjs(from) : null, to ? dayjs(to) : null] : null),
    },
    {
      // A select, not a checkbox or a switch: the filter is two-sided, and their «off» means
      // «unset», not «false» — «ordinary only» would be unreachable.
      kind: 'select',
      key: 'correction',
      label: 'Коррекции',
      value: o.values.correction,
      options: correctionOptions,
      placeholder: 'Все листы',
      width: 190,
      searchable: false,
      onChange: (v) => o.onChange({ correction: v }),
    },
  ];
}

import type { ReactNode } from 'react';
import {
  GARAGE_DRIVER_STATES,
  garageDriverStateLabels,
  type GarageDriverState,
} from '@technic/contracts';
import { FilterBar } from '@features/filter-bar';
import { useWaybillFormFilter } from '@features/waybill-form-filter';
import { type FilterDefinition } from '@shared/ui';
import { useObjectsFilter } from './objectsFilter';

/**
 * The «Водители» tab filters: one description draws the strip above the table and the phone sheet
 * (ADR 0030, FSD plan §3.3), so a filter cannot appear on one side and be forgotten on the other.
 * The name search is not here: on the desktop it stays in its column header (19.10 decision), on
 * the phone it is the panel's search line.
 *
 * A file of its own rather than lines in `GarageDriversTab.tsx`: the tab has a length budget
 * (`quality-budget.json`) the filters did not fit in.
 *
 * A hook rather than a plain function: the sites come from a directory query, which the tab must
 * call by the rules of hooks — at the top level and always.
 */

const STATE_OPTIONS = GARAGE_DRIVER_STATES.map((state) => ({
  value: state,
  label: garageDriverStateLabels[state],
}));

const DOCUMENT_OPTIONS = [
  { value: 'complete', label: 'Комплект полный' },
  { value: 'incomplete', label: 'Есть пробелы' },
];

/** Что отбор берёт из параметров списка: страницу и сортировку он не спрашивает. */
export interface DriverFilterParams {
  state?: GarageDriverState;
  documents?: 'complete' | 'incomplete';
  /**
   * Площадки работы дня набором — `objects=<uuid>,<uuid>` (Р8). Строкой, а не массивом: в
   * параметрах списка значения лежат ровно в том виде, в каком уходят в адрес запроса.
   */
  objects?: string;
  /**
   * Бланки работы дня набором — `forms=4p,esm2` (Р6). Ключ ведёт только эта вкладка: на «Технике»
   * отбора по бланку нет и схема его запрещает (Р20).
   */
  forms?: string;
}

export function useDriverFilters({
  params,
  applyFilter,
}: {
  params: DriverFilterParams;
  /** Правка отбора: страницу на первую возвращает вкладка, у неё же живут остальные параметры. */
  applyFilter: (patch: DriverFilterParams) => void;
}): { bar: ReactNode; mobile: FilterDefinition[] } {
  const objectsFilter = useObjectsFilter({ objects: params.objects, onChange: applyFilter });
  const formFilter = useWaybillFormFilter({ forms: params.forms, onChange: applyFilter });

  const filters: FilterDefinition[] = [
    {
      kind: 'select',
      key: 'state',
      label: 'Состояние',
      value: params.state,
      options: [...STATE_OPTIONS],
      placeholder: 'Любое состояние',
      width: 180,
      searchable: false,
      onChange: (v) => applyFilter({ state: v as GarageDriverState | undefined }),
    },
    {
      kind: 'select',
      key: 'documents',
      label: 'Документы',
      value: params.documents,
      options: DOCUMENT_OPTIONS,
      placeholder: 'Любые документы',
      width: 190,
      searchable: false,
      onChange: (v) => applyFilter({ documents: v as 'complete' | 'incomplete' | undefined }),
    },
    objectsFilter.mobileFilter,
    formFilter.mobileFilter,
  ];

  return { bar: <FilterBar filters={filters} />, mobile: filters };
}

import type { ReactNode } from 'react';
import {
  GARAGE_VEHICLE_STATES,
  garageVehicleStateLabels,
  type GarageVehicleState,
} from '@technic/contracts';
import { FilterBar } from '@features/filter-bar';
import type { FilterDefinition } from '@shared/ui';
import { useVehicleClassificationFilter } from '@entities/vehicle-type';
import { useObjectsFilter } from './objectsFilter';

/**
 * The «Техника» tab filters: state, readings, classifier position and site. One description draws
 * the strip above the table and the phone sheet (ADR 0030, FSD plan §3.3): two halves of one filter
 * assembled apart drift one day — an option fixed in one and forgotten in the other. The plate
 * search is not here: on the desktop it stays in its column header (19.10 decision), on the phone
 * it is the panel's search line.
 *
 * A file of its own rather than lines in `GarageVehiclesTab.tsx`: the tab has a length budget
 * (`quality-budget.json`) the filters did not fit in.
 */

const STATE_OPTIONS = GARAGE_VEHICLE_STATES.map((state) => ({
  value: state,
  label: garageVehicleStateLabels[state],
}));

/**
 * Фильтр «не сданы» — главный вопрос к экрану следующего утра (Р27). Значение одно: обратного к
 * нему («покажи сданные») никто не задаёт, поэтому это переключатель, а не список из двух.
 */
const READINGS_OPTIONS = [{ value: 'pending', label: 'Показания не сданы' }];

/** Ключи отбора: ровно те, которыми ведает полоса. Страница и сортировка — дело списка. */
export type VehicleFilterParams = {
  state?: GarageVehicleState;
  readings?: 'pending';
  /** Техника классификатора набором: `t<uuid>` — весь тип, `c<uuid>` — одна его категория. */
  classifications?: string;
  /**
   * Площадки работы дня набором — `objects=<uuid>,<uuid>` (Р8): машина проходит, если хотя бы одна
   * её работа в этот день идёт по заявке одной из отобранных площадок.
   *
   * Ключа `forms` здесь нет и пустым он не заводится: отбор по бланку ведёт вкладка водителей, а
   * схема техники этот ключ прямо запрещает (Р20) — присланный, он отвечает 400.
   */
  objects?: string;
};

export function useVehicleFilters({
  params,
  applyFilter,
}: {
  /** Нынешний отбор вкладки: поля показывают выбранное, а не хранят его у себя. */
  params: VehicleFilterParams;
  /** Правка отбора вкладкой: она же возвращает список на первую страницу. */
  applyFilter: (patch: VehicleFilterParams) => void;
}): { filters: ReactNode; mobileFilters: FilterDefinition[] } {
  const classificationFilter = useVehicleClassificationFilter({
    classifications: params.classifications,
    onChange: applyFilter,
    deferred: true,
  });
  const objectsFilter = useObjectsFilter({ objects: params.objects, onChange: applyFilter });

  const descriptors: FilterDefinition[] = [
    {
      kind: 'select',
      key: 'state',
      label: 'Состояние',
      value: params.state,
      options: [...STATE_OPTIONS],
      placeholder: 'Любое состояние',
      width: 190,
      searchable: false,
      onChange: (v) => applyFilter({ state: v as GarageVehicleState | undefined }),
    },
    {
      kind: 'select',
      key: 'readings',
      label: 'Показания',
      value: params.readings,
      options: READINGS_OPTIONS,
      placeholder: 'Любые',
      desktopPlaceholder: 'Показания: любые',
      width: 200,
      searchable: false,
      onChange: (v) => applyFilter({ readings: v as 'pending' | undefined }),
    },
    classificationFilter.mobileFilter,
    objectsFilter,
  ];

  return { filters: <FilterBar filters={descriptors} />, mobileFilters: descriptors };
}

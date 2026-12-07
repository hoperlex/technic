import {
  OFFICE_EQUIPMENT_WARRANTY_FILTERS,
  type OfficeEquipmentWarrantyFilter,
  WARRANTY_EXPIRING_DAYS,
} from '@technic/contracts';
import { FilterBar } from '@features/filter-bar';
import { type FilterDefinition } from '@shared/ui';

/**
 * The office equipment directory filters: site, type, owner department, warranty and activity.
 *
 * A module of its own (the `UserAuditFilters` way): the tab keeps the data work — queries, the
 * card form, mutations and removal confirmations — and reads without a hundred lines of filters.
 * One description draws the desktop strip and the phone sheet (ADR 0030, FSD plan §3.3). The model
 * search is not here: on the desktop it stays in its column header (19.10 decision), on the phone
 * it is the panel's search line.
 *
 * The module does not query the option lists but takes them ready: the same sites and departments
 * stand in the card form, and a second query for them would be two answers to one question.
 */

/** Три вопроса, которые задают справочнику про гарантию. Порог — общий с подсветкой (Р25). */
const warrantyFilterLabels: Record<OfficeEquipmentWarrantyFilter, string> = {
  active: 'Действует',
  expiring: `Истекает (${WARRANTY_EXPIRING_DAYS} дней)`,
  expired: 'Истекла',
};

const warrantyOptions = OFFICE_EQUIPMENT_WARRANTY_FILTERS.map((value) => ({
  value,
  label: warrantyFilterLabels[value],
}));

interface Option {
  value: string;
  label: string;
}

/** Отборы вкладки в параметрах списка; прочее (страница, сортировка) сюда не заходит. */
export interface OfficeEquipmentFilterParams {
  objectId?: string;
  equipmentTypeId?: string;
  departmentId?: string;
  unassignedDepartment?: string;
  warranty?: string;
  isActive?: string;
}

interface Args {
  params: OfficeEquipmentFilterParams;
  /** Смена любого отбора возвращает список на первую страницу — это делает вкладка. */
  apply: (patch: Partial<OfficeEquipmentFilterParams>) => void;
  objectOptions: Option[];
  typeOptions: Option[];
  typesLoading: boolean;
  departmentOptions: Option[];
  onOpen: (key: string) => void;
}

export function useOfficeEquipmentFilters({
  params,
  apply,
  objectOptions,
  typeOptions,
  typesLoading,
  departmentOptions,
  onOpen,
}: Args) {
  /**
   * A department and «без владельца» are one question with two answers, not two filters: the
   * server does not take them together, and «owned by АХО yet nobody's» means nothing. So each one
   * clears the other.
   */
  const applyDepartment = (v: string | undefined) =>
    apply({ departmentId: v, unassignedDepartment: undefined });
  const applyUnassigned = (checked: boolean) =>
    apply({ unassignedDepartment: checked ? 'true' : undefined, departmentId: undefined });

  const strip: FilterDefinition[] = [
    {
      kind: 'select',
      key: 'objectId',
      label: 'Объект',
      value: params.objectId,
      options: objectOptions,
      onOpen: () => onOpen('objectId'),
      placeholder: 'Все объекты',
      width: 240,
      onChange: (v) => apply({ objectId: v }),
    },
    {
      kind: 'select',
      key: 'equipmentTypeId',
      label: 'Тип',
      value: params.equipmentTypeId,
      options: typeOptions,
      loading: typesLoading,
      onOpen: () => onOpen('equipmentTypeId'),
      placeholder: 'Все типы',
      width: 180,
      onChange: (v) => apply({ equipmentTypeId: v }),
    },
    {
      kind: 'select',
      key: 'departmentId',
      label: 'Отдел',
      value: params.departmentId,
      options: departmentOptions,
      onOpen: () => onOpen('departmentId'),
      placeholder: 'Все отделы',
      width: 220,
      disabled: params.unassignedDepartment === 'true',
      onChange: applyDepartment,
    },
    {
      kind: 'toggle',
      key: 'unassignedDepartment',
      label: 'Без владельца',
      value: params.unassignedDepartment === 'true',
      onChange: applyUnassigned,
    },
    {
      kind: 'select',
      key: 'warranty',
      label: 'Гарантия',
      value: params.warranty,
      options: warrantyOptions,
      placeholder: 'Любая',
      desktopPlaceholder: 'Любая гарантия',
      width: 200,
      searchable: false,
      onChange: (v) => apply({ warranty: v }),
    },
  ];
  /**
   * On the desktop activity is asked in the «Активна» column header (`filters: true`), which the
   * 19.10 decision keeps apart from the strip; the phone has no headers, so its sheet asks it.
   */
  const activity: FilterDefinition = {
    kind: 'select',
    key: 'isActive',
    label: 'Активность',
    value: params.isActive,
    options: [
      { value: 'true', label: 'Активные' },
      { value: 'false', label: 'Неактивные' },
    ],
    placeholder: 'Все',
    onChange: (v) => apply({ isActive: v }),
  };
  return { filters: <FilterBar filters={strip} />, mobileFilters: [...strip, activity] };
}

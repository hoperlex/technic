import type { ReactNode } from 'react';
import type { TableColumnsType } from 'antd';

/**
 * Phone filter and sort descriptors (ADR 0030). Desktop controls are arbitrary React elements,
 * so the phone sheet needs explicit values to count and present active filters.
 */

export interface FilterOption {
  value: string;
  label: string;
  /**
   * Opt-in extra text the select's search also matches, without showing it. An object is listed by its
   * name but still found by its code: the code stays out of the label (customer remark 2, ADR 0252),
   * and the search must not lose the way people used to reach it.
   */
  searchText?: string;
}

/**
 * Option fields the filter selects search by. `searchText` is absent from nearly every option, and an
 * absent field matches nothing, so listing it here changes no select that does not set it.
 */
export const FILTER_OPTION_SEARCH_PROPS: string[] = ['label', 'searchText'];

/** An option group in the shape accepted by Ant Design Select. */
export interface FilterOptionGroup {
  label: string;
  options: FilterOption[];
}

export interface FilterBase {
  key: string;
  label: string;
  /** Override the default rule that a nonempty value makes a filter active. */
  isActive?: boolean;
  /** A role-locked filter stays visible but cannot be changed. */
  disabled?: boolean;
  /** A phone sheet opens all of its visible directory selectors together. */
  onOpen?: () => void;
  /**
   * Width in the desktop strip (`FilterBar`), in pixels; absent — the kind's own width there. The
   * phone sheet ignores it: every field takes the sheet's width.
   */
  width?: number;
}

export type FilterDefinition =
  | (FilterBase & {
      kind: 'select';
      value: string | undefined;
      options: (FilterOption | FilterOptionGroup)[];
      placeholder?: string;
      /**
       * The desktop strip's own hint where it differs from the sheet's (ADR 0262, decision 7): the
       * strip has no caption, so its hint names the field («Вид»), while the sheet captions the
       * field and its hint names the empty choice («Любой вид»). Both wordings stay on purpose.
       */
      desktopPlaceholder?: string;
      /**
       * `false` — the strip's field takes no typing (ADR 0262, decision 2): a list of a few short
       * choices gains nothing from a search box. The sheet keeps its own behaviour.
       */
      searchable?: boolean;
      /**
       * `false` — the strip's field cannot be emptied (ADR 0262, decision 6): its value always
       * names a choice, and «all» is one of the options rather than an empty field. Set `isActive`
       * with it, or the phone badge counts the stand-in as a filter. The sheet keeps its clear
       * cross.
       */
      clearable?: boolean;
      /**
       * The strip's first option, the «all» choice of a `clearable: false` field whose stand-in the
       * list's own options do not carry. Kept out of `options` on purpose: the sheet reads those
       * too, and it has no such choice (ADR 0262, decision 6 changes the strip and the badge,
       * nothing else) — its clear cross is the way back to «all».
       */
      allOption?: FilterOption;
      loading?: boolean;
      onChange: (value: string | undefined) => void;
    })
  | (FilterBase & {
      /**
       * A set of entries of one directory, combined by OR («show autocranes and dump trucks» in one
       * result). It has no separate «not chosen»: an empty set is the unset filter, or every list
       * would have to tell «was reset» from «was never chosen».
       */
      kind: 'multiSelect';
      value: string[];
      options: (FilterOption | FilterOptionGroup)[];
      placeholder?: string;
      /** As for `select`: `false` keeps the strip free of a search box (ADR 0262, decision 2). */
      searchable?: boolean;
      loading?: boolean;
      /** How many tags show before «+N». */
      maxTagCount?: number;
      /** The set's ceiling: the query string is finite, so the field stops short of a 400. */
      maxCount?: number;
      onChange: (value: string[]) => void;
    })
  | (FilterBase & {
      kind: 'text';
      value: string | undefined;
      placeholder?: string;
      /** As for `select`: the strip's hint where it differs from the sheet's (ADR 0262, no. 7). */
      desktopPlaceholder?: string;
      onChange: (value: string | undefined) => void;
    })
  | (FilterBase & {
      kind: 'dateRange';
      /** Boundaries use `YYYY-MM-DD`; either may be absent unless the period is required. */
      from: string | undefined;
      to: string | undefined;
      /** Mandatory periods survive Reset and cannot be cleared in the sheet. */
      required?: boolean;
      /**
       * Hints inside the two boundaries of the desktop strip, where the period has no caption and
       * the hint names what is dated («Чеки с … по»). The sheet captions the field with `label`.
       */
      placeholder?: [string, string];
      onChange: (from: string | undefined, to: string | undefined) => void;
    })
  | (FilterBase & {
      /** Переключатель «да/нет»: показывать архив, только свои и т. п. */
      kind: 'toggle';
      value: boolean;
      onChange: (value: boolean) => void;
    });

/** A sheet draft stays outside list parameters until Apply. */
export type FilterDraftValue =
  string | string[] | boolean | undefined | { from?: string; to?: string };

export type FilterDraft = Record<string, FilterDraftValue>;

export interface FilterDraftControls {
  /** Dependent fields must be described from the unsubmitted phone choices. */
  deriveFilters?: (draft: FilterDraft) => FilterDefinition[];
  onDraftChange?: (draft: FilterDraft, key: string) => FilterDraft;
  /** Apply related parameters in one state update; other filters keep their own callbacks. */
  onApplyDraft?: (draft: FilterDraft) => void;
  managedKeys?: readonly string[];
}

export interface SortOption {
  /** Ключ колонки — он же поле сортировки на сервере. */
  key: string;
  label: string;
}

export interface MobilePrimaryAction {
  label: string;
  icon?: ReactNode;
  onClick: () => void;
}

/**
 * Строка поиска в панели списка. Стоит на виду, а не в шите фильтров: в справочнике «найти по
 * названию» — самое частое действие, и прятать его за двумя касаниями значит прятать сам
 * справочник. На десктопе поиск живёт лупой в заголовке столбца — до неё там дотягиваются мышью.
 */
export interface MobileSearchControl {
  value: string | undefined;
  placeholder?: string;
  onChange: (value: string | undefined) => void;
  /** As on the desktop (`DeferredSearchInput`): `enter` applies the search on the submit key only. */
  applyOn?: 'pause' | 'enter';
}

export interface MobileListControls {
  search?: MobileSearchControl;
  filters?: FilterDefinition[];
  filterDraftControls?: FilterDraftControls;
  sort?: {
    options: SortOption[];
    sortBy: string | undefined;
    sortOrder: 'asc' | 'desc';
    onChange: (sortBy: string | undefined, sortOrder: 'asc' | 'desc') => void;
  };
  /**
   * Opt-in: the filter sheet shows toggles as checkboxes and multi-selects as a column of
   * checkboxes instead of switches and drop-downs. Off by default, so every other list keeps its
   * sheet; turn it on only where a set is short enough to read whole (the statuses of a request),
   * because a long option list as a column of checkboxes would push the other filters off the sheet.
   */
  checkboxControls?: boolean;
  /** Кнопка создания: на телефоне живёт круглой кнопкой над нижней навигацией. */
  primaryAction?: MobilePrimaryAction;
  /**
   * Прочие действия списка («Маршруты» в заказе автотехники). Главное действие одно и занято
   * созданием, а десктопный слот `extra` на телефоне не рисуется вовсе — иначе такой кнопке негде
   * жить. Второй круглой кнопки не заводим: Fab читается как «создать», и двух сразу у списка быть
   * не может, поэтому место второстепенных — панель рядом с фильтрами.
   */
  secondaryActions?: MobilePrimaryAction[];
}

/** Задан ли фильтр — от этого зависит счётчик на кнопке «Фильтры». */
export function isFilterActive(filter: FilterDefinition): boolean {
  if (filter.isActive != null) return filter.isActive;
  if (filter.kind === 'dateRange') return !!filter.from || !!filter.to;
  // Выключенный переключатель — это состояние по умолчанию, а не заданный фильтр.
  if (filter.kind === 'toggle') return filter.value;
  // Пустой набор — тоже «не задан»: сам массив непустое значение, и без этой ветки счётчик на
  // кнопке «Фильтры» считал бы мультиселект заданным всегда.
  if (filter.kind === 'multiSelect') return filter.value.length > 0;
  return filter.value != null && filter.value !== '';
}

export function activeFilterCount(filters: FilterDefinition[] | undefined): number {
  return (filters ?? []).filter(isFilterActive).length;
}

/**
 * Поля сортировки берутся из самих колонок: их ключи и есть поля сортировки на сервере, а
 * заголовок колонки — уже готовая подпись. Отдельный список разошёлся бы с таблицей при первой
 * же правке колонок.
 *
 * `labels` задаёт подпись там, где заголовок колонки — разметка (две строки, значок): такую в
 * шит не поставишь, а поле сортировки при этом нужное. Ключ без подписи в список не попадает —
 * пункт «[object Object]» хуже отсутствующего.
 */
export function sortOptionsFrom<T>(
  columns: TableColumnsType<T>,
  labels: Record<string, string> = {},
): SortOption[] {
  const options: SortOption[] = [];
  for (const column of columns) {
    const key = column.key != null ? String(column.key) : '';
    const label = labels[key] ?? (typeof column.title === 'string' ? column.title : '');
    if (!key || !label || !('sorter' in column) || !column.sorter) continue;
    options.push({ key, label });
  }
  return options;
}

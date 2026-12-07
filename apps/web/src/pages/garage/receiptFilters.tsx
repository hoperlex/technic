import { Input } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { vehicleOptionLabel } from '@technic/contracts';
import { ownVehicleOptionsQuery } from '@entities/vehicle';
import type { FilterDefinition } from '@shared/ui';
import { usePruneMissingFilters } from '@shared/lib';

/**
 * The receipt feed's filters — **one description** for the desktop and the phone (plan
 * `docs/auto-part-receipts-plan.md`, §8; ADR 0030).
 *
 * A strip assembled in markup next to a sheet built from descriptors drifts apart at the first edit.
 * Here the description is one, and the shared desktop strip (`FilterBar`, features/filter-bar)
 * draws from it too, so neither half can be forgotten.
 *
 * A module apart from the tab: the tab has a length budget (`quality-budget.json`), and the vehicle
 * list with its query and the pruning of vanished values did not fit into it.
 */

/** Что вкладка спрашивает сверх базовых параметров списка (§6, `receiptFilterShape`). */
export interface ReceiptFilters {
  /** Границы периода по **дате чека**, а не по дню внесения в портал (Р13). */
  from?: string;
  to?: string;
  /** Чеки, в которых есть строка на эту машину; сам чек при этом остаётся целым. */
  vehicleId?: string;
  /**
   * «Помеченные к удалению» строкой `'true'`, а не булевым: значением распоряжаются трое сразу —
   * запрос (`booleanFlagSchema` ждёт `true`/`false`), память набора (ADR 0139 пишет только строки)
   * и «Сбросить» (снимает в `undefined`). Булево `false` из хранилища не вернулось бы, и утром
   * отбор молча оказывался бы снятым.
   */
  deletionMarked?: string;
}

/**
 * Ключи отборов перечнем: по ним хук списка запоминает набор между сеансами (ADR 0139), строит
 * «Сбросить» и решает, задан ли отбор вообще. Тип сторожит совпадение — поле, добавленное в отбор
 * и забытое здесь, перестало бы запоминаться молча.
 *
 * Поиска здесь нет намеренно: «где этот чек» — разовый вопрос, и строка, встретившая человека
 * утром, читалась бы как поломка списка, а не как его собственный вчерашний ввод.
 */
export const RECEIPT_FILTER_FIELDS = [
  'from',
  'to',
  'vehicleId',
  'deletionMarked',
] as const satisfies readonly (keyof ReceiptFilters)[];

export function useReceiptFilters({
  params,
  apply,
}: {
  params: ReceiptFilters;
  apply: (patch: ReceiptFilters) => void;
}): FilterDefinition[] {
  /**
   * Перечень собственной техники.
   *
   * Только `own`: строка чека ссылается на собственную машину, и проверяет это сервер (Р21) — в
   * отборе арендной техники не бывает по построению предмета. Списанные и стоящие в ремонте из
   * перечня не убираются: чек законно выписан на машину, которую позже вывели из парка, и фильтр,
   * не находящий её, читался бы как поломка.
   */
  const {
    data: vehicles,
    isFetching: vehiclesLoading,
    isSuccess: vehiclesReady,
  } = useQuery({
    ...ownVehicleOptionsQuery(),
  });
  // Порядок — по подписи, а не по заведению в справочнике: машину ищут глазами по госномеру.
  const vehicleOptions = (vehicles?.items ?? [])
    .map((v) => ({ value: v.id, label: vehicleOptionLabel(v) }))
    .sort((a, b) => a.label.localeCompare(b.label, 'ru'));

  /**
   * Восстановленный набор мог пережить сам предмет отбора: машину удалили из справочника
   * (ADR 0139). Такое значение уходит в запрос, но в поле показывается сырым идентификатором —
   * человек остаётся с пустым списком и без причины. Снимаем.
   */
  usePruneMissingFilters(
    [{ key: 'vehicleId', value: params.vehicleId, options: vehicleOptions, ready: vehiclesReady }],
    (keys) => apply(Object.fromEntries(keys.map((key) => [key, undefined]))),
  );

  return [
    {
      // The period is by the receipt's date (Р13): «how much was spent in August» is asked of the
      // paper, not of the day it was entered into the portal. Both bounds are optional: «all
      // time» is a legitimate question to a section that was only just opened.
      kind: 'dateRange',
      key: 'period',
      label: 'Период',
      placeholder: ['Чеки с', 'по'],
      width: 260,
      from: params.from,
      to: params.to,
      onChange: (from, to) => apply({ from, to }),
    },
    {
      kind: 'select',
      key: 'vehicleId',
      label: 'Машина',
      // Wider than the strip's default: a vehicle is named by its plate and model together.
      width: 260,
      value: params.vehicleId,
      options: vehicleOptions,
      loading: vehiclesLoading,
      placeholder: 'Вся техника',
      onChange: (v) => apply({ vehicleId: v }),
    },
    {
      /*
       * A server filter, not a row highlight: the mark is a field of the record, and the queue
       * could be counted on the client only over the page that arrived — answering «nothing is
       * marked» while the marked rows sit on the second page.
       */
      kind: 'toggle',
      key: 'deletionMarked',
      label: 'Помеченные к удалению',
      value: params.deletionMarked === 'true',
      onChange: (checked) => apply({ deletionMarked: checked ? 'true' : undefined }),
    },
  ];
}

/** The feed's search hint: the server looks in the three places one purchase is sought by (§6). */
export const RECEIPT_SEARCH_PLACEHOLDER = 'Продавец, номер или наименование';

/**
 * The feed's search, the `search` slot of the desktop strip.
 *
 * In the strip, not as a magnifier in a column header: it searches the seller, the receipt number and
 * the line name at once, and a magnifier on one column would promise a search of that column only.
 */
export function ReceiptSearch({
  value,
  onSearch,
}: {
  value: string | undefined;
  onSearch: (value: string | undefined) => void;
}) {
  return (
    <Input.Search
      allowClear
      placeholder={RECEIPT_SEARCH_PLACEHOLDER}
      style={{ width: 280 }}
      defaultValue={value}
      onSearch={(v) => onSearch(v.trim() || undefined)}
    />
  );
}

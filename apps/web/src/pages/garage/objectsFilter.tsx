import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { GARAGE_OBJECT_FILTER_MAX } from '@technic/contracts';
import { objectOptionsQuery } from '@entities/object';
import { useObjectScope } from '@entities/session';
import type { FilterDefinition } from '@shared/ui';

/**
 * Отбор среза дня по площадке — набором, обеим вкладкам гаража (план «Срезы дня», Р8–Р10).
 *
 * Площадка строки — это площадка её **работы в этот день**: заявки, по которой идёт рейс, заказа
 * спецтехники, накрывающего день, или заявки-основания недельного листа. Считает пересечение
 * сервер, портал шлёт набор идентификаторов; свободная машина и свободный человек фильтром
 * выпадают — площадки у дня без работы нет.
 *
 * Набором, а не одной площадкой, тем же приёмом, что фильтр позиций классификатора (ADR 0124):
 * «покажи всех на Северном и на Южном» — один вопрос к списку, а не два захода с переписыванием
 * фильтра между ними.
 *
 * Отделов в списке нет: заказчиком грузоперевозки бывает и отдел (ADR 0040), но у рейса по такой
 * заявке площадки нет вовсе, и набором площадок он не находится. Общий фильтр «Заказчик» — работа
 * другого размера и в этот отбор не входит.
 *
 * Живёт в странице, а не в `features`: спрашивают его только две вкладки гаража — «На объекте»
 * остаётся при своём одиночном `objectId` (Р20). Понадобится третьему экрану — уедет в слой фич.
 */

export function useObjectsFilter({
  objects,
  onChange,
}: {
  /** The set as its canonical string, exactly what goes into the request: nothing here parses it. */
  objects: string | undefined;
  /** Edit the filter: the tab returns to page one, as the other list parameters live there. */
  onChange: (patch: { objects?: string }) => void;
}): FilterDefinition {
  /*
   * Closed sites belong in the list, and this is no leniency: any day may be picked for the slice,
   * last year's included, and a closed site would not arrive at all under the default
   * `activeOnly: true` — a historical slice could not be narrowed to the very site it was opened for.
   */
  const [opened, setOpened] = useState(!!objects);
  const { data: options = [], isLoading } = useQuery({
    ...objectOptionsQuery({ activeOnly: false }),
    enabled: opened || !!objects,
  });
  // A site-scoped role has no reason to pick foreign sites: the server would not show them anyway,
  // and the list would offer a filter that returns no rows.
  const { limitObjectOptions } = useObjectScope();
  const own = limitObjectOptions(options);

  const value = objects ? objects.split(',') : [];
  const pick = (ids: string[]) => onChange({ objects: serializeObjectFilter(ids) });

  /** One description for the desktop strip (`FilterBar`) and the phone sheet (ADR 0030). */
  return {
    kind: 'multiSelect',
    key: 'objects',
    label: 'Объект',
    value,
    options: own,
    placeholder: 'Все объекты',
    // Wider than its strip neighbours: a site names itself by code and name, and the chosen ones
    // show as tags; the strip folds the rest by the room it really has.
    width: 300,
    loading: isLoading,
    onOpen: () => setOpened(true),
    // A fixed four in the sheet, not `responsive`: the field takes the sheet's width and tags grow
    // downwards — a dozen chosen sites would push the other filters and «Применить» off the screen.
    maxTagCount: 4,
    // The ceiling is held by the field, not only by the schema: hitting the limit while choosing
    // reads better than a 400 on an assembled set.
    maxCount: GARAGE_OBJECT_FILTER_MAX,
    onChange: pick,
  };
}

/**
 * Канонический вид набора для строки запроса: дедупликация, сортировка по самому ключу, запятая —
 * приёмом `serializeClassificationFilter`. Сортировка по ключу, а не по порядку в списке: список
 * площадок приходит запросом, и до его ответа один и тот же выбор давал бы две разные строки — два
 * ключа кэша и два запроса за одним ответом.
 *
 * Пустой набор даёт `undefined`, а не пустую строку: для сервера «фильтра нет» и «фильтр пуст» —
 * одно и то же, а лишний параметр — ещё один ключ кэша и ещё один запрос за тем же самым.
 */
function serializeObjectFilter(ids: string[]): string | undefined {
  const unique = [...new Set(ids)].sort();
  return unique.length === 0 ? undefined : unique.join(',');
}

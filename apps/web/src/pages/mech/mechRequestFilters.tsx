import { mechLessorOptionsQuery } from '@entities/counterparty';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  CLOSED_REQUEST_STATUSES,
  MECH_LESSOR_RECEIPT_FILTERS,
  mechLessorReceiptFilterLabels,
  REQUEST_STATUSES,
  requestStatusLabels,
} from '@technic/contracts';
import { mechModelOptionsQuery } from '@entities/mech-model';
import { objectOptionsQuery } from '@entities/object';
import { useRequestCustomerOptions } from '@features/request-customer';
import type { FilterDefinition } from '@shared/ui';
import { flattenOptions, usePruneMissingFilters } from '@shared/lib';

/**
 * Отбор списка аренд — **одним описанием** на десктоп и телефон (ADR 0030).
 *
 * Обычно панель над таблицей собирается разметкой, а шит на телефоне — списком описаний, и две
 * копии расходятся при первой же правке. Здесь описание одно, а панель десктопа рисуется по нему
 * же (`MechFilterBar`) — забыть половину нельзя.
 *
 * Главное здесь — **два независимых фильтра вместо привычного одного** (Р20). У соседних модулей
 * заказчик один, и его пара колонок взаимоисключающа; у механизации площадка заполнена **всегда**
 * (это место эксплуатации), а заявителя различает отдел. Один `objectId` не может быть
 * одновременно фильтром места и половиной фильтра заявителя — поэтому и параметров два:
 * `placeObjectId` возвращает обе заявки площадки, `requester` — по одной. Готовый
 * `useRequestCustomerFilter` соседей сюда не годится ровно по этой причине, и переиспользован из
 * него только подбор опций.
 */

export interface MechListFilters {
  status?: string;
  /** Площадка — место эксплуатации (Р17), а не заказчик. */
  placeObjectId?: string;
  /** Заявитель ключом `object:<id>` / `department:<id>` (Р20). */
  requester?: string;
  /** Модель справочника (ADR 0156): ссылка, а не наименование, — отбор переживает переименование. */
  mechModelId?: string;
  lessorId?: string;
  /** Окно вопроса «что стояло на площадке в эти дни», а не срок самой заявки. */
  periodFrom?: string;
  periodTo?: string;
  /**
   * Просрочен возврат (Р12): действующая аренда, у которой плановая дата уже позади.
   *
   * Строкой `'true'`, а не булевым: значением отбора распоряжаются трое сразу — запрос
   * (`booleanFlagSchema` ждёт `true`/`false`), память набора (ADR 0139 пишет только строки) и
   * «Сбросить» (снимает в `undefined`). Булево `false` из хранилища не вернулось бы, и утром
   * отбор молча оказывался бы снятым.
   */
  overdue?: string;
  /**
   * Виза площадки (план визы, Р13): `'true'` — завизированные, `'false'` — ждущие подписи.
   *
   * Строкой и с тремя состояниями, а не переключателем: у визы вопрос двусторонний. Визирующий
   * спрашивает «что ждёт меня», офис — «что уже подписано и можно брать в работу», и переключатель
   * ответил бы только на первый.
   */
  approved?: string;
  /**
   * «Счёт» (lessor receipt plan, P16): the state of the current invoice version — the visa holder
   * finds what waits for him by «ждёт визы», the office the rentals still without one by «нет».
   * Served by the server over the current row, so it answers for every page, not the one on screen.
   */
  lessorReceipt?: string;
}

/**
 * Ключи отборов — те же поля, но перечнем: по ним хук списка запоминает набор между сеансами
 * (ADR 0139), строит «Сбросить» и решает, задан ли отбор вообще. Тип сторожит совпадение — поле,
 * добавленное в отбор и забытое здесь, перестало бы запоминаться молча.
 *
 * Номера заявки здесь нет намеренно: он живёт отдельной строкой поиска и набором отборов не
 * является — «МХ-42» ищут разово, а не работают в этом срезе.
 */
export const MECH_FILTER_FIELDS = [
  'status',
  'placeObjectId',
  'requester',
  'mechModelId',
  'lessorId',
  'periodFrom',
  'periodTo',
  'overdue',
  'approved',
  'lessorReceipt',
] as const satisfies readonly (keyof MechListFilters)[];

/**
 * Отборы журнала (Э3): те же, кроме «просрочен возврат». Просрочка — свойство **действующей**
 * аренды (Р12): у закрытой заявки техника уже вернулась, и вопрос «не пора ли звонить
 * арендодателю» к ней не задаётся вовсе.
 *
 * Вычитанием, а не вторым перечнем: новый отбор списка попадёт в журнал сам, и забыть его здесь
 * нельзя — а забытый в копии он молча перестал бы запоминаться (ADR 0139).
 */
export const MECH_HISTORY_FILTER_FIELDS = MECH_FILTER_FIELDS.filter((field) => field !== 'overdue');

/** The journal's filters as the three history doors take them: no page, no sort. */
export type MechHistoryFilterQuery = Pick<
  MechListFilters,
  (typeof MECH_HISTORY_FILTER_FIELDS)[number]
> & { num?: number };

/**
 * What the journal asks the server about its filters — for the table, the summary and the export
 * alike, so the three always answer the same question.
 *
 * Picked by `MECH_HISTORY_FILTER_FIELDS`, the one list that decides which filters the journal has:
 * a filter added to the list reaches the table, the summary and the file by itself. An enumeration
 * here silently lost «Виза» — the filter drew and remembered, but never left the browser. The
 * request number is not a filter field (it is a search box), so it is added by hand. Page and sort
 * stay out on purpose: the summary over twenty visible rows, or an export repeating one page,
 * would answer a different question than the journal shows.
 */
export function mechHistoryFilterQuery(
  params: MechListFilters & { num?: number },
): MechHistoryFilterQuery {
  const query: MechHistoryFilterQuery = { num: params.num };
  for (const field of MECH_HISTORY_FILTER_FIELDS) query[field] = params[field];
  return query;
}

/**
 * Какие статусы предлагает отбор.
 *
 * `open` — коридор целиком, кроме «Завершена»: у аренды её не бывает вовсе (Р8), и вариант, на
 * который сервер отвечает пустотой, хуже его отсутствия. `closed` — те же два статуса, что
 * составляют журнал: заявка, по которой уже нечего решать.
 */
/** The values of «Счёт» in the order of the question: what waits, what is wrong, what is settled. */
const RECEIPT_OPTIONS = MECH_LESSOR_RECEIPT_FILTERS.map((value) => ({
  value,
  label: mechLessorReceiptFilterLabels[value],
}));

const statusOptionsOf = (scope: 'open' | 'closed') =>
  (scope === 'closed'
    ? CLOSED_REQUEST_STATUSES
    : REQUEST_STATUSES.filter((s) => s !== 'completed')
  ).map((value) => ({ value, label: requestStatusLabels[value] }));

export function useMechRequestFilters({
  params,
  apply,
  status = 'open',
  overdue = true,
}: {
  params: MechListFilters;
  apply: (patch: MechListFilters) => void;
  /**
   * Какие статусы предлагать — и предлагать ли вовсе.
   *
   * `open` — рабочий список; `closed` — журнал, где статусов ровно два и вопрос к ним другой
   * («чем закончилась»); `false` — вкладка «В аренде»: там все строки в «В работе» по построению
   * отбора (Р2), и выбор «Новая» отвечал бы пустотой на верно заданный вопрос. Прятать отбор
   * честнее, чем оставлять вариант, которого в выдаче не бывает.
   */
  status?: 'open' | 'closed' | false;
  /**
   * Показывать ли «просрочен возврат». Журналу он не нужен: просрочка — свойство действующей
   * аренды (Р12), а у закрытой заявки техника уже вернулась, и отбор отвечал бы пустотой всегда.
   */
  overdue?: boolean;
}): FilterDefinition[] {
  const statusOptions = status ? statusOptionsOf(status) : [];
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const reveal = (key: string) => setOpened((previous) => new Set(previous).add(key));
  const wanted = (key: string, value?: string) => opened.has(key) || !!value;
  const placeEnabled = wanted('placeObjectId', params.placeObjectId);
  const requesterEnabled = wanted('requester', params.requester);
  const modelEnabled = wanted('mechModelId', params.mechModelId);
  const lessorEnabled = wanted('lessorId', params.lessorId);
  const { data: objectOptions = [], isSuccess: objectsReady } = useQuery({
    ...objectOptionsQuery({ activeOnly: false }),
    enabled: placeEnabled,
  });
  const {
    data: lessorOptions = [],
    isLoading: lessorsLoading,
    isSuccess: lessorsReady,
  } = useQuery({ ...mechLessorOptionsQuery(), enabled: lessorEnabled });
  // The filter and form share the model answer (ADR 0156). A retired saved filter is pruned
  // after that answer arrives; historical requests remain searchable by period and site.
  const {
    data: modelOptions = [],
    isLoading: modelsLoading,
    isSuccess: modelsReady,
  } = useQuery({ ...mechModelOptionsQuery(), enabled: modelEnabled });

  // The shared customer picker owns both the compound key and the account's scope (R20). A
  // second filter-only rule would offer a customer that the form or server rejects.
  const requester = useRequestCustomerOptions({
    objects: 'scope',
    departments: 'scope',
    includeInactiveObjects: true,
    enabled: requesterEnabled,
  });

  /**
   * Восстановленный набор мог пережить сам предмет отбора: площадку закрыли, арендодателя
   * приостановили (ADR 0139). Такое значение уходит в запрос, но в поле показывается сырым
   * идентификатором — человек остаётся с пустым списком и без причины. Снимаем.
   *
   * Заявитель проверяется по **раскрытым** группам: подбор отдаёт список группами, а проверка
   * читает листья — по группам она не нашла бы ни одного значения и снесла бы отбор целиком.
   */
  usePruneMissingFilters(
    [
      // Скрытый отбор не проверяется: вкладка без него статуса и не задаёт, а сообщение «отбор
      // снят, потому что значение исчезло» о невидимом поле человек прочесть не сможет.
      {
        key: 'status',
        value: status ? params.status : undefined,
        options: statusOptions,
        ready: true,
      },
      {
        key: 'placeObjectId',
        value: params.placeObjectId,
        options: objectOptions,
        ready: placeEnabled && objectsReady,
      },
      // A saved value the contracts no longer know would go to the server and come back as a 400.
      { key: 'lessorReceipt', value: params.lessorReceipt, options: RECEIPT_OPTIONS, ready: true },
      {
        key: 'mechModelId',
        value: params.mechModelId,
        options: modelOptions,
        ready: modelEnabled && modelsReady,
      },
      {
        key: 'lessorId',
        value: params.lessorId,
        options: lessorOptions,
        ready: lessorEnabled && lessorsReady,
      },
      {
        key: 'requester',
        value: params.requester,
        options: flattenOptions(requester.options) as { value: string }[],
        ready: requesterEnabled && !requester.loading && requester.options.length > 0,
      },
    ],
    (keys) => apply(Object.fromEntries(keys.map((key) => [key, undefined]))),
  );

  return [
    {
      kind: 'select',
      key: 'requester',
      label: 'Заявитель',
      value: params.requester,
      options: requester.options,
      placeholder: 'Все заявители',
      loading: requester.loading,
      onOpen: () => reveal('requester'),
      onChange: (v) => apply({ requester: v }),
    },
    {
      kind: 'select',
      key: 'placeObjectId',
      label: 'Площадка',
      value: params.placeObjectId,
      options: objectOptions,
      onOpen: () => reveal('placeObjectId'),
      placeholder: 'Все площадки',
      onChange: (v) => apply({ placeObjectId: v }),
    },
    {
      kind: 'select',
      key: 'mechModelId',
      label: 'Модель',
      value: params.mechModelId,
      options: modelOptions,
      loading: modelsLoading,
      onOpen: () => reveal('mechModelId'),
      placeholder: 'Любая модель',
      onChange: (v) => apply({ mechModelId: v }),
    },
    ...(status
      ? [
          {
            kind: 'select' as const,
            key: 'status',
            // В журнале статус отвечает не «что с заявкой сейчас», а «чем она кончилась»: тем же
            // словом подписан этот отбор и у соседнего журнала вывоза.
            label: status === 'closed' ? 'Чем закончилась' : 'Статус',
            value: params.status,
            options: statusOptions,
            placeholder: status === 'closed' ? 'Выполненные и отменённые' : 'Все статусы',
            onChange: (v: string | undefined) => apply({ status: v }),
          },
        ]
      : []),
    {
      kind: 'select',
      key: 'lessorId',
      label: 'Арендодатель',
      value: params.lessorId,
      options: lessorOptions,
      loading: lessorsLoading,
      onOpen: () => reveal('lessorId'),
      placeholder: 'Все арендодатели',
      onChange: (v) => apply({ lessorId: v }),
    },
    {
      // Период — окно вопроса «что стояло на площадке в эти дни»: в него попадает заявка, чей срок
      // с ним пересекается, а не та, что начата ровно в этот день.
      kind: 'dateRange',
      key: 'period',
      label: 'Период аренды',
      placeholder: ['Аренда с', 'по'],
      width: 250,
      from: params.periodFrom,
      to: params.periodTo,
      onChange: (periodFrom, periodTo) => apply({ periodFrom, periodTo }),
    },
    {
      /*
       * Виза — отбор сервера по колонке подписи (Р13), общий у рабочего списка и журнала: в
       * журнале им находят аренды, закрытые без подписи, — заявки старше визы и взятые в работу
       * откатом. Три состояния вместо переключателя: «любая» это не то же самое, что «есть».
       */
      kind: 'select' as const,
      key: 'approved',
      label: 'Виза',
      value: params.approved,
      options: [
        { value: 'true', label: 'Есть' },
        { value: 'false', label: 'Ждёт визы' },
      ],
      placeholder: 'Любая',
      onChange: (value?: string) => apply({ approved: value }),
    },
    {
      // The invoice is asked of the current version on the server (`EXISTS` over the current row),
      // the same in the list and the journal: «what closed without an invoice» is a journal question.
      kind: 'select' as const,
      key: 'lessorReceipt',
      label: 'Счёт',
      value: params.lessorReceipt,
      options: RECEIPT_OPTIONS,
      placeholder: 'Счёт: любой',
      onChange: (value?: string) => apply({ lessorReceipt: value }),
    },
    ...(overdue
      ? [
          {
            /*
             * «Просрочен возврат» — отбор сервера, а не подсветка строк (Р12): просрочка считается
             * предикатом по московскому дню, и посчитать её на клиенте можно было бы только по той
             * странице, что уже приехала, — то есть ответить «просроченных нет», пока они на второй.
             */
            kind: 'toggle' as const,
            key: 'overdue',
            label: 'Просрочен возврат',
            value: params.overdue === 'true',
            onChange: (checked: boolean) => apply({ overdue: checked ? 'true' : undefined }),
          },
        ]
      : []),
  ];
}

/*
 * Панель десктопа переехала в соседний файл (`MechFilterBar.tsx`) — вопрос там другой: не «какие
 * фильтры у списка», а «как они выглядят в ряд». Реэкспорт оставлен, чтобы вкладки продолжали
 * брать описания и панель одним импортом: их дело — список аренд, а не раскладка модулей.
 */
export { MechFilterBar } from './MechFilterBar';

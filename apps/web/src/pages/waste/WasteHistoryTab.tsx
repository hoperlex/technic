import { useState } from 'react';
import { Alert, App } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  actsForCounterparty,
  allowedStatusTransitions,
  CLOSED_WASTE_STATUSES,
  parseWasteRequestNumberSearch,
  REQUEST_TYPES,
  type RequestType,
  requestStatusLabels,
  requestTypeLabels,
  type WasteRequestDto,
} from '@technic/contracts';
import { counterpartyActiveOperatorOptionsQuery } from '@entities/counterparty';
import { useAuth, usePlaceObjectScope } from '@entities/session';
import {
  offeredRequestTypes,
  useSnowSupport,
  wasteRequestKeys,
  wasteRequestsApi,
} from '@entities/waste-request';
import { FilterBar } from '@features/filter-bar';
import { DataTable, DeferredSearchInput } from '@shared/ui';
import { listQueryOptions } from '@shared/api';
import { PageTableLayout } from '@shared/ui';
import { sortOptionsFrom, type FilterDefinition } from '@shared/ui';
import { SummaryBar } from '@shared/ui';
import { TabsExtra, useActiveTabKey } from '@shared/ui';
import { dayEnd, dayStart, useListParams, useOpenedRecord } from '@shared/lib';
import { wasteRequestErrorMessage as errorMessage } from '@entities/waste-request';
import { objectFilterOptionLabel, objectRecordsQuery } from '@entities/object';
import { wasteHistoryCard, wasteHistoryColumns } from './wasteHistoryColumns';
import { historySummaryItems } from './wasteHistorySummary';
import { WasteRequestView } from '@widgets/waste-request-view';

/**
 * Журнал закрытых заявок на вывоз (ADR 0135). Первая вкладка отвечает на «что сейчас везём», эта —
 * на вопросы, которые задают потом: что за месяц вывезли с этой площадки, кто вывозил, сколько
 * кубов вышло и во сколько это обошлось.
 *
 * Поэтому строка журнала — не строка списка заявок: вместо кнопки статуса и действий правки в ней
 * стоит факт вывоза, а сам статус читается тегом. Работающих заявок здесь нет — «Выполнена» в том
 * числе: по ней ещё разбирают талоны, и итога у неё пока не бывает.
 */
export function WasteHistoryTab() {
  const { user, can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const { soleObjectId, limitObjectOptions } = usePlaceObjectScope();
  // Исполнителю фильтр «кто вывозил» повторял бы единственный вариант — свою же компанию
  // (ADR 0038): чужие заявки сервер ему всё равно не отдаёт.
  const isOperator = actsForCounterparty(user, 'operator');

  const { params, setParams, setSort, onTableChange } = useListParams<{
    status?: string;
    requestType?: string;
    objectId?: string;
    operatorCounterpartyId?: string;
    num?: number;
    deliveryFrom?: string;
    deliveryTo?: string;
  }>(
    // Умолчание — единственный объект учётки (ADR 0039): сервер и без фильтра отдаёт только свои
    // заявки, а журнал не заставляет выбирать предрешённое.
    { objectId: soleObjectId ?? undefined },
    { searchKeys: [] },
  );

  const applyFilter = (patch: Partial<typeof params>) =>
    setParams((p) => ({ ...p, ...patch, page: 1 }));

  const [numInput, setNumInput] = useState('');
  const applyNumFilter = (raw: string) => {
    setNumInput(raw);
    applyFilter({ num: parseWasteRequestNumberSearch(raw) });
  };

  /**
   * Параметры запроса: период разложен на моменты в поясе портала. В самих параметрах он живёт
   * датами — тот же вид приходит и из шита фильтров на телефоне, — а `deliveryAt` хранится со
   * временем, и дата без границы дня отрезала бы последние сутки периода.
   */
  const query = {
    ...params,
    deliveryFrom: dayStart(params.deliveryFrom),
    deliveryTo: dayEnd(params.deliveryTo),
  };
  // Snow in the type filter only while the serving API confirms it; a snow filter is not sent to
  // a server that stopped confirming snow (snow-removal plan, §3.5).
  const [typesOpened, setTypesOpened] = useState(false);
  const snowOnly = params.requestType === 'snow_removal';
  const snow = useSnowSupport(typesOpened || snowOnly);
  const snowBlocked = snowOnly && !snow.supported;
  const openTypes = () => {
    setTypesOpened(true);
    snow.recheck();
  };
  const typeOptions = offeredRequestTypes(
    REQUEST_TYPES,
    snow.supported,
    params.requestType as RequestType | undefined,
  ).map((t) => ({ value: t, label: requestTypeLabels[t] }));

  const { data, isFetching, isPlaceholderData } = useQuery(
    listQueryOptions({
      queryKey: wasteRequestKeys.closed(query),
      queryFn: () => wasteRequestsApi.historyList(query),
      enabled: !snowBlocked,
    }),
  );

  // The summary is counted by the same filters as the table: a summary about something other than
  // what the person sees misleads more surely than no summary. Hence it is shown only when both
  // answers are for the current filters: a kept previous answer of either one would put the last
  // filter's totals over this filter's rows.
  const { data: summary, isPlaceholderData: summaryStale } = useQuery(
    listQueryOptions({
      queryKey: wasteRequestKeys.closedSummary(query),
      queryFn: () => wasteRequestsApi.historySummary(query),
      enabled: !snowBlocked,
    }),
  );
  const summaryCurrent = !!summary && !summaryStale && !!data && !isPlaceholderData;

  const { data: objects } = useQuery({
    ...objectRecordsQuery(true),
  });
  // Площадка называется и адресом: журнал открывают вопросом «что вывезли с Ленина, 14», и по
  // адресу же ищут в поле — подпись у варианта одна, поиск идёт по ней.
  const objectOptions = limitObjectOptions(
    (objects?.items ?? []).map((o) => ({ value: o.id, label: objectFilterOptionLabel(o) })),
  );

  const { data: operatorsData } = useQuery({
    ...counterpartyActiveOperatorOptionsQuery(),
    enabled: !isOperator,
  });
  const operatorOptions = (operatorsData?.items ?? []).map((c) => ({
    value: c.id,
    label: c.name,
  }));

  const [viewRecord, setViewRecord] = useState<WasteRequestDto | null>(null);

  /**
   * Закрытая заявка, названная в адресе: ссылка из соседнего раздела ведёт именно сюда — в списке
   * заявок завершённой и отменённой больше нет.
   */
  /**
   * Возврат завершённой заявки в «Выполнена» (ADR 0135 §6). Факт закрытия при этом не спрашивается:
   * он у заявки уже предъявлен, и сервер повторного не требует. Причина тоже не спрашивается —
   * возврат ничего не стирает, в отличие от отката в «Новую».
   */
  const rollbackMut = useMutation({
    mutationFn: (r: WasteRequestDto) => wasteRequestsApi.changeStatus(r.id, 'done', r.version),
    onSuccess: () => {
      setViewRecord(null);
      opened.clear();
      // Заявка уходит из журнала в рабочий список, и сказать об этом обязательно: иначе она
      // выглядит просто исчезнувшей со страницы.
      message.success('Заявка вернулась в «Выполнена» — талоны снова открыты для разбора');
      void qc.invalidateQueries({ queryKey: wasteRequestKeys.root });
    },
    onError: (e) => {
      message.error(errorMessage(e));
      void qc.invalidateQueries({ queryKey: wasteRequestKeys.root });
    },
  });

  /**
   * Кому показывать возврат: тому, у кого этот ход есть в коридоре, — то есть праву отката
   * (`requests.rollbackStatus`) вместе с ведением статусов. Одна и та же функция и здесь, и на
   * сервере: разойдись они, кнопка предлагала бы то, что кончается ошибкой. Заявка из архива
   * возврата не получает — удалённой заявке сервер статуса не меняет вовсе.
   */
  const rollbackHandler = (
    r: WasteRequestDto | null,
  ): ((r: WasteRequestDto) => void) | undefined =>
    r &&
    user &&
    !r.deletedAt &&
    allowedStatusTransitions(r.status, user, 'waste', can).includes('done')
      ? (target) => rollbackMut.mutate(target)
      : undefined;

  const opened = useOpenedRecord<WasteRequestDto>({
    active: useActiveTabKey() === 'history',
    queryKey: (id) => wasteRequestKeys.detail(id),
    fetch: (id) => wasteRequestsApi.get(id),
  });

  const summaryItems = summaryCurrent && !snowBlocked ? historySummaryItems(summary, snowOnly) : [];

  const columns = wasteHistoryColumns(setViewRecord);

  /**
   * The request number: typed as people say it («М-128»), sent parsed. Both sides show the typed
   * text and one hint (ADR 0262, decision 13).
   */
  const numFilter: FilterDefinition = {
    kind: 'text',
    key: 'num',
    label: '№ заявки',
    value: numInput || undefined,
    placeholder: 'Например, М-128',
    onChange: (v) => applyNumFilter(v ?? ''),
  };
  /**
   * One description draws the desktop strip and the phone sheet (ADR 0030, FSD plan §3.3). The
   * number stands apart in the strip's search slot: a typed number applies after a pause there,
   * while the strip's own text field would fetch a page on every key.
   */
  const strip: FilterDefinition[] = [
    {
      kind: 'select',
      key: 'objectId',
      label: 'Площадка',
      value: params.objectId,
      options: objectOptions,
      placeholder: 'Все площадки',
      // The open list is wider than the field: a label with an address cut to an ellipsis no longer
      // answers «is it that site». The width rule is one for the portal, in the root provider
      // (ADR 0136).
      width: 240,
      onChange: (v) => applyFilter({ objectId: v }),
    },
    {
      kind: 'select',
      key: 'requestType',
      label: 'Тип заявки',
      value: params.requestType,
      options: typeOptions,
      onOpen: openTypes,
      placeholder: 'Все типы заявок',
      width: 220,
      searchable: false,
      onChange: (v) => applyFilter({ requestType: v }),
    },
    {
      kind: 'select',
      key: 'status',
      label: 'Чем закончилась',
      value: params.status,
      options: CLOSED_WASTE_STATUSES.map((s) => ({ value: s, label: requestStatusLabels[s] })),
      placeholder: 'Завершённые и отменённые',
      width: 215,
      searchable: false,
      onChange: (v) => applyFilter({ status: v }),
    },
    ...(isOperator
      ? []
      : [
          {
            kind: 'select' as const,
            key: 'operatorCounterpartyId',
            label: 'Исполнитель',
            value: params.operatorCounterpartyId,
            options: operatorOptions,
            placeholder: 'Все исполнители',
            width: 220,
            onChange: (v: string | undefined) => applyFilter({ operatorCounterpartyId: v }),
          },
        ]),
    {
      // By the delivery date: a month's journal answers «what was taken away this month», not
      // «what got closed in it».
      kind: 'dateRange',
      key: 'period',
      label: 'Период подачи',
      from: params.deliveryFrom,
      to: params.deliveryTo,
      placeholder: ['Подача с', 'по'],
      width: 250,
      onChange: (deliveryFrom, deliveryTo) => applyFilter({ deliveryFrom, deliveryTo }),
    },
  ];
  /**
   * «Сбросить» empties every filter, exactly as the sheet's reset does (ADR 0262, ADR 0139): the two
   * must send the same request, or one action would show two different lists and the button would
   * stay lit after a clear on the phone. That includes the site: an account with a sole site opens
   * with it chosen (ADR 0039), but the server returns only its own requests either way, so the
   * chosen default is not counted as a filter and clearing it changes no row.
   */
  const unfiltered = {
    objectId: undefined,
    requestType: undefined,
    status: undefined,
    operatorCounterpartyId: undefined,
    num: undefined,
    deliveryFrom: undefined,
    deliveryTo: undefined,
  };
  const filtered =
    numInput !== '' ||
    Object.keys(unfiltered).some((key) => {
      const value = params[key as keyof typeof unfiltered];
      return value !== undefined && !(key === 'objectId' && value === soleObjectId);
    });
  const resetFilters = () => {
    setNumInput('');
    applyFilter(unfiltered);
  };

  const card = wasteHistoryCard(setViewRecord);

  return (
    <PageTableLayout
      filters={
        <FilterBar
          filters={strip}
          search={
            <DeferredSearchInput
              style={{ width: 180 }}
              placeholder={numFilter.placeholder}
              value={numInput}
              onChange={(value) => applyNumFilter(value ?? '')}
            />
          }
          reset={{ active: filtered, onClick: resetFilters }}
        />
      }
      mobile={{
        filters: [...strip, numFilter],
        sort: {
          options: sortOptionsFrom(columns, { num: 'Номер заявки', deliveryAt: 'Дата подачи' }),
          sortBy: params.sortBy,
          sortOrder: params.sortOrder,
          onChange: setSort,
        },
      }}
    >
      {/* Итог живёт в строке вкладок — там же, где сводка рабочего списка: два виджета на одном
          месте читаются как один, переключаемый вкладкой. */}
      <TabsExtra tabKey="history">
        <SummaryBar title="Журнал" items={summaryItems} />
      </TabsExtra>

      {snowBlocked && !snow.checking && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          title="Вывоз снега сейчас недоступен"
          description="Сервер не подтвердил поддержку вывоза снега. Снимите фильтр по типу или обновите страницу позже."
        />
      )}

      <DataTable<WasteRequestDto>
        columns={columns}
        card={card}
        data={snowBlocked ? [] : (data?.items ?? [])}
        total={snowBlocked ? 0 : (data?.total ?? 0)}
        loading={isFetching}
        isPlaceholderData={isPlaceholderData}
        page={params.page}
        pageSize={params.pageSize}
        sortBy={params.sortBy}
        sortOrder={params.sortOrder}
        onRowClick={(r) => setViewRecord(r)}
        onChange={onTableChange}
      />

      {/* Карточка закрытой заявки на чтение: править в ней нечего — обработчик правки окну не
          передан. Единственное действие — возврат завершённой заявки в работу, и только у того,
          кому этот ход открыт правом. */}
      <WasteRequestView
        request={viewRecord ?? opened.record}
        onClose={() => {
          setViewRecord(null);
          opened.clear();
        }}
        onRollbackToDone={rollbackHandler(viewRecord ?? opened.record)}
        rollingBack={rollbackMut.isPending}
      />
    </PageTableLayout>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { App, Button, Segmented, Space } from 'antd';
import { useSearchParams } from 'react-router';
import { PlusOutlined, SearchOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  canChangeRequestAsCustomer,
  isPlaceScopedRole,
  isServiceRequestEditable,
  type ServiceRequestDto,
} from '@technic/contracts';
import { serviceRequestKeys, serviceRequestsApi } from '@entities/service-request';
import { officeEquipmentKeys } from '@entities/office-equipment';
import { useAuth } from '@entities/session';
import { MarkAllChatReadButton } from '@features/service-chat';
import { DataTable, DeferredSearchInput, PageTableLayout, sortOptionsFrom } from '@shared/ui';
import { useIsMobile, useListParams, useOpenedRecord } from '@shared/lib';
import { listQueryOptions } from '@shared/api';
import { useActiveTabKey } from '@shared/ui';
import { serviceRequestErrorMessage as errorMessage } from '@entities/service-request';
import { serviceRequestColumns, serviceGridView } from './serviceRequestGrid';
import { serviceRequestCard } from './serviceRequestCard';
import {
  SERVICE_FILTER_FIELDS,
  useServiceRequestFilters,
  withoutPhoneHiddenParams,
  type ServiceListFilters,
} from './serviceRequestFilters';
import { useServiceQueue } from './serviceRequestQueues';
import { serviceRepeatQuery, useServiceRepeatMode } from './serviceRequestRepeat';
import { ServiceFilterBar } from './ServiceFilterBar';
import { useServiceRequestActions } from './serviceRequestActions';
import { useServiceBulk } from './ServiceBulkBar';
import type { ServiceMenuItem } from './serviceStatusChoices';
import {
  mayActOnServiceRequest,
  serviceActionRow,
  serviceRequestCustomerFacts,
} from './serviceRequestRow';
import { ServiceRequestForm } from './ServiceRequestForm';
import { ServiceRequestViewModal } from './ServiceRequestViewModal';

/**
 * The list of office-equipment service requests (ADR 0085).
 *
 * THE DEFAULT ORDER IS THE REQUEST NUMBER, DESCENDING: the newest requests on top (customer remark 2,
 * 02.12.2026, ADR 0252). The previous default — the age of the current wait, ascending (rule Р1 of
 * `docs/office-equipment-card-and-list-cleanup-plan.md`: «what has stood longest») — answered the
 * question of an operator working a queue, while the list is more often opened with «what came in».
 * The queue work is not lost: the presets «Требуют решения» and «Срочные» give it, and the wait age
 * shows in the status tag and sorts by its own column. A sort the person chose still beats the
 * default — it applies only while nothing was chosen.
 *
 * Do not restore the old default without asking the customer: it silently re-orders the rows of
 * everyone who never chose a sort, and the first sign will be the complaint «old requests are on top
 * again».
 *
 * The queue presets are not filters but entries: «Требуют решения» and «Срочные» answer the questions
 * the operator's day starts with, and hiding them in the filter sheet would hide the work itself. The
 * phone has no queues: one list, «Все заявки» (customer remark 6).
 */
export function RequestsTab() {
  const { user, can } = useAuth();
  const isMobile = useIsMobile();
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const view = useMemo(() => serviceGridView(user, can), [user, can]);

  const { params, setParams, setSort, onTableChange, filtersActive, resetFilters } =
    useListParams<ServiceListFilters>(
      {},
      {
        // Search lives in the «Что ищем?» box above the table, not in a column loupe: the server
        // searches the number, the unit, the requester, the author, the executors, the service and
        // the object at once (ADR 0252), and no single column owns that search. The empty key list
        // tells the hook to leave the search string alone on a sort change — otherwise every click
        // on a header would erase it.
        searchKeys: [],
        filterKeys: SERVICE_FILTER_FIELDS,
        /*
         * The filter set survives a reload and the morning login (ADR 0139): the operator works not
         * with the list at large but with a slice of their own — their site, their contractor — and
         * must not set it up anew after every `F5`.
         *
         * The queue preset above the table is saved together with the filters: they are the same
         * parameters (`waitingOnMe`, `urgent`), and separating them would mean an exception. The
         * chosen queue is always visible in the switch — «why do I not see everything» is answered
         * by the screen, not by guessing. The set is shared by the desktop and the phone; what the
         * phone does not show it does not send (`withoutPhoneHiddenParams`).
         */
        persist: { scope: 'service-requests', userId: user?.id },
      },
    );

  const applyFilter = (patch: ServiceListFilters) =>
    setParams((p) => ({ ...p, ...patch, page: 1 }));

  // The default is the number, descending (the reason is in the file header); a chosen sort wins.
  const sortBy = params.sortBy ?? 'num';
  const sortOrder = params.sortBy ? params.sortOrder : 'desc';
  // The «предыдущие» mode does not combine with a filter (Р10): the combination is dropped BEFORE the network, not by an effect.
  // The filters hidden on the phone are removed before it: what is invisible does not count as busy.
  const query = serviceRepeatQuery({
    ...(isMobile ? withoutPhoneHiddenParams(params) : params),
    sortBy,
    sortOrder,
  });

  const { data, isFetching, isPlaceholderData } = useQuery(
    listQueryOptions({
      queryKey: serviceRequestKeys.list(query),
      queryFn: () => serviceRequestsApi.list(query),
    }),
  );

  // Строки страницы спрашивают трое: таблица, набор колонок (ADR 0160) и набор отборов — «Только
  // повторные» показывается, лишь когда признак повтора включён (Р5).
  const items = data?.items ?? [];
  const filters = useServiceRequestFilters({ params, apply: applyFilter, rows: items });
  // Очереди-пресеты живут рядом с отборами: это те же параметры запроса, и состав их зависит от
  // читателя так же (ADR 0160, решение 9).
  const queue = useServiceQueue({ params, setParams });
  /*
   * Наборов действий два, и это не дубль по невнимательности (ADR 0140). Окна списка живут здесь,
   * на уровне страницы, а окна карточки — внутри карточки: только вложенной модалке antd считает
   * слой, и только так окно назначения не уходит под карточку, из которой его позвали. Один набор
   * отрисовать в двух местах нельзя — это два экземпляра одного окна, — поэтому у карточки свой.
   * Состав пунктов при этом один: его решают заявка и субъект, а не место вызова.
   */
  const actions = useServiceRequestActions();
  const cardActions = useServiceRequestActions();

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ServiceRequestDto | null>(null);
  const [viewRecord, setViewRecord] = useState<ServiceRequestDto | null>(null);

  /** Заявка, названная в адресе: по ссылке из письма и из соседнего списка. */
  const activeTab = useActiveTabKey() === 'requests';
  const opened = useOpenedRecord<ServiceRequestDto>({
    active: activeTab,
    queryKey: (id) => serviceRequestKeys.detail(id),
    fetch: (id) => serviceRequestsApi.get(id),
  });
  const shown = viewRecord ?? opened.record;

  /*
   * Ссылка «предыдущие» из карточки (Р10 плана повторов): режим приходит адресом и ЗАМЕЩАЕТ отбор
   * целиком — иначе запомненный с прошлого сеанса фильтр (ADR 0139) дал бы 422 либо список, не
   * совпадающий с числом в теге. Карточку он закрывает: ссылку нажимают в ней, а ведёт она вниз.
   */
  const repeat = useServiceRepeatMode({ params, setParams, onEnter: () => setViewRecord(null) });

  /*
   * `?open=<id>&chat=1` — карточка с раскрытым обсуждением (§3.7). Заведено не сегодняшнему
   * порталу, а завтрашнему письму «перейти к обсуждению»: адрес обязан существовать раньше
   * ссылки, иначе первое же письмо потребует выката портала.
   *
   * Окно открывается набором КАРТОЧКИ (ADR 0140) — карточка тут открыта, и снаружи переписка
   * ушла бы под неё. Параметр после открытия снимается: оставленный, он выкидывал бы окно заново
   * при каждом закрытии — человек закрыл переписку, а адрес просит её открыть.
   */
  const [searchParams, setSearchParams] = useSearchParams();
  const chatRequested = activeTab && searchParams.get('chat') === '1';
  const openCardChat = cardActions.openChat;
  useEffect(() => {
    if (!chatRequested || !shown) return;
    openCardChat(shown);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('chat');
        return next;
      },
      { replace: true },
    );
  }, [chatRequested, shown, openCardChat, setSearchParams]);

  /*
   * Закрылась карточка — гаснут и её окна (ADR 0140). Карточку закрывают не только её кнопками:
   * «Назад» браузера снимает `?open=…`, а на телефоне тот же жест закрывает полноэкранный шит.
   * Элемент окна уезжает вместе с детьми карточки, но взведённая цель осталась бы в наборе — и
   * следующее открытие той же заявки выкидывало бы окно само, без нажатия и с ревизией, которая к
   * тому времени устарела. Списку такой уборки не нужно: его окна карточке не подчинены.
   */
  const closeCardModals = cardActions.close;
  useEffect(() => {
    if (!shown) closeCardModals();
  }, [shown, closeCardModals]);

  const removeMutation = useMutation({
    mutationFn: (id: string) => serviceRequestsApi.remove(id),
    onSuccess: () => {
      message.success('Заявка удалена');
      // Карточка удалённой заявки закрывается вместе с адресом: открытая, она показывала бы
      // запись, которой в этом списке больше нет.
      setViewRecord(null);
      opened.clear();
      void qc.invalidateQueries({ queryKey: serviceRequestKeys.root });
      void qc.invalidateQueries({ queryKey: officeEquipmentKeys.root });
    },
    onError: (e) => message.error(errorMessage(e)),
  });

  const openEdit = (request: ServiceRequestDto) => {
    setViewRecord(null);
    opened.clear();
    setEditing(request);
    setFormOpen(true);
  };

  /**
   * Разрешено ли РАСПОРЯЖАТЬСЯ ЭТОЙ ЗАПИСЬЮ — править её и уводить в архив. Два предиката
   * контрактов, те же, что стоят на серверных дверях (`assertServiceRequestEditable` и
   * `assertServiceRequestDeletable`; план профилей оргтехники, Р6 и Н8; план свободного объёма
   * работ и области исполнителя, Р11).
   *
   * ОНИ ПЕРЕМНОЖАЮТСЯ, А НЕ ЗАМЕНЯЮТ ДРУГ ДРУГА. Первый отвечает «в моей ли эта заявка ОБЛАСТИ
   * ДЕЙСТВИЙ» и ловит случай, мимо которого проходит второй: бывшему исполнителю на СВОЕЙ площадке
   * страж заказчика скажет «да» по `inCustomerScope`, а сервер ответит 403 — он не назначен и не
   * автор. Второй отвечает «моя ли это ЗАПИСЬ»: сторона заказчика по своей оси либо авторство.
   *
   * Второй копии правил портал не заводит: оба предиката живут в контрактах, признаки собирает
   * общий адаптер карточки. Сужают они троих — держателя набора «Заявитель» у роли без оси,
   * сисадмина со сквозной областью и исполнителя, снятого с заявки при открытой вкладке; у прочих
   * ответ прежний. Стоят рядом с
   * правом, а не вместо: право отвечает «положено ли действие вообще», предикаты — «на этой ли
   * строке». Подшивка документов зовёт их порознь — см. `ServiceRequestDocuments`.
   */
  const actsAsCustomer = (request: ServiceRequestDto): boolean =>
    mayActOnServiceRequest(request, user) &&
    canChangeRequestAsCustomer(user, serviceRequestCustomerFacts(request));

  /**
   * Кому и когда позволено снести заявку в архив — тем же условием, что проверяет сервер
   * (`assertServiceRequestEditable`): площадочной роли снос открыт только пока заявку правят, то
   * есть пока она «Новая» и за ней никто не стоит, а администратору — в любом статусе. Прежде пункт
   * строился по одному лишь праву `serviceRequests.delete` и предлагался там, где сервер отвечает
   * 403 (Р110) — в том числе отложенной заявке, у которой в меню остаются только возобновление,
   * отмена и перемещение техники.
   *
   * Предикат читает СТРОКУ, а не статус (Р14): после слияния «Новая» бывает и назначенной, и правку
   * там уже закрыли — за заявкой стоят договорённости с исполнителем.
   */
  const mayDelete = (request: ServiceRequestDto) =>
    can('serviceRequests.delete') &&
    actsAsCustomer(request) &&
    (!isPlaceScopedRole(user?.role) || isServiceRequestEditable(serviceActionRow(request)));

  /**
   * Действия записи: сначала ход заявки (коридор там, где действие ещё переход, и предикаты Р11 там,
   * где оно им быть перестало), затем правка и удаление — они не ход, а распоряжение самой записью,
   * и потому стоят ниже.
   *
   * Набор строится от переданного владельца окон: у строки списка он свой, у карточки свой
   * (ADR 0140). Пункт обязан вести в окно того набора, которому принадлежит, — иначе карточка
   * открывала бы окно, живущее снаружи, и оно пряталось бы под ней. Состав пунктов при этом
   * одинаков: его решают заявка и субъект, а не место вызова.
   */
  const requestActions =
    (set: ReturnType<typeof useServiceRequestActions>) =>
    (request: ServiceRequestDto): ServiceMenuItem[] => [
      ...set.actionsFor(request),
      // Правка: право, открытая правка по строке и сторона заказчика ЭТОЙ строки (Р6). Третий
      // сомножитель ничего не отбирает у тех, кого правило не касается, — предикат отвечает им «да».
      ...(isServiceRequestEditable(serviceActionRow(request)) &&
      can('serviceRequests.update') &&
      actsAsCustomer(request)
        ? [
            {
              key: 'edit',
              label: 'Редактировать',
              onClick: () => openEdit(request),
            },
          ]
        : []),
      ...(mayDelete(request)
        ? [
            {
              key: 'delete',
              label: 'Удалить',
              danger: true,
              onClick: () =>
                modal.confirm({
                  title: `Удалить заявку ${request.displayNumber}?`,
                  content: 'Заявка уйдёт в архив: восстановить её сможет администратор.',
                  okText: 'Удалить',
                  okButtonProps: { danger: true },
                  cancelText: 'Отмена',
                  onOk: () => removeMutation.mutateAsync(request.id),
                }),
            },
          ]
        : []),
    ];

  const rowActions = requestActions(actions);
  const cardRowActions = requestActions(cardActions);

  const grid = {
    view,
    // Учётка уходит в сетку целиком: подпись состояния и её лицо считает `serviceStatusLine`
    // (Р101), а прежний признак «ждут меня» был бы вторым источником того же факта.
    user,
    can,
    /*
     * Подпись «Вам: …» и быстрая кнопка «Принять в работу» берут свой пункт из ЭТОГО набора по
     * признаку `primary` (Р117, Р6) — каждая внутри своей ячейки. Отдельного обработчика для
     * подписи здесь больше нет: он строил набор заново, третий раз на ту же строку, и был вторым
     * источником одного факта.
     */
    actions: rowActions,
    // Выдача уходит и в набор колонок (ADR 0160, Р11): столбец «Сумма» один на таблицу, а
    // аудитория — свойство строки, и у исполнителя обе законно лежат в одной выдаче.
    requests: items,
    // Чей тег ждёт ответа (ADR 0161): действие идёт по одной строке, крутиться обязана она одна.
    pendingId: actions.pendingId,
    onOpen: (request: ServiceRequestDto) => setViewRecord(request),
    // Метка непрочитанного ведёт в окно набора СТРАНИЦЫ: карточка при нажатии на строку ещё не
    // открыта, и вкладывать переписку не во что.
    onChat: actions.openChat,
  };
  const columns = serviceRequestColumns(grid);

  const canCreate = can('serviceRequests.create');
  const openCreate = () => {
    setEditing(null);
    setFormOpen(true);
  };

  return (
    <PageTableLayout
      filters={
        <ServiceFilterBar
          filters={repeat.active ? [] : filters}
          reset={{ active: filtersActive, onClick: resetFilters }}
        />
      }
      toolbar={
        <Space wrap>
          {/* One box for everything a request is recognised by (customer remark 1, ADR 0252). It
              also stands in the «предыдущие» mode: typing in it drops the mode silently
              (`serviceRepeatQuery`) — the same door the column loupe was. On the phone the search
              lives in the bar above the list. */}
          {!isMobile && (
            <DeferredSearchInput
              value={params.search}
              prefix={<SearchOutlined />}
              placeholder="Что ищем?"
              aria-label="Поиск по заявкам"
              title="Номер заявки, техника, инвентарный и серийный номер, заявитель, автор, исполнитель, сервис, объект"
              style={{ width: 280 }}
              onChange={(v) => setParams((p) => ({ ...p, search: v, page: 1 }))}
            />
          )}
          {/* In the «предыдущие» mode the mode banner stands instead of the queues: a queue would add
              to `repeatFor` a filter the server refuses, and «Отметить все прочитанными» is the one
              handler that applies the set WITHOUT this mode: it would clear not what is visible but
              the reader's whole scope. */}
          {repeat.banner ?? (
            <>
              {/* No queues on the phone: one list, «Все заявки» (customer remark 6). */}
              {!isMobile && <Segmented {...queue} />}
              {/* The same filter that selected the list goes along: the button clears exactly what is visible. */}
              <MarkAllChatReadButton filters={query} />
            </>
          )}
        </Space>
      }
      mobile={{
        search: {
          value: params.search,
          placeholder: 'Номер, модель, инв. номер, заявитель, исполнитель, объект',
          onChange: (v) => setParams((p) => ({ ...p, search: v, page: 1 })),
        },
        filters: repeat.active ? [] : filters,
        // Toggles as checkboxes, statuses as a column of checkboxes (customer remark 6): that is how the phone reads them.
        checkboxControls: true,
        sort: {
          options: sortOptionsFrom(columns, { num: 'Номер заявки' }),
          sortBy: params.sortBy,
          sortOrder: params.sortOrder,
          onChange: setSort,
        },
        primaryAction: canCreate
          ? { label: 'Создать заявку', icon: <PlusOutlined />, onClick: openCreate }
          : undefined,
      }}
      extra={
        canCreate ? (
          <Space>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              Создать заявку
            </Button>
          </Space>
        ) : undefined
      }
    >
      <DataTable<ServiceRequestDto>
        columns={columns}
        card={serviceRequestCard(grid)}
        data={items}
        total={data?.total ?? 0}
        loading={isFetching || actions.pending || cardActions.pending || removeMutation.isPending}
        isPlaceholderData={isPlaceholderData}
        page={params.page}
        pageSize={params.pageSize}
        sortBy={sortBy}
        sortOrder={sortOrder}
        onRowClick={(r) => setViewRecord(r)}
        onChange={onTableChange}
        selection={useServiceBulk(grid, query)}
      />

      <ServiceRequestForm
        open={formOpen}
        request={editing}
        onClose={() => {
          setFormOpen(false);
          setEditing(null);
        }}
      />

      <ServiceRequestViewModal
        request={shown}
        // Действия карточки — те же, что у строки: их строит коридор переходов, и разойтись
        // они не могут. Разные у них только окна: карточкины живут внутри неё (ADR 0140).
        actions={cardRowActions}
        pendingId={cardActions.pendingId}
        modals={cardActions.modals}
        onClose={() => {
          setViewRecord(null);
          opened.clear();
        }}
      />

      {actions.modals}
    </PageTableLayout>
  );
}

import { type ServiceRequestDto } from '@technic/contracts';
import { useAuth } from '@entities/session';
import { serviceRepeatFilterLabel } from '@entities/service-request';
import { type FilterDefinition } from '@shared/ui';
import { useIsMobile, usePruneMissingFilters } from '@shared/lib';
import {
  parseStatusSet,
  serializeStatusSet,
  serviceStatusOptions,
  useStatusSetPrune,
} from './serviceStatusFilter';
import { useServiceFilterOptions } from './useServiceFilterOptions';

// The helper lives in its own file for length; the list page and the tests import it from here.
export { withoutPhoneHiddenParams } from './serviceFilterPhone';

/**
 * Фильтры списка заявок на обслуживание — **одним описанием** на десктоп и телефон (§9.2).
 *
 * Обычно панель над таблицей собирается разметкой, а шит на телефоне — списком описаний, и две
 * копии расходятся при первой же правке: фильтр появляется на десктопе и не появляется в шите.
 * Здесь описание одно, а панель десктопа рисуется по нему же (`ServiceFilterBar`, соседний файл) —
 * забыть половину нельзя.
 *
 * Само рисование панели живёт отдельно (`ServiceFilterBar.tsx`): здесь принимаются РЕШЕНИЯ — какие
 * отборы у списка бывают, кому какой положен и что уходит в запрос, — а там их только показывают,
 * ничего не зная ни про права, ни про заявки. Разделение появилось, когда файл перерос порог длины,
 * и граница выбрана по этому шву, а не по числу строк.
 */

export interface ServiceListFilters {
  /** A set of statuses, comma-joined (ADR 0252); one value is a set of one. */
  status?: string;
  objectId?: string;
  departmentId?: string;
  serviceCounterpartyId?: string;
  equipmentTypeId?: string;
  /** Признаки-очереди: сервер ждёт строку `'true'`, отсутствие значит «не спрашивали». */
  waitingOnMe?: string;
  mine?: string;
  warrantyClaim?: string;
  urgent?: string;
  /**
   * Has other requests within the window (ADR 0259; the parameter keeps its first name, old bundles
   * send it): requests that have a neighbour on the same unit. What falls into the window is decided
   * by the server — the window is per row, and neighbours are counted in the viewer's scope.
   */
  repeat?: string;
  /**
   * THE NEIGHBOURS MODE — the very requests the tag counted (ADR 0259), so it is not in
   * `SERVICE_FILTER_FIELDS` below: remembered between sessions (ADR 0139), it would open the tab
   * in the morning in yesterday's list of neighbours. It is set by `useServiceRepeatMode`; the
   * server accepts the parameter only alone.
   */
  repeatFor?: string;
  /**
   * Расхождение по объекту (Р16): заявитель сказал, что аппарат стоит не там, где записано в его
   * карточке, и справочник до сих пор говорит своё. Отбор — конъюнкция ДВУХ признаков плюс «заявка
   * открыта», и считает её сервер: хранимая пометка `object_overridden` (факт заявления) и
   * вычисляемое расхождение (`equipment_object_id` заявки против объекта карточки).
   *
   * Одного признака мало ни в ту, ни в другую сторону. Хранимый сам не гаснет ничем — ИТ-служба
   * перенесёт единицу, а флаг у заявки останется навсегда, — и через месяц отбор перестал бы быть
   * очередью, став списком всего, что когда-либо поправляли. Вычисляемого мало, потому что технику
   * возят: у прошлогодних заявок снимок расходится с карточкой сплошь и рядом, и никто этого не
   * заявлял.
   */
  objectMismatch?: string;
  /**
   * Состояние предмета, которого ещё нет в справочнике (план кандидатов, §9): `'pending'` —
   * сообщение о технике ждёт проверки, `'rejected'` — проверка кончилась отказом. Не признак, а
   * ЗНАЧЕНИЕ ИЗ ДВУХ: состояние у кандидата одно, и пара чекбоксов допускала бы «и то, и другое» —
   * запрос, ответ на который пуст всегда, а читается пустая выдача как поломка списка.
   *
   * Строкой, как и соседи: отбор уходит в запрос как есть, а перечень значений стережёт сервер
   * (`candidateStatus` в `serviceRequestListQuerySchema`) — здесь его второй копии не заводится.
   */
  candidateStatus?: string;
  createdFrom?: string;
  createdTo?: string;
}

/**
 * Ключи отборов списка — те же, что поля `ServiceListFilters`, но перечнем: по ним хук списка
 * запоминает набор между сеансами (ADR 0139), строит «Сбросить» и решает, задан ли отбор вообще.
 * Тип сторожит совпадение — поле, добавленное в отбор и забытое здесь, перестанет запоминаться
 * молча, а не сломается.
 */
export const SERVICE_FILTER_FIELDS = [
  'status',
  'objectId',
  'departmentId',
  'serviceCounterpartyId',
  'equipmentTypeId',
  'waitingOnMe',
  'mine',
  'warrantyClaim',
  'urgent',
  'repeat',
  'objectMismatch',
  'candidateStatus',
  'createdFrom',
  'createdTo',
] as const satisfies readonly (keyof ServiceListFilters)[];

/** Признак включён — уходит строкой; выключен — не уходит вовсе, а не приходит `'false'`. */
const flag = (checked: boolean) => (checked ? 'true' : undefined);

/**
 * Две очереди по состоянию предмета (план кандидатов, §9). Подписи называют ЗАЯВКУ, а не кандидата
 * («предмет на проверке», а не «кандидат pending»): в списке заявок человек ищет заявки, и слово
 * «кандидат» здесь потребовало бы знания о таблице, которого у него нет.
 *
 * Перечень свой, а не `officeEquipmentCandidateStatusLabels` из контрактов, и это не дублирование:
 * тот словарь называет ИСХОД проверки для карточки кандидата (все четыре состояния, «Заведён в
 * справочник»), здесь же — два состояния, у которых есть незакрытая работа. Взяв словарь целиком,
 * отбор предложил бы два значения, отвечающих пустотой либо повторяющих отбор по карточке парка.
 */
const candidateStatusOptions = [
  { value: 'pending', label: 'Предмет на проверке' },
  { value: 'rejected', label: 'Предмет отклонён' },
];

export function useServiceRequestFilters({
  params,
  apply,
  rows,
}: {
  params: ServiceListFilters;
  apply: (patch: ServiceListFilters) => void;
  /**
   * The rows of the page — for one question: is the neighbours mark on (and for the window it
   * counted with, in the filter label). The portal cannot learn it otherwise: a switched-off mark
   * has no `repeat` field at all, while `count: 0` means "counted, none found".
   */
  rows: readonly ServiceRequestDto[];
}): FilterDefinition[] {
  const { can } = useAuth();
  // The phone sheet offers fewer filters than the desktop strip (customer remark 6): the same
  // description feeds both, so the cut is made here, in one place, and not in the sheet.
  const isMobile = useIsMobile();
  const {
    reveal,
    objectOptions,
    objectsReady,
    departmentOptions,
    departmentsReady,
    serviceOptions,
    servicesLoading,
    servicesReady,
    typeOptions,
    typesReady,
  } = useServiceFilterOptions(params, !isMobile && can('officeEquipment.read'));

  /**
   * A restored set may outlive the very thing it filters by: a site closed, a department switched off,
   * a contractor suspended (ADR 0139). Such a value goes into the request but shows in the field as a
   * raw identifier — the person is left with an empty list and no reason. We drop it.
   *
   * Statuses are a set and are dropped one by one (`useStatusSetPrune`): dropping the key whole would
   * erase one stale word together with the two valid ones beside it.
   */
  useStatusSetPrune(params.status, (status) => apply({ status }));
  usePruneMissingFilters(
    [
      // The list of item states is a portal constant and has nothing to outlive: `ready: true`,
      // because there is nothing to wait for. It stands here all the same, so that a value removed
      // from the list (say, from a set saved by an earlier release) does not go into the request
      // silently.
      {
        key: 'candidateStatus',
        value: params.candidateStatus,
        options: candidateStatusOptions,
        ready: true,
      },
      {
        key: 'objectId',
        value: params.objectId,
        options: objectOptions,
        ready: objectsReady,
      },
      {
        key: 'departmentId',
        value: params.departmentId,
        options: departmentOptions,
        ready: departmentsReady,
      },
      {
        key: 'serviceCounterpartyId',
        value: params.serviceCounterpartyId,
        options: serviceOptions,
        ready: servicesReady,
      },
      {
        key: 'equipmentTypeId',
        value: params.equipmentTypeId,
        options: typeOptions,
        ready: typesReady,
      },
    ],
    (keys) => apply(Object.fromEntries(keys.map((key) => [key, undefined]))),
  );

  return [
    {
      kind: 'multiSelect',
      key: 'status',
      label: 'Статус',
      value: parseStatusSet(params.status),
      options: serviceStatusOptions,
      placeholder: 'Все статусы',
      onChange: (v) => apply({ status: serializeStatusSet(v) }),
    },
    // «Ждут меня» is a queue, not a slice, and the phone shows no queues (customer remark 6).
    ...(isMobile
      ? []
      : [
          {
            kind: 'toggle' as const,
            key: 'waitingOnMe',
            label: 'Ждут меня',
            value: params.waitingOnMe === 'true',
            onChange: (v: boolean) => apply({ waitingOnMe: flag(v) }),
          },
        ]),
    // Срочные стоят рядом с «Ждут меня»: это две очереди, с которых начинают день, и обе
    // отвечают на вопрос «за что браться сейчас», а не «что вообще есть».
    {
      kind: 'toggle',
      key: 'urgent',
      label: 'Только срочные',
      value: params.urgent === 'true',
      onChange: (v) => apply({ urgent: flag(v) }),
    },
    /*
     * «Есть другие за N дней» is a FILTER, not a queue preset (ADR 0259): a preset is what the day
     * starts with and somebody has to work through, while the mark assigns nobody's work and starts
     * nothing (ADR 0170, decision 8) — people come to it with a list already open.
     *
     * SHOWN WHILE THE MARK IS ON: a row with the `repeat` field means the window is set and the
     * server counted; with no such rows the mark is off (or the page is all cancelled or without a
     * unit), and a switch that changes nothing would promise work that is not there. Once on, the
     * filter is always visible: the set outlives the session (ADR 0139), and a switched-off mark
     * answers an empty list — a person must have something to clear it with.
     */
    ...(params.repeat === 'true' || rows.some((r) => r.repeat !== undefined)
      ? [
          {
            kind: 'toggle' as const,
            key: 'repeat',
            label: serviceRepeatFilterLabel(rows),
            value: params.repeat === 'true',
            onChange: (v: boolean) => apply({ repeat: flag(v) }),
          },
        ]
      : []),
    {
      kind: 'select',
      key: 'objectId',
      label: 'Объект',
      value: params.objectId,
      options: objectOptions,
      onOpen: () => reveal('objectId'),
      placeholder: 'Все объекты',
      onChange: (v) => apply({ objectId: v }),
    },
    {
      kind: 'select',
      key: 'departmentId',
      label: 'Отдел',
      value: params.departmentId,
      options: departmentOptions,
      onOpen: () => reveal('departmentId'),
      placeholder: 'Все отделы',
      onChange: (v) => apply({ departmentId: v }),
    },
    {
      kind: 'select',
      key: 'serviceCounterpartyId',
      label: 'Сервис',
      value: params.serviceCounterpartyId,
      options: serviceOptions,
      loading: servicesLoading,
      onOpen: () => reveal('serviceCounterpartyId'),
      placeholder: 'Все исполнители',
      onChange: (v) => apply({ serviceCounterpartyId: v }),
    },
    ...(can('officeEquipment.read') && !isMobile
      ? [
          {
            kind: 'select' as const,
            key: 'equipmentTypeId',
            label: 'Тип техники',
            value: params.equipmentTypeId,
            options: typeOptions,
            onOpen: () => reveal('equipmentTypeId'),
            placeholder: 'Все типы',
            onChange: (v: string | undefined) => apply({ equipmentTypeId: v }),
          },
        ]
      : []),
    {
      kind: 'toggle',
      key: 'mine',
      label: 'Мои заявки',
      value: params.mine === 'true',
      onChange: (v) => apply({ mine: flag(v) }),
    },
    {
      kind: 'toggle',
      key: 'warrantyClaim',
      label: 'Только гарантийные',
      value: params.warrantyClaim === 'true',
      onChange: (v) => apply({ warrantyClaim: flag(v) }),
    },
    /*
     * Очередь ИТ-службы «разобрать расхождения» (Р16): по ней и переносят единицы в справочнике —
     * руками, разобравшись, а не по чекбоксу заявителя. Стоит рядом с прочими признаками-очередями,
     * потому что это такой же вход в работу, а не срез списка.
     */
    {
      kind: 'toggle',
      key: 'objectMismatch',
      label: 'Расхождение по объекту',
      value: params.objectMismatch === 'true',
      onChange: (v) => apply({ objectMismatch: flag(v) }),
    },
    /*
     * Отбор по состоянию предмета — рядом с «Расхождением по объекту» намеренно: обе строки про
     * ОДНО И ТО ЖЕ — про предмет заявки, разошедшийся со справочником, — и обе ведут к работе, а не
     * к срезу списка. «На проверке» разбирает тот, у кого `officeEquipment.review`, «отклонён» —
     * тот, кто заявку ведёт.
     *
     * ПРАВОМ НЕ ЗАКРЫТ, в отличие от «Ожидаются документы» и «Тип техники». Те два закрыты не из
     * осторожности: первый сервер молча игнорирует без `serviceRequests.finance` (кнопка была бы
     * переключателем, ничего не меняющим), второму нужен перечень типов, за который сервис получил
     * бы 403. Здесь нет ни того, ни другого — сервер применяет параметр всем, а значения перечня
     * зашиты в самом портале. И читатель у отбора есть на каждой стороне: заявитель им находит свои
     * заявки, по которым ещё нет ответа, — ту же плашку он видит и в карточке.
     */
    ...(isMobile
      ? []
      : [
          {
            kind: 'select' as const,
            key: 'candidateStatus',
            label: 'Предмет заявки',
            value: params.candidateStatus,
            options: candidateStatusOptions,
            placeholder: 'Любой предмет',
            onChange: (v: string | undefined) => apply({ candidateStatus: v }),
          },
        ]),
    {
      kind: 'dateRange',
      key: 'created',
      label: 'Период заведения',
      from: params.createdFrom,
      to: params.createdTo,
      onChange: (from, to) => apply({ createdFrom: from, createdTo: to }),
    },
  ];
}

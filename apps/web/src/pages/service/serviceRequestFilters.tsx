import { serviceCompanyOptionsQuery } from '@entities/counterparty';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { type ServiceRequestDto } from '@technic/contracts';
import { officeEquipmentTypeOptionsQuery } from '@entities/office-equipment';
import { objectRecordsQuery } from '@entities/object';
import { departmentOptionsQuery } from '@entities/department';
import { useAuth } from '@entities/session';
import { type FilterDefinition } from '@shared/ui';
import { useIsMobile, usePruneMissingFilters } from '@shared/lib';
import {
  parseStatusSet,
  serializeStatusSet,
  serviceStatusOptions,
  useStatusSetPrune,
} from './serviceStatusFilter';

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
   * Только повторные (план `docs/office-equipment-repeat-request-plan.md`, Р10): по аппарату
   * заявки уже есть закрытая соседка в окне признака. Что попадает в окно, решает сервер — окно у
   * каждой строки своё, а совпадения считаются в области смотрящего (Р8).
   */
  repeat?: string;
  /**
   * РЕЖИМ «предыдущие» — те самые заявки, которые посчитал тег (Р10), и потому его нет в
   * `SERVICE_FILTER_FIELDS` ниже: запомнись он между сеансами (ADR 0139), человек утром открыл бы
   * вкладку в списке вчерашних «предыдущих». Ставит его `useServiceRepeatMode` — сервер принимает
   * параметр только в одиночестве.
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

/**
 * Filters the phone does not have (customer remark 6, ADR 0252): «Ждут меня» (a queue is an entry
 * into work, and the phone list is one), «Тип техники» and «Предмет заявки». The filter set of the
 * desktop and the phone is ONE and the same (ADR 0139: the storage key has no mode), so hiding the
 * field in the sheet is not enough: a value set at the desk would ride along in the phone's query
 * INVISIBLY, and the person would get a narrowed list with no sign of why.
 */
const PHONE_HIDDEN_PARAMS = ['waitingOnMe', 'equipmentTypeId', 'candidateStatus'] as const;

/**
 * The phone's list query: the hidden filters are removed. REMOVED FROM THE QUERY, NOT FROM THE
 * STORAGE — the set is shared, and erasing a value from the phone would lose the slice the person
 * set up at the desk. Called before the «предыдущие» mode (`serviceRepeatQuery`): that one counts any
 * set filter as busy, and a hidden `waitingOnMe` would silently switch the mode off.
 */
export function withoutPhoneHiddenParams<T extends ServiceListFilters>(params: T): T {
  if (PHONE_HIDDEN_PARAMS.every((key) => params[key] === undefined)) return params;
  const next = { ...params };
  for (const key of PHONE_HIDDEN_PARAMS) next[key] = undefined;
  return next;
}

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

/**
 * Object choices of this list: the NAME in the label, the code searchable but not shown (customer
 * remark 2, ADR 0252). Mapped here from the raw records instead of changing the shared
 * `objectOptionsQuery`, whose «code — name» label serves the vehicle, waste and mechanization forms
 * where the code is wanted.
 *
 * Two sites with the same name look alike in this list; the customer asked for it knowingly, and the
 * code is still what the search matches — type it to tell them apart.
 */
const objectChoices = (records: { items: { id: string; code: string; name: string }[] }) =>
  records.items.map((o) => ({ value: o.id, label: o.name, searchText: o.code }));

export function useServiceRequestFilters({
  params,
  apply,
  rows,
}: {
  params: ServiceListFilters;
  apply: (patch: ServiceListFilters) => void;
  /**
   * Строки страницы — ради одного вопроса: включён ли признак повтора (Р5). Портал его иначе не
   * задаст: у выключенного поля `repeat` нет вовсе, а `count: 0` — «считали, не нашли».
   */
  rows: readonly ServiceRequestDto[];
}): FilterDefinition[] {
  const { can } = useAuth();
  // The phone sheet offers fewer filters than the desktop strip (customer remark 6): the same
  // description feeds both, so the cut is made here, in one place, and not in the sheet.
  const isMobile = useIsMobile();
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const reveal = (key: string) => setOpened((previous) => new Set(previous).add(key));
  const wanted = (key: string, value?: string) => opened.has(key) || !!value;
  const objectsEnabled = wanted('objectId', params.objectId);
  const departmentsEnabled = wanted('departmentId', params.departmentId);
  const servicesEnabled = wanted('serviceCounterpartyId', params.serviceCounterpartyId);
  // No type list is fetched for a filter the phone does not show, even when a desktop-saved value
  // names one: the saved value is stripped from the phone query (`withoutPhoneHiddenParams`), not
  // pruned, so it is still there when the person returns to the desktop.
  const typesEnabled =
    !isMobile && can('officeEquipment.read') && wanted('equipmentTypeId', params.equipmentTypeId);

  const { data: objectOptions = [], isSuccess: objectsReady } = useQuery({
    ...objectRecordsQuery(false),
    select: objectChoices,
    enabled: objectsEnabled,
  });
  const { data: departmentOptions = [], isSuccess: departmentsReady } = useQuery({
    ...departmentOptionsQuery(),
    enabled: departmentsEnabled,
  });
  const {
    data: serviceOptions = [],
    isLoading: servicesLoading,
    isSuccess: servicesReady,
  } = useQuery({ ...serviceCompanyOptionsQuery(), enabled: servicesEnabled });
  // The equipment type directory has its own grant; a request-only service account would get 403.
  const { data: typeOptions = [], isSuccess: typesReady } = useQuery({
    ...officeEquipmentTypeOptionsQuery(),
    enabled: typesEnabled,
  });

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
        ready: objectsEnabled && objectsReady,
      },
      {
        key: 'departmentId',
        value: params.departmentId,
        options: departmentOptions,
        ready: departmentsEnabled && departmentsReady,
      },
      {
        key: 'serviceCounterpartyId',
        value: params.serviceCounterpartyId,
        options: serviceOptions,
        ready: servicesEnabled && servicesReady,
      },
      {
        key: 'equipmentTypeId',
        value: params.equipmentTypeId,
        options: typeOptions,
        ready: typesEnabled && typesReady,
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
     * «Только повторные» — ОТБОР, а не очередь-пресет (Р10 плана повторов): пресетом стоит то, с
     * чего начинают день и что кто-то обязан разобрать, а повтор ничьей работы не назначает и
     * ничего не запускает (Р9) — с ним приходят к уже открытому списку.
     *
     * ПОКАЗЫВАЕТСЯ, ПОКА ПРИЗНАК ВКЛЮЧЁН (§10.2, п. 4): строка с полем `repeat` означает, что окно
     * задано и сервер считал; нет таких строк — признак выключен либо на странице одни расходники,
     * и переключатель, ничего не меняющий, обещал бы работу, которой нет. Включённым отбор виден
     * всегда: набор переживает сеанс (ADR 0139), а выключенный признак отвечает пустой выдачей —
     * снять его человеку обязано быть чем.
     */
    ...(params.repeat === 'true' || rows.some((r) => r.repeat !== undefined)
      ? [
          {
            kind: 'toggle' as const,
            key: 'repeat',
            label: 'Только повторные',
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

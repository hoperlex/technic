import { Button, Space, Tooltip, Typography, type TableColumnsType } from 'antd';
import { EyeOutlined, MoreOutlined } from '@ant-design/icons';
import {
  actsAsServiceExecutor,
  participantSidesOf,
  type AuthUser,
  type Permission,
  type ServiceChatFacts,
  type ServiceExecutorAssignment,
  type ServiceRequestDto,
} from '@technic/contracts';
import { RepeatTag, statusAgeLabel, UrgentTag } from '@entities/service-request';
import { ServiceChatMark } from '@features/service-chat';
import { ActionMenuButton, actionsColumn, ExpandableCell, textColumn } from '@shared/ui';
import { rowMenuItems } from './serviceMenuPlacement';
import { ServiceStatusLineCell } from './ServiceStatusCell';
import type { ServiceMenuItem } from './serviceStatusChoices';
import {
  amountLabel,
  DocumentsCell,
  ExemptionTag,
  EquipmentCell,
  PlaceCell,
  showsAmount,
  StartWorkButton,
  AssignButton,
} from './serviceRequestCells';
import { PhoneLink } from '@entities/user-account';

/**
 * Список заявок на обслуживание: ядро колонок одно, а вопросы у ролей разные (§9.2).
 *
 * Заказчик спрашивает «что с моим принтером»: неисправность и во сколько это встало. Оператор —
 * «что требует решения»: кто исполнитель, на какую сумму и подшиты ли бумаги. Сервис — «что мне
 * делать»: где стоит техника и кому звонить. Показать всем всё нельзя: колонок набирается полтора
 * десятка, и список перестаёт читаться на любом экране.
 *
 * Вопрос «кто тянет и что требуется от меня» набора не имеет вовсе: на него отвечает общий столбец
 * состояния (Р100) — он в ядре и подписан для каждой стороны по-своему. Набор выбирается
 * **правами**, а не именем роли: оператор оргтехники — это надстройка над штабом или отделом
 * (ADR 0086), а сервис — тип контрагента (ADR 0038), и списком ролей их не описать.
 */

export interface ServiceGridView {
  customer: boolean;
  operator: boolean;
  service: boolean;
}

/**
 * Признаки заявки, ни один из которых не спрашивали.
 *
 * Колонки выбираются на ВСЮ таблицу, а стороны в контрактах делятся надвое: `operator` и `it`
 * считаются по САМОМУ СУБЪЕКТУ (код выданного набора — бизнес-профиль модуля), а `customer` и
 * `service` — по СТРОКЕ (авторство, область заказчика, назначение). Пустые признаки и оставляют в
 * ответе ровно первую половину — ту, которая на всю таблицу одна.
 *
 * Приём не выдуман здесь: им же сервер раскладывает стороны в SQL (`probeFacts` в
 * `services/service-request-chat.ts`), спрашивая контракты «а без заявки?». Другого способа задать
 * этот вопрос нет, а задать его надо — иначе набор колонок пришлось бы выводить своей формулой.
 *
 * Авторство при этом на клиенте не выводится и выводиться не может: `createdBy` в DTO нет
 * намеренно, а понадобься набору колонок сторона заказчика по строке — её берут готовой из
 * серверного `chat.participantSides`. Набору она не нужна: «показать ли колонки заказчика»
 * отвечает ПРАВО заводить заявки, а не участие в конкретной переписке.
 *
 * `userId` здесь пустой: он сравнивается только с поимённым адресатом реплики (`audienceMatches`),
 * а участие в сторонах от него не зависит.
 */
function subjectOnlyChatFacts(user: AuthUser | null): ServiceChatFacts {
  return {
    userId: user?.id ?? '',
    isAuthor: false,
    inCustomerScope: false,
    actsForAssignedService: false,
    isNamedExecutor: false,
  };
}

/**
 * «Если заявка отдана его компании — он на ней исполнитель?» Тем же вопросом список и смотрят:
 * заявку, отданную не ему, подрядчик не видит, и набор колонок у него от строки не зависит.
 *
 * Поимённая строка в пробнике пуста намеренно: сотрудник с `serviceRequests.execute` становится
 * исполнителем НА КОНКРЕТНОЙ заявке, а не вообще, — и колонки подрядчика (объект, контакт) ему
 * положены не больше, чем прежде. Признаки конкретной строки собирает `serviceExecutorAssignment`,
 * и он же отвечает за меню действий.
 */
const ASSIGNED_TO_MY_COUNTERPARTY: ServiceExecutorAssignment = {
  actsForAssignedCounterparty: true,
  isNamedExecutor: false,
};

/**
 * Whose eyes look at the list. The observer and the administrator see everything: the first exists
 * for the company-wide picture, the second holds both corridors at once — he untangles other
 * people's mistakes, and half of the answer is no use to him.
 *
 * THE SIDES ARE ASKED OF THE CONTRACTS, NOT WORKED OUT HERE (R8). The set used to be a formula of
 * three permissions of its own — a third representation of the sides next to `participantSidesOf`
 * and `actsAsServiceExecutor`, which could drift from them only silently, as a column set nobody
 * checks by eye. The mutual exclusion of the sides went with it: the `operator` side excludes the
 * contractor's operator by itself, and he has no right to create requests at all.
 *
 * THE PERMISSIONS ARE ASKED OF `can`, the portal's membership in the list the server computed (ADR
 * 0223), including the one `actsAsServiceExecutor` needs. `user` supplies what is not a permission:
 * the counterparty type and the grant codes that identify the module's profile (profiles plan, R9).
 * The answer can differ from a sum of permissions only on a set assembled by hand, where «Ведение»
 * permissions were granted without its code, and there the code gives the right answer.
 */
export function serviceGridView(
  user: AuthUser | null,
  can: (permission: Permission) => boolean,
): ServiceGridView {
  const executor = actsAsServiceExecutor(user, ASSIGNED_TO_MY_COUNTERPARTY, can);
  // Both sides that lead the module get one column set: «Ведение» (`operator`) distributes and
  // accepts, the IT service (`it`) decides «repair or replace», and both read the list with one
  // question — «what needs a decision». The sides are asked whole: they are identified by codes of
  // different grants (profiles plan, R9), and the IT service does not fit under `operator`.
  const sides = participantSidesOf(user, subjectOnlyChatFacts(user));
  const operator = sides.includes('operator') || sides.includes('it');
  // The customer is the right to create requests, not a side of a conversation: the «Описание» and
  // «Сумма» columns answer «what is up with my printer», and participation in one request cannot.
  const customer = can('serviceRequests.create');
  // «Everything» has two different reasons with one answer: no side at all (an observer with
  // company-wide reading) or two sides at once (an administrator leads the module and writes the
  // estimate).
  const everything =
    (!executor && !operator && !customer) || (operator && can('serviceRequests.estimate'));
  return {
    customer: customer || everything,
    operator: operator || everything,
    service: executor || everything,
  };
}

export interface ServiceGridOptions {
  view: ServiceGridView;
  /**
   * Чью очередь считать своей. Учётка целиком, а не прежний признак `isMine`: подпись состояния и
   * её лицо считаются одной функцией (`serviceStatusLine`, Р101), и второй вход для того же факта
   * рано или поздно разошёлся бы с текстом — заметная строка «Ждёт оператора» у того, кого и ждут.
   */
  user: AuthUser | null;
  can: (permission: Permission) => boolean;
  actions: (request: ServiceRequestDto) => ServiceMenuItem[];
  /**
   * Строки текущей страницы — набору колонок, а не только таблице (ADR 0160, Р11): показывать ли
   * столбец «Сумма», решается по выдаче ЦЕЛИКОМ. Аудитория — свойство строки, и у держателя
   * `serviceRequests.execute` без субъектного `.finance` в одной выдаче законно лежат обе:
   * назначенная заявка полная, соседняя заявка его же области — редуцированная (`showsAmount`).
   */
  requests: readonly ServiceRequestDto[];
  /**
   * Заявка, по которой идёт действие без окна (ADR 0161): её тег ждёт ответа и нажатий не
   * принимает. Признак по строке, а не общий флаг набора: тот погасил бы теги соседних заявок.
   */
  pendingId?: string | null;
  onOpen: (request: ServiceRequestDto) => void;
  /**
   * Открыть обсуждение прямо из строки (ADR 0141): метка непрочитанного у номера ведёт в него, а
   * не в карточку. Окно при этом принадлежит набору окон СТРАНИЦЫ, а не карточки: карточка здесь
   * не открыта, и вкладывать переписку некуда.
   */
  onChat: (request: ServiceRequestDto) => void;
}

export function serviceRequestColumns(
  opts: ServiceGridOptions,
): TableColumnsType<ServiceRequestDto> {
  const { view } = opts;
  return [
    {
      key: 'num',
      title: '№',
      dataIndex: 'displayNumber',
      width: 130,
      sorter: true,
      render: (_v: unknown, r: ServiceRequestDto) => (
        <div style={{ lineHeight: 1.35 }}>
          <Space size={4} wrap>
            <span>{r.displayNumber}</span>
            {/* Срочность — у номера, а не в отдельной колонке: список читают слева направо, и
                признак, ради которого заявку берут вне очереди, обязан попасться первым. */}
            {r.isUrgent && <UrgentTag reason={r.urgencyReason} />}
            {/* «+N по аппарату» sits there too (ADR 0259): the mark is read together with the
                number, and by it a request is taken into a talk with the contractor. It starts
                nothing — no urgency, no mail; a person decides after opening the neighbours. */}
            <RepeatTag repeat={r.repeat} />
            {/* Непрочитанное обсуждение — там же и по той же причине: колонки с текстом реплик в
                списке нет вовсе (решение опроса), и метка у номера — единственное место, где
                видно, что по заявке написали. */}
            <ServiceChatMark request={r} onOpen={opts.onChat} />
            {/* «Без согласования» — там же, а не в столбце «Сумма» (Р13 плана освобождения от
                подписи): столбец денег виден не всякому и не на всяком наборе колонок, а тег
                обязан попадаться на глаза каждому, кто ведёт заявки. Рядом с номером — потому что
                по номеру заявку и берут в разговор с подрядчиком. */}
            <ExemptionTag request={r} />
          </Space>
          {/* Строкой ниже, а не следом за номером: `Space` и текст оба строчные, и без блока
              подпись приклеивается к номеру вплотную — «СО-10завёл Иванов». */}
          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
            завёл {r.createdByName}
          </Typography.Text>
        </div>
      ),
    },
    // Один столбец на все три вопроса — «где заявка», «кто тянет», «что требуется от меня»
    // (Р100). Прежние соседние «Ждёт» и «От вас требуется» говорили об одном и том же, а
    // читались как три разных факта.
    {
      key: 'status',
      title: 'Статус',
      dataIndex: 'status',
      width: 230,
      sorter: true,
      // Сам тег — вход в ход заявки (ADR 0161): переходы отбираются из набора действий строки, и
      // второй карты правил у портала не появляется. Разметка ячейки живёт своим модулем.
      render: (_v: unknown, r: ServiceRequestDto) => (
        <ServiceStatusLineCell
          request={r}
          items={opts.actions(r)}
          pending={opts.pendingId === r.id}
          user={opts.user}
          can={opts.can}
        />
      ),
    },
    // No loupe on this column: the list has one search — the «Что ищем?» box above the table (ADR 0252).
    // A loupe here would promise a search by the unit alone while the server searches wider, and two
    // doors into one parameter would erase each other on every sort.
    textColumn<ServiceRequestDto>({
      key: 'equipment',
      title: 'Техника',
      dataIndex: 'equipment',
      searchable: false,
      width: 260,
      // Гарантия приезжает внутри самой строки (Ф3), и ячейке больше нечего передавать: срок лежит
      // в блоке предмета, а у заявки без аппарата блока нет вовсе — спрашивать не у чего.
      render: (_v, r) => <EquipmentCell request={r} />,
    }),
    // Объект — колонка ядра, а не набора сервиса (Р57). До этого её видел только исполнитель, и
    // заказчик с оператором отвечали на вопрос «где стоит аппарат», открывая карточку: у отдела
    // заявки бывают на разных площадках, а у оператора — на всех сразу.
    {
      key: 'object',
      title: 'Объект',
      dataIndex: 'object',
      width: 200,
      sorter: true,
      // Ячейка отдельным модулем: у заявки без аппарата верхнюю строку занимает отдел-заказчик, и
      // объяснение этому длиннее самой разметки (Р8).
      render: (_v: unknown, r: ServiceRequestDto) => <PlaceCell request={r} />,
    },
    ...(view.customer
      ? [
          {
            key: 'description',
            // Заголовок общий на оба вида и равен подписи поля в форме (Р2): заказчик просит
            // единообразия, кинд-зависимость Р17 ADR 0145 отменена вместе с «Что случилось».
            title: 'Описание',
            dataIndex: 'description',
            width: 240,
            render: (_v: unknown, r: ServiceRequestDto) => (
              // Описание длинное и читают его не всегда: свёрнутая ячейка не растит строку списка.
              <ExpandableCell>{r.description}</ExpandableCell>
            ),
          },
        ]
      : []),
    ...(view.operator
      ? [
          {
            key: 'service',
            // Колонка называет обоих исполнителей: с волны В6 их два слоя — сервисная компания
            // целиком и свои сотрудники поимённо (Н5). Прежнее «Сервис» показывало половину, и у
            // заявки, которую чинит свой сисадмин, столбец читался как «никто не назначен».
            title: 'Исполнители',
            dataIndex: 'service',
            width: 220,
            // Сортировка осталась по контрагенту — среди полей сортировки контракта поимённых нет,
            // и сортируемый заголовок обещал бы порядок, на который сервер ответит 400.
            sorter: true,
            render: (_v: unknown, r: ServiceRequestDto) => {
              const named = r.executors.map((e) => e.name);
              if (!r.service && named.length === 0) {
                return <Typography.Text type="secondary">не назначены</Typography.Text>;
              }
              return (
                <>
                  {r.service?.name}
                  {r.service && named.length > 0 && <br />}
                  {named.length > 0 && (
                    <Typography.Text type={r.service ? 'secondary' : undefined}>
                      {named.join(', ')}
                    </Typography.Text>
                  )}
                </>
              );
            },
          },
        ]
      : []),
    ...((view.customer || view.operator) && showsAmount(opts.requests)
      ? [
          {
            key: 'amount',
            title: 'Сумма',
            dataIndex: 'estimatedTotalAmount',
            width: 140,
            align: 'right' as const,
            render: (_v: unknown, r: ServiceRequestDto) => {
              // Редуцированная строка молчит целиком, а не рисует прочерк: пустая ячейка ничего не
              // утверждает, а «—» утверждало бы, что сметы у заявки нет (ADR 0160, Р11).
              const label = amountLabel(r);
              if (!label) return null;
              return (
                <div style={{ lineHeight: 1.35 }}>
                  <div>{label.value}</div>
                  {label.hint && (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {label.hint}
                    </Typography.Text>
                  )}
                </div>
              );
            },
          },
        ]
      : []),
    ...(view.operator
      ? [
          {
            key: 'documents',
            title: 'Документы',
            dataIndex: 'files',
            width: 170,
            render: (_v: unknown, r: ServiceRequestDto) => <DocumentsCell request={r} />,
          },
        ]
      : []),
    ...(view.service
      ? [
          {
            key: 'contact',
            title: 'Заявитель',
            dataIndex: 'responsibleName',
            width: 180,
            render: (_v: unknown, r: ServiceRequestDto) => (
              <div style={{ lineHeight: 1.35 }}>
                <div>{r.responsibleName || '—'}</div>
                {/* Номер ссылкой `tel:`: по контакту в списке именно звонят (ADR 0066). */}
                {r.responsiblePhone && <PhoneLink phone={r.responsiblePhone} />}
              </div>
            ),
          },
        ]
      : []),
    {
      key: 'statusChangedAt',
      // Не «В статусе» (Р4): меряется возраст ТЕКУЩЕГО ОЖИДАНИЯ — назначение, предъявление объёма
      // работ и согласование статуса не меняют, а ожидание начинают заново. Так же подписан тег.
      title: 'Ждёт',
      dataIndex: 'statusChangedAt',
      width: 120,
      sorter: true,
      render: (_v: unknown, r: ServiceRequestDto) => statusAgeLabel(r.statusChangedAt),
    },
    actionsColumn<ServiceRequestDto>((r) => {
      const all = opts.actions(r);
      const items = rowMenuItems(all);
      return (
        <Space size={4}>
          {/* «Принять в работу» и назначение — быстрыми кнопками (Р6, ADR 0162): пункты берутся
              готовыми, доступность считает набор действий. */}
          <StartWorkButton item={all.find((item) => item.key === 'start')} />
          <AssignButton item={all.find((item) => item.key === 'assign')} />
          <Tooltip title="Открыть карточку">
            <Button
              size="small"
              icon={<EyeOutlined />}
              aria-label="Открыть карточку"
              onClick={() => opts.onOpen(r)}
            />
          </Tooltip>
          {items.length > 0 && (
            // Действий бывает четыре и больше — иконками они заняли бы полстроки. Триггер общий с
            // карточкой: он же собирает пункты и возвращает фокус после закрытия (ADR 0162).
            <ActionMenuButton
              items={items}
              size="small"
              icon={<MoreOutlined />}
              ariaLabel="Действия"
            />
          )}
        </Space>
      );
    }, 110),
  ];
}

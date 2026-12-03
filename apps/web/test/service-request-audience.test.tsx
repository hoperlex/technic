import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { permissionsFor, type AuthUser, type ServiceRequestDto } from '@technic/contracts';
import { json, mockHttp } from './http';
import { renderWithUser } from './render';
import { emptyList, list } from './factories/common';
import {
  serviceCustomer,
  serviceExecutor,
  serviceGlobalRequester,
  serviceOperator,
  serviceRequest,
  serviceRequestFile,
} from './factories/service';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import { RequestsTab } from '../src/pages/service/RequestsTab';
import { ServiceRequestDocuments } from '../src/pages/service/ServiceRequestDocuments';
import { ServiceRequestViewModal } from '../src/pages/service/ServiceRequestViewModal';

/**
 * Карточка и список заявки на обслуживание по аудиториям (ADR 0160, §7.4 плана
 * `docs/office-equipment-requester-card-plan.md`): заявителю не видно денег.
 *
 * ГЛАВНОЕ, ЧТО ЗДЕСЬ ПРОВЕРЯЕТСЯ, — ЧТО ПОРТАЛ ЧИТАЕТ `audience` ИЗ DTO, А НЕ СЧИТАЕТ ЕЁ САМ.
 * Поэтому фикстуры описывают ответ сервера ЦЕЛИКОМ, вместе с уже применённой проекцией: у заявителя
 * `items` пусты, суммы обнулены, а в `files` нет ни акта, ни счёта. Опиши тест «ту же заявку, но с
 * другой учёткой», он проверял бы не разграничение, а собственную формулу прав — ровно ту вторую
 * карту правил, которой в портале быть не должно.
 *
 * Отсюда же и пары сценариев: каждая проверка «заявителю не видно» стоит рядом с проверкой «ведению
 * видно» на ТЕХ ЖЕ данных. Одиночная проверка отсутствия зелена и на сломанном экране, который не
 * показывает ничего никому.
 *
 * Смешанная выдача (последний блок) — не выдуманный случай, а следствие решения 1 ADR: назначение
 * открывает внутреннему исполнителю деньги ровно одной заявки, и в одной странице у него законно
 * лежат обе аудитории. Столбец при этом один на таблицу — и именно на этом стыке портал легче
 * всего заставить соврать прочерком.
 */

const SERVICE = { id: 'cp-1', name: 'КопиЛайт' };

/**
 * Внутренний исполнитель БЕЗ субъектного `serviceRequests.finance`: заказчик своей площадки, которому
 * выдали право вести работы. Набора `office_equipment_executor` в каталоге ещё нет (он предмет плана
 * профилей), поэтому право дописывается прямо в список учётки — портал спрашивает список, а не
 * выводит его из роли (ADR 0106). Аудиторию его строк это никак не меняет: её считает сервер, и
 * тест только описывает, что тот прислал.
 */
const INHOUSE_EXECUTOR: AuthUser = serviceCustomer({
  permissions: [
    ...permissionsFor({ role: 'shtab', counterpartyType: null, addons: [] }),
    'serviceRequests.execute',
  ],
});

/**
 * Закрытая заявка сервисного ремонта: смета, факт по акту и подшитая фотография. Именно такую и
 * режет проекция — на заявке без денег разница между аудиториями не видна вовсе.
 *
 * Закрывающего документа у неё нет намеренно: на этом состоянии и держится плашка «нужен
 * закрывающий документ» (Р12), которую заявителю показывать нельзя.
 */
function repair(over: Partial<ServiceRequestDto> = {}): ServiceRequestDto {
  return serviceRequest({
    status: 'done',
    service: { ...SERVICE },
    files: [serviceRequestFile('attachment')],
    ...over,
  });
}

/** Как эту заявку видит «Ведение»: карточка полная. */
const FINANCE = repair({
  audience: 'finance',
  estimateRevision: 1,
  estimateSubmittedAt: '2026-08-06T09:00:00.000Z',
  estimatedTotalAmount: 7100,
  items: [
    {
      id: 'sri-1',
      kind: 'part',
      name: 'Ролик подачи',
      quantity: 1,
      unitPrice: 1800,
      amount: 1800,
      performed: true,
      actualQuantity: 1,
      actualAmount: 1800,
      warrantyMonths: null,
      warrantyUntil: null,
      warrantyUntilManual: false,
    },
  ],
  completion: {
    completedAt: '2026-08-14T12:00:00.000Z',
    totalAmount: 7100,
    adjustmentAmount: null,
    adjustmentReason: '',
  },
});

/**
 * Та же заявка глазами заявителя — ровно то, что отдаёт сервер после проекции (Р4): состав работ и
 * суммы обнулены, дата закрытия оставлена («работы закрыты 14 августа» — не деньги, а факт,
 * которого он ждёт).
 */
const REQUESTER = repair({
  audience: 'requester',
  estimateRevision: 0,
  estimateSubmittedAt: null,
  estimatedTotalAmount: null,
  items: [],
  completion: {
    completedAt: '2026-08-14T12:00:00.000Z',
    totalAmount: null,
    adjustmentAmount: null,
    adjustmentReason: '',
  },
});

/** Соседняя заявка той же площадки — вторая строка смешанной выдачи исполнителя. */
const NEIGHBOUR = repair({
  id: 'sr-2',
  num: 15,
  displayNumber: 'СО-15',
  audience: 'requester',
  completion: {
    completedAt: '2026-08-14T12:00:00.000Z',
    totalAmount: null,
    adjustmentAmount: null,
    adjustmentReason: '',
  },
});

/**
 * Та же заявка, но заведённая смотрящим (план профилей оргтехники, Р6).
 *
 * Авторство выражено `customer` в сводке обсуждения, и другого способа у портала нет:
 * `ServiceRequestDto` не отдаёт `createdBy` (решение §7.4), а участие со стороны заказчика сервер
 * считает строго автором — той же строкой, по которой судит страж изменяющих ручек.
 */
function authoredBy(request: ServiceRequestDto): ServiceRequestDto {
  return { ...request, chat: { ...request.chat, canWrite: true, participantSides: ['customer'] } };
}

// ── Карточка ───────────────────────────────────────────────────────────────

function renderCard(request: ServiceRequestDto, user: AuthUser): void {
  mockHttp({
    'GET /service-requests/:id': () => json(request),
    'GET /service-requests/:id/history': () => json([]),
  });
  renderWithUser(<ServiceRequestViewModal request={request} onClose={() => {}} />, { user });
}

/** Подписи вкладок карточки — по ним и виден её состав. */
function tabNames(): string[] {
  return screen.getAllByRole('tab').map((tab) => tab.textContent ?? '');
}

describe('вкладка «Объём работ» снята у всех аудиторий (ADR 0257, раздел 3)', () => {
  it('заявителю вкладок три, и подписи «Объём работ» нет нигде в разметке', async () => {
    renderCard(REQUESTER, serviceCustomer());
    await screen.findByRole('tab', { name: 'Заявка' });

    expect(tabNames()).toEqual(['Заявка', 'Документы', 'История']);
    // Не построена, а не «спрятана стилем»: спрятанная осталась бы в разметке вместе с подписью и
    // содержимым, и проверка на видимость зеленела бы на карточке, из которой суммы всё равно
    // вычитываются. Поэтому ищется вообще любое вхождение подписи, а не только вкладка.
    expect(screen.queryByRole('tab', { name: 'Объём работ' })).toBeNull();
    expect(screen.queryAllByText('Объём работ')).toHaveLength(0);
    // The read-only summary is for the finance audience only: the requester's response has no
    // money, and the heading would stand over nothing.
    expect(screen.queryByText('Объём работ и акт')).toBeNull();
  });

  it('«Ведению» по той же заявке с ревизией от прежнего цикла — те же три вкладки', async () => {
    renderCard(FINANCE, serviceOperator());
    await screen.findByRole('tab', { name: 'Заявка' });

    // Строки старой сметы лежат в ответе (`items`, ревизия 1). Вкладки под них нет — в ней нечего
    // нажать, — но «Ведению» они доступны на чтение сводкой внутри «Заявки»: свёрнутыми, пока
    // панель не раскрыта (ADR 0257, раздел 3, решение 1; решение владельца от 03.12.2026).
    expect(tabNames()).toEqual(['Заявка', 'Документы', 'История']);
    expect(screen.queryByRole('tab', { name: 'Объём работ' })).toBeNull();
    expect(await screen.findByText('Объём работ и акт')).toBeDefined();
    expect(screen.getByText('Строки объёма работ (1)')).toBeDefined();
    expect(screen.queryByText('Ролик подачи')).toBeNull();
  });
});

// ── Заявка на расходники у подрядчика (Р7) ────────────────────────────────────

/** The card of a consumables request as «Ведение» reads it: the composition and a document. */
const CONSUMABLES_FULL = serviceRequest({
  kind: 'consumable',
  status: 'in_work',
  service: { ...SERVICE },
  audience: 'finance',
  consumables: [
    {
      id: 'line-1',
      consumableId: 'c-1',
      code: 'RC201',
      name: 'Тонер Ricoh 201',
      color: null,
      requestedQuantity: 2,
      issuedQuantity: null,
      issueNote: '',
    },
  ],
  files: [serviceRequestFile('attachment')],
});

/** The same request as the SERVER answers the contractor: the composition and the documents are cut. */
const CONSUMABLES_CUT = { ...CONSUMABLES_FULL, consumables: [], files: [] };

describe('заявка на расходники у подрядчика: вкладок две (Р7)', () => {
  it('подрядчику без расходников и без документов: «Заявка» и «История»', async () => {
    renderCard(CONSUMABLES_CUT, serviceExecutor());
    await screen.findByRole('tab', { name: 'Заявка' });

    expect(tabNames()).toEqual(['Заявка', 'История']);
    expect(screen.queryByRole('tab', { name: 'Расходники' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Документы' })).toBeNull();
  });

  it('вкладка следствие правила, а не его замена: полный ответ подрядчику вкладок не строит', async () => {
    // A server that forgot the cut must not be repaired by markup — but the portal does not draw
    // the tabs the rule closes either, and the nomenclature never reaches the page.
    renderCard(CONSUMABLES_FULL, serviceExecutor());
    await screen.findByRole('tab', { name: 'Заявка' });

    expect(tabNames()).toEqual(['Заявка', 'История']);
    expect(screen.queryByText('Тонер Ricoh 201')).toBeNull();
  });

  it('«Ведению» по той же заявке — «Расходники» и «Документы» на месте, состав виден', async () => {
    renderCard(CONSUMABLES_FULL, serviceOperator());
    await screen.findByRole('tab', { name: 'Заявка' });

    expect(tabNames()).toEqual(['Заявка', 'Расходники', 'Документы', 'История']);
    fireEvent.click(screen.getByRole('tab', { name: 'Расходники' }));
    expect(await screen.findByText('Тонер Ricoh 201')).toBeDefined();
  });

  it('контроль: ремонт того же подрядчика вкладок не теряет', async () => {
    renderCard(repair({ audience: 'finance' }), serviceExecutor());
    await screen.findByRole('tab', { name: 'Заявка' });

    expect(tabNames()).toContain('Документы');
  });
});

// ── Документы ──────────────────────────────────────────────────────────────

/**
 * Вкладка документов рендерится отдельно от карточки: проверяются форма подшивки и плашка, а
 * прокликивание вкладок к этому ничего не добавляет — состав видов и так решает одна функция.
 */
function renderDocuments(request: ServiceRequestDto, user: AuthUser): void {
  mockHttp({});
  renderWithUser(<ServiceRequestDocuments request={request} />, { user });
}

/**
 * Виды, предлагаемые формой подшивки: подписи вариантов её единственного списка.
 *
 * Список открывается ОДНИМ нажатием, а ожидание стоит после него: `mouseDown` по полю antd
 * переключает выпадашку, и повторённый внутри `waitFor` он закрывал бы её обратно через раз.
 */
async function attachKinds(): Promise<string[]> {
  // Поле у формы одно и подписи не имеет: подпись ему заменяет сам выбранный вид, поэтому
  // общий помощник `openSelectOptions` (он ищет поле по `label`) здесь не годится.
  const select = document.querySelector('.ant-select');
  if (!select) throw new Error('формы подшивки на экране нет');
  fireEvent.mouseDown(select);
  return await waitFor(() => {
    const options = [...document.querySelectorAll('.ant-select-item-option-content')];
    if (options.length === 0) throw new Error('список видов документа не открылся');
    return options.map((option) => option.textContent ?? '');
  });
}

describe('подшивка документа и отсутствие плашки закрывающего документа (§7.4.3, ADR 0257)', () => {
  it('заявителю предлагается единственный вид «Вложение», плашки нет', async () => {
    renderDocuments(REQUESTER, serviceCustomer());
    await screen.findByRole('button', { name: /Подшить документ/ });

    // Виды считает контракт (`attachableServiceFileKinds`), а не своя копия правила: расхождение
    // означало бы вид, на котором человек получает отказ после выбора.
    expect(await attachKinds()).toEqual(['Вложение']);
    // No plate for anyone since ADR 0257; for the requester it would also have lied: the act may
    // have been attached a week ago, and the cut list of his files cannot show it (Р12).
    expect(screen.queryByText(/Нужен один из документов/)).toBeNull();
  });

  it('«Ведению» на той же заявке — все виды документа, плашки о недостающей бумаге нет', async () => {
    renderDocuments(FINANCE, serviceOperator());
    await screen.findByRole('button', { name: /Подшить документ/ });

    expect(await attachKinds()).toEqual(['Вложение', 'Акт', 'Счёт', 'Гарантийный талон']);
    // The closing document is nobody's duty any more (ADR 0257): no plate even for the one who led
    // the queue «Ожидаются документы».
    expect(screen.queryByText(/Нужен один из документов/)).toBeNull();
  });

  /**
   * ФИНАНСОВАЯ АУДИТОРИЯ БЕЗ СТОРОНЫ — вторая половина того же вопроса (план аудита исполнителей,
   * Р3). Заявка ТА ЖЕ, что у «Ведения», и аудитория та же — `finance`: сервер прислал её полной,
   * потому что деньги этому читателю открыты (у ИТ-службы `serviceRequests.finance` сквозной).
   * Стороны при этом нет: заявка назначена подрядчику, поимённо человек в ней не значится, а
   * `serviceRequests.status` ИТ-службе не выдают.
   *
   * Форма обязана предложить ему одно «Вложение». Предложи она акт — кнопка вела бы в 403: сервер
   * спрашивает ту же функцию контрактов (`canAttachServiceFile`), и разойтись им негде.
   */
  it('держателю finance без стороны предлагается одно «Вложение»', async () => {
    renderDocuments(FINANCE, INHOUSE_EXECUTOR);
    await screen.findByRole('button', { name: /Подшить документ/ });

    expect(await attachKinds()).toEqual(['Вложение']);
  });

  /**
   * ДЕРЖАТЕЛЬ НАБОРА «ЗАЯВИТЕЛЬ» БЕЗ ОСИ — четвёртая половина того же вопроса (план профилей
   * оргтехники, Р6). Виды документа тут ни при чём: заявка ему ВИДНА (чтение у роли без оси
   * глобально), и `attachableServiceFileKinds` предложил бы «Вложение» на любой строке компании.
   * Отсекает чужую строку страж авторства — тот же предикат контрактов, каким сервер стережёт общий
   * вход изменяющих ручек, — и признак авторства портал берёт из сводки обсуждения.
   *
   * Обе стороны проверяются на ОДНОЙ заявке, различающейся ровно этим признаком: одиночная проверка
   * отсутствия зелена и на экране, который не показывает формы никому.
   */
  it('держателю набора «Заявитель» без оси на чужой заявке формы подшивки нет', async () => {
    renderDocuments(REQUESTER, serviceGlobalRequester());

    // Сама вкладка при этом жива: файл видно, снять его нечем — «нет формы» не значит «нет вкладки».
    expect(await screen.findByText(/Вложение/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Подшить документ/ })).toBeNull();
  });

  it('на своей заявке форма подшивки у него есть', async () => {
    renderDocuments(authoredBy(REQUESTER), serviceGlobalRequester());

    expect(await screen.findByRole('button', { name: /Подшить документ/ })).toBeTruthy();
    expect(await attachKinds()).toEqual(['Вложение']);
  });
});

// ── Список ─────────────────────────────────────────────────────────────────

function renderTab(items: ServiceRequestDto[], user: AuthUser, viewport?: Viewport): void {
  mockHttp({
    'GET /service-requests': () => json(list(items)),
    'GET /objects': () => json(emptyList()),
    'GET /departments': () => json(emptyList()),
    'GET /counterparties': () => json(emptyList()),
    'GET /office-equipment': () => json(emptyList()),
    'GET /office-equipment-types': () => json(emptyList()),
  });
  renderWithUser(<RequestsTab />, { user, viewport });
}

/** Заголовки столбцов таблицы — по ним и видно, есть ли «Сумма». */
function headers(): string[] {
  return [...document.querySelectorAll('.ant-table-thead th')].map((th) => th.textContent ?? '');
}

/**
 * Текст ячейки «Сумма» у строки заявки; `null` — столбца нет вовсе.
 *
 * Считается по номеру столбца, а не поиском текста: пустая ячейка текста не имеет по определению,
 * и отличить её от «столбца нет» иначе нечем — а это и есть проверяемая разница.
 */
function amountCell(displayNumber: string): string | null {
  const index = headers().indexOf('Сумма');
  if (index < 0) return null;
  const row = [...document.querySelectorAll('.ant-table-tbody tr.ant-table-row')].find((tr) =>
    tr.textContent?.includes(displayNumber),
  );
  if (!row) throw new Error(`строки ${displayNumber} в списке нет`);
  return row.querySelectorAll('td')[index]?.textContent ?? '';
}

describe('столбец «Сумма» и денежная строка карточки (§7.4.4, §7.4.6)', () => {
  it('у заявителя столбца нет вовсе', async () => {
    renderTab([REQUESTER], serviceCustomer());
    await screen.findByText('СО-14');

    expect(headers()).not.toContain('Сумма');
  });

  it('у «Ведения» столбец на месте и показывает итог по акту', async () => {
    renderTab([FINANCE], serviceOperator());
    await screen.findByText('СО-14');

    expect(headers()).toContain('Сумма');
    expect(amountCell('СО-14')).toMatch(/7\s?100,00/);
  });

  it('на телефоне денежной строки у заявителя нет', async () => {
    renderTab([REQUESTER], serviceCustomer(), MOBILE_VIEWPORT);
    await screen.findByText('СО-14');

    // Столбцов у карточки нет, ровнять между строками нечего: денежная строка решается аудиторией
    // самой заявки — редуцированная просто не показывает её, как не показывает заявка без сметы.
    expect(document.querySelector('.ant-table')).toBeNull();
    expect(screen.queryByText(/7\s?100,00/)).toBeNull();
  });

  it('на телефоне у «Ведения» денежная строка на месте', async () => {
    renderTab([FINANCE], serviceOperator(), MOBILE_VIEWPORT);

    expect(await screen.findByText(/7\s?100,00 ₽ по акту/)).toBeDefined();
  });

  it('в смешанной выдаче исполнителя столбец стабилен, а редуцированная строка молчит', async () => {
    renderTab([FINANCE, NEIGHBOUR], INHOUSE_EXECUTOR);
    await screen.findByText('СО-15');

    // Хоть одна финансовая строка — и столбец есть: снимать его из-за соседней редуцированной
    // значило бы прятать деньги назначенной заявки, которые исполнителю положены.
    expect(headers()).toContain('Сумма');
    expect(amountCell('СО-14')).toMatch(/7\s?100,00/);
    // Пусто, а не прочерк: «—» утверждало бы, что сметы у соседней заявки нет, — а она есть, просто
    // не для этого читателя (ADR 0160, решение 9).
    expect(amountCell('СО-15')).toBe('');
  });
});

describe('отбор «Ожидаются документы» ушёл из портала (§7.4.5, ADR 0252)', () => {
  // The queue and its toggle were removed from the list (ADR 0252, decision 6), so a reader of any
  // audience must see neither. Both audiences are pinned on the same data: a test for the requester
  // alone would stay green on a list that dropped the toggle only for him.
  it('заявителю не показывается ни отбором, ни очередью', async () => {
    renderTab([REQUESTER], serviceCustomer());
    await screen.findByText('СО-14');

    expect(screen.queryByText('Ожидаются документы')).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Ожидаются документы' })).toBeNull();
  });

  it('«Ведению» его тоже нет: ни галочки, ни очереди', async () => {
    renderTab([FINANCE], serviceOperator());
    await screen.findByText('СО-14');

    expect(screen.queryByRole('checkbox', { name: 'Ожидаются документы' })).toBeNull();
    expect(
      document.querySelector('.ant-segmented-item-label[title="Ожидаются документы"]'),
    ).toBeNull();
    expect(screen.queryByText('Ожидаются документы')).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type {
  AuthUser,
  ServiceRequestDto,
  ServiceRequestEstimateExemptionDto,
} from '@technic/contracts';
import { json, mockHttp, type HttpMock, type RouteMap } from './http';
import { renderWithUser } from './render';
import { emptyList, list } from './factories/common';
import {
  assignedServiceRequest,
  autoAcceptedServiceRequest,
  estimatePendingServiceRequest,
  heldServiceRequest,
  serviceCustomer,
  serviceExecutor,
  serviceInHouseExecutor,
  serviceOperator,
  serviceRequest,
  serviceRequestFile,
} from './factories/service';
import { objectDto, operator } from './factories/waste';
import { selectOption } from './antd';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import { RequestsTab } from '../src/pages/service/RequestsTab';

/**
 * Список заявок на обслуживание оргтехники (ADR 0085): ролевые наборы колонок, объединённый
 * столбец состояния и действия, построенные из коридора переходов.
 *
 * Проверяется именно связка «субъект → коридор → кнопка». Ошибка здесь тестом не падает: у
 * оператора появляется действие исполнителя (кнопка, ведущая в 403), а у исполнителя пропадает
 * его собственный шаг — и обнаруживают это люди, а не сборка. Субъекта два, потому что коридоров
 * три и различают их не роли: оператор оргтехники — надстройка над штабом (ADR 0086), сервис —
 * тип контрагента (ADR 0038).
 */

const OPERATOR: AuthUser = serviceOperator();
const EXECUTOR: AuthUser = serviceExecutor();
/** Свой сисадмин: ходы исполнителя ему открывает поимённая строка, а не право (Н5). */
const IN_HOUSE: AuthUser = serviceInHouseExecutor();
/** Заказчик: тот же штаб, но без надстройки — шага в цикле у него нет вовсе (Р102). */
const CUSTOMER: AuthUser = serviceCustomer();

function renderTab(
  user: AuthUser,
  items: ServiceRequestDto[],
  over: RouteMap = {},
  viewport?: Viewport,
): HttpMock {
  const http = mockHttp({
    'GET /service-requests': () => json(list(items)),
    // Справочники фильтров: объекты и отделы видны обеим сторонам, типы оргтехники — только тому,
    // у кого есть право справочника (сервису он закрыт, Р7).
    'GET /objects': () => json(list([objectDto()])),
    'GET /departments': () => json(emptyList()),
    'GET /counterparties': () => json(emptyList()),
    /*
     * Сам перечень единиц список заявок больше не спрашивает: колонка «Гарантия» питается строкой
     * заявки (Ф3). Маршрут оставлен в моках НАМЕРЕННО — им проверяется, что запроса нет: пропади
     * мок, забытое обращение падало бы «незамоканным запросом», то есть по другой причине и с
     * другим текстом, а счётчик `countOf` показывал бы ноль в обоих случаях.
     */
    'GET /office-equipment': () => json(emptyList()),
    'GET /office-equipment-types': () => json(emptyList()),
    // Кандидаты в поимённые исполнители: их спрашивает окно назначения, и спрашивает по праву
    // НАЗНАЧЕНИЯ — то есть у всякого, кто это окно открывает. Прежде запрос гейтился на
    // `users.manage`, которого у «Ведения» нет, и до сети дело не доходило вовсе; маршрут
    // появился в моках вместе с починкой того гейта. Пустой список здесь намеренно: эти случаи
    // про тело запроса и про слои «сотрудник / контрагент», а не про состав выпадающего списка.
    'GET /service-requests/executor-candidates': () => json(emptyList()),
    ...over,
  });
  renderWithUser(<RequestsTab />, { user, viewport });
  return http;
}

/** Меню действий строки: на десктопе оно за кнопкой «Действия» в колонке действий. */
async function openRowActions(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: 'Действия' }));
}

/** Подписи пунктов меню строки — по ним и видно, что заявке разрешено (Р110). */
async function rowActionLabels(): Promise<string[]> {
  await openRowActions();
  const menu = await waitFor(() => {
    const found = document.querySelector('.ant-dropdown-menu');
    if (!found) throw new Error('меню действий не открылось');
    return found;
  });
  return [...menu.querySelectorAll('.ant-dropdown-menu-title-content')].map(
    (el) => el.textContent ?? '',
  );
}

/**
 * Есть ли на экране такой текст. Именно «есть», а не «ровно один»: закреплённую шапку таблицы
 * antd рисует дважды — видимой строкой и скрытой мерной, — и точный поиск падал бы на любом
 * заголовке колонки, ничего не сообщая о самой колонке.
 */
const shown = (text: string) => screen.queryAllByText(text).length > 0;

/** Заголовки открытых окон: по ним и проверяется, куда привела подпись состояния (Р117). */
function openModalTitles(): string[] {
  return [...document.querySelectorAll<HTMLElement>('.ant-modal-wrap')]
    .filter((wrap) => wrap.style.display !== 'none')
    .map((wrap) => wrap.querySelector('.ant-modal-title')?.textContent ?? '');
}

/** Ссылка ли подпись состояния: `Typography.Link` рисует `<a>`, обычный текст — `<span>`. */
const statusLink = (text: string): HTMLElement | null =>
  screen.getByText(text).closest('a') as HTMLElement | null;

describe('список заявок на обслуживание: колонки по ролям', () => {
  it.each([
    ['«Ведение»', OPERATOR],
    ['подрядчик', EXECUTOR],
  ] as const)(
    '%s: «Принудительно закрыть без документа» снято — планки документа больше нет',
    async (_who, user) => {
      // The operator override of the closing-document bar left with the bar (ADR 0257): the operator
      // closes through «Решить заявку», and nobody is asked for a paper.
      renderTab(user, [
        serviceRequest({ status: 'in_work', service: { id: 'cp-1', name: 'КопиЛайт' }, files: [] }),
      ]);
      await screen.findByText('СО-14');
      const labels = await rowActionLabels();
      expect(labels).not.toContain('Принудительно закрыть без документа');
      // Anchor: the menu did open, and «Ведение» has his own way to close.
      if (user === OPERATOR) expect(labels).toContain('Решить заявку');
    },
  );

  it('оператор видит исполнителя, документы и один столбец состояния', async () => {
    renderTab(OPERATOR, [serviceRequest()]);
    expect(await screen.findByText('СО-14')).toBeDefined();
    // Колонка называет обоих исполнителей — компанию и своих сотрудников (Н5), поэтому она уже не
    // «Сервис».
    expect(shown('Исполнители')).toBe(true);
    expect(shown('Документы')).toBe(true);
    expect(shown('Статус')).toBe(true);
    /*
     * Три колонки про одно и то же сведены в одну (Р100): прежние «Ждёт» и «От вас требуется»
     * отвечали на тот же вопрос, что и статус, а читались как три разных факта. «Срок» ушёл вместе
     * с самим полем (Р115).
     */
    expect(shown('От вас требуется')).toBe(false);
    expect(shown('Срок')).toBe(false);
    /*
     * Колонка «Ждёт» на экране есть, но это уже НЕ прежняя «кого ждут»: она меряет возраст
     * ТЕКУЩЕГО ОЖИДАНИЯ (Р4), и подписана так именно потому, что «В статусе» после Р1 неправда —
     * назначение, предъявление объёма работ и согласование ожидание начинают заново, статуса не
     * трогая. Проверяется поэтому не заголовок, а содержимое: в клетке возраст, а не сторона.
     */
    expect(shown('Ждёт')).toBe(true);
    expect(shown('Ждёт оператора')).toBe(false);
    expect(shown('В статусе')).toBe(false);
  });

  it('подрядчик видит объект, контакт и подпись «Ждёт оператора»: ход по его заявке не его', async () => {
    // «Назначенная» — это «Новая» с исполнителями (Р1, Р2): статуса `assigned` больше нет. Подрядчик
    // в портале не работает, и следующий шаг его заявки — за оператором (ADR 0257, раздел 2).
    renderTab(EXECUTOR, [assignedServiceRequest()]);
    expect(await screen.findByText('СО-14')).toBeDefined();
    expect(shown('Объект')).toBe(true);
    expect(shown('Заявитель')).toBe(true);
    // Шаг живёт второй строкой столбца состояния, а не своей колонкой: подпись одна на все стороны
    // и лицо ей меняет только префикс (Р101).
    expect(shown('Ждёт оператора')).toBe(true);
    expect(screen.queryByText(/^Вам: /)).toBeNull();
    // Сумма и документы — вопросы заказчика и оператора, исполнителю в списке они не нужны.
    expect(shown('Документы')).toBe(false);
  });
});

/**
 * Столбец состояния по строкам (§4 плана, Р100–Р102).
 *
 * Одна и та же заявка подписана трижды по-разному, и это главное в столбце: лицо меняет подпись,
 * а сам шаг остаётся тем, что задан статусом. Ошибка здесь молчалива — заметная строка «Вам: …» у
 * того, кто ждёт чужого хода, читается как требование к нему.
 */
describe('столбец состояния подписан лицом смотрящего', () => {
  // «Диагностики» больше нет (Н2): взявшаяся за работу заявка стоит в «В работе» — одно состояние
  // и у ремонта, и у расходников.
  const inWork = () => serviceRequest({ status: 'in_work' });

  it('исполнителю в «В работе» — его собственный шаг', async () => {
    renderTab(EXECUTOR, [inWork()]);
    await screen.findByText('СО-14');
    expect(shown('Вам: выполнить и закрыть работы')).toBe(true);
  });

  it('оператору та же заявка говорит, что ход не за ним', async () => {
    renderTab(OPERATOR, [inWork()]);
    await screen.findByText('СО-14');
    // «Ждёт исполнителя», а не «Ждёт сервис»: исполнителем теперь бывает и свой сотрудник (Н5).
    expect(shown('Ждёт исполнителя')).toBe(true);
    expect(shown('Вам: выполнить и закрыть работы')).toBe(false);
  });

  it('заказчику подпись всегда чужая: шага в цикле у него нет', async () => {
    // Ход за оператором, а не за сервисом: даже там, где решение принимает «своя» сторона
    // заказчика, `SERVICE_WAITING_ON` его не знает — строка остаётся серой (Р102).
    // Статус — нераспределённая «Новая»: прежняя «Согласована ИТ» мёртвая (0197), а заявок в
    // мёртвом статусе не бывает — очередь ответила бы «Ждёт оператора» по строке истории.
    renderTab(CUSTOMER, [serviceRequest()]);
    await screen.findByText('СО-14');
    expect(shown('Ждёт оператора')).toBe(true);
    expect(statusLink('Ждёт оператора')).toBeNull();
    expect(screen.queryByText(/^Вам: /)).toBeNull();
  });

  it('у принятой заявки подписи нет вовсе: ждать в ней нечего', async () => {
    renderTab(OPERATOR, [serviceRequest({ status: 'accepted' })]);
    await screen.findByText('СО-14');
    expect(screen.queryByText(/^Вам: /)).toBeNull();
    expect(shown('Закрыта')).toBe(false);
  });

  /**
   * Отложенная подписана одинаково всем: заморозку не ждёт никто (Р111), а «Отложена» без причины
   * сообщала бы факт, не отвечая, чего ждать и сколько (Р107). Три отдельных сценария, а не цикл
   * внутри одного: упавший расскажет, у какой именно стороны подпись разошлась.
   */
  const expectHeldLine = async (user: AuthUser) => {
    renderTab(user, [heldServiceRequest('diagnostics')]);
    await screen.findByText('СО-14');
    expect(shown('Отложена: ждём запчасть от поставщика')).toBe(true);
    // Ход не за смотрящим ни у кого: подпись заморозки — обычный текст (Р117).
    expect(statusLink('Отложена: ждём запчасть от поставщика')).toBeNull();
  };

  it('отложенная подписана причиной у оператора', async () => {
    await expectHeldLine(OPERATOR);
  });

  it('та же подпись у исполнителя', async () => {
    await expectHeldLine(EXECUTOR);
  });

  it('та же подпись у заказчика', async () => {
    await expectHeldLine(CUSTOMER);
  });
});

/**
 * Р117: подпись «Вам: …» ведёт туда же, куда одноимённый пункт меню.
 *
 * Проверяется не наличие ссылки, а то, что за ней открывается: действие берётся признаком
 * `primary` у пункта меню, а не второй картой «статус → окно», и разойтись с коридором оно не
 * может. Второй картой это и разошлось бы — строка звала бы к действию, которого в меню нет.
 */
/**
 * Быстрая кнопка назначения в строке (ADR 0162, Э5). Из меню строки пункт вычеркнут — вход у него
 * здесь один, и ищется он по доступному имени: подпись у кнопки та же, что была у пункта.
 */
const assignButton = (): HTMLElement | undefined =>
  [...document.querySelectorAll<HTMLElement>('button')].find((el) =>
    (el.getAttribute('aria-label') ?? '').endsWith(' исполнителей'),
  );

describe('подпись состояния ведёт в действие (Р117)', () => {
  it('«Вам: назначить исполнителей» открывает окно назначения — то же, что и пункт меню', async () => {
    renderTab(OPERATOR, [serviceRequest()]);
    await screen.findByText('СО-14');
    // Тот же ход есть в строке быстрой кнопкой: подпись обещает ровно его (из меню строки пункт
    // вычеркнут — ADR 0162, Э5).
    expect(assignButton()?.getAttribute('aria-label')).toBe('Назначить исполнителей');

    const link = statusLink('Вам: назначить исполнителей');
    expect(link).not.toBeNull();
    fireEvent.click(link!);

    // Ровно одно окно: клик по ссылке не всплывает до строки, иначе окно действия открылось бы
    // под карточкой заявки (Р117). Заголовок тот же, что и подпись пункта: исполнителей с волны В6
    // выбирают одним полем — и своих поимённо, и сервисную компанию строкой (Н5, Н6).
    await waitFor(() => expect(openModalTitles()).toEqual(['Назначить исполнителей']));
  });

  it('«Вам: принять работу» ведёт в окно приёмки, а «Ждёт документов» в столбце больше нет', async () => {
    // A contractor's request in «Решена» without any document: the paper is nobody's duty any
    // more (ADR 0257, section 2), so the line is the ordinary step of the status — to accept.
    renderTab(OPERATOR, [
      serviceRequest({ status: 'done', service: { id: 'cp-1', name: 'Сервис-Про' } }),
    ]);
    await screen.findByText('СО-14');

    expect(screen.queryByText('Вам: нужен закрывающий документ')).toBeNull();
    expect(screen.queryByText('Ждёт документов')).toBeNull();
    const link = statusLink('Вам: принять работу');
    expect(link).not.toBeNull();
    fireEvent.click(link!);

    // The second address of this step does not exist: the line leads where «Принять работу» does.
    await waitFor(() => expect(openModalTitles()).toEqual(['Принять работу СО-14']));
  });

  it('шаг без окна уходит на сервер сразу — как и одноимённый пункт меню', async () => {
    // «Ведение» and a contractor's assigned request in «Новая»: the operator takes it into work for
    // the contractor, who does not open the portal (ADR 0257). The line is found by its «Вам: »
    // prefix and not by the words after it: the wording of the step is the contracts' business and
    // is pinned there; what is pinned here is the address of the link — the same as the menu item.
    const http = renderTab(OPERATOR, [assignedServiceRequest()], {
      'PATCH /service-requests/:id/start': () => json(serviceRequest({ status: 'in_work' })),
    });
    await screen.findByText('СО-14');

    fireEvent.click(screen.getByText(/^Вам: /).closest('a')!);

    // «Принять в работу» is the one action without content: nothing to confirm, and a second
    // behaviour of the same arc would be a divergence of the line from the menu (§8 of the plan).
    await waitFor(() => expect(http.countOf('PATCH /service-requests/:id/start')).toBe(1));
    expect(openModalTitles()).toEqual([]);
  });

  it('«Вам: решить заявку» у подрядчика в работе ведёт в окно «Решена» (ADR 0257)', async () => {
    // The contractor does not work in the portal: the next step of his request is the operator's.
    renderTab(OPERATOR, [
      serviceRequest({ status: 'in_work', service: { id: 'cp-1', name: 'Сервис-Про' } }),
    ]);
    await screen.findByText('СО-14');

    const link = statusLink('Вам: решить заявку');
    expect(link).not.toBeNull();
    fireEvent.click(link!);

    await waitFor(() => expect(openModalTitles()).toEqual(['Решена: СО-14']));
  });

  it('чужой ход подписан текстом, а не ссылкой', async () => {
    renderTab(OPERATOR, [serviceRequest({ status: 'in_work' })]);
    await screen.findByText('СО-14');
    // Ход за исполнителем: у оператора пункта меню для него нет — и звать некуда.
    expect(statusLink('Ждёт исполнителя')).toBeNull();
  });
});

/**
 * Ячейка документов (Р112, Н8): чем работа закрыта и чего не хватает.
 *
 * Планка одна на всё — хватает любого закрывающего документа, — поэтому перечня недостающих видов
 * у портала больше нет: три тега «нет: акт / нет: счёт / нет: талон» читались бы как «нужны все
 * три», хотя запирает переход отсутствие сразу всех.
 *
 * Спрашивается она только у того, кому бумага **положена** (`serviceRequestNeedsClosingDocument`):
 * платят за работу внешнего сервиса, и основание платежа — документ. У инхаус-ремонта его не
 * требует ни сервер, ни автозакрытие, и красный тег на такой заявке висел бы вечно, требуя
 * бумагу, которой неоткуда взяться.
 */
describe('ячейка документов', () => {
  it('подшитые виды показаны тегами, красного среди них нет', async () => {
    renderTab(OPERATOR, [
      serviceRequest({
        status: 'done',
        files: [serviceRequestFile('act'), serviceRequestFile('invoice')],
      }),
    ]);
    await screen.findByText('СО-14');

    expect(shown('Акт')).toBe(true);
    expect(shown('Счёт')).toBe(true);
    expect(shown('нет закрывающих')).toBe(false);
  });

  it('у заявки подрядчика без единой бумаги красного тега нет: документ никому не обязателен (ADR 0257)', async () => {
    // Раньше документ был обязателен именно сервисной компании (Н8) и тег висел, пока его не
    // подошьют. Закрывающие документы сняты с цикла, и ячейка показывает только то, что подшито.
    renderTab(OPERATOR, [
      serviceRequest({ status: 'done', files: [], service: { id: 'cp-1', name: 'КопиЛайт' } }),
    ]);
    await screen.findByText('СО-14');

    expect(screen.queryByText('нет закрывающих')).toBeNull();
    expect(screen.queryByText(/^нет: /)).toBeNull();
    expect(shown('Акт')).toBe(false);
    expect(shown('Счёт')).toBe(false);
    expect(shown('Гарантийный талон')).toBe(false);
  });

  it('своему сисадмину бумага не нужна: красного тега у инхаус-ремонта нет', async () => {
    // Тот же статус и те же пустые документы, но исполнитель свой — платить некому, и требовать
    // основание платежа не с кого. Сервер такую заявку закрывает и без бумаги, а автозакрытие
    // берёт её наравне с остальными.
    renderTab(OPERATOR, [serviceRequest({ status: 'done', files: [], service: null })]);
    await screen.findByText('СО-14');

    expect(shown('нет закрывающих')).toBe(false);
  });
});

/*
 * Три сценария про визу ИТ («на „Новой“ решения ИТ не предлагают», «на смете решение ИТ предлагают»
 * и «подписанную смету ИТ второй раз не визирует») удалены целиком вместе с самой визой (Р10):
 * ручки `PATCH /:id/it-approval` нет, фичи `it-approval` нет, коридора визы нет вовсе (таблицу
 * `SERVICE_IT_TRANSITIONS` сняли вместе с уборкой мёртвого права из наборов), а пункта «Решение ИТ
 * по смете» портал не рисует ни в одном статусе. Проверять там нечего:
 * переписанные «на отсутствие пункта», они были бы зелёными при любой поломке — искали бы то, чего
 * нет в коде вовсе. Подпись под объёмом работ теперь одна, и её сторону держит
 * `canApproveServiceEstimate` — она и проверяется ниже.
 */
describe('действия ищутся предикатами, а не дугами (Р11)', () => {
  it('оператору «Новая» предлагает распределение — и ничего чужого', async () => {
    renderTab(OPERATOR, [serviceRequest()]);
    await screen.findByText('СО-14');
    // Назначение — кнопкой в строке, остальное — пунктами меню (ADR 0162, Э5).
    expect(assignButton()?.getAttribute('aria-label')).toBe('Назначить исполнителей');
    await openRowActions();
    expect(screen.getByText('Отменить заявку')).toBeDefined();
    // Шаги исполнителя оператору недоступны ни через портал, ни через сервер: их открывает факт
    // назначения, а у нераспределённой заявки назначенных нет (Р6).
    expect(screen.queryByText('Принять в работу')).toBeNull();
  });

  it('назначение видно по составу исполнителей, а не по статусу: второе — уже переназначение', async () => {
    // Заявка та же «Новая», разница только в исполнителях — и она одна меняет подпись пункта
    // (`serviceIsFirstAssignment`, Р11). Прежде на этот же вопрос отвечал статус `assigned`.
    renderTab(OPERATOR, [assignedServiceRequest()]);
    await screen.findByText('СО-14');
    // Подпись читает состав, а не статус, и она же стоит у быстрой кнопки строки.
    expect(assignButton()?.getAttribute('aria-label')).toBe('Изменить исполнителей');
    expect(await rowActionLabels()).not.toContain('Назначить исполнителей');
  });

  it('историческое предъявление переназначения не запирает: предъявлений больше нет (ADR 0257)', async () => {
    // The pending presentation used to lock the reassignment — the figures of the estimate belong to
    // the former executor. The estimate circle is retired and `canAssignServiceExecutors` lost the
    // lock, so a request that carries a leftover wait is reassigned like any other.
    renderTab(OPERATOR, [
      estimatePendingServiceRequest({
        service: { id: 'cp-1', name: 'КопиЛайт' },
        executors: [
          { userId: 'user-9', name: 'Сисадминов С. С.', assignedAt: '2026-08-05T10:00:00.000Z' },
        ],
      }),
    ]);
    await screen.findByText('СО-14');

    expect(assignButton()?.getAttribute('aria-label')).toBe('Изменить исполнителей');
  });

  it.each([1, null])(
    'согласования объёма работ нет, историческое предъявление: %s',
    async (pending) => {
      renderTab(OPERATOR, [estimatePendingServiceRequest({ estimatePendingRevision: pending })]);
      const labels = await rowActionLabels();
      expect(labels).not.toContain('Согласовать объём работ');
      expect(labels).not.toContain('Не согласовать объём работ');
    },
  );

  it('исполнителю назначенная заявка предлагает работу и отказ, но не распределение', async () => {
    renderTab(EXECUTOR, [assignedServiceRequest()]);
    await openRowActions();
    expect(await screen.findByText('Принять в работу')).toBeDefined();
    expect(screen.getByText('Отказаться от заявки')).toBeDefined();
    expect(screen.queryByText('Назначить исполнителей')).toBeNull();
    expect(screen.queryByText('Отменить заявку')).toBeNull();
  });

  /**
   * Р6: «Принять в работу» вышло из меню быстрой кнопкой прямо в строку списка — очередь
   * «назначено, но никто не взялся» жила ровно на том, что ради одного нажатия открывали меню.
   *
   * Проверяется не наличие кнопки, а её основание: рисуется она пунктом `start` набора действий,
   * и у того, кому пункт не положен, её нет вовсе. Спроси ячейка сама, кому «принять» разрешено,
   * это была бы вторая карта правил.
   */
  it('быстрая кнопка «Принять в работу» видна назначенному — и только ему', async () => {
    const http = renderTab(EXECUTOR, [assignedServiceRequest()], {
      'PATCH /service-requests/:id/start': () => json(serviceRequest({ status: 'in_work' })),
    });
    const button = await screen.findByRole('button', { name: 'Принять в работу' });

    fireEvent.click(button);
    await waitFor(() => expect(http.countOf('PATCH /service-requests/:id/start')).toBe(1));
  });

  it('«Ведению» быстрая кнопка есть: он принимает в работу за тех, кто почту читает, а портал нет (ADR 0257)', async () => {
    const http = renderTab(OPERATOR, [assignedServiceRequest()], {
      'PATCH /service-requests/:id/start': () => json(serviceRequest({ status: 'in_work' })),
    });
    const button = await screen.findByRole('button', { name: 'Принять в работу' });

    fireEvent.click(button);
    await waitFor(() => expect(http.countOf('PATCH /service-requests/:id/start')).toBe(1));
  });

  it('но нераспределённую «Ведение» в работу не берёт: её сперва назначают или решают', async () => {
    renderTab(OPERATOR, [serviceRequest()]);
    await screen.findByText('СО-14');
    expect(screen.queryByRole('button', { name: 'Принять в работу' })).toBeNull();
  });

  /*
   * Основание кнопки — назначение, а не право, и видно это на СВОЁМ сисадмине: `execute` у него
   * есть на любой заявке, а поимённой строки нет. У оператора контрагента-сервиса эта разница не
   * проверяема вовсе — портал считает его назначенным по типу контрагента
   * (`serviceExecutorAssignment`), потому что `counterpartyId` в `AuthUser` не приезжает, а
   * нераспределённую заявку сервис и не видит (`assertExecutorScope`).
   */
  it('своему сисадмину кнопка есть, когда он в исполнителях', async () => {
    renderTab(IN_HOUSE, [assignedServiceRequest()]);
    expect(await screen.findByRole('button', { name: 'Принять в работу' })).toBeDefined();
  });

  it('и пропадает, когда назначен не он: право `execute` осталось прежним', async () => {
    renderTab(IN_HOUSE, [
      assignedServiceRequest({
        executors: [
          { userId: 'user-other', name: 'Сервисов С. С.', assignedAt: '2026-08-05T10:00:00.000Z' },
        ],
      }),
    ]);
    await screen.findByText('СО-14');
    expect(screen.queryByRole('button', { name: 'Принять в работу' })).toBeNull();
  });
});

/**
 * Исполнители одним полем (Н5, Н6).
 *
 * Проверяется стык, который иначе виден только в сети: в списке лежат два вида строк — сотрудники
 * поимённо и сервисные компании, — а сервер принимает их **разными полями** одного тела. Спутай
 * портал слои, и компания уехала бы идентификатором учётки: 422 с чужим текстом вместо назначения.
 */
describe('назначение исполнителей', () => {
  it('сервисная компания уходит контрагентом, а поимённый список остаётся пустым', async () => {
    const http = renderTab(OPERATOR, [serviceRequest()], {
      'GET /counterparties': () =>
        json(list([operator({ id: 'cp-9', name: 'КопиЛайт', type: 'service' })])),
      'PUT /service-requests/:id/executors': () =>
        json({ request: assignedServiceRequest(), mail: 'queued' }),
    });
    await screen.findByText('СО-14');
    fireEvent.click(assignButton()!);

    await selectOption('Исполнители', 'КопиЛайт');
    fireEvent.click(screen.getByRole('button', { name: 'Назначить' }));

    await waitFor(() => expect(http.countOf('PUT /service-requests/:id/executors')).toBe(1));
    const body = http.lastCall('PUT /service-requests/:id/executors')?.body as Record<
      string,
      unknown
    >;
    // Компания — контрагентом целиком (Н5): её сотрудников портал не перечисляет вовсе.
    expect(body.serviceCounterpartyId).toBe('cp-9');
    expect(body.userIds).toEqual([]);
    // Первое назначение причины не требует — её спрашивают, когда работу у кого-то отбирают.
    expect(body.reason).toBeUndefined();
  });
});

/**
 * Приём заявки и срочность (план модернизации, Р49, Р56, Р57).
 *
 * Проверяется то, что раньше зависело от роли смотрящего: объект видел только исполнитель, а
 * признака срочности не было вовсе. Оба ответа — про список, а не про сервер: сервер эти поля
 * отдаёт всем, и потерять их можно ровно здесь.
 */
describe('объект и срочность в списке', () => {
  it('объект виден и заказчику, и оператору — колонка перестала быть набором исполнителя', async () => {
    renderTab(OPERATOR, [serviceRequest()]);
    await screen.findByText('СО-14');
    expect(shown('Объект')).toBe(true);
    // Место внутри объекта — подписью под ним: по нему едет мастер.
    expect(shown('Корпус 3, каб. 214')).toBe(true);
  });

  it('срочная заявка помечена в списке, обычная — нет', async () => {
    renderTab(OPERATOR, [
      serviceRequest({ isUrgent: true, urgencyReason: 'Единственный принтер на площадке' }),
    ]);
    expect(await screen.findByText('СО-14')).toBeDefined();
    expect(shown('Срочная')).toBe(true);
  });

  it('оператор ставит и снимает срочность, исполнитель — не трогает вовсе', async () => {
    renderTab(OPERATOR, [assignedServiceRequest()]);
    await openRowActions();
    // Срочность — не переход: она доступна оператору и после назначения сервиса.
    expect(await screen.findByText('Отметить срочной')).toBeDefined();
  });

  it('исполнителю срочности не предлагают: признак заказывающей стороны', async () => {
    renderTab(EXECUTOR, [assignedServiceRequest()]);
    await openRowActions();
    await screen.findByText('Принять в работу');
    expect(screen.queryByText('Отметить срочной')).toBeNull();
    expect(screen.queryByText('Снять срочность')).toBeNull();
  });

  it('заказчику срочности не предлагают: у него право правки, но не право срочности', async () => {
    // Пункт спрашивал `serviceRequests.update` — право ПРАВКИ, которое у заявителя на своей «Новой»
    // есть, — а ручка закрыта отдельным `serviceRequests.urgency`, которого у него нет. Портал
    // предлагал действие, на которое сервер отвечает 403. Прежние случаи этого не ловили: они
    // проверяли оператора (право есть) и исполнителя (ему пункт закрыт другой веткой).
    renderTab(CUSTOMER, [serviceRequest()]);
    await openRowActions();
    expect(screen.queryByText('Отметить срочной')).toBeNull();
    expect(screen.queryByText('Снять срочность')).toBeNull();
  });

  it('у помеченной заявки действие называется снятием', async () => {
    renderTab(OPERATOR, [serviceRequest({ isUrgent: true, urgencyReason: 'встала бухгалтерия' })]);
    await openRowActions();
    expect(await screen.findByText('Снять срочность')).toBeDefined();
  });

  it('фильтр «Только срочные» уходит на сервер признаком', async () => {
    const http = renderTab(OPERATOR, [serviceRequest()]);
    await screen.findByText('СО-14');
    fireEvent.click(screen.getByLabelText('Только срочные'));
    await screen.findByText('СО-14');
    expect(http.lastCall('GET /service-requests')?.query.get('urgent')).toBe('true');
  });

  it('фильтра «Просроченные» в шите больше нет: он ушёл вместе с полем срока (Р115)', async () => {
    renderTab(OPERATOR, [serviceRequest()]);
    await screen.findByText('СО-14');
    expect(screen.queryByLabelText('Просроченные')).toBeNull();
    // Отбор по статусу при этом перечисляет коридор целиком — «Отложена» появилась в нём сама.
    expect(shown('Только срочные')).toBe(true);
  });
});

describe('очереди-пресеты', () => {
  /**
   * Пресет — переключатель над таблицей, а не одноимённый флажок в шите фильтров: у «Ожидаются
   * документы» есть и то и другое, и поиск по тексту брал бы то из них, что попадётся первым.
   */
  const openQueue = (label: string) => {
    const item = document.querySelector<HTMLElement>(`.ant-segmented-item-label[title="${label}"]`);
    if (!item) throw new Error(`пресета «${label}» над таблицей нет`);
    fireEvent.click(item);
  };

  it('«Требуют решения» спрашивает у сервера только ждущие меня заявки', async () => {
    const http = renderTab(OPERATOR, [serviceRequest()]);
    await screen.findByText('СО-14');
    openQueue('Требуют решения');
    await screen.findByText('СО-14');
    const last = http.lastCall('GET /service-requests');
    expect(last?.query.get('waitingOnMe')).toBe('true');
    // The default order is the request number, descending (customer remark 2, ADR 0252): the newest
    // on top; the former «wait age ascending» went with the question «what has stood longest».
    expect(last?.query.get('sortBy')).toBe('num');
    expect(last?.query.get('sortOrder')).toBe('desc');
  });

  it('очередей две: «Ожидаются документы» ушла вместе с признаком в запросе (ADR 0252)', async () => {
    const http = renderTab(OPERATOR, [serviceRequest({ status: 'done' })]);
    await screen.findByText('СО-14');
    expect(
      document.querySelector('.ant-segmented-item-label[title="Ожидаются документы"]'),
    ).toBeNull();
    expect(screen.queryByLabelText('Ожидаются документы')).toBeNull();
    for (const call of http.calls.filter(
      (c) => c.method === 'GET' && c.path.endsWith('/service-requests'),
    )) {
      expect(call.query.get('awaitingDocuments')).toBeNull();
      // The former «overdue» flag no longer goes to the server under any set of filters.
      expect(call.query.get('overdue')).toBeNull();
    }
  });
});
/**
 * Колонка «Гарантия» в столбце «Техника» (Ф3 плана `docs/office-equipment-candidate-plan.md`).
 *
 * До фикса срок приходил ОТДЕЛЬНЫМ запросом всего справочника — страницей в 500 строк, — и
 * проверять там было нечего: колонка показывала то, что успело поместиться. Проверяемое теперь
 * утверждение другое и состоит из двух половин, которые врозь ничего не значат: срок берётся из
 * САМОЙ СТРОКИ заявки, и справочник ради колонки не спрашивается ВОВСЕ. Останься второй запрос
 * живым — потолок в 500 карточек вернулся бы вместе с ним, и колонка снова замолчала бы у части
 * заявок молча.
 *
 * Три состояния разведены намеренно: тег со сроком, прочерк («срок в карточке не заведён») и
 * отсутствие тега («спрашивать не у чего» — предмета у заявки нет). Слейся два последних — портал
 * отвечал бы «гарантии нет» там, где карточки не существует.
 */
describe('колонка «Гарантия» питается строкой заявки', () => {
  /** Единица со сроком: остальные поля — те же, что у фабрики, разница ровно в гарантии. */
  const equipmentWith = (warrantyUntil: string | null) => ({
    id: 'oe-1',
    name: 'Kyocera M3145',
    serialNumber: 'SN-1',
    inventoryNumber: '0012345',
    typeName: 'МФУ',
    location: 'Корпус 3, каб. 214',
    warrantyUntil,
  });

  /**
   * Ячейка столбца «Техника» целиком: гарантия рисуется третьей строкой в ней же, и проверять её
   * по всему экрану нельзя — прочерк рисуют и соседние столбцы.
   */
  const equipmentCell = (text: string): HTMLElement => {
    const cell = screen.getAllByText(text)[0]?.closest('td');
    if (!cell) throw new Error(`ячейки «${text}» в таблице нет`);
    return cell as HTMLElement;
  };

  it('срок берётся из выдачи списка, а справочник не спрашивается вовсе', async () => {
    const http = renderTab(OPERATOR, [serviceRequest({ equipment: equipmentWith('2099-12-31') })]);
    await screen.findByText('СО-14');

    expect(equipmentCell('Kyocera M3145').textContent).toContain('до 31.12.2099');
    /*
     * Ноль обращений к справочнику — вторая половина утверждения. Мок маршрута в `renderTab`
     * оставлен намеренно: пропади он, тест падал бы «незамоканным запросом», то есть по другой
     * причине и с другим текстом, а здесь нужно видеть именно счётчик.
     */
    expect(http.countOf('GET /office-equipment')).toBe(0);
  });

  it('срок не заведён — прочерк, а не «гарантии нет»', async () => {
    // `null` внутри блока предмета: карточка есть, талона у неё нет. `WarrantyTag` рисует на это
    // прочерк, и выдумывать за портал отрицательный ответ он не станет.
    renderTab(OPERATOR, [serviceRequest({ equipment: equipmentWith(null) })]);
    await screen.findByText('СО-14');

    const cell = equipmentCell('Kyocera M3145');
    expect(cell.textContent).toContain('—');
    expect(cell.querySelector('.ant-tag')).toBeNull();
  });

  it('у заявки без аппарата гарантии нет вовсе — ни тега, ни прочерка', async () => {
    /*
     * Тот же ответ приходит и на заявку с непроверенным кандидатом (план кандидата, Р2): блока
     * предмета у неё нет, потому что нет карточки, — и «нечего показать» выражено отсутствием
     * блока, а не значением поля.
     */
    renderTab(OPERATOR, [serviceRequest({ equipment: null })]);
    await screen.findByText('СО-14');

    const cell = equipmentCell('Без аппарата');
    expect(cell.querySelector('.ant-tag')).toBeNull();
    expect(cell.textContent).not.toContain('—');
  });

  it('подрядчику колонка молчит — и молчит по решению сервера, а не по недосмотру портала', async () => {
    /*
     * РЕШЕНИЕ ВЛАДЕЛЬЦА 04.09.2026. Живой срок карточки видит тот, кому открыт справочник, а
     * сервисной компании он закрыт намеренно (Р7, `COUNTERPARTY_TYPE_PERMISSIONS.service`):
     * реквизиты нужной единицы приезжают ей снимком заявки, а живая колонка парка — нет.
     * Закрывает поле СЕРВЕР, в единственной сборке блока предмета, — поэтому в строке подрядчика
     * приезжает `null`, и фикстура здесь именно такая.
     *
     * ЧТО ПРОВЕРЯЕТСЯ ИМЕННО ЗДЕСЬ, на портале: получив `null`, он рисует прочерк — и не идёт
     * добирать срок в справочник (нулевой счётчик обращений держит первый случай раздела, общий на
     * всех читателей). Иначе закрытое сервером поле вернулось бы боковой дверью, а с ним и потолок
     * в 500 карточек.
     */
    renderTab(EXECUTOR, [assignedServiceRequest({ equipment: equipmentWith(null) })]);
    await screen.findByText('СО-14');

    expect(equipmentCell('Kyocera M3145').querySelector('.ant-tag')).toBeNull();
    expect(equipmentCell('Kyocera M3145').textContent).toContain('—');
  });
});

/**
 * Live list code whose only tests lived in the estimate suites that left with the estimate circle
 * (ADR 0257): the tag of a request accepted without a signature and the amount of a document
 * revision. Both read leftovers of old requests, so they stay on screen while those requests live.
 */
function exemption(
  overrides: Partial<ServiceRequestEstimateExemptionDto> = {},
): ServiceRequestEstimateExemptionDto {
  return {
    revision: 1,
    by: 'user-5',
    byName: 'Сервисов А. А.',
    at: '2026-09-10T09:30:00.000Z',
    note: 'мелкий ремонт на месте',
    outcome: 'applied',
    ...overrides,
  };
}

describe('заявка, принятая без подписи, помечена в списке (Р13)', () => {
  it('применённое освобождение даёт тег: деньги видно, не открывая карточку', async () => {
    renderTab(OPERATOR, [autoAcceptedServiceRequest()]);
    await screen.findByText('СО-14');

    expect(shown('Без согласования')).toBe(true);
  });

  it('и на телефоне: тег стоит в шапке карточки списка', async () => {
    renderTab(OPERATOR, [autoAcceptedServiceRequest()], {}, MOBILE_VIEWPORT);

    expect(await screen.findByText('Без согласования')).toBeDefined();
  });

  it('наблюдённое заявление тега не даёт: мимо подписи оно ничего не пропустило', async () => {
    renderTab(OPERATOR, [
      estimatePendingServiceRequest({ exemption: exemption({ outcome: 'observed' }) }),
    ]);
    await screen.findByText('СО-14');

    expect(shown('Без согласования')).toBe(false);
  });

  it('заявление по прошлой ревизии тега не даёт: основание снято переизданием', async () => {
    renderTab(OPERATOR, [autoAcceptedServiceRequest({ estimateRevision: 2, approval: null })]);
    await screen.findByText('СО-14');

    expect(shown('Без согласования')).toBe(false);
  });

  it('у заявки без освобождения список прежний', async () => {
    renderTab(OPERATOR, [estimatePendingServiceRequest({ estimatedTotalAmount: 24500 })]);
    await screen.findByText('СО-14');

    expect(shown('Без согласования')).toBe(false);
    expect(shown('24 500,00 ₽')).toBe(true);
  });
});

describe('сумма документной заявки в списке', () => {
  it('«не разобрана», а не прочерк', async () => {
    renderTab(OPERATOR, [
      estimatePendingServiceRequest({ estimateFormat: 'document', estimatedTotalAmount: null }),
    ]);
    await screen.findByText('СО-14');

    // A dash would claim «there is no sum», while the sum lies in the unparsed invoice: the
    // request was opened by a document and the portal does not read it.
    expect(shown('не разобрана')).toBe(true);
  });

  it('у построчной заявки без итога прочерк прежний', async () => {
    renderTab(OPERATOR, [estimatePendingServiceRequest({ estimatedTotalAmount: null })]);
    await screen.findByText('СО-14');

    expect(shown('не разобрана')).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import {
  allowedServiceStatusTransitions,
  can,
  type AuthUser,
  type ServiceRequestDto,
} from '@technic/contracts';
import { json, mockHttp, type RouteMap } from './http';
import { renderWithUser } from './render';
import { emptyList, list } from './factories/common';
import { authUser } from './factories/auth';
import {
  assignedServiceRequest,
  heldServiceRequest,
  serviceCustomer,
  serviceExecutor,
  serviceGlobalRequester,
  serviceInHouseExecutor,
  serviceOperator,
  serviceRequest,
  serviceRequestFile,
} from './factories/service';
import { objectDto } from './factories/waste';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import { RequestsTab } from '../src/pages/service/RequestsTab';
import { serviceExecutorAssignment } from '../src/pages/service/serviceRequestRow';

/**
 * Состав меню действий заявки на обслуживание по МЕСТАМ ПОКАЗА (план
 * `docs/office-equipment-request-actions-menu-plan.md`, §7.1).
 *
 * Мест четыре, и это главное в файле. Один и тот же набор действий портал показывает строкой
 * списка на десктопе (М1), карточкой списка на телефоне (М2), меню карточки заявки (М3) и тем же
 * меню шитом снизу (М4) — а фильтры места у списка и у карточки РАЗНЫЕ. Проверь мы один экран,
 * снятый пункт остался бы на трёх остальных, и обнаружили бы это люди: на телефоне карточка списка
 * и есть единственный экран, с которого работают в поле.
 *
 * Проверяется здесь именно ПОКАЗ, а не доступность: кому какое действие положено, решают предикаты
 * контрактов, и второй карты правил в портале нет. Реестр «действие → где живёт вход» держит
 * караул `service-request-entries.test.tsx` (§7.4); этот файл смотрит на готовую разметку — то, что
 * человек и увидит.
 *
 * Отдельный приём против пустого зелёного: у каждого «пункта нет» рядом стоит «а этот пункт есть».
 * Меню, не открывшееся вовсе, отдаёт пустой список, и проверка «в нём нет повтора письма» была бы
 * зелёной на сломанном портале — якорь и отличает снятый пункт от неоткрывшегося меню.
 */

const OPERATOR: AuthUser = serviceOperator();
/** Исполнитель: назначен на заявку контрагентом-сервисом — свой шаг по циклу у него есть. */
const EXECUTOR: AuthUser = serviceExecutor();
/** Заказчик: тот же штаб, но без надстройки — решений по заявке не принимает (Р102). */
const CUSTOMER: AuthUser = serviceCustomer();

/** Снятый пункт (Э2): вертикаль повтора письма ушла целиком, вместе с мутацией и методом API. */
const NOTIFY = 'Отправить письмо службе ещё раз';
/** Уехавший в карточку пункт (Э4): в меню его нет нигде, а вход остался — кнопкой у реквизитов. */
const MOVE_ITEM = 'Записать перемещение техники';
/** Та самая кнопка в карточке: подпись короче — поле само отвечает, чего именно перемещение. */
const MOVE_BUTTON = 'Записать перемещение';

function renderTab(
  user: AuthUser,
  items: ServiceRequestDto[],
  viewport?: Viewport,
  over: RouteMap = {},
): void {
  mockHttp({
    'GET /service-requests': () => json(list(items)),
    // Кандидаты в поимённые исполнители: их спрашивает окно назначения. Маршрут описан раньше
    // `:id` — иначе шаблон с параметром перехватил бы и его.
    'GET /service-requests/executor-candidates': () => json(emptyList()),
    // Карточка спрашивает заявку сама, а строкой списка лишь рисуется, пока едет свежая: без
    // маршрута окно осталось бы без данных — и сценарий, ничего не проверив, был бы зелёным.
    'GET /service-requests/:id': ({ params }) =>
      json(items.find((r) => r.id === params.id) ?? items[0]!),
    'GET /service-requests/:id/history': () => json([]),
    'GET /objects': () => json(list([objectDto()])),
    'GET /departments': () => json(emptyList()),
    'GET /counterparties': () => json(emptyList()),
    'GET /office-equipment': () => json(emptyList()),
    'GET /office-equipment-types': () => json(emptyList()),
    ...over,
  });
  renderWithUser(<RequestsTab />, { user, viewport });
}

/**
 * Последнее открытое выпадающее меню.
 *
 * Именно последнее непрятанное, а не первое попавшееся: закрытые меню antd оставляет в разметке, а
 * рисует их в конце `body`. Когда карточка открыта, на экране два одноимённых меню — строки списка
 * и самой карточки, — и `querySelector('.ant-dropdown-menu')` брал бы то, которое старше.
 */
async function lastOpenMenu(): Promise<HTMLElement> {
  return await waitFor(() => {
    const menu = [...document.querySelectorAll<HTMLElement>('.ant-dropdown')]
      .filter((el) => !el.classList.contains('ant-dropdown-hidden'))
      .map((el) => el.querySelector<HTMLElement>('.ant-dropdown-menu'))
      .filter((el): el is HTMLElement => !!el)
      .at(-1);
    if (!menu) throw new Error('меню действий не открылось');
    return menu;
  });
}

const dropdownLabels = (menu: HTMLElement): string[] =>
  [...menu.querySelectorAll('.ant-dropdown-menu-title-content')].map((el) => el.textContent ?? '');

/**
 * Подписи пунктов открытого шита действий (ADR 0030).
 *
 * Шит ищется по СОДЕРЖИМОМУ, а не по заголовку: заголовки у двух шитов разные и меняются от правок
 * доступности, а пункты действий у обоих нарисованы одним и тем же `ActionSheet`. Берётся последний
 * подходящий — открытых ящиков на телефоне бывает два (карточка заявки и шит поверх неё), и шит
 * всегда позже в разметке.
 */
async function openSheetLabels(): Promise<string[]> {
  return await waitFor(() => {
    const drawer = [...document.querySelectorAll<HTMLElement>('.ant-drawer-open')]
      .filter((el) => el.querySelector('.action-sheet__item'))
      .at(-1);
    if (!drawer) throw new Error('шит действий не открылся');
    return [...drawer.querySelectorAll('.action-sheet__item')].map((el) => el.textContent ?? '');
  });
}

/** М1: меню строки списка на десктопе — за кнопкой «Действия» в колонке действий. */
async function rowMenuLabels(): Promise<string[]> {
  fireEvent.click(await screen.findByRole('button', { name: 'Действия' }));
  return dropdownLabels(await lastOpenMenu());
}

/**
 * М2: шит карточки списка на телефоне.
 *
 * Первым пунктом здесь стоит «Открыть карточку» — его дописывает сама сетка, и в меню строки на
 * десктопе его нет: там карточку открывают нажатием на строку. Список поэтому возвращается как
 * есть, а не «очищенным»: сценарии сверяют наличие и отсутствие пунктов, а не длину.
 */
async function listSheetLabels(): Promise<string[]> {
  fireEvent.click(screen.getAllByLabelText('Действия')[0]!);
  return await openSheetLabels();
}

/** Открыть карточку так, как её открывает человек: нажатием на строку (на телефоне — на карточку). */
async function openCard(): Promise<void> {
  fireEvent.click(await screen.findByText('СО-14'));
  await screen.findByText('Заявка СО-14');
}

/**
 * Кнопка «Действия» в подвале открытой карточки — либо `null`, если её там нет вовсе.
 *
 * `null` — законный ответ, а не сбой: подвал рисует кнопку только под непустой набор, и у заявки,
 * у которой в меню карточки не осталось ни одного пункта, нажимать нечего. Поиском по разметке, а
 * не по доступному имени: на телефоне так же подписана «⋯» карточки списка под шитом, и `*ByRole`
 * не различил бы их.
 */
function cardActionsTrigger(): HTMLElement | null {
  const card =
    [...document.querySelectorAll<HTMLElement>('.ant-modal-wrap')]
      .filter((el) => el.style.display !== 'none')
      .find((el) => el.querySelector('.ant-modal-title')?.textContent === 'Заявка СО-14') ??
    document.querySelector<HTMLElement>('.sheet-footer');
  if (!card) throw new Error('карточка заявки не открыта');
  return [...card.querySelectorAll('button')].find((el) => el.textContent === 'Действия') ?? null;
}

/** М3: меню карточки на десктопе. */
async function cardMenuLabels(): Promise<string[]> {
  await openCard();
  const trigger = cardActionsTrigger();
  if (!trigger) throw new Error('в подвале карточки нет кнопки «Действия»');
  fireEvent.click(trigger);
  return dropdownLabels(await lastOpenMenu());
}

/** М4: то же меню на телефоне — шитом снизу (ADR 0030). */
async function cardSheetLabels(): Promise<string[]> {
  await openCard();
  const trigger = cardActionsTrigger();
  if (!trigger) throw new Error('в подвале карточки нет кнопки «Действия»');
  fireEvent.click(trigger);
  return await openSheetLabels();
}

/**
 * Четыре места показа одним перечнем: сценарий пишется один раз и прогоняется по всем четырём.
 *
 * `kind` различает не экран, а НАБОР: списочные меню строит один фильтр места, карточкины — другой,
 * и расходятся они именно по этой границе. Отдельными сценариями, а не циклом внутри одного:
 * упавший скажет, на каком из четырёх экранов пункт остался.
 */
interface MenuPlace {
  name: string;
  kind: 'list' | 'card';
  viewport?: Viewport;
  labels: () => Promise<string[]>;
}

const PLACES: MenuPlace[] = [
  { name: 'М1 строка списка на десктопе', kind: 'list', labels: rowMenuLabels },
  {
    name: 'М2 карточка списка на телефоне',
    kind: 'list',
    viewport: MOBILE_VIEWPORT,
    labels: listSheetLabels,
  },
  { name: 'М3 меню карточки на десктопе', kind: 'card', labels: cardMenuLabels },
  {
    name: 'М4 меню карточки на телефоне',
    kind: 'card',
    viewport: MOBILE_VIEWPORT,
    labels: cardSheetLabels,
  },
];

const LIST_PLACES = PLACES.filter((place) => place.kind === 'list');
const CARD_PLACES = PLACES.filter((place) => place.kind === 'card');

/** Меню места по готовой заявке: рендер, ожидание строки, открытие нужного меню. */
async function labelsAt(
  place: MenuPlace,
  user: AuthUser,
  request: ServiceRequestDto,
): Promise<string[]> {
  renderTab(user, [request], place.viewport);
  await screen.findByText('СО-14');
  return await place.labels();
}

/**
 * The menu of a place, or nothing when the card has no «Действия» button at all: the card footer
 * draws it only for a non-empty set, and a request whose card menu is empty has no item to strike.
 * List places always have a trigger (the phone list card adds «Открыть карточку» itself).
 */
async function menuLabelsOrNone(place: MenuPlace): Promise<string[]> {
  if (place.kind === 'list') return await place.labels();
  await openCard();
  const trigger = cardActionsTrigger();
  if (!trigger) return [];
  fireEvent.click(trigger);
  return place.viewport ? await openSheetLabels() : dropdownLabels(await lastOpenMenu());
}

/**
 * The transitions the status tag offers IN THE SAME PLACE (ADR 0161): the row column, the phone
 * list card badge, or the «Статус» field of the open card. The card renders after the list, so on
 * card places its tag is the last trigger on the screen; on list places it is the first.
 */
async function tagChoicesAt(place: MenuPlace, status: string): Promise<string[]> {
  const triggers = await screen.findAllByLabelText(`Изменить статус: ${status}`);
  fireEvent.click(triggers[place.kind === 'card' ? triggers.length - 1 : 0]!);
  return place.viewport ? await openSheetLabels() : dropdownLabels(await lastOpenMenu());
}

/** Menu and tag of one place for one request: the two halves every stage Э6 case compares. */
async function menuAndTagAt(
  place: MenuPlace,
  user: AuthUser,
  request: ServiceRequestDto,
  status: string,
): Promise<{ menu: string[]; tag: string[] }> {
  renderTab(user, [request], place.viewport);
  await screen.findByText('СО-14');
  const menu = await menuLabelsOrNone(place);
  return { menu, tag: await tagChoicesAt(place, status) };
}

/**
 * Э2: повтор письма службе снят вертикалью — от пункта меню до метода API.
 *
 * Пункт жил ровно в двух статусах, «Новая» и «Отменена» (`serviceMailRepeatable`): письмо уходит на
 * входе в статус, и повторять его там, где события нет, сервер отказывался. Проверяются оба — и
 * каждый на всех четырёх экранах: фильтр места у списка и у карточки свой, и «сняли» на одном из
 * них ничего не говорит про остальные.
 */
describe('«Отправить письмо службе ещё раз» снято из всех четырёх мест (Э2)', () => {
  for (const place of PLACES) {
    it(`у «Новой» без исполнителей пункта нет: ${place.name}`, async () => {
      const labels = await labelsAt(place, OPERATOR, serviceRequest());

      expect(labels).not.toContain(NOTIFY);
      /*
       * Якорь: у нераспределённой «Новой» оператору положена отмена — она есть в обоих наборах, и
       * списочном, и карточкином. Без него сценарий остался бы зелёным на неоткрывшемся меню, то
       * есть проверял бы собственную поломку вместо снятого пункта.
       */
      expect(labels).toContain('Отменить заявку');
    });
  }

  for (const place of LIST_PLACES) {
    it(`у «Отменена» пункта нет: ${place.name}`, async () => {
      const labels = await labelsAt(place, OPERATOR, serviceRequest({ status: 'cancelled' }));

      expect(labels).not.toContain(NOTIFY);
      // Якорь второго статуса — обсуждение: лента доступна во всех статусах и у обеих сторон
      // (ADR 0141), и в меню списка она единственное, что у отменённой заявки осталось.
      expect(labels).toContain('Обсуждение');
    });
  }

  for (const place of CARD_PLACES) {
    it(`у «Отменена» меню карточки не осталось вовсе: ${place.name}`, async () => {
      /*
       * Здесь проверяется не отсутствие строки в списке, а видимое следствие снятия. Обсуждение из
       * меню карточки вычеркнуто (у него своя кнопка со счётчиком в подвале), перемещение уехало к
       * реквизитам, ходов по циклу у отменённой заявки нет, править и сносить её площадочной роли
       * тоже нечего — и повтор письма был у неё ПОСЛЕДНИМ пунктом меню. Сняли его — и кнопка
       * «Действия» в подвале исчезла: подвал рисует её только под непустой набор.
       *
       * Такая проверка сильнее, чем `not.toContain`: она падёт и в том случае, если пункт вернут
       * под другой подписью.
       */
      renderTab(OPERATOR, [serviceRequest({ status: 'cancelled' })], place.viewport);
      await openCard();

      expect(cardActionsTrigger()).toBeNull();
      // А сама карточка при этом жива и показывает заявку: пустое меню — не пустое окно.
      expect(screen.getAllByText('Kyocera M3145').length).toBeGreaterThan(0);
    });
  }
});

/**
 * Э4: перемещение техники ушло из меню в карточку.
 *
 * Пункт из набора действий НЕ ИСЧЕЗ — он скрыт по месту: карточка берёт его готовым и вешает на
 * кнопку у поля «Наименование аппарата». Поэтому проверяются обе стороны переезда сразу: в меню его нет ни
 * на одном из четырёх экранов, а вход у действия появился там, где читают реквизиты.
 */
describe('«Записать перемещение техники» ушло из меню в карточку (Э4)', () => {
  for (const place of PLACES) {
    it(`пункта нет: ${place.name}`, async () => {
      // Держатель `officeEquipment.write` и заявка с аппаратом — то самое сочетание, при котором
      // пункт и показывался; без него сценарий проверял бы отсутствие того, чего не бывает.
      const labels = await labelsAt(place, OPERATOR, serviceRequest());

      expect(labels).not.toContain(MOVE_ITEM);
      expect(labels).toContain('Отменить заявку');
    });
  }

  /**
   * Кнопка стоит В ЗНАЧЕНИИ поля «Наименование аппарата», а не где-то в карточке: переезд записывают,
   * глядя на реквизиты, и ячейка значения — единственное место, где это утверждение проверяемо.
   * Кнопка «где-то в окне» удовлетворила бы поиску по всей карточке и ничего бы не сказала.
   */
  const moveButtonInEquipmentField = (): HTMLElement | null => {
    const cell = [...document.querySelectorAll<HTMLElement>('.ant-descriptions-item-content')].find(
      (el) => el.textContent?.includes('Kyocera M3145'),
    );
    if (!cell) throw new Error('в карточке нет поля с реквизитами аппарата');
    return (
      [...cell.querySelectorAll('button')].find((el) => el.textContent === MOVE_BUTTON) ?? null
    );
  };

  it('в карточке на десктопе кнопка стоит у поля «Наименование аппарата»', async () => {
    renderTab(OPERATOR, [serviceRequest()]);
    await openCard();

    expect(screen.getByText('Наименование аппарата')).toBeDefined();
    expect(moveButtonInEquipmentField()).not.toBeNull();
  });

  it('на телефоне она там же: поле одно на оба режима', async () => {
    // На телефоне поля идут подписью над значением, и кнопка могла бы отстать от своего поля —
    // раскладку задаёт `ViewFields`, а не сама строка.
    renderTab(OPERATOR, [serviceRequest()], MOBILE_VIEWPORT);
    await openCard();

    expect(moveButtonInEquipmentField()).not.toBeNull();
  });

  it('без права ведения справочника кнопки нет: она берёт готовый пункт, а не рисуется всегда', async () => {
    /*
     * Заказчику справочник закрыт (`officeEquipment.read` без `.write`), и пункта перемещения в
     * наборе действий у него не появляется. Кнопка своего правила не держит — не будь этой пары
     * сценариев, поле рисовало бы её всем, и проверка «кнопка есть» ничего не значила бы.
     */
    renderTab(CUSTOMER, [serviceRequest()]);
    await openCard();

    expect(moveButtonInEquipmentField()).toBeNull();
  });
});

/**
 * «Решена» by hand and «В работу» by hand (ADR 0257, decisions 2 and 6): the operator's two moves.
 *
 * Both stand in the menu of the list and of the card AND on the status tag — they are the main
 * steps, not tag-only arcs. The tag half is read in the same place as the menu half, and the
 * executor's side is the anchor: the same request offers him neither move.
 */
describe('«В работу» и «Решена» у «Ведения»: меню и тег (ADR 0257)', () => {
  const NEW_ASSIGNED = assignedServiceRequest({ status: 'new' });
  const IN_WORK = assignedServiceRequest({ status: 'in_work' });

  for (const place of PLACES) {
    it(`«Принять в работу» и «Решить заявку» у «Ведения» в меню: ${place.name}`, async () => {
      const labels = await labelsAt(place, OPERATOR, NEW_ASSIGNED);

      expect(labels).toContain('Принять в работу');
      expect(labels).toContain('Решить заявку');
    });

    it(`на теге те же ходы: ${place.name}`, async () => {
      renderTab(OPERATOR, [NEW_ASSIGNED], place.viewport);
      await screen.findByText('СО-14');
      const tag = await tagChoicesAt(place, 'Назначена');

      expect(tag).toContain('«В работе» · принять в работу');
      expect(tag).toContain('«Решена» · решить заявку');
    });

    it(`«Решить заявку» и по «В работе»: ${place.name}`, async () => {
      expect(await labelsAt(place, OPERATOR, IN_WORK)).toContain('Решить заявку');
    });
  }

  it('исполнителю «Решена» не предлагается ни в меню, ни на теге', async () => {
    const { menu, tag } = await menuAndTagAt(PLACES[0]!, EXECUTOR, IN_WORK, 'В работе');

    expect(menu).not.toContain('Решить заявку');
    expect(tag).not.toContain('«Решена» · решить заявку');
    // Anchor: his own step is on the tag.
    expect(tag).toContain('«Решена» · закрыть работы');
  });

  it('заявителю обе кнопки закрыты', async () => {
    renderTab(CUSTOMER, [NEW_ASSIGNED]);
    await screen.findByText('СО-14');
    const labels = await menuLabelsOrNone(PLACES[0]!);

    expect(labels).not.toContain('Принять в работу');
    expect(labels).not.toContain('Решить заявку');
  });

  it('из «Решена» повторно решить нельзя ни у кого', async () => {
    const labels = await labelsAt(
      PLACES[0]!,
      authUser({ role: 'admin' }),
      assignedServiceRequest({ status: 'done' }),
    );

    expect(labels).not.toContain('Решить заявку');
  });

  it('пункт открывает окно «Решена» с одним полем причины внутри карточки', async () => {
    renderTab(OPERATOR, [IN_WORK]);
    await openCard();
    fireEvent.click(screen.getAllByLabelText('Изменить статус: В работе').at(-1)!);
    fireEvent.click(await screen.findByText('«Решена» · решить заявку'));

    expect(await screen.findByText('Решена: СО-14')).toBeDefined();
    expect(screen.getByLabelText('Причина')).toBeDefined();
    // The completion window did not open: no date, no «Что сделали».
    expect(screen.queryByLabelText('Дата выполнения')).toBeNull();
  });
});

/**
 * Регресс оставленных пунктов (§1 плана: «оставить доступные по правам»).
 *
 * Уборка меню опасна не тем, что снимет лишнее по недосмотру автора, а тем, что снятое никто не
 * хватится: пункт, которым пользовались раз в неделю, пропадает молча. Поэтому у каждой стороны
 * проверяется её собственный набор, а не общий список.
 */
describe('оставленные пункты живы', () => {
  it('исполнителю по «В работе» меню строки не предлагает сметы: «Работы выполнены» снято', async () => {
    const labels = await labelsAt(
      LIST_PLACES[0]!,
      EXECUTOR,
      assignedServiceRequest({ status: 'in_work' }),
    );

    expect(labels).not.toContain('Работы выполнены');
    // Anchor: the menu did open, and his other moves are there.
    expect(labels).toContain('Обсуждение');
  });

  it('оператору по «В работе» — заморозка, срочность, обсуждение и отмена', async () => {
    // Четыре пункта одним сценарием намеренно: это набор «всё, что заказчик просил оставить», и
    // проверять его по одному значило бы разрешить пропажу трёх из четырёх незамеченной.
    const labels = await labelsAt(
      LIST_PLACES[0]!,
      OPERATOR,
      assignedServiceRequest({ status: 'in_work' }),
    );

    expect(labels).toContain('Отложить');
    expect(labels).toContain('Отметить срочной');
    expect(labels).toContain('Обсуждение');
    expect(labels).toContain('Отменить заявку');
  });

  it('автору правимой «Новой» — «Удалить»', async () => {
    // Снос в архив держит то же условие, что и сервер: площадочной роли он открыт, пока заявку
    // правят, — то есть пока она «Новая» и за ней никто не стоит.
    const labels = await labelsAt(LIST_PLACES[0]!, CUSTOMER, serviceRequest());

    expect(labels).toContain('Удалить');
  });
});

/**
 * Страж стороны заказчика на кнопках карточки (план профилей оргтехники, Р6; §11, условие 3).
 *
 * Сервер отвечает 403 держателю набора «Заявитель» у роли без оси на ЧУЖОЙ строке, а карточка
 * пункты «Редактировать» и «Удалить» на ней показывала — это дефект строки матрицы, а не отдельная
 * задача: портал не должен обещать того, чего сервер не даст.
 *
 * Авторство портал берёт из сводки обсуждения: `ServiceRequestDto` не отдаёт `createdBy`, а
 * `participantSides` содержит `customer` ровно у автора — так его посчитал сервер по той же
 * строке, по которой судит страж. Поэтому фикстуры различаются ровно этим полем: всё остальное у
 * двух заявок одинаково, и разницу в меню создаёт только авторство.
 */
const REQUESTER_USER: AuthUser = serviceGlobalRequester();

/** Чужая «Новая»: видна глобально (у роли нет оси), но заведена не им. */
const FOREIGN: ServiceRequestDto = serviceRequest({ audience: 'requester' });

/** Та же заявка, заведённая им самим: `customer` в сводке обсуждения — и есть факт авторства. */
const OWN: ServiceRequestDto = serviceRequest({
  audience: 'requester',
  chat: { ...FOREIGN.chat, canWrite: true, participantSides: ['customer'] },
});

describe('«Редактировать» и «Удалить» сужены стороной заказчика (Р6)', () => {
  for (const place of LIST_PLACES) {
    it(`на чужой строке пунктов нет: ${place.name}`, async () => {
      const labels = await labelsAt(place, REQUESTER_USER, FOREIGN);

      expect(labels).not.toContain('Редактировать');
      expect(labels).not.toContain('Удалить');
      // Якорь: обсуждение стоит у всех и во всех статусах (ADR 0141) — без него сценарий был бы
      // зелёным и на неоткрывшемся меню, то есть проверял бы собственную поломку.
      expect(labels).toContain('Обсуждение');
    });

    it(`на своей — оба пункта на месте: ${place.name}`, async () => {
      // Вторая половина проверки: правило сужает субъекта до СВОИХ строк, а не отбирает у него
      // работу. Заявка та же самая, различие ровно одно — авторство в сводке обсуждения.
      const labels = await labelsAt(place, REQUESTER_USER, OWN);

      expect(labels).toContain('Редактировать');
      expect(labels).toContain('Удалить');
    });
  }

  it('на чужой строке правки нет и у кнопки подвала карточки', async () => {
    // В карточке «Редактировать» — не пункт меню, а главная кнопка подвала, и берётся она из того
    // же набора действий: не подведи мы набор под стража, кнопка осталась бы там, где меню уже
    // чисто.
    renderTab(REQUESTER_USER, [FOREIGN]);
    await openCard();

    expect(screen.queryByRole('button', { name: 'Редактировать' })).toBeNull();
  });

  it('на своей строке кнопка правки в подвале карточки есть', async () => {
    renderTab(REQUESTER_USER, [OWN]);
    await openCard();

    expect(await screen.findByRole('button', { name: 'Редактировать' })).toBeTruthy();
  });

  it('прочих субъектов правило не касается: у «Ведения» пункты на месте', async () => {
    // Предикат отвечает «да» всем, кого правило не сужает, и это его главное свойство: одна и та же
    // чужая (для оператора — обычная) строка обязана остаться такой же, какой была до Э8.
    const labels = await labelsAt(PLACES[0]!, OPERATOR, FOREIGN);

    expect(labels).toContain('Редактировать');
    expect(labels).toContain('Удалить');
  });
});

/**
 * Те же два пункта у СИСАДМИНА — сужены его настоящей областью (план профилей оргтехники, находка
 * Н8, решение заказчика 04.09.2026).
 *
 * Отдельным блоком от Р6 выше, потому что и субъект другой, и признак другой. Там роль без оси с
 * набором «Заявитель», и решает всё авторство; здесь роль С осью плюс сквозная область модуля, и
 * решает её вторая половина: «эта заявка моей площадки». Сквозная область стороной заказчика не
 * делает — она отвечает «видно», а не «моё», — поэтому на чужой строке сервер теперь отвечает 403,
 * и меню обязано молчать вместе с ним.
 *
 * ПРИЗНАК ПРИХОДИТ ПОЛЕМ КАРТОЧКИ (`inCustomerScope`), а не считается порталом: правило области
 * живёт на сервере, и вторая его копия в браузере разошлась бы с первой молча. Фикстуры поэтому
 * различаются ровно им — и, в третьем случае, авторством из сводки обсуждения.
 */
const SYSADMIN: AuthUser = serviceInHouseExecutor();

/**
 * Чужая строка: видна сквозной областью, заведена не им, площадка не его. Площадка названа другая
 * не для красоты — фикстура обязана быть такой, какой её отдал бы сервер: на своей площадке он
 * посчитал бы `inCustomerScope: true`, и «чужая заявка» с `obj-1` описывала бы ответ, которого не
 * бывает.
 */
const OTHER_AREA: ServiceRequestDto = serviceRequest({
  object: { id: 'obj-2', code: 'ОБ-2', name: 'ЖК Южный' },
});

/** Заявка ЕГО площадки: сторону заказчика посчитал сервер и сказал это полем карточки. */
const OUR_AREA: ServiceRequestDto = serviceRequest({ inCustomerScope: true });

/** Та же чужая площадка, но заявку завёл он сам: авторство — вторая половина дизъюнкции. */
const OWN_ELSEWHERE: ServiceRequestDto = serviceRequest({
  chat: { ...OTHER_AREA.chat, participantSides: ['customer'] },
});

describe('«Редактировать» и «Удалить» у сисадмина сужены его областью (Н8)', () => {
  for (const place of LIST_PLACES) {
    it(`на чужой строке пунктов нет: ${place.name}`, async () => {
      const labels = await labelsAt(place, SYSADMIN, OTHER_AREA);

      expect(labels).not.toContain('Редактировать');
      expect(labels).not.toContain('Удалить');
      // Якорь: обсуждение стоит у всех и во всех статусах — без него сценарий был бы зелёным и на
      // неоткрывшемся меню. И второй якорь, острее: работа исполнителя у сисадмина не пропала.
      expect(labels).toContain('Обсуждение');
    });
  }

  it('на заявке своей площадки оба пункта на месте', async () => {
    const labels = await labelsAt(LIST_PLACES[0]!, SYSADMIN, OUR_AREA);

    expect(labels).toContain('Редактировать');
    expect(labels).toContain('Удалить');
  });

  it('на чужой площадке, но своей по авторству, — тоже на месте', async () => {
    const labels = await labelsAt(LIST_PLACES[0]!, SYSADMIN, OWN_ELSEWHERE);

    expect(labels).toContain('Редактировать');
    expect(labels).toContain('Удалить');
  });

  it('на чужой строке правки нет и у кнопки подвала карточки', async () => {
    // В карточке «Редактировать» — главная кнопка подвала, и берётся она из того же набора
    // действий: не подведи мы набор под предикат, кнопка осталась бы там, где меню уже чисто.
    renderTab(SYSADMIN, [OTHER_AREA]);
    await openCard();

    expect(screen.queryByRole('button', { name: 'Редактировать' })).toBeNull();
  });
});

/**
 * Rolling back the start asks the status permission of «Ведение», not just the corridor arc.
 *
 * THE ARC `in_work → new` COMES FROM `serviceRequests.assign` (`SERVICE_ASSIGNER_TRANSITIONS`), but
 * the item «Вернуть в „Новую“» goes to `PATCH /:id/status`, guarded by `serviceRequests.status`.
 * A subject holding `assign` and `hold` without `status` therefore gets the arc in the corridor and
 * a 403 at the door, and the portal must not draw the item for it.
 *
 * Since ADR 0256 no shipped profile is that subject — the IT profile (`SYSADMIN`) lost `assign` —
 * so the case is a HAND-BUILT set: the IT grants plus `assign`. The anchor assertions on the
 * corridor are what keep the case honest: with the arc missing from the corridor the item would be
 * absent for the wrong reason and the case would pass without testing the status question.
 *
 * Since stage Э6 the item lives on the status tag only, so the tag is where the narrowing is
 * checked — in every place, because each place renders its own tag. Reassignment no longer returns
 * the request to «Новая» (ADR 0187), so this item is the arc's only move.
 */
describe('«Вернуть в „Новую“» показывается только держателю права статуса', () => {
  /** He is also the named executor of this request (`user-9`) — exactly where a rollback matters. */
  const IN_WORK: ServiceRequestDto = assignedServiceRequest({ status: 'in_work' });
  // The executors stay on the request, so the tag will call it «Назначена» (ADR 0252).
  const ROLLBACK_CHOICE = '«Назначена» · откатить приём в работу';
  /** `assign` + `hold` without `status`: the one shape that gets the arc but not the door. */
  const ASSIGNER_WITHOUT_STATUS: AuthUser = serviceInHouseExecutor({
    grantPermissions: [...(SYSADMIN.grantPermissions ?? []), 'serviceRequests.assign'],
  });

  it('якорь: у собранного руками набора коридор дугу отдаёт, а права статуса нет', () => {
    expect(can(ASSIGNER_WITHOUT_STATUS, 'serviceRequests.assign')).toBe(true);
    expect(can(ASSIGNER_WITHOUT_STATUS, 'serviceRequests.hold')).toBe(true);
    expect(can(ASSIGNER_WITHOUT_STATUS, 'serviceRequests.status')).toBe(false);
    expect(
      allowedServiceStatusTransitions(
        'in_work',
        ASSIGNER_WITHOUT_STATUS,
        serviceExecutorAssignment(IN_WORK, ASSIGNER_WITHOUT_STATUS),
      ),
    ).toContain('new');
  });

  for (const place of PLACES) {
    it(`у набора с «assign» без статуса пункта нет ни в меню, ни на теге: ${place.name}`, async () => {
      const { menu, tag } = await menuAndTagAt(place, ASSIGNER_WITHOUT_STATUS, IN_WORK, 'В работе');

      expect(menu).not.toContain('Вернуть в «Новую»');
      expect(tag).not.toContain(ROLLBACK_CHOICE);
      // Anchor: hold comes from his own `serviceRequests.hold` — the tag opened, and his moves did
      // not vanish from it.
      expect(tag).toContain('«Отложена» · отложить');
    });

    it(`у сисадмина (ИТ) дуги нет вовсе — распределение у него снято (ADR 0256): ${place.name}`, async () => {
      const { menu, tag } = await menuAndTagAt(place, SYSADMIN, IN_WORK, 'В работе');

      expect(menu).not.toContain('Вернуть в «Новую»');
      expect(tag).not.toContain(ROLLBACK_CHOICE);
      expect(tag).toContain('«Отложена» · отложить');
    });
  }

  it('у «Ведения» пункт на теге: право статуса и есть его половина цикла', async () => {
    const { tag } = await menuAndTagAt(PLACES[0]!, OPERATOR, IN_WORK, 'В работе');

    expect(tag).toContain(ROLLBACK_CHOICE);
  });
});

/**
 * Stage Э6 (ADR 0162, owner decision S-15 of 2026-10-12): six status arcs left the menus of all
 * four places, and the status tag is their only entry.
 *
 * Each case reads BOTH halves in the same place: the item is absent from the menu and the tag of
 * that very place offers it. The tag half is also the anchor against an empty green — a menu that
 * never opened returns nothing, and "not in the menu" alone would pass on a broken portal.
 */
describe('семь дуг статуса живут только на теге (Э6, ADR 0257)', () => {
  const ADMIN: AuthUser = authUser({ role: 'admin' });
  const ACT = [serviceRequestFile('act')];
  const ARCS: {
    item: string;
    choice: string;
    status: string;
    user: AuthUser;
    request: ServiceRequestDto;
  }[] = [
    {
      item: 'Закрыть работы',
      choice: '«Решена» · закрыть работы',
      status: 'В работе',
      user: EXECUTOR,
      request: assignedServiceRequest({ status: 'in_work', files: ACT }),
    },
    {
      item: 'Вернуть в «Новую»',
      choice: '«Назначена» · откатить приём в работу',
      status: 'В работе',
      user: OPERATOR,
      request: assignedServiceRequest({ status: 'in_work' }),
    },
    {
      item: 'Принять работу',
      choice: '«Закрыта» · принять работу',
      status: 'Решена',
      user: OPERATOR,
      request: assignedServiceRequest({ status: 'done', files: ACT }),
    },
    {
      item: 'Вернуть на доработку',
      choice: '«В работе» · вернуть на доработку',
      status: 'Решена',
      user: OPERATOR,
      request: assignedServiceRequest({ status: 'done', files: ACT }),
    },
    {
      item: 'Отменить приёмку',
      choice: '«Решена» · отменить приёмку',
      status: 'Закрыта',
      user: ADMIN,
      request: serviceRequest({ status: 'accepted' }),
    },
    {
      item: 'Откатить в «Новую»',
      choice: '«Новая» · откатить решённую заявку',
      status: 'Решена',
      user: ADMIN,
      request: serviceRequest({ status: 'done' }),
    },
    {
      item: 'Вернуть в работу',
      choice: '«Новая» · вернуть отменённую заявку в работу',
      status: 'Отменена',
      user: ADMIN,
      request: serviceRequest({ status: 'cancelled' }),
    },
  ];

  for (const arc of ARCS) {
    for (const place of PLACES) {
      it(`«${arc.item}» — нет в меню, есть на теге: ${place.name}`, async () => {
        const { menu, tag } = await menuAndTagAt(place, arc.user, arc.request, arc.status);

        expect(menu).not.toContain(arc.item);
        expect(tag).toContain(arc.choice);
      });
    }
  }

  /*
   * The other half of the decision: the owner kept «Отложить», «Возобновить» and «Отменить заявку»
   * in the menu as the primary entry, and the tag shows them as the declared second (plan §4.2).
   * Struck together with the six, they would leave the menu without the moves the customer named.
   */
  for (const place of PLACES) {
    it(`«Отложить» и «Отменить заявку» остаются в меню и видны на теге: ${place.name}`, async () => {
      const { menu, tag } = await menuAndTagAt(
        place,
        OPERATOR,
        assignedServiceRequest({ status: 'in_work' }),
        'В работе',
      );

      expect(menu).toEqual(expect.arrayContaining(['Отложить', 'Отменить заявку']));
      expect(tag).toEqual(
        expect.arrayContaining(['«Отложена» · отложить', '«Отменена» · отменить заявку']),
      );
    });

    it(`«Возобновить» остаётся в меню и виден на теге: ${place.name}`, async () => {
      const { menu, tag } = await menuAndTagAt(
        place,
        OPERATOR,
        heldServiceRequest('in_work'),
        'Отложена',
      );

      expect(menu).toContain('Возобновить');
      expect(tag).toContain('«В работе» · возобновить');
    });
  }
});

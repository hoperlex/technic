import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { AuthUser, ServiceRequestDto } from '@technic/contracts';
import { json, mockHttp, type HttpMock, type RouteMap } from './http';
import { renderWithUser } from './render';
import { emptyList, list } from './factories/common';
import {
  serviceExecutor,
  serviceOperator,
  serviceRequest,
  SERVICE_COUNTERPARTY,
} from './factories/service';
import { objectDto, operator } from './factories/waste';
import { MOBILE_VIEWPORT } from './viewport';
import { RequestsTab } from '../src/pages/service/RequestsTab';

/**
 * Доступность меню действий заявки на обслуживание (§7.2 плана «одно действие — один основной
 * вход»).
 *
 * Проверяется то, чего не видно глазами на исправном с виду экране. Меню действий у заявки два —
 * в строке списка и в подвале карточки, — и собирает их один перевод (`actionMenuItems`) ровно
 * потому, что до него они разошлись молча: строка передавала `disabled`, карточка нет, и
 * выключенное «Закрыть работы» из карточки нажималось, открывало окно и упиралось в отказ сервера.
 * Человек при этом видел дверь, за которой отказ, а сборка оставалась зелёной.
 *
 * Ролями, доступными именами и клавиатурой, без внешнего аудитора (`axe-core`/`vitest-axe` не
 * подключаются — развилка В2 плана). Аудитор ответил бы на вопрос «нет ли нарушений разметки», а
 * спрашивается здесь другое: доберётся ли человек до действия и узнает ли, почему оно закрыто.
 * Причина запрета живёт двумя дорогами (`shared/ui/actionMenu.tsx`) — нативной подсказкой для мыши
 * и спрятанным текстом внутри подписи для озвучивания, — и вторую видно только таким тестом:
 * подсказка на выключенном пункте не открывается вовсе, а `title` читают не все программы чтения.
 *
 * Оба меню проверяются одними и теми же случаями намеренно: общий перевод — единственное, что
 * держит их вместе, и «карточка снова потеряла выключенность» обязано падать здесь, а не
 * обнаруживаться отказом сервера.
 */

/** «Ведение»: распределяет, согласует и принимает — у него и живут пункты назначения. */
const OPERATOR: AuthUser = serviceOperator();
/** Подрядчик: закрытие работ — его ход, и стоит оно на теге статуса. */
const EXECUTOR: AuthUser = serviceExecutor();

/** The refusal of the acceptance while the equipment message is still being checked (Р16). */
const ACCEPT_LOCK_REASON = /Сначала дождитесь решения по технике/;

function renderTab(
  user: AuthUser,
  items: ServiceRequestDto[],
  options: { mobile?: boolean; routes?: RouteMap } = {},
): HttpMock {
  const http = mockHttp({
    'GET /service-requests': () => json(list(items)),
    // Карточка спрашивает заявку сама, а строкой списка лишь рисуется, пока едет свежая: без этого
    // маршрута окно осталось бы без данных, а тест — зелёным и бессмысленным.
    'GET /service-requests/:id': ({ params }) =>
      json(items.find((r) => r.id === params.id) ?? items[0]!),
    'GET /service-requests/:id/history': () => json([]),
    'GET /service-requests/executor-candidates': () => json(emptyList()),
    'GET /objects': () => json(list([objectDto()])),
    'GET /departments': () => json(emptyList()),
    'GET /counterparties': () =>
      json(
        list([
          operator({
            id: SERVICE_COUNTERPARTY.id,
            name: SERVICE_COUNTERPARTY.name,
            type: 'service',
          }),
        ]),
      ),
    'GET /office-equipment': () => json(emptyList()),
    'GET /office-equipment-types': () => json(emptyList()),
    ...options.routes,
  });
  renderWithUser(<RequestsTab />, {
    user,
    viewport: options.mobile ? MOBILE_VIEWPORT : undefined,
  });
  return http;
}

/**
 * A contractor repair in work. The name is a leftover of the time when the closing document locked
 * «Закрыть работы»: the lock is gone (ADR 0257, section 2), the fixture stays the file's base state.
 */
const inWorkWithoutDocument = (over: Partial<ServiceRequestDto> = {}) =>
  serviceRequest({
    status: 'in_work',
    kind: 'repair',
    service: { ...SERVICE_COUNTERPARTY },
    files: [],
    ...over,
  });

/** Resolved, with the equipment message still on check: the acceptance is locked. */
const acceptLocked = (over: Partial<ServiceRequestDto> = {}) =>
  serviceRequest({
    status: 'done',
    service: { ...SERVICE_COUNTERPARTY },
    equipment: null,
    equipmentCandidate: {
      id: 'oec-1',
      status: 'pending',
      declaredModel: 'Kyocera M3145',
      serialNumber: '',
      inventoryNumber: '0012345',
      decisionReason: '',
    },
    ...over,
  });

/** Заявка с исполнителями и без висящего предъявления: у «Ведения» доступно переназначение. */
const assignedInWork = () =>
  inWorkWithoutDocument({
    executors: [
      { userId: 'user-9', name: 'Сисадминов С. С.', assignedAt: '2026-08-05T10:00:00.000Z' },
    ],
  });

/**
 * Нажатие клавиши на кнопке — так, как его видит портал.
 *
 * jsdom не выполняет действие по умолчанию: браузер сам шлёт нативной `<button>` событие `click`
 * по Enter и по отпущенному пробелу, а здесь его приходится послать явно. Поэтому первым делом
 * проверяется то, за что отвечает портал и что только и делает клавиатуру рабочей: триггер —
 * настоящая кнопка, а не `div` с обработчиком, и она не выключена. Останься на её месте `div`,
 * этот тест упал бы на первой строке, а не сделал бы вид, что всё открылось.
 */
function pressKey(element: HTMLElement, key: 'Enter' | ' '): void {
  expect(element.tagName).toBe('BUTTON');
  expect((element as HTMLButtonElement).disabled).toBe(false);
  const code = key === 'Enter' ? 'Enter' : 'Space';
  const keyCode = key === 'Enter' ? 13 : 32;
  fireEvent.keyDown(element, { key, code, keyCode });
  fireEvent.keyUp(element, { key, code, keyCode });
  fireEvent.click(element);
}

/**
 * Открытое меню antd. Закрытые меню остаются в разметке и рисуются в конце `body`, поэтому берётся
 * последнее непрятанное, а не первое попавшееся: в карточке на экране их бывает два — меню строки
 * под окном и меню самого окна.
 */
async function openedMenu(): Promise<HTMLElement> {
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

/** Меню ушло с экрана: в jsdom анимации сами не идут, их конец объявляется событием. */
async function expectMenuClosed(): Promise<void> {
  await waitFor(() => {
    const menus = [...document.querySelectorAll<HTMLElement>('.ant-dropdown')];
    for (const menu of menus) {
      fireEvent.animationEnd(menu);
      fireEvent.transitionEnd(menu);
    }
    expect(menus.every((menu) => menu.classList.contains('ant-dropdown-hidden'))).toBe(true);
  });
  // И пункты действительно ушли из дерева доступности, а не просто перестали быть видимыми: до
  // человека с программой чтения экрана закрытое меню доходить не должно.
  expect(screen.queryAllByRole('menuitem')).toHaveLength(0);
}

/** Окно карточки заявки. Заголовок — единственное, чем окна на экране различаются. */
function cardWrap(): HTMLElement {
  const wrap = [...document.querySelectorAll<HTMLElement>('.ant-modal-wrap')]
    .filter((el) => el.style.display !== 'none')
    .find((el) => el.querySelector('.ant-modal-title')?.textContent === 'Заявка СО-14');
  if (!wrap) throw new Error('карточки «Заявка СО-14» на экране нет');
  return wrap;
}

/** Открыть карточку так, как её открывает человек: нажатием на номер в списке. */
async function openCard(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByText('СО-14'));
  return await waitFor(() => cardWrap());
}

/**
 * Меню карточки. Кнопка ищется по разметке подвала, а не по доступному имени: одноимённая кнопка
 * есть и в строке списка под окном, и поиск по всему документу вернул бы обе.
 */
async function openCardMenu(wrap: HTMLElement): Promise<HTMLElement> {
  const button = [...wrap.querySelectorAll<HTMLElement>('.ant-modal-footer button')].find(
    (el) => el.textContent === 'Действия',
  );
  if (!button) throw new Error('в подвале карточки нет кнопки «Действия»');
  fireEvent.click(button);
  return await openedMenu();
}

/**
 * Сколько на экране входов в одно действие. Считаются кнопки самого окна и пункты открытого меню —
 * то есть оба места, где действие вообще может стоять; ответ «1» и есть машинная формулировка
 * критерия «одно действие — один основной вход».
 *
 * Имя действия задаётся выражением, а не строкой, и это не придирка к записи: меню называет
 * действие полностью («Изменить исполнителей»), а вынесенная кнопка — коротко («Изменить»), и
 * считать надо ОБА написания, иначе «ровно один» получится из двух нулей. К имени кнопки antd
 * подмешивает имя иконки («user-switch Изменить»), поэтому выражения привязаны к концу строки.
 */
function entryCount(wrap: HTMLElement, menu: HTMLElement, name: RegExp): number {
  return (
    within(wrap).queryAllByRole('button', { name }).length +
    within(menu).queryAllByRole('menuitem', { name }).length
  );
}

/** Назначение исполнителей: «Назначить исполнителей»/«Изменить исполнителей» в меню, «Изменить» на кнопке. */
const ASSIGN_ENTRY = /(^|\s)(Назначить|Изменить)( исполнителей)?$/;
/** Обсуждение: у кнопки подвала к подписи прирастает счётчик реплик. */
const CHAT_ENTRY = /(^|\s)Обсуждение( · \d+)?$/;
/** «Решить заявку»: пункт меню и ничего больше — своей кнопки у действия нет (ADR 0257). */
const RESOLVE_ENTRY = /(^|\s)Решить заявку$/;

describe('у каждого входа в действия есть доступное имя', () => {
  it('в строке списка названы обе кнопки: чтение карточки и меню действий', async () => {
    renderTab(EXECUTOR, [inWorkWithoutDocument()]);
    await screen.findByText('СО-14');

    /*
     * Обе кнопки безымянны на вид — в них одни иконки, глаз и многоточие. Имя живёт в `aria-label`,
     * и без него человек с программой чтения экрана слышал бы «кнопка», не понимая, какая из двух
     * открывает запись, а какая — список действий.
     */
    expect(screen.getByRole('button', { name: 'Открыть карточку' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Действия' })).toBeDefined();
  });

  it('в карточке кнопка действий подписана словом, а не иконкой', async () => {
    // «Ведение»: the contractor's card keeps no menu item in this state (the estimate step lives
    // on its tab, workflow-fixes plan Р10), and a card without items draws no «Действия» at all.
    renderTab(OPERATOR, [inWorkWithoutDocument()]);
    const wrap = await openCard();

    // Подпись здесь видимая, и доступное имя берётся из неё же: отдельного `aria-label` кнопке
    // подвала не нужно — нужно, чтобы имя было.
    expect(within(wrap).getByRole('button', { name: 'Действия' })).toBeDefined();
  });
});

describe('до меню действий добираются с клавиатуры', () => {
  it('меню строки открывается нажатием на кнопке и закрывается Escape', async () => {
    renderTab(EXECUTOR, [inWorkWithoutDocument()]);
    await screen.findByText('СО-14');

    const trigger = screen.getByRole('button', { name: 'Действия' });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    pressKey(trigger, 'Enter');
    const menu = await openedMenu();

    // Пункты доступны как пункты меню и по своим именам, а не «по третьему `div` сверху».
    expect(within(menu).getByRole('menuitem', { name: 'Обсуждение' })).toBeDefined();
    expect(within(menu).getByRole('menuitem', { name: 'Обсуждение' })).toBeDefined();

    /*
     * Tab уводит фокус внутрь меню — так его отдаёт сама библиотека, и без этого шага список
     * действий с клавиатуры был бы недостижим: открылся бы и остался за спиной.
     */
    fireEvent.keyDown(window, { key: 'Tab', code: 'Tab', keyCode: 9 });
    expect(document.activeElement?.getAttribute('role')).toBe('menuitem');

    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape', keyCode: 27 });
    await expectMenuClosed();
    // Триггер остался на месте и по-прежнему доступен: закрытие меню не уносит с экрана вход в него.
    expect(screen.getByRole('button', { name: 'Действия' })).toBe(trigger);

    /*
     * ВОЗВРАТ ФОКУСА НА ТРИГГЕР ЗДЕСЬ НЕ ПРОВЕРЯЕТСЯ, И ЭТО НЕ ЗАБЫВЧИВОСТЬ. Обещает его сама
     * библиотека (`useAccessibility` в `@rc-component/dropdown`: закрывая меню по Escape, она зовёт
     * `triggerRef.current?.focus?.()`), но на связке antd 6.5.1 + React 19 ссылка на триггер пуста,
     * и `focus()` не вызывается ни разу — проверено отдельным опытом на голом `Dropdown`. Ушедший в
     * меню фокус после Escape остаётся на спрятанном пункте: меню закрылось, а человек с
     * клавиатурой стоит в пустоте. Чинится это не здесь и не тестом — своим `ref` на кнопке и
     * возвратом фокуса в `onOpenChange(false)` у обоих меню сразу; пока починки нет, зелёная
     * проверка возврата означала бы, что его кто-то сделал.
     */
  });

  it('пробел на кнопке открывает то же меню', async () => {
    renderTab(EXECUTOR, [inWorkWithoutDocument()]);
    await screen.findByText('СО-14');

    // Второй клавишей, а не вместо первой: браузер активирует кнопку обеими, и порталу нельзя
    // держать вход, работающий только по одной из них.
    const trigger = screen.getByRole('button', { name: 'Действия' });
    trigger.focus();
    pressKey(trigger, ' ');

    const menu = await openedMenu();
    expect(within(menu).getByRole('menuitem', { name: 'Обсуждение' })).toBeDefined();
  });

  it('меню карточки открывается с клавиатуры и закрывается Escape', async () => {
    renderTab(OPERATOR, [inWorkWithoutDocument()]);
    const wrap = await openCard();

    const trigger = within(wrap).getByRole('button', { name: 'Действия' });
    trigger.focus();
    pressKey(trigger, 'Enter');

    const menu = await openedMenu();
    expect(within(menu).getByRole('menuitem', { name: 'Отложить' })).toBeDefined();

    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape', keyCode: 27 });
    await expectMenuClosed();
    // Само окно при этом никуда не делось: Escape закрыл меню, а не разговор о заявке.
    expect(cardWrap()).toBe(wrap);
  });
});

/**
 * The disabled item (Н2 of the plan) — the main case of the file.
 *
 * A hidden item would read as "this is not for me", so a locked item stays visible and disabled.
 * But being disabled without a reason looks like a broken portal, and a reason given by a hover
 * tooltip alone reaches neither the keyboard nor a screen reader: a disabled item gets no pointer
 * events, and a `Tooltip` on it would never open.
 *
 * The item that is still locked after the closing-document bar left the cycle (ADR 0257, section
 * 2) is «Принять работу» while the equipment message is on check (`serviceAcceptLock`, Р16). Since
 * stage Э6 (ADR 0162, owner decision S-15) it lives on the status tag only, so the case is checked
 * where it lives: the tag of the list row and the tag of the request card. The tag's menu is built
 * by the same translation (`actionMenuItems`) as every action menu, which is exactly what keeps the
 * two disabled-item roads — `title` and the hidden text — together.
 */
describe('выключенный пункт объявлен выключенным и объясняет себя', () => {
  /** The transition label of the item on the tag: the target status first, then the action. */
  const ACCEPT_CHOICE = '«Закрыта» · принять работу';

  /** One and the same check for both tags: they have nothing to differ by but an oversight. */
  function expectDisabledAcceptItem(menu: HTMLElement): void {
    const item = within(menu).getByRole('menuitem', { name: /^«Закрыта» · принять работу/ });

    // Disabled is declared, not painted grey: `aria-disabled` is how everything but the eye sees it.
    expect(item.getAttribute('aria-disabled')).toBe('true');

    /*
     * The reason is part of the item's accessible name — it is heard, not only seen on hover. The
     * whole name is checked: the hidden text lives inside the label, and if someone dropped it the
     * name would again be the bare label without a word about why the door is closed.
     */
    expect(within(menu).getByRole('menuitem', { name: ACCEPT_LOCK_REASON })).toBe(item);

    // The visible label stays a node of its own: searching by it must not trip over the reason.
    expect(within(item).getByText(ACCEPT_CHOICE)).toBeDefined();
    expect(item.querySelector('.visually-hidden')?.textContent).toMatch(ACCEPT_LOCK_REASON);

    // The second road of the reason is the native tooltip: it is what the mouse gets.
    expect(item.getAttribute('title')).toMatch(ACCEPT_LOCK_REASON);
  }

  /** The tag trigger inside the open card: the card renders after the list, so it is the last. */
  function cardStatusTrigger(wrap: HTMLElement): HTMLElement {
    const triggers = within(wrap).getAllByRole('button', { name: 'Изменить статус: Решена' });
    return triggers[triggers.length - 1]!;
  }

  it('на теге строки списка', async () => {
    renderTab(OPERATOR, [acceptLocked()]);
    await screen.findByText('СО-14');

    fireEvent.click(screen.getByRole('button', { name: 'Изменить статус: Решена' }));
    expectDisabledAcceptItem(await openedMenu());
  });

  it('на теге карточки — в поле «Статус»', async () => {
    renderTab(OPERATOR, [acceptLocked()]);
    const wrap = await openCard();

    fireEvent.click(cardStatusTrigger(wrap));
    expectDisabledAcceptItem(await openedMenu());
  });

  it('после решения по технике запрет снимается вместе с причиной: серым пункт не остаётся', async () => {
    renderTab(OPERATOR, [acceptLocked({ equipmentCandidate: null })]);
    const wrap = await openCard();

    fireEvent.click(cardStatusTrigger(wrap));
    const item = within(await openedMenu()).getByRole('menuitem', { name: ACCEPT_CHOICE });
    // Neither declared disabled state nor an attached reason: the accessible name equals the label
    // again — otherwise a screen reader would read the refusal at an open door.
    expect(item.getAttribute('aria-disabled')).not.toBe('true');
    expect(item.getAttribute('title')).toBeNull();
    expect(item.querySelector('.visually-hidden')).toBeNull();
  });

  it('из меню действий пункт ушёл: на строке и в карточке его нет вовсе (Э6)', async () => {
    renderTab(EXECUTOR, [inWorkWithoutDocument()]);
    const wrap = await openCard();

    /*
     * The contractor's card menu is empty in this state and draws no trigger: «Закрыть работы» is
     * on the status tag (Э6). The anchor against an empty green is the tag itself — it still
     * offers the arc.
     */
    expect(within(wrap).queryByRole('button', { name: 'Действия' })).toBeNull();
    expect(within(wrap).queryByRole('menuitem', { name: /Закрыть работы/ })).toBeNull();
    expect(within(wrap).getByLabelText(/Изменить статус: В работе/)).toBeDefined();
  });

  it('«Закрыть работы» без закрывающего документа не заперто: планки больше нет', async () => {
    renderTab(EXECUTOR, [inWorkWithoutDocument()]);
    await screen.findByText('СО-14');

    fireEvent.click(screen.getByRole('button', { name: 'Изменить статус: В работе' }));
    const item = within(await openedMenu()).getByRole('menuitem', {
      name: '«Решена» · закрыть работы',
    });
    expect(item.getAttribute('aria-disabled')).not.toBe('true');
    expect(item.getAttribute('title')).toBeNull();
  });
});

/**
 * «Одно действие — один основной вход» (критерий М3/М4 плана), проверенный по доступным именам.
 *
 * Два действия ушли из меню карточки туда, где их предмет читают: назначение — к полю
 * «Исполнители», обсуждение — кнопкой со счётчиком.
 * Вторая ручка к тому же действию в том же окне заставляла бы искать разницу, которой нет, — и
 * тест считает ручки, а не проверяет расположение: пункт, вернувшийся в меню, обязан падать здесь.
 */
describe('в открытой карточке действие встречается ровно один раз', () => {
  it('назначение живёт кнопкой у поля «Исполнители», а не пунктом меню', async () => {
    renderTab(OPERATOR, [assignedInWork()]);
    const wrap = await openCard();
    const menu = await openCardMenu(wrap);

    expect(within(menu).queryByRole('menuitem', { name: /Изменить исполнителей/ })).toBeNull();
    expect(entryCount(wrap, menu, ASSIGN_ENTRY)).toBe(1);
  });

  it('обсуждение живёт кнопкой подвала со счётчиком', async () => {
    renderTab(OPERATOR, [assignedInWork()]);
    const wrap = await openCard();
    const menu = await openCardMenu(wrap);

    // Счётчик — то, ради чего обсуждение и вынесено: меню чисел не показывает, а «есть ли там
    // что-то новое» человек обязан видеть, не открывая список действий.
    expect(within(menu).queryByRole('menuitem', { name: /Обсуждение/ })).toBeNull();
    expect(entryCount(wrap, menu, CHAT_ENTRY)).toBe(1);
  });

  it('«Решить заявку» — пунктом меню, и второго входа в карточке у неё нет', async () => {
    renderTab(OPERATOR, [assignedInWork()]);
    const wrap = await openCard();
    const menu = await openCardMenu(wrap);

    // The same word is not a button of the window: the item is the one entry (the tag offers the
    // arc under its own label «Решена · решить заявку», which is not counted by this expression).
    expect(within(menu).getByRole('menuitem', { name: 'Решить заявку' })).toBeDefined();
    expect(entryCount(wrap, menu, RESOLVE_ENTRY)).toBe(1);
  });

  /*
   * Обратная половина того же правила, и без неё случаи выше доказывали бы лишь, что действия
   * исчезли отовсюду. В строке списка поля «Исполнители» не видно, и кнопка строки — адрес
   * назначения; вычеркни её кто-нибудь заодно с карточкой, назначение пропало бы из портала целиком.
   */
  it('в строке списка назначение доступно кнопкой, а не пунктом меню', async () => {
    renderTab(OPERATOR, [assignedInWork()]);
    await screen.findByText('СО-14');

    // Э5: у кнопки строки доступное имя — та же подпись, что была у пункта; в меню его больше нет,
    // и это единственное место, где назначение вычеркнуто вместе с наличием кнопки рядом.
    expect(screen.getByRole('button', { name: 'Изменить исполнителей' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Действия' }));
    const menu = await openedMenu();
    expect(within(menu).queryByRole('menuitem', { name: 'Изменить исполнителей' })).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: 'Обсуждение' })).toBeDefined();
  });

  it('в меню строки списка остаётся «Решить заявку»', async () => {
    renderTab(OPERATOR, [assignedInWork()]);
    await screen.findByText('СО-14');

    fireEvent.click(screen.getByRole('button', { name: 'Действия' }));
    const menu = await openedMenu();
    expect(within(menu).getByRole('menuitem', { name: 'Решить заявку' })).toBeDefined();
  });
});

/**
 * Телефон (ADR 0030): выпадающего меню там нет, действия открываются шитом снизу.
 *
 * Подписи в шите обязаны быть словами: подсказка на иконке по касанию не открывается, и набор
 * иконок остался бы загадкой. А нажатие пункта не должно всплывать до карточки списка — иначе
 * выбор действия заодно открывал бы саму заявку поверх начатого.
 *
 * Двух вещей эти случаи НЕ утверждают, потому что их сегодня нет. Шит КАРТОЧКИ подписан
 * («Действия по заявке»), а шит карточки СПИСКА открывается вовсе без заголовка — `DataTable`
 * рисует `ActionSheet` без `title`, и ящик приезжает с одной крестовиной в шапке. И причина
 * запрета в шите не достаётся никому, кроме мыши: выключенный пункт объясняет себя подсказкой на
 * обёртке, а подсказки по наведению на телефоне не открываются — спрятанного текста подписи,
 * которым живёт десктопное меню, здесь нет. Оба места чинятся строкой в прод-коде, и до починки
 * зелёная проверка на них была бы неправдой.
 */
describe('на телефоне действия открываются шитом', () => {
  it('шит карточки назван заголовком, а пункты — словами', async () => {
    renderTab(OPERATOR, [inWorkWithoutDocument()], { mobile: true });

    // На телефоне карточка сама рисуется шитом, поэтому окна ищутся по заголовкам ящиков.
    fireEvent.click(await screen.findByText('СО-14'));
    const card = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('.ant-drawer')].find(
        (el) => el.querySelector('.ant-drawer-title')?.textContent === 'Заявка СО-14',
      );
      if (!found) throw new Error('карточка на телефоне не открылась');
      return found;
    });

    const actions = [...card.querySelectorAll<HTMLElement>('button')].find(
      (el) => el.textContent === 'Действия',
    )!;
    fireEvent.click(actions);

    const sheet = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('.ant-drawer')].find(
        (el) => el.querySelector('.ant-drawer-title')?.textContent === 'Действия по заявке',
      );
      if (!found) throw new Error('шит действий не открылся');
      return found;
    });

    // Заголовок отвечает на «что это открылось»: шит приходит снизу поверх карточки, и без
    // подписи список кнопок читался бы как часть самой заявки.
    expect(sheet.querySelector('.ant-drawer-title')?.textContent).toBe('Действия по заявке');
    const labels = [...sheet.querySelectorAll<HTMLElement>('.action-sheet button')].map(
      (el) => el.textContent,
    );
    expect(labels).toContain('Отложить');
    // Since stage Э6 «Закрыть работы» is not in this sheet: the status tag is its only entry, and
    // the next case checks it there.
    expect(labels.some((label) => label?.startsWith('Закрыть работы'))).toBe(false);
    // Каждая кнопка названа словом, а не одной иконкой: пустая подпись здесь и есть та самая
    // загадка, ради которой шит отличается от десктопного меню.
    expect(labels.every((label) => (label ?? '').trim().length > 0)).toBe(true);
  });

  it('шит тега в карточке называет выключенный переход вместе с причиной', async () => {
    renderTab(OPERATOR, [acceptLocked()], { mobile: true });

    fireEvent.click(await screen.findByText('СО-14'));
    const card = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('.ant-drawer')].find(
        (el) => el.querySelector('.ant-drawer-title')?.textContent === 'Заявка СО-14',
      );
      if (!found) throw new Error('карточка на телефоне не открылась');
      return found;
    });

    fireEvent.click(within(card).getByRole('button', { name: 'Изменить статус: Решена' }));
    const sheet = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('.ant-drawer-open')].find(
        (el) => el.querySelector('.ant-drawer-title')?.textContent === 'Изменить статус',
      );
      if (!found) throw new Error('шит переходов не открылся');
      return found;
    });

    /*
     * «Принять работу» is disabled here: the equipment message is still on check. The label
     * therefore is not the bare name — the accessible name of the button also carries the reason,
     * hidden from the eye (on the phone it would otherwise reach only a tooltip, which a tap never
     * opens).
     */
    const labels = [...sheet.querySelectorAll<HTMLElement>('.action-sheet button')].map(
      (el) => el.textContent,
    );
    const accept = labels.find((label) => label?.startsWith('«Закрыта» · принять работу'));
    expect(accept).toBeDefined();
    expect(accept).toContain('Сначала дождитесь решения по технике');
  });

  it('нажатие пункта в шите строки не открывает заодно карточку заявки', async () => {
    renderTab(OPERATOR, [inWorkWithoutDocument()], { mobile: true });
    await screen.findByText('СО-14');

    fireEvent.click(screen.getAllByLabelText('Действия')[0]!);
    const sheet = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.ant-drawer .action-sheet');
      if (!found) throw new Error('шит действий не открылся');
      return found;
    });

    const item = [...sheet.querySelectorAll<HTMLElement>('button')].find(
      (el) => el.textContent === 'Решить заявку',
    )!;
    fireEvent.click(item);

    // The window of the action opened — the one that was asked for, as a sheet from the bottom.
    await waitFor(() =>
      expect(
        [...document.querySelectorAll('.ant-drawer-title')].map((el) => el.textContent),
      ).toContain('Решена: СО-14'),
    );
    /*
     * А карточка заявки — нет. Шит рисуется порталом, но событие идёт по дереву React, то есть
     * через карточку списка, из которой шит открыли: не останови его кто-то, выбор действия
     * открывал бы заявку поверх начатого действия — и человек видел бы два окна вместо одного.
     */
    expect(
      [...document.querySelectorAll('.ant-drawer-title')].map((el) => el.textContent),
    ).not.toContain('Заявка СО-14');
  });
});

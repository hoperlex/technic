import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type {
  AuthUser,
  DepartmentDto,
  OfficeEquipmentRequestOptionDto,
  ServiceRequestDto,
} from '@technic/contracts';
import { json, mockHttp, type HttpMock, type RouteMap } from './http';
import { renderWithUser } from './render';
import { authUser, departmentUser } from './factories/auth';
import { list } from './factories/common';
import { equipmentSelectorOption, equipmentSelectorRoutes } from './factories/officeEquipment';
import { serviceRequest } from './factories/service';
import { objectDto } from './factories/waste';
import { selectOption } from './antd';
import { writeLocalFormDraft } from '@shared/lib';
import { ServiceRequestForm } from '../src/pages/service/ServiceRequestForm';

/**
 * Форма заявки на обслуживание оргтехники без «Для кого заявка» (ADR 0253, замечания заказчика
 * 02.12.2026, пункт 3): один вид заявки, заявитель вместо «Кто обращается», нет вопроса «Что ещё
 * важно знать».
 *
 * Проверяется то, что молча расходится с сервером. Поля заказчика больше нет, и сервер должен
 * получить то же, что получал от него раньше, но без вопроса к человеку:
 *
 * - заведение шлёт отдел-заказчик только там, где портал знает его лучше сервера (отдел, названный
 *   в «Откуда обращаетесь»), иначе поле ОТСУТСТВУЕТ — `null` прочиталось бы как «заявка от площадки»
 *   и выключило подсказку владельцем;
 * - правка не шлёт ни заказчика, ни комментарий: отсутствующее поле сервер читает как «не менялось»,
 *   а пустая строка стёрла бы сохранённый комментарий при каждой правке телефона;
 * - черновик, сохранённый до этого выпуска, не воскрешает вид «расходники», заказчика и комментарий.
 *
 * Роли по имени нигде не спрашиваются: сценарий задаёт учётку с отдельской осью либо без неё, а ось
 * считают те же `useObjectScope`/`useDepartmentScope`, по которым живёт портал. Идентификаторы
 * фикстур условны (`obj-1`, `dep-1`): тело собирается по данным опций, а не разбором строки.
 */

const NORTH = { id: 'obj-1', code: 'ОБ-1', name: 'ЖК Северный' };
const STORE = { id: 'obj-2', code: 'ОБ-2', name: 'Склад-2' };

const NORTH_LABEL = 'ЖК Северный';
const PTO_LABEL = 'ПТО — Производственно-технический';

const IT_DEPARTMENT = { id: 'dep-9', code: 'ИТ', name: 'Служба ИТ' };

function department(over: Partial<DepartmentDto> = {}): DepartmentDto {
  return {
    id: 'dep-1',
    code: 'ПТО',
    name: 'Производственно-технический',
    isActive: true,
    // The department's sites as a set (ADR 0144).
    objects: [],
    heads: [],
    createdAt: '2026-08-01T10:00:00.000Z',
    updatedAt: '2026-08-01T10:00:00.000Z',
    ...over,
  };
}

const DEPARTMENTS = [
  department(),
  department({ id: 'dep-2', code: 'СНБ', name: 'Снабжение' }),
  department({ id: 'dep-9', code: 'ИТ', name: 'Служба ИТ' }),
];

/**
 * Единица глазами формы — проекция селектора (план предмета заявки, Р1): подпись, место, владелец
 * и два признака области. Обе области здесь свои: файл про состав поля заказчика, а про аппарат
 * вне области — свой (`service-request-subject.test.tsx`), и подмешивать к одному другое значило
 * бы проверять два правила одним ожиданием.
 */
function equipment(
  over: Partial<OfficeEquipmentRequestOptionDto> = {},
): OfficeEquipmentRequestOptionDto {
  return equipmentSelectorOption({ object: NORTH, ...over });
}

/**
 * Единиц две и стоят они на разных площадках: смена одной на другую — это и есть проверяемое
 * событие (К10). С единственной единицей `AutoSelect` подставил бы её сам, и менять было бы нечего.
 */
const UNITS = [
  equipment(),
  equipment({ id: 'oe-2', name: 'Brother HL-1110R', inventoryNumber: '0000778', object: STORE }),
];

/**
 * Заявка на технику `oe-1`, стоящую на «ЖК Северном»: правка читает снимки самой заявки, и
 * различать их с действующим справочником — половина проверяемого (Р11а).
 */
function request(over: Partial<ServiceRequestDto> = {}): ServiceRequestDto {
  return serviceRequest({
    equipment: {
      id: 'oe-1',
      name: 'Kyocera M3145',
      serialNumber: '',
      inventoryNumber: '0012345',
      typeName: 'МФУ',
      location: 'Корпус 3, каб. 214',
      warrantyUntil: null,
    },
    object: NORTH,
    responsibleName: 'Штабов С. И.',
    responsiblePhone: '9001234567',
    ...over,
  });
}

/**
 * Оператор оргтехники: объектная ось, отдельской нет. Телефон в учётке — не украшение: заявитель и
 * его номер обязательны (Р49), и без него форма встала бы на своём правиле, а не на заказчике.
 */
const OPERATOR: AuthUser = authUser({
  role: 'shtab',
  /*
   * ОБЕ ПЛОЩАДКИ — СВОИ, и это не щедрость фикстуры. Смена единицы проверяется переездом заказчика
   * с одной площадки на другую (К10), а обе единицы обязаны при этом оставаться в области учётки:
   * аппарат чужой площадки пересобирает поле целиком (план предмета заявки, Р5), и К10 на нём
   * проверялся бы вхолостую. Про чужую площадку — свой файл.
   */
  constructionObjectIds: ['obj-1', 'obj-2'],
  addons: ['office_equipment_operator'],
  phone: '9001234567',
});

/**
 * Тот же оператор с ЕДИНСТВЕННОЙ площадкой: подразделение заявителя у него не спрашивается вовсе
 * (Н11), и ради этого он и заведён — у OPERATOR площадок две, и поле появляется.
 */
const SOLE_OPERATOR: AuthUser = authUser({
  role: 'shtab',
  constructionObjectIds: ['obj-1'],
  addons: ['office_equipment_operator'],
  phone: '9001234567',
});

/**
 * Сотрудник отдела с двумя своими отделами. Именно с двумя: с одним поле оказалось бы запертым
 * единственным вариантом (Р3а), и «площадки в списке нет» было бы неотличимо от «списка нет вовсе».
 *
 * Площадка отдела названа (`departmentObjectIds`, ADR 0062) и совпадает с площадкой техники: иначе
 * фикстура описывала бы аппарат ВНЕ области учётки (`objectInOwnScope: false`), а это другой
 * разговор и другой файл — состав поля там пересобирается целиком (план предмета заявки, Р6).
 */
const DEP_USER: AuthUser = departmentUser('dep-1', ['obj-1'], {
  departmentIds: ['dep-1', 'dep-2'],
  phone: '9001234567',
});

function renderForm(
  user: AuthUser,
  options: {
    request?: ServiceRequestDto;
    units?: OfficeEquipmentRequestOptionDto[];
    routes?: RouteMap;
  } = {},
): HttpMock {
  const http = mockHttp({
    ...equipmentSelectorRoutes(options.units ?? UNITS),
    'GET /departments': () => json(list(DEPARTMENTS)),
    // Справочник площадок к подбору заказчика отношения не имеет: он нужен полю «Откуда
    // обращаетесь» — у оператора двух площадок одного ответа на него нет (Н11).
    'GET /objects': () =>
      json(list([objectDto(), objectDto({ id: 'obj-2', code: 'ОБ-2', name: 'Склад-2' })])),
    ...options.routes,
  });
  renderWithUser(<ServiceRequestForm open request={options.request ?? null} onClose={() => {}} />, {
    user,
  });
  return http;
}

/** Тело последнего запроса — им и проверяется, что ушло на сервер. */
function bodyOf(http: HttpMock, route: string): Record<string, unknown> {
  return http.lastCall(route)?.body as Record<string, unknown>;
}

const CREATE = {
  'POST /service-requests/_create-with-receipt': () =>
    json({ request: request(), mail: 'queued' }, 201),
};
const CREATE_ROUTE = 'POST /service-requests/_create-with-receipt';

/** Заполнить описание, пока форма ждёт справочников, и нажать «Сохранить». */
async function describeAndSave(http: HttpMock, route: string = CREATE_ROUTE): Promise<void> {
  fireEvent.change(screen.getByLabelText('Описание'), {
    target: { value: 'Не захватывает бумагу' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
  await waitFor(() => expect(http.countOf(route)).toBe(1));
}

describe('форма больше не спрашивает лишнего (ADR 0253)', () => {
  it('заведение: нет ни «Для кого заявка», ни «Чем помочь», ни «Что ещё важно знать»', async () => {
    renderForm(OPERATOR);
    await screen.findByLabelText('Описание');

    expect(screen.queryByLabelText('Для кого заявка')).toBeNull();
    expect(document.getElementById('customer')).toBeNull();
    expect(screen.queryByText('Чем помочь')).toBeNull();
    expect(screen.queryByRole('radio', { name: 'Расходники' })).toBeNull();
    expect(screen.queryByLabelText('Что ещё важно знать')).toBeNull();
    // Заявитель — то же поле, что «Кто обращается»: переименовано, а не удалено.
    expect(screen.getByLabelText('Заявитель')).toBeDefined();
    expect(screen.queryByLabelText('Кто обращается')).toBeNull();
  });

  it('правка: тех же вопросов нет', async () => {
    renderForm(OPERATOR, { request: request() });
    await screen.findByLabelText('Описание');

    expect(screen.queryByLabelText('Для кого заявка')).toBeNull();
    expect(screen.queryByLabelText('Что ещё важно знать')).toBeNull();
    expect(screen.getByLabelText('Заявитель')).toBeDefined();
  });
});

describe('заведение: вид один, отдел-заказчика называет автор', () => {
  it('единственная привязка не спрашивается: её подставит сервер', async () => {
    // Оператор с одним объектом и без отделов — самый частый случай, и лишнее поле в форме тут
    // означало бы вопрос, ответ на который известен заранее.
    renderForm(SOLE_OPERATOR, { routes: CREATE });
    await selectOption('Наименование аппарата', /Kyocera/);

    expect(document.getElementById('requesterPlaceId')).toBeNull();
  });

  it('подсказка отдела не отсылает к убранному полю «Для кого заявка»', async () => {
    renderForm(DEP_USER, { routes: CREATE });
    await selectOption('Наименование аппарата', /Kyocera/);

    expect(
      await screen.findByText('Отдел, в котором вы числитесь: от него и заводится заявка'),
    ).toBeDefined();
    expect(screen.queryByText(/заказчик выше/)).toBeNull();
  });

  it('вид уходит явным «repair», комментарий пустой по умолчанию', async () => {
    const http = renderForm(DEP_USER, { routes: CREATE });
    await selectOption('Наименование аппарата', /Kyocera/);
    await selectOption('Откуда обращаетесь', PTO_LABEL);
    await describeAndSave(http);

    const body = bodyOf(http, CREATE_ROUTE);
    expect(body.kind).toBe('repair');
    expect(body.comment).toBe('');
  });

  it('два отдела: названный в «Откуда обращаетесь» уходит и заказчиком, и подразделением заявителя', async () => {
    const http = renderForm(DEP_USER, { routes: CREATE });
    await selectOption('Наименование аппарата', /Kyocera/);
    await selectOption('Откуда обращаетесь', PTO_LABEL);
    await describeAndSave(http);

    const body = bodyOf(http, CREATE_ROUTE);
    // Из двух отделов сервер сам не выберет и ответит 422: единственное место, где портал спрашивает
    // отдел, — «Откуда обращаетесь», и его ответ закрывает оба вопроса.
    expect(body.customerDepartmentId).toBe('dep-1');
    expect(body.requesterDepartmentId).toBe('dep-1');
    expect('requesterObjectId' in body).toBe(false);
  });

  it('один отдел: поле заказчика ОТСУТСТВУЕТ — отдел подставит сервер, а не `null`', async () => {
    const sole = departmentUser('dep-1', ['obj-1'], { phone: '9001234567' });
    const http = renderForm(sole, {
      routes: CREATE,
      units: [equipment({ ownerDepartment: { id: 'dep-1', code: 'ПТО', name: 'ПТО' } })],
    });
    await selectOption('Наименование аппарата', /Kyocera/);
    await describeAndSave(http);

    const body = bodyOf(http, CREATE_ROUTE);
    // `null` значило бы «заявка от площадки, подсказку не применять» — а роль отдела по чужой для
    // площадки технике получила бы 403. Отсутствие поля оставляет подсказку серверу.
    expect('customerDepartmentId' in body).toBe(false);
  });

  it('объектная ось с аппаратом своей площадки: ни отдела, ни объекта в теле нет', async () => {
    const http = renderForm(OPERATOR, { routes: CREATE });
    await selectOption('Наименование аппарата', /Kyocera/);
    await selectOption('Откуда обращаетесь', NORTH_LABEL);
    await describeAndSave(http);

    const body = bodyOf(http, CREATE_ROUTE);
    expect('customerDepartmentId' in body).toBe(false);
    // Площадку заявки даёт карточка единицы, и присланный рядом `objectId` прочитался бы заявлением
    // о расхождении, которого никто не делал.
    expect('objectId' in body).toBe(false);
    expect(body.objectOverridden).toBe(false);
    expect(body.requesterObjectId).toBe('obj-1');
  });

  it('аппарат на другой площадке: объектная ось называет свою — «На какой вашей площадке он стоит»', async () => {
    const stranger = equipment({
      id: 'oe-9',
      name: 'HP LaserJet 107w',
      inventoryNumber: '0000999',
      object: { id: 'obj-9', code: 'ОБ-9', name: 'Склад-9' },
      objectInOwnScope: false,
      inOwnScope: false,
    });
    const http = renderForm(OPERATOR, { routes: CREATE, units: [...UNITS, stranger] });
    await selectOption('Наименование аппарата', /HP LaserJet/);

    // Поле заказчика, где объектная ось прежде называла свою площадку, ушло — вопрос задан здесь.
    await selectOption('На какой вашей площадке он стоит', 'Склад-2');
    await selectOption('Откуда обращаетесь', NORTH_LABEL);
    await describeAndSave(http);

    const body = bodyOf(http, CREATE_ROUTE);
    expect(body.objectOverridden).toBe(true);
    expect(body.objectId).toBe('obj-2');
    expect('customerDepartmentId' in body).toBe(false);
  });
});

describe('правка не трогает заказчика и комментарий', () => {
  const patch = { 'PATCH /service-requests/:id': () => json(request()) };
  const PATCH = 'PATCH /service-requests/:id';

  it('тело правки без `customerDepartmentId` и без `comment`', async () => {
    // Заявка, видимая по сквозной области «Согласования ИТ»: её заказчик этой учётке не принадлежит, и
    // портал, приславший его вместе с правкой телефона, получил бы 403 (Р11б) — а приславший пустую
    // строку комментария, стёр бы сохранённый.
    const http = renderForm(DEP_USER, {
      request: request({ customerDepartment: IT_DEPARTMENT, comment: 'Принтер в 214 каб.' }),
      routes: patch,
    });
    await screen.findByLabelText('Описание');

    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(http.countOf(PATCH)).toBe(1));

    const body = bodyOf(http, PATCH);
    expect('customerDepartmentId' in body).toBe(false);
    expect('comment' in body).toBe(false);
    // Остальное уходит как прежде: правка телефона и описания не потеряна.
    expect(body.responsibleName).toBe('Штабов С. И.');
    expect(body.version).toBeDefined();
  });

  it('заявка от площадки сохраняется так же, без «null»', async () => {
    const http = renderForm(DEP_USER, {
      request: request({ customerDepartment: null, equipmentDepartment: IT_DEPARTMENT }),
      routes: patch,
    });
    await screen.findByLabelText('Описание');

    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(http.countOf(PATCH)).toBe(1));

    // Прежде здесь уходил явный `null` («заявка от площадки»); без поля заказчика его слать нечем, а
    // отсутствие означает «не менялось» — и заведённая заявка остаётся такой, какой её завели.
    expect('customerDepartmentId' in bodyOf(http, PATCH)).toBe(false);
  });
});

const DRAFT_PREFIX = 'technic:form-draft:v1:';

/** A draft written before the release: it still carries the three answers the form stopped asking. */
function writeOldKindDraft(): void {
  writeLocalFormDraft({
    schema: 1,
    id: 'draft-old-kind',
    userId: OPERATOR.id,
    form: 'service-request',
    target: 'create',
    savedAt: Date.now() - 60_000,
    payload: {
      officeEquipmentId: 'oe-1',
      kind: 'consumable',
      customer: 'department:dep-1',
      comment: 'старый комментарий',
      description: 'Закончился тонер',
      responsibleName: 'Штабов С. И.',
      responsiblePhone: '9001234567',
      requesterPlaceId: 'obj-1',
    },
  });
}

/** The copy that `restore` made and the autosave then keeps rewriting from the form's own values. */
function restoredDraftCopy(): { savedAt: number; payload: Record<string, unknown> } | null {
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(DRAFT_PREFIX) || key === `${DRAFT_PREFIX}draft-old-kind`) continue;
    return JSON.parse(localStorage.getItem(key) ?? 'null') as {
      savedAt: number;
      payload: Record<string, unknown>;
    };
  }
  return null;
}

describe('черновик, сохранённый до выпуска, восстанавливается одним видом (ADR 0253)', () => {
  it('значения восстановленной формы не хранят вид, заказчика и комментарий старого черновика', async () => {
    writeOldKindDraft();
    renderForm(OPERATOR, { routes: CREATE });
    fireEvent.click(await screen.findByText('Восстановить'));
    // `restore` writes the copy at once, with the old payload as it was; only the autosave rewrites
    // it from `form.getFieldsValue(true)`, so the copy is read after that rewrite, not before.
    const written = restoredDraftCopy();
    expect(written).not.toBeNull();
    await waitFor(() => expect(restoredDraftCopy()?.savedAt).not.toBe(written?.savedAt), {
      timeout: 5000,
    });

    const stored = restoredDraftCopy()!.payload;
    expect(stored.description).toBe('Закончился тонер');
    // Without `withoutRetiredFields` the form store keeps all three and the autosave writes them back.
    expect('kind' in stored).toBe(false);
    expect('customer' in stored).toBe(false);
    expect('comment' in stored).toBe(false);
  });

  it('«расходники», заказчик и комментарий из старого черновика не возвращаются', async () => {
    writeOldKindDraft();
    const http = renderForm(OPERATOR, { routes: CREATE });
    fireEvent.click(await screen.findByText('Восстановить'));
    await waitFor(() =>
      expect((screen.getByLabelText('Описание') as HTMLTextAreaElement).value).toBe(
        'Закончился тонер',
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(http.countOf(CREATE_ROUTE)).toBe(1));

    const body = bodyOf(http, CREATE_ROUTE);
    // Вид «расходники» завёл бы ремонт расходной заявкой, прежний заказчик — отдел, которого форма
    // уже не показывает и не даёт поправить, а старый комментарий — текст, которого человек не видит.
    expect(body.kind).toBe('repair');
    expect('customerDepartmentId' in body).toBe(false);
    expect(body.comment).toBe('');
  });
});

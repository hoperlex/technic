import { describe, expect, it } from 'vitest';
import {
  ACCESS_PROFILES,
  type AccessSubject,
  accessProfileLabel,
  audienceMatches,
  canWriteChat,
  chatMailNotice,
  chatMailTargets,
  isChatAttachmentVisible,
  isServiceRequestClosed,
  markServiceChatReadSchema,
  MODULE_GRANTS,
  participantSidesOf,
  profilesWith,
  SERVICE_CHAT_FILE_AUDIENCES,
  SERVICE_CHAT_MAX_FILES,
  SERVICE_CHAT_SIDES,
  SERVICE_REQUEST_STATUSES,
  sendServiceChatMessageSchema,
  splitChatAttachments,
  type ServiceChatFacts,
  serviceChatPageQuerySchema,
  type ServiceChatSide,
  serviceChatSideLabels,
} from '@technic/contracts';

/**
 * Стороны обсуждения заявки на обслуживание оргтехники (`office-equipment-chat-plan.md` §3.1).
 *
 * Проверяется перебором `ACCESS_PROFILES`, а не двумя примерами, и это главное решение теста. Обе
 * поломки первой редакции плана — не ошибка в формуле, а СУБЪЕКТ, О КОТОРОМ НЕ ПОДУМАЛИ: подрядчик,
 * у которого право `serviceRequests.status` есть по типу контрагента, и коллега по отделу, которому
 * реплика «Заявителю» адресована, но разговор он не ведёт. Пример их не ловит — он подтверждает то,
 * что автор и так держал в голове; перебор ловит, потому что новый субъект портала обязан появиться
 * в одном из списков ниже и уронить сравнение.
 *
 * Формулы сторон живут в контракте, а факты приходят аргументом (§3.2): у `AccessSubject` нет ни id
 * учётки, ни областей, ни назначения, — поэтому «заказчик» и «исполнитель» здесь проверяются
 * фактами, а «Ведение» и ИТ-служба — КОДАМИ ВЫДАННЫХ НАБОРОВ (план профилей оргтехники, Р9): с Э3
 * профиль модуля опознаётся кодом, а не суммой прав. Сам переезд и его отрицательные случаи живут
 * в `office-equipment-profiles.test.ts`; здесь коды стоят на субъектах ровно затем, чтобы стороны
 * считались так же, как у живой учётки.
 */

const ME = '11111111-1111-4111-8111-111111111111';
const SOMEONE_ELSE = '22222222-2222-4222-8222-222222222222';

/** Никто ни к заявке, ни к её сторонам отношения не имеет: чистые права без единого факта. */
const NO_FACTS: ServiceChatFacts = {
  userId: ME,
  isAuthor: false,
  inCustomerScope: false,
  actsForAssignedService: false,
  isNamedExecutor: false,
};

const facts = (over: Partial<ServiceChatFacts>): ServiceChatFacts => ({ ...NO_FACTS, ...over });

const admin: AccessSubject = { role: 'admin' };
const serviceCompany: AccessSubject = { role: 'operator', counterpartyType: 'service' };
// Надстройка и код набора — одна и та же выдача, читаемая двумя полями (`SYSTEM_GRANT_CODES ...
// satisfies readonly RoleAddon[]`): права спрашивают надстройку, сторону обсуждения — код. Так же
// собирает субъекты и перебор `ACCESS_PROFILES`.
const management: AccessSubject = {
  role: 'shtab',
  addons: ['office_equipment_operator'],
  grantCodes: ['office_equipment_operator'],
};
const itService: AccessSubject = {
  role: 'shtab',
  addons: ['office_equipment_it_approver'],
  grantCodes: ['office_equipment_it_approver'],
};
/**
 * Системный администратор ЦЕЛИКОМ — оба кода профиля (план
 * `docs/office-equipment-access-profiles-plan.md`, Р2 и Р4; этап Э6). Координация приходит
 * надстройкой, работа руками — модульным набором `office_equipment_executor`, и его права субъект
 * несёт `grantPermissions`: надстройки у него нет и не будет, набор заводился сразу набором.
 *
 * Пара нужна файлу целиком, а не только ради одного случая: сторона `service` у своего сотрудника
 * держится ДИЗЪЮНКЦИЕЙ «назначен поимённо И имеет `serviceRequests.execute`» (Р1 плана аудита
 * исполнителей, находка Н9). После разделения набора половина этой пары приходит вторым кодом — и
 * субъект без него стороной исполнителя не становится даже назначенный.
 */
const itServiceExecutor: AccessSubject = {
  role: 'shtab',
  addons: ['office_equipment_it_approver'],
  grantCodes: ['office_equipment_it_approver', 'office_equipment_executor'],
  grantPermissions: [...MODULE_GRANTS.office_equipment_executor.permissions],
};
const observer: AccessSubject = { role: 'observer' };
const colleague: AccessSubject = { role: 'department' };

const participantsIn = (side: ServiceChatSide, f: ServiceChatFacts = NO_FACTS): string[] =>
  ACCESS_PROFILES.filter((subject) => participantSidesOf(subject, f).includes(side)).map(
    accessProfileLabel,
  );

const audienceOf = (side: ServiceChatSide, f: ServiceChatFacts = NO_FACTS): string[] =>
  ACCESS_PROFILES.filter((subject) => audienceMatches({ side }, subject, f)).map(
    accessProfileLabel,
  );

describe('Стороны обсуждения — перебор ACCESS_PROFILES', () => {
  it('словарь сторон и подписи не разъезжаются', () => {
    expect(Object.keys(serviceChatSideLabels)).toEqual([...SERVICE_CHAT_SIDES]);
  });

  /**
   * Сторона «Ведение» — код набора «Оргтехника: ведение» плюс администратор (Р9; прежде —
   * конъюнкция `status` и `assign`). Ровно четыре субъекта: администратор и три базовые роли с этим
   * набором. Субъект, попавший сюда молча, увидит яркими реплики, адресованные администратору
   * модуля, — поэтому список точный, а не «содержит».
   */
  it('сторона «Ведение» — администратор и набор «Оргтехника: ведение», и никто больше', () => {
    expect(participantsIn('operator')).toEqual([
      'Администратор',
      'Штаб + Оргтехника: ведение',
      'Площадка + Оргтехника: ведение',
      'Отдел + Оргтехника: ведение',
      // Офисная пара — этап Э7 плана профилей (Р5): «Ведение» выдаётся и ролям без своей оси.
      // Сторона у них та же самая — код набора один, — и это ровно то, чего добивались: сторону
      // держит КОД, а не роль и не область.
      'Менеджер + Оргтехника: ведение',
      'Диспетчер + Оргтехника: ведение',
    ]);
    // Аудитория и участие у этой стороны совпадают: расходится только `customer` (§3.1).
    expect(audienceOf('operator')).toEqual(participantsIn('operator'));
  });

  /**
   * ПОЛОМКА 1 ПЕРВОЙ РЕДАКЦИИ. `serviceRequests.status` есть у типа контрагента `service` — оно
   * открывает подрядчику его половину цикла. Одного этого права хватило бы, чтобы сервисная
   * компания стала «Ведением»; сегодня её не пускают сразу две половины — набора «Ведение» ей никто
   * не выдавал (Р9), и стоит явное исключение по типу контрагента. Тест держит обе: первое
   * сравнение доказывает, что право у подрядчика действительно есть, — иначе проверка ниже
   * проходила бы по пустой причине.
   */
  it('подрядчик не «Ведение», хотя право serviceRequests.status у него есть', () => {
    expect(profilesWith('serviceRequests.status').map(accessProfileLabel)).toContain(
      'Оператор (внешний исполнитель) — Сервисная компания',
    );
    expect(participantsIn('operator')).not.toContain(
      'Оператор (внешний исполнитель) — Сервисная компания',
    );
    expect(audienceMatches({ side: 'operator' }, serviceCompany, NO_FACTS)).toBe(false);
    // Своя сторона приходит к нему фактом назначения, а не правом: до назначения он в заявке никто.
    expect(participantSidesOf(serviceCompany, NO_FACTS)).toEqual([]);
    expect(participantSidesOf(serviceCompany, facts({ actsForAssignedService: true }))).toEqual([
      'service',
    ]);
  });

  /**
   * Второй рубеж той же поломки — и его перебором `ACCESS_PROFILES` не поймать: такого субъекта в
   * перечне нет и быть не может (наборы полномочий выдаются в базе, ADR 0106). Случай ровно один:
   * подрядчику ВЫДАЛИ набор «Ведение» руками. Код его уже не спасает — код у него настоящий, — и
   * без исключения по типу контрагента исполнитель стал бы заказчиком собственной работы: принимал
   * бы её и согласовывал бы свою же смету глазами «Ведения».
   */
  it('подрядчик с выданным набором «Ведение» остаётся исполнителем', () => {
    const contractorWithGrant: AccessSubject = {
      ...serviceCompany,
      grantCodes: ['office_equipment_operator'],
      grantPermissions: ['serviceRequests.status', 'serviceRequests.assign'],
    };
    expect(participantSidesOf(contractorWithGrant, NO_FACTS)).toEqual([]);
    expect(audienceMatches({ side: 'operator' }, contractorWithGrant, NO_FACTS)).toBe(false);
    // Тот же набор у своего сотрудника «Ведением» делает: исключение по типу контрагента, а не по
    // происхождению кода.
    expect(
      participantSidesOf({ role: 'shtab', grantCodes: ['office_equipment_operator'] }, NO_FACTS),
    ).toEqual(['operator']);
  });

  it('сторона ИТ-службы — код набора «ИТ-служба»: он и администратор', () => {
    expect(participantsIn('it')).toEqual([
      'Администратор',
      'Штаб + Оргтехника: ИТ-служба',
      'Площадка + Оргтехника: ИТ-служба',
      'Отдел + Оргтехника: ИТ-служба',
    ]);
    expect(audienceOf('it')).toEqual(participantsIn('it'));
    // Администратор попадает и в «Ведение», и в ИТ-службу — осознанно (§3.1): он обладает всеми
    // правами, и золотой бейдж «ждёт меня» получает по той же причине. Второе правило про админа,
    // расходящееся с первым, было бы хуже совпадения.
    expect(participantSidesOf(admin, NO_FACTS)).toEqual(['operator', 'it']);
  });

  /**
   * Сторону заказчика и сторону исполнителя правами не вывести ни у одного субъекта портала: это
   * свойства ЗАЯВКИ («он её завёл», «его контрагенту она назначена», «он в списке исполнителей»), а
   * не учётки. Перебор доказывает это разом: без фактов сторон нет ни у кого, с фактом — у каждого.
   */
  it('заказчик и исполнитель считаются фактами, а не правами', () => {
    expect(participantsIn('customer')).toEqual([]);
    expect(participantsIn('service')).toEqual([]);
    const everyone = ACCESS_PROFILES.map(accessProfileLabel);
    expect(participantsIn('customer', facts({ isAuthor: true }))).toEqual(everyone);
    expect(participantsIn('service', facts({ actsForAssignedService: true }))).toEqual(everyone);
    // Поимённый исполнитель — вторая половина дизъюнкции: инхаус-ремонт системного администратора
    // держит сторону сервиса без всякого контрагента. Профиль здесь ПОЛНЫЙ, о двух кодах: с этапа
    // Э6 право `serviceRequests.execute` приносит набор «Оргтехника: исполнитель».
    expect(participantSidesOf(itServiceExecutor, facts({ isNamedExecutor: true }))).toEqual([
      'it',
      'service',
    ]);
    /*
     * И обратное — то, ради чего пара «назначение + право» вообще написана дизъюнкцией (Н9):
     * ОДНОЙ строки назначения мало. Координатор без второго кода назначенным в заявке числиться
     * может (назначение — факт заявки, а не право), но стороной исполнителя он не становится:
     * поле ввода от лица сервиса и яркие реплики ему не полагаются, потому что ходов исполнителя
     * у него нет. До разделения набора этот случай был непроверяем — право и код приходили одной
     * выдачей.
     */
    expect(participantSidesOf(itService, facts({ isNamedExecutor: true }))).toEqual(['it']);
  });

  /**
   * ПОЛОМКА 2 ПЕРВОЙ РЕДАКЦИИ. Аудитория «Заявителю» шире участия намеренно: реплика бьёт по всей
   * стороне заказчика, чтобы вопрос не завис, пока автор в отпуске. Но коллега по отделу и
   * наблюдатель разговора не ведут — иначе они получили бы и поле ввода, и блёклую точку на каждую
   * чужую реплику, то есть шум без действия.
   */
  it('наблюдатель в области заказчика — в аудитории «Заявителю», но не участник', () => {
    const watching = facts({ inCustomerScope: true });
    expect(audienceOf('customer', watching)).toEqual(ACCESS_PROFILES.map(accessProfileLabel));
    expect(participantsIn('customer', watching)).toEqual([]);
    for (const subject of [observer, colleague]) {
      expect(audienceMatches({ side: 'customer' }, subject, watching)).toBe(true);
      expect(participantSidesOf(subject, watching)).toEqual([]);
      expect(canWriteChat(subject, watching, 'new')).toBe(false);
    }
    // Автору участие даёт авторство, и только оно: та же учётка, другой факт.
    expect(participantSidesOf(colleague, facts({ isAuthor: true }))).toEqual(['customer']);
  });

  it('«Всем участникам» — адресат, а не сторона: участником all не бывает никто', () => {
    const all = facts({
      isAuthor: true,
      inCustomerScope: true,
      actsForAssignedService: true,
      isNamedExecutor: true,
    });
    for (const subject of ACCESS_PROFILES) {
      expect(participantSidesOf(subject, all), accessProfileLabel(subject)).not.toContain('all');
      // Обратное — тоже правило: «всем» видит каждый, кому видна заявка, включая наблюдателя.
      expect(audienceMatches({ side: 'all' }, subject, NO_FACTS), accessProfileLabel(subject)).toBe(
        true,
      );
    }
  });

  it('поимённый адресат сравнивается с учёткой, а не с правами', () => {
    expect(audienceMatches({ userId: ME }, observer, NO_FACTS)).toBe(true);
    // Всевластие админа поимённой адресации не касается: реплика одному из двух назначенных
    // инженеров не должна подсвечиваться второму (§5, п. 6 плана).
    expect(audienceMatches({ userId: SOMEONE_ELSE }, admin, NO_FACTS)).toBe(false);
  });
});

describe('Право писать', () => {
  it('участник пишет в любой незакрытой заявке и молчит в закрытой', () => {
    const author = facts({ isAuthor: true });
    for (const status of SERVICE_REQUEST_STATUSES) {
      const closed = isServiceRequestClosed(status);
      for (const subject of [admin, management, itService, serviceCompany, colleague]) {
        expect(
          canWriteChat(subject, author, status),
          `${accessProfileLabel(subject)} ${status}`,
        ).toBe(!closed);
      }
      // Замороженная — не закрытая (Р109): в ней написать нужно как раз больше всего.
      if (status === 'on_hold') expect(canWriteChat(management, NO_FACTS, status)).toBe(true);
    }
  });

  it('наблюдателю нельзя ни в одном статусе', () => {
    for (const status of SERVICE_REQUEST_STATUSES) {
      expect(canWriteChat(observer, facts({ inCustomerScope: true }), status), status).toBe(false);
    }
  });

  it('субъекта может не быть вовсе', () => {
    expect(canWriteChat(null, NO_FACTS, 'new')).toBe(false);
    expect(canWriteChat(undefined, facts({ inCustomerScope: true }), 'new')).toBe(false);
  });
});

describe('Схемы ручек обсуждения', () => {
  const message = (over: Record<string, unknown> = {}) => ({
    body: 'Ждём запчасть',
    addressees: { sides: ['all'] },
    ...over,
  });

  it('текст обязателен и подрезан по краям', () => {
    expect(sendServiceChatMessageSchema.safeParse(message({ body: '' })).success).toBe(false);
    expect(sendServiceChatMessageSchema.safeParse(message({ body: '   ' })).success).toBe(false);
    const parsed = sendServiceChatMessageSchema.parse(message({ body: '  Ждём запчасть  ' }));
    expect(parsed.body).toBe('Ждём запчасть');
    // Граница ровно та же, что у снятого «Примечания исполнителя»: длиннее — это документ, и его
    // подшивают вложением.
    expect(
      sendServiceChatMessageSchema.safeParse(message({ body: 'я'.repeat(2000) })).success,
    ).toBe(true);
    expect(
      sendServiceChatMessageSchema.safeParse(message({ body: 'я'.repeat(2001) })).success,
    ).toBe(false);
  });

  it('реплика без адресата не принимается', () => {
    expect(sendServiceChatMessageSchema.safeParse(message({ addressees: {} })).success).toBe(false);
    expect(
      sendServiceChatMessageSchema.safeParse(message({ addressees: { sides: [], users: [] } }))
        .success,
    ).toBe(false);
  });

  it('«Всем участникам» не сочетается ни с чем', () => {
    expect(
      sendServiceChatMessageSchema.safeParse(message({ addressees: { sides: ['all', 'it'] } }))
        .success,
    ).toBe(false);
    expect(
      sendServiceChatMessageSchema.safeParse(
        message({ addressees: { sides: ['all'], users: [SOMEONE_ELSE] } }),
      ).success,
    ).toBe(false);
    // Порознь оба варианта законны: «всем» — умолчание портала, стороны с исполнителем — обычная
    // адресация.
    expect(sendServiceChatMessageSchema.safeParse(message()).success).toBe(true);
    expect(
      sendServiceChatMessageSchema.safeParse(
        message({ addressees: { sides: ['it', 'service'], users: [SOMEONE_ELSE] } }),
      ).success,
    ).toBe(true);
  });

  it('сторона — только из словаря, поимённый адресат — только учётка', () => {
    expect(
      sendServiceChatMessageSchema.safeParse(message({ addressees: { sides: ['manager'] } }))
        .success,
    ).toBe(false);
    expect(
      sendServiceChatMessageSchema.safeParse(message({ addressees: { users: ['иванов'] } }))
        .success,
    ).toBe(false);
  });

  /**
   * Курсор прочтения. Верхней границы у схемы нет намеренно: `throughSeq` сверяется с `lastSeq`
   * самой заявки, и знает его только сервер — он же отвечает 422 на превышение (§3.4, п. 4).
   */
  it('курсор прочтения — целое от нуля', () => {
    expect(markServiceChatReadSchema.safeParse({ throughSeq: 0 }).success).toBe(true);
    expect(markServiceChatReadSchema.safeParse({ throughSeq: 1_000_000 }).success).toBe(true);
    expect(markServiceChatReadSchema.safeParse({ throughSeq: -1 }).success).toBe(false);
    expect(markServiceChatReadSchema.safeParse({ throughSeq: 1.5 }).success).toBe(false);
  });

  it('страница ленты: умолчание 50, потолок 100, номера с единицы', () => {
    expect(serviceChatPageQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(serviceChatPageQuerySchema.parse({ beforeSeq: '12', limit: '20' })).toEqual({
      beforeSeq: 12,
      limit: 20,
    });
    expect(serviceChatPageQuerySchema.safeParse({ limit: 101 }).success).toBe(false);
    // Ноль — не «с начала ленты», а ошибка клиента: `CHECK seq > 0`, и принятый молча ноль вернул
    // бы пустую страницу вместо истории.
    expect(serviceChatPageQuerySchema.safeParse({ afterSeq: 0 }).success).toBe(false);
  });
});

/**
 * Who a message letter reaches (ADR 0159 decision 9, changed by ADR 0227). The table is checked
 * side by side and the notice by the three facts it reads, because the composer shows the notice
 * before «Отправить» and a wrong line here means a person who believes the author was told.
 */
describe('Письмо по реплике: цели и подпись под «Кому»', () => {
  it('«Заявителю» и «Всем участникам» дают письмо заявителю, остальные стороны — нет', () => {
    expect(chatMailTargets({ sides: ['customer'], users: [] }).targets).toEqual(['requester']);
    expect(chatMailTargets({ sides: ['all'], users: [] }).targets.sort()).toEqual(
      ['office', 'requester', 'service'].sort(),
    );
    for (const side of ['operator', 'it', 'service'] as const) {
      expect(chatMailTargets({ sides: [side], users: [] }).targets).not.toContain('requester');
    }
    // A named executor is a user addressee: it never reaches the author.
    const named = chatMailTargets({ sides: [], users: [ME] });
    expect(named).toEqual({ targets: [], userIds: [ME] });
    // Imported executor notes never mail anyone, the author included.
    expect(chatMailTargets({ sides: ['all'], users: [] }, 'import')).toEqual({
      targets: [],
      userIds: [],
    });
  });

  const reader = (over: Partial<Parameters<typeof chatMailNotice>[1]> = {}) => ({
    mailEnabled: true,
    requesterMailEnabled: true,
    participantSides: ['operator'] as ServiceChatSide[],
    ...over,
  });

  it('подпись называет заявителя, когда его письмо включено', () => {
    expect(chatMailNotice(chatMailTargets({ sides: ['all'], users: [] }), reader())).toBe(
      'Получат письмом: сервисный центр, служба оргтехники, заявитель.',
    );
    expect(chatMailNotice(chatMailTargets({ sides: ['customer'], users: [] }), reader())).toBe(
      'Получат письмом: заявитель.',
    );
  });

  it('автору заявки подпись заявителя не называет: своё сообщение ему не приходит', () => {
    const author = reader({ participantSides: ['customer'] });
    expect(chatMailNotice(chatMailTargets({ sides: ['all'], users: [] }), author)).toBe(
      'Получат письмом: сервисный центр, служба оргтехники.',
    );
    expect(chatMailNotice(chatMailTargets({ sides: ['customer'], users: [] }), author)).toBe(
      'Письма не будет: сообщение адресовано только тем, кто читает его в портале.',
    );
  });

  it('рубильники независимы: выключенное письмо службы не гасит письмо заявителю и наоборот', () => {
    const all = chatMailTargets({ sides: ['all'], users: [] });
    expect(chatMailNotice(all, reader({ mailEnabled: false }))).toBe('Получат письмом: заявитель.');
    expect(chatMailNotice(all, reader({ requesterMailEnabled: false }))).toBe(
      'Получат письмом: сервисный центр, служба оргтехники.',
    );
    // Addressees exist, but their letters are switched off: the line says so instead of
    // pretending the message was addressed to portal readers only.
    const customer = chatMailTargets({ sides: ['customer'], users: [] });
    expect(chatMailNotice(customer, reader({ requesterMailEnabled: false }))).toBe(
      'Письма по этому сообщению сейчас не отправляются — его увидят только в портале.',
    );
    expect(chatMailNotice(all, reader({ mailEnabled: false, requesterMailEnabled: false }))).toBe(
      'Письма по этому сообщению сейчас не отправляются — его увидят только в портале.',
    );
  });
});

describe('Вложения реплики (ADR 0254)', () => {
  const FILE = '5f0c5b5e-7f55-4b0e-9a55-0a6a8a3b7e11';
  const FILE_2 = '8b6d1d58-6a0c-4a43-8d3f-3c1c2f0f4b22';
  const base = { addressees: { sides: ['all'] } };

  it('текст по-прежнему обязателен, пока нет файлов; с файлом реплика без текста допустима', () => {
    expect(sendServiceChatMessageSchema.safeParse({ ...base, body: '' }).success).toBe(false);
    expect(sendServiceChatMessageSchema.safeParse({ ...base }).success).toBe(false);
    const fileOnly = sendServiceChatMessageSchema.parse({ ...base, fileIds: [FILE] });
    expect(fileOnly.body).toBe('');
    expect(fileOnly.fileIds).toEqual([FILE]);
  });

  it('тело предыдущего выпуска (без fileIds) остаётся допустимым и получает пустой список', () => {
    const parsed = sendServiceChatMessageSchema.parse({ ...base, body: 'Ждём запчасть' });
    expect(parsed.fileIds).toEqual([]);
  });

  it('файлов не больше предела, дубли и не-uuid отбиваются', () => {
    const many = Array.from(
      { length: SERVICE_CHAT_MAX_FILES + 1 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    expect(sendServiceChatMessageSchema.safeParse({ ...base, fileIds: many }).success).toBe(false);
    expect(
      sendServiceChatMessageSchema.safeParse({
        ...base,
        fileIds: many.slice(0, SERVICE_CHAT_MAX_FILES),
      }).success,
    ).toBe(true);
    expect(sendServiceChatMessageSchema.safeParse({ ...base, fileIds: [FILE, FILE] }).success).toBe(
      false,
    );
    expect(sendServiceChatMessageSchema.safeParse({ ...base, fileIds: ['x'] }).success).toBe(false);
    expect(
      sendServiceChatMessageSchema.safeParse({ ...base, body: 'a', fileIds: [FILE, FILE_2] })
        .success,
    ).toBe(true);
  });

  /**
   * The rule behind the feed, the history, the letters and the download, over every reader it can
   * meet: the cut is by the audience of the request and by the consumables cut, nothing else.
   */
  it('видимость файла: заявитель не видит файл службы, финансовая аудитория видит оба, подрядчик на расходниках — никакой', () => {
    for (const audience of SERVICE_CHAT_FILE_AUDIENCES) {
      const consumables = { audience: 'finance', consumablesHidden: true } as const;
      expect(isChatAttachmentVisible(audience, consumables), `consumables ${audience}`).toBe(false);
      const finance = { audience: 'finance', consumablesHidden: false } as const;
      expect(isChatAttachmentVisible(audience, finance), `finance ${audience}`).toBe(true);
    }
    const requester = { audience: 'requester', consumablesHidden: false } as const;
    expect(isChatAttachmentVisible('all', requester)).toBe(true);
    expect(isChatAttachmentVisible('service', requester)).toBe(false);
  });

  it('разбиение: заявитель узнаёт, сколько файлов скрыто, подрядчик на расходниках — нет', () => {
    const files = [
      { id: 'a', audience: 'all' as const },
      { id: 'b', audience: 'service' as const },
      { id: 'c', audience: 'service' as const },
    ];
    const asRequester = splitChatAttachments(files, {
      audience: 'requester',
      consumablesHidden: false,
    });
    expect(asRequester.visible.map((f) => f.id)).toEqual(['a']);
    expect(asRequester.hidden).toBe(2);
    const asOffice = splitChatAttachments(files, { audience: 'finance', consumablesHidden: false });
    expect(asOffice.visible.map((f) => f.id)).toEqual(['a', 'b', 'c']);
    expect(asOffice.hidden).toBe(0);
    // His side is cut off from the nomenclature: the count would tell the service about its own file.
    const blind = splitChatAttachments(files, { audience: 'finance', consumablesHidden: true });
    expect(blind).toEqual({ visible: [], hidden: 0 });
  });
});

import { describe, expect, it } from 'vitest';
import {
  PERMISSION_CATALOG,
  permissionsFor,
  roleLabels,
  type GrantDto,
  type Permission,
} from '@technic/contracts';
import {
  applyGrantToggle,
  buildGrantStatements,
  grantAddedPermissions,
  grantCompositionText,
  grantProfileOptions,
  grantRefusals,
  hydrateGrantSelection,
  lockedGrantIds,
  NO_GRANT_EDITS,
  outOfRangeGrants,
  outOfRangeHintText,
  profilePresetCodes,
  roleGateNoticeText,
} from '../src/features/user-account-editor';
import {
  CUSTOM,
  CUSTOM_ID,
  EXECUTOR,
  EXECUTOR_ID,
  grantRef,
  ORDERING,
  ORDERING_ASSIGNED_VERSION,
  ORDERING_ID,
  orderingRef,
  SYSTEM,
  SYSTEM_ID,
} from './factories/grants';

/**
 * Расчётная часть поля «Полномочия» (план «полномочия назначаются в окне учётки», Р4 и §6).
 *
 * Значениями, а не кликами, ровно по причине, названной в самом модуле: **тело запроса здесь не
 * равно значению группы чекбоксов**. Строку про набор, который смена роли гасит, из разметки не
 * достать вовсе — несовместимый набор чекбоксом не показан, — и проверять её через экран значило бы
 * проверять её через то место, где её нет. Экран проверяет `users-grants-form.test.tsx`: там
 * предмет другой — что форма зовёт этот расчёт и кладёт его в тело.
 *
 * Совместимость здесь везде задаётся **каталогом**, а не пересчитывается тестом: так же её узнаёт и
 * портал — списком, который сервер отобрал по роли.
 */

/** Каталог роли «Штаб»: «Заказа техники» в нём нет — эта роль его не принимает. */
const SHTAB_CATALOG: GrantDto[] = [CUSTOM, SYSTEM];
/** Каталог роли «Площадка»: ровно тот набор, который «Штабу» несовместим. */
const SITE_CATALOG: GrantDto[] = [ORDERING];

describe('гидратация галочек (Р4)', () => {
  it('берёт выданные и отмеченные вручную, а несовместимые отбрасывает', () => {
    // Формула Р4 целиком: ((выданные ∪ отмеченные) \ снятые) ∩ каталог итоговой роли. «Заказ
    // техники» выдан, но каталога этой роли не касается — в значении его быть не должно.
    const value = hydrateGrantSelection({
      assigned: [grantRef({ id: SYSTEM_ID }), orderingRef({ roleMismatch: true })],
      catalog: SHTAB_CATALOG,
      edits: { checked: [CUSTOM_ID], unchecked: [] },
    });

    // Порядок — каталожный, а не «сначала выданное, потом отмеченное»: список читают глазами, и
    // строки не должны перескакивать от каждой отметки.
    expect(value).toEqual([CUSTOM_ID, SYSTEM_ID]);
  });

  it('не возвращает галочку, снятую вручную, при следующей смене роли', () => {
    // Без этого администратор снял бы полномочие, сменил роль — и сохранил его обратно, ничего не
    // заметив: гидратация считает от выданных, а выданным набор остаётся до сохранения.
    const edits = applyGrantToggle(NO_GRANT_EDITS, [CUSTOM_ID], []);

    const value = hydrateGrantSelection({ assigned: [grantRef()], catalog: [CUSTOM], edits });

    expect(value).toEqual([]);
  });

  it('взведённое переводом ролей не даёт снять даже ручной правкой', () => {
    // Снятие такого назначения — часть подготовленного перевода, и решается оно в реестре выдач.
    // Попади оно в «снятые» обходом (устаревшая разметка, чужая правка), молчаливая потеря части
    // перевода была бы дороже лишней проверки.
    const value = hydrateGrantSelection({
      assigned: [grantRef({ origin: 'migration' })],
      catalog: [CUSTOM],
      edits: { checked: [], unchecked: [CUSTOM_ID] },
    });

    expect(value).toEqual([CUSTOM_ID]);
  });
});

describe('подстановка по пожеланию (план активации, §3.6)', () => {
  /**
   * Что предлагает пожелание «сотрудник объекта» — **коды**, а не идентификаторы: код набора
   * стабилен навсегда, `id` строки каталога — нет, и таблица умолчаний, помнящая `id`, разошлась бы
   * с базой при первой же пересборке справочника.
   */
  const WISHED = [ORDERING.code];

  /** Нерассмотренная заявка: назначений у неё нет вовсе — отмечать нечего, кроме предложенного. */
  const PENDING = { assigned: [], edits: NO_GRANT_EDITS };

  it('отмечает набор, чей код предложен пожеланием', () => {
    const value = hydrateGrantSelection({
      ...PENDING,
      catalog: SITE_CATALOG,
      suggestedCodes: WISHED,
    });

    expect(value).toEqual([ORDERING_ID]);
  });

  it('не находит кода, которого в живом каталоге нет, — и молчит об этом', () => {
    // Набор переименовали или вывели из роли: источник правды здесь каталог, а не таблица
    // умолчаний. Отметить нечего, и придумывать `id` подстановке не из чего — она просто молчит.
    const renamed = hydrateGrantSelection({
      ...PENDING,
      catalog: SITE_CATALOG,
      suggestedCodes: ['grant_renamed_last_year'],
    });

    expect(renamed).toEqual([]);
  });

  it('снятое руками не возвращает ни пересчёт, ни возврат роли', () => {
    // Подстановка — предложение экрана, а не решение: сняв галочку, администратор ответил на него,
    // и повторять предложение на каждом пересчёте значило бы спорить с человеком. Держит это
    // `unchecked` — то самое множество, ради которого его и завели (Р4), а не отдельное правило.
    const edits = applyGrantToggle(NO_GRANT_EDITS, [ORDERING_ID], []);
    const wished = { assigned: [], suggestedCodes: WISHED, edits };

    expect(hydrateGrantSelection({ ...wished, catalog: SITE_CATALOG })).toEqual([]);
    // Сменил роль и вернул обратно — предложенное не воскресло: снятое руками сильнее пожелания и
    // живёт, пока открыто окно. Закрытие окна ручные отметки сбросит, и предложение прозвучит снова.
    expect(hydrateGrantSelection({ ...wished, catalog: SHTAB_CATALOG })).toEqual([]);
    expect(hydrateGrantSelection({ ...wished, catalog: SITE_CATALOG })).toEqual([]);
  });

  it('смена роли гасит предложенное сама, а возврат роли его возвращает', () => {
    // Сценарий, на котором видно, что полномочия и поля формы — разные механики (§3.5): поля
    // подставляет автомат инициализации однажды, а наборы живут множеством и пересчитываются на
    // каждой смене роли. «Заказ техники» совместим только с «Площадкой» и у «Штаба» выпадает из
    // пересечения — без единой строки, гасящей его отдельно.
    const site = { ...PENDING, catalog: SITE_CATALOG, suggestedCodes: WISHED };
    expect(hydrateGrantSelection(site)).toEqual([ORDERING_ID]);

    expect(hydrateGrantSelection({ ...site, catalog: SHTAB_CATALOG })).toEqual([]);

    // Вернули роль — вернулась и галочка: пожелание никуда не делось, а ручных отметок не было.
    expect(hydrateGrantSelection(site)).toEqual([ORDERING_ID]);
  });

  it('в теле запроса предложенное выглядит выдачей — тем же расчётом, что и отметка руками', () => {
    // Ради этого подстановка и живёт в гидратации: тело собирается от её значения, и несовместимое
    // на сервер не уйдёт никаким путём. Роль «до» у заявки пуста — её и назначает одобрение.
    const selected = hydrateGrantSelection({
      ...PENDING,
      catalog: SITE_CATALOG,
      suggestedCodes: WISHED,
    });

    const rows = buildGrantStatements({
      assigned: [],
      catalog: SITE_CATALOG,
      selected,
      roleBefore: null,
      roleAfter: 'site',
    });

    expect(rows).toEqual([{ id: ORDERING_ID, version: ORDERING.version, selected: true }]);
  });
});

describe('сборка высказывания (§6, §4.2, §4.3)', () => {
  it('site → shtab: гасимый набор назван строкой с selected: false, версия — из назначения', () => {
    // Обратный переход выражается только так: в группе чекбоксов набора нет вовсе — он несовместим
    // и не показан, — а сказать о нём форма обязана (§4.2). `false` здесь означает не «снять», а
    // «вижу, что перестаёт действовать» (§4.3).
    const rows = buildGrantStatements({
      assigned: [orderingRef()],
      catalog: SHTAB_CATALOG,
      selected: [],
      roleBefore: 'site',
      roleAfter: 'shtab',
    });

    // Версия каталожной быть не может: в каталоге «Штаба» этого набора нет — она приходит из
    // `UserAccountDto.grants` (Р7).
    expect(rows).toEqual([
      { id: ORDERING_ID, version: ORDERING_ASSIGNED_VERSION, selected: false },
    ]);
  });

  it('shtab → site: зажигаемый назван с selected: true, версия — каталожная', () => {
    // Прямой переход: галочку никто не ставил — её поставила гидратация, — а состав набора с новой
    // ролью зажигается. Подписывают при этом тот состав, который форма показала подсказкой, то есть
    // каталожный, а не запомненный назначением.
    const rows = buildGrantStatements({
      assigned: [orderingRef({ roleMismatch: true, origin: 'migration' })],
      catalog: SITE_CATALOG,
      selected: [ORDERING_ID],
      roleBefore: 'shtab',
      roleAfter: 'site',
    });

    expect(rows).toEqual([{ id: ORDERING_ID, version: ORDERING.version, selected: true }]);
  });

  it('при неизменной роли переключаемых строк нет вовсе', () => {
    // Назначение вне диапазона роли операцией не затрагивается (Р4): правка телефона не обязана
    // высказываться о наборе, действие которого никто не менял.
    const rows = buildGrantStatements({
      assigned: [orderingRef({ roleMismatch: true })],
      catalog: SHTAB_CATALOG,
      selected: [],
      roleBefore: 'shtab',
      roleAfter: 'shtab',
    });

    expect(rows).toEqual([]);
  });

  it('называет все управляемые назначения, но не весь каталог', () => {
    // Правило полноты (§4.2): о снятом сказано `false`, об оставшемся — `true`, и «снял» становится
    // отличимо от «не показал». А набор, который учётке никогда не выдавали и не отметили сейчас,
    // в теле не нужен: операция о нём ничего не решает.
    const rows = buildGrantStatements({
      assigned: [grantRef({ id: CUSTOM_ID }), grantRef({ id: SYSTEM_ID, version: SYSTEM.version })],
      catalog: [CUSTOM, SYSTEM, ORDERING],
      selected: [CUSTOM_ID],
      roleBefore: 'shtab',
      roleAfter: 'shtab',
    });

    expect(rows).toEqual([
      { id: CUSTOM_ID, version: CUSTOM.version, selected: true },
      { id: SYSTEM_ID, version: SYSTEM.version, selected: false },
    ]);
  });

  it('отмеченный, но ещё не выданный набор — это выдача', () => {
    const rows = buildGrantStatements({
      assigned: [],
      catalog: SITE_CATALOG,
      selected: [ORDERING_ID],
      roleBefore: 'site',
      roleAfter: 'site',
    });

    expect(rows).toEqual([{ id: ORDERING_ID, version: ORDERING.version, selected: true }]);
  });

  it('набор, версии которого не знают ни каталог, ни назначения, в тело не идёт', () => {
    // Подписывают состав, а он здесь неизвестен: сказать о таком наборе нечего, и молчание честнее
    // выдуманной версии.
    const rows = buildGrantStatements({
      assigned: [],
      catalog: SITE_CATALOG,
      selected: [CUSTOM_ID],
      roleBefore: 'site',
      roleAfter: 'site',
    });

    expect(rows).toEqual([]);
  });
});

describe('строка «Добавится» (§6)', () => {
  it('у заявки показывает права полномочий, а не права самой роли', () => {
    // У нерассмотренной заявки список прав пуст, и вычитание из него вернуло бы всё, что даёт роль.
    // Считается поэтому двумя полными субъектами — «должность» и «должность плюс наборы».
    const added = grantAddedPermissions({
      role: 'site',
      counterpartyType: null,
      catalog: SITE_CATALOG,
      selected: [ORDERING_ID],
    });

    expect(added).toEqual(ORDERING.permissions);
    for (const own of permissionsFor({ role: 'site' })) {
      expect(added).not.toContain(own);
    }
  });

  it('ничего не добавляет, когда права набора уже даёт должность', () => {
    // «Менеджер» заказывает технику по своей роли: тот же набор не добавляет ему ничего, и форма
    // обязана сказать это, а не показать список, который человек уже имеет.
    const added = grantAddedPermissions({
      role: 'manager',
      counterpartyType: null,
      catalog: SITE_CATALOG,
      selected: [ORDERING_ID],
    });

    expect(added).toEqual([]);
  });

  it('неотмеченные наборы в расчёт не берёт', () => {
    const added = grantAddedPermissions({
      role: 'site',
      counterpartyType: null,
      catalog: SITE_CATALOG,
      selected: [],
    });

    expect(added).toEqual([]);
  });

  /*
   * O16, 07.12.2026: the server drops what the matrix forbids from the permissions a set gives a
   * counterparty-scoped role, so the line must not promise an executor the full directory read or
   * the waybill journal just because a set from before the ban still carries them. The same set
   * keeps both lines for an employee — the control that the cut is the executor's alone.
   */
  describe('набор, выданный исполнителю до запрета матрицы', () => {
    const LEGACY: GrantDto = {
      ...CUSTOM,
      id: ORDERING_ID,
      code: 'legacy-directories',
      name: 'Старый набор',
      permissions: ['directories.read', 'waybills.read', 'wasteRequests.update'],
      roles: ['operator', 'department'],
    };

    it('не обещает ему справочники и путевые листы, а право модуля заявок оставляет', () => {
      const added = grantAddedPermissions({
        role: 'operator',
        counterpartyType: 'operator',
        catalog: [LEGACY],
        selected: [LEGACY.id],
      });

      expect(added).not.toContain('directories.read');
      expect(added).not.toContain('waybills.read');
      expect(added).toContain('wasteRequests.update');
    });

    it('сотруднику те же права показывает как есть', () => {
      const added = grantAddedPermissions({
        role: 'department',
        counterpartyType: null,
        catalog: [LEGACY],
        selected: [LEGACY.id],
      });

      expect(added).toContain('waybills.read');
    });
  });
});

describe('назначения вне диапазона и неснимаемые', () => {
  it('вне диапазона — те выданные, которых нет в каталоге итоговой роли', () => {
    const outOfRange = outOfRangeGrants([grantRef(), orderingRef()], SHTAB_CATALOG);

    expect(outOfRange.map((g) => g.id)).toEqual([ORDERING_ID]);
  });

  it('неснимаемы только взведённые переводом ролей', () => {
    const locked = lockedGrantIds([grantRef(), orderingRef({ origin: 'migration' })]);

    expect([...locked]).toEqual([ORDERING_ID]);
  });
});

describe('ручные отметки (Р4)', () => {
  it('снятая галочка переезжает из отмеченных в снятые и обратно', () => {
    // Множества взаимоисключающие: отметив снятое, человек берёт своё слово назад целиком — иначе
    // назначение осталось бы одновременно и снятым, и отмеченным.
    const checked = applyGrantToggle(NO_GRANT_EDITS, [CUSTOM_ID], [CUSTOM_ID, SYSTEM_ID]);
    expect(checked).toEqual({ checked: [SYSTEM_ID], unchecked: [] });

    const unchecked = applyGrantToggle(checked, [CUSTOM_ID, SYSTEM_ID], [CUSTOM_ID]);
    expect(unchecked).toEqual({ checked: [], unchecked: [SYSTEM_ID] });

    const again = applyGrantToggle(unchecked, [CUSTOM_ID], [CUSTOM_ID, SYSTEM_ID]);
    expect(again).toEqual({ checked: [SYSTEM_ID], unchecked: [] });
  });
});

describe('тексты поля', () => {
  it('смена роли объявляет последствие, а не снятие', () => {
    const text = roleGateNoticeText('commandant', [orderingRef()]);

    expect(text).toContain(`«${ORDERING.name}»`);
    expect(text).toContain(roleLabels.commandant);
    expect(text).toContain('не действует');
    // Главное отличие от прежних надстроек: назначение остаётся жить, гаснут только права по нему.
    // Скажи форма «снято», администратор пошёл бы выдавать набор заново, а он никуда не девался.
    expect(text).toContain('назначение остаётся');
    expect(text).not.toMatch(/снят[аоы]/);
  });

  it('о двух наборах говорит во множественном числе', () => {
    const text = roleGateNoticeText('commandant', [orderingRef(), grantRef()]);

    expect(text).toContain(`«${ORDERING.name}», «${CUSTOM.name}»`);
    expect(text).toContain('не действуют');
    expect(text).toContain('назначения остаются');
  });

  it('молчит, когда гасить нечего или роль не выбрана', () => {
    expect(roleGateNoticeText('commandant', [])).toBeNull();
    expect(roleGateNoticeText(null, [orderingRef()])).toBeNull();
  });

  it('справка под полем называет то, что выдано, но не действует', () => {
    expect(outOfRangeHintText([])).toBeNull();

    const hint = outOfRangeHintText([orderingRef()]);
    expect(hint).toContain(`«${ORDERING.name}»`);
    expect(hint).toContain('реестре выдач');
  });

  it('подсказка набора называет состав правами, а сквозную область — отдельной фразой', () => {
    const label = (permission: Permission): string => PERMISSION_CATALOG[permission].label;

    // Пользовательский набор: только состав — области он не меняет.
    const custom = grantCompositionText(CUSTOM);
    expect(custom).toContain(label('audit.read'));
    expect(custom).not.toContain('Область');

    // Набор ИТ-службы отличается от прочих не правом, а тем, что видит модуль целиком, минуя
    // область роли. Умолчи форма об этом — набор выдавали бы, считая, что человек останется в
    // своём отделе.
    const system = grantCompositionText(SYSTEM);
    expect(system).toContain(label('serviceRequests.assign'));
    expect(system).toContain('Область');
    expect(system).toContain('видит эти разделы целиком');

    // Пустой набор доступа не даёт, и сказать это надо словами, а не пустой строкой состава.
    expect(grantCompositionText({ ...CUSTOM, permissions: [] })).toContain('Прав в наборе нет');
  });

  /*
   * O16, 07.12.2026: a set from before the ban carries rights the server drops for an executor. The
   * hint must tell what the set gives THAT role — listing `directories.read` as given would promise
   * the full read the account never gets — and name the part that does not act.
   */
  describe('набор, выданный исполнителю до запрета матрицы', () => {
    const label = (permission: Permission): string => PERMISSION_CATALOG[permission].label;
    const LEGACY: GrantDto = {
      ...CUSTOM,
      id: ORDERING_ID,
      code: 'legacy-directories',
      name: 'Старый набор',
      permissions: ['directories.read', 'wasteRequests.update'],
      roles: ['operator', 'department'],
    };

    it('подсказка роли исполнителя не обещает справочники и называет недействующее', () => {
      const text = grantCompositionText(LEGACY, 'operator');
      expect(text).toContain(`Даёт: ${label('wasteRequests.update')}`);
      expect(text).toContain(`У этой роли не действует: ${label('directories.read')}`);
      expect(text.split('. У этой роли')[0]).not.toContain(label('directories.read'));
    });

    it('набор целиком из запрещённого говорит, что роли он ничего не даёт', () => {
      const text = grantCompositionText(
        { ...LEGACY, permissions: ['directories.read'] },
        'operator',
      );
      expect(text).toContain('Этой роли набор ничего не даёт');
      expect(text).not.toContain('Даёт:');
    });

    it('сотруднику и без роли подсказка называет состав как есть', () => {
      for (const role of ['department', null] as const) {
        const text = grantCompositionText(LEGACY, role);
        expect(text).toContain(label('directories.read'));
        expect(text).not.toContain('не действует');
      }
    });

    it('отказ называет тот же барьер, что сервер: набор исполнителю закрыт, сотруднику нет', () => {
      const catalog: GrantDto[] = [
        LEGACY,
        { ...LEGACY, id: CUSTOM_ID, permissions: ['wasteRequests.update'] },
      ];
      const executor = grantRefusals('operator', catalog);
      expect([...executor.keys()]).toEqual([LEGACY.id]);
      expect(executor.get(LEGACY.id)).toContain(roleLabels.operator);
      expect(executor.get(LEGACY.id)).toContain('нет фильтрации по её области');
      expect(grantRefusals('department', catalog).size).toBe(0);
      expect(grantRefusals(null, catalog).size).toBe(0);
    });
  });
});

describe('пресет бизнес-профиля оргтехники (план профилей, Р7)', () => {
  /** Каталог роли, которой положены оба кода профиля ИТ: на нём и проверяется пара. */
  const IT_CATALOG: GrantDto[] = [CUSTOM, EXECUTOR, SYSTEM];
  /** Ничего не выдано и ничего не тронуто: отмечает только сам пресет. */
  const CLEAN = { assigned: [], edits: NO_GRANT_EDITS };

  it('выбор профиля отмечает его наборы — и только их', () => {
    // Пресет — третье множество той же формулы (Р7), а не присваивание в поле: он лишь дополняет
    // «предложенные», а пересечение с каталогом и вычитание снятого работают как работали.
    const value = hydrateGrantSelection({
      ...CLEAN,
      catalog: IT_CATALOG,
      suggestedCodes: profilePresetCodes('operator'),
    });

    // «Ведения» в этом каталоге нет вовсе — отмечать нечего, и выдумывать `id` пресету не из чего.
    expect(value).toEqual([]);
  });

  it('профиль ИТ отмечает ОБА кода: половина профиля — не профиль', () => {
    // Единственный профиль о двух кодах (Р2): координация («что с этой заявкой») и работа руками
    // («я её и чиню») — разные полномочия, и отмеченный один из них дал бы человека, который либо
    // назначаем исполнителем, но модуля не видит, либо наоборот.
    const value = hydrateGrantSelection({
      ...CLEAN,
      catalog: IT_CATALOG,
      suggestedCodes: profilePresetCodes('it'),
    });

    // Порядок — каталожный: пресет отмечает галочки, а не переставляет список.
    expect(value).toEqual([EXECUTOR_ID, SYSTEM_ID]);
  });

  it('снятое руками пресет не возвращает', () => {
    // То самое свойство, ради которого выбор кладётся в «предложенные», а не отмечает галочки сам:
    // снятия вычитаются последними, и спорить с администратором формуле нечем.
    const edits = applyGrantToggle(NO_GRANT_EDITS, [SYSTEM_ID], []);

    const value = hydrateGrantSelection({
      assigned: [],
      catalog: IT_CATALOG,
      edits,
      suggestedCodes: profilePresetCodes('it'),
    });

    expect(value).toEqual([EXECUTOR_ID]);
  });

  it('«Сервисный центр» не предлагает ни одного кода', () => {
    // Профиль выражен парой «роль `operator` + тип контрагента `service`» (Р11), и пустой список
    // кодов в реестре — сформулированный запрет, а не пропуск: набор раздал бы права по базовой
    // области, которой у подрядчика нет.
    expect(profilePresetCodes('service')).toEqual([]);
    expect(
      hydrateGrantSelection({
        ...CLEAN,
        catalog: IT_CATALOG,
        suggestedCodes: profilePresetCodes('service'),
      }),
    ).toEqual([]);
  });

  it('профиля не выбирали — форма ведёт себя так, будто пресета нет', () => {
    expect(profilePresetCodes(null)).toEqual([]);
  });

  it('список профилей показывает «Сервисный центр» выключенным и объясняет, чем он выдаётся', () => {
    const options = grantProfileOptions(IT_CATALOG);
    const service = options.find((o) => o.value === 'service');

    // Молча спрятать его нельзя: администратор ищет в списке все четыре профиля, и пропавший
    // читался бы как «такого профиля нет» либо «я его уже выдал» (Р11).
    expect(service).toBeTruthy();
    expect(service?.disabled).toBe(true);
    expect(service?.label).toContain('Оператор');
    expect(service?.label).toContain('контрагентом');
  });

  it('профиль, ни одного кода которого этой роли не положено, в списке не предлагается', () => {
    // Несовместимость показывается тем же способом, что и у набора: каталог отобран сервером по
    // роли, и предлагать профиль, который ничего бы не отметил, — обещать несуществующее.
    const options = grantProfileOptions([CUSTOM]).map((o) => o.value);

    expect(options).toEqual(['service']);
  });

  it('профиль виден там, где его коды в каталоге есть', () => {
    // Якорь к проверке выше: пустой список пунктов был бы зелёным и на сломанном отборе.
    const options = grantProfileOptions(IT_CATALOG).map((o) => o.value);

    expect(options).toEqual(['it', 'service']);
  });
});

import { describe, expect, it } from 'vitest';
import {
  ACCESS_PROFILES,
  accessProfileLabel,
  actsForCounterparty,
  allowedServiceStatusTransitions,
  allowedStatusTransitions,
  can,
  canTransitionStatus,
  canUse,
  COUNTERPARTY_TYPE_PERMISSIONS,
  COUNTERPARTY_TYPES,
  COUNTERPARTY_TYPES_WITH_ACCOUNTS,
  counterpartyTypeHasAccounts,
  isCounterpartyScopedRole,
  isDepartmentScopedRole,
  isObjectScopedRole,
  isPersonScopedRole,
  isPlaceScopedRole,
  OPERATOR_STATUS_TRANSITIONS,
  PERMISSIONS,
  permissionsFor,
  REQUEST_STATUSES,
  profilesWith,
  ROLE_ADDON_PERMISSIONS,
  ROLE_PERMISSIONS,
  ROLES,
  SERVICE_REQUEST_PERMISSIONS,
  type AccessSubject,
  type CounterpartyType,
  type Permission,
  type RequestStatus,
  type Role,
} from '@technic/contracts';

/** Площадка для проверок правила видимости раздела (ADR 0062). */
const OBJECT_A = '11111111-1111-1111-1111-111111111111';

/** Субъект доступа роли без контрагента: у всех ролей, кроме исполнителя, он совпадает с ролью. */
const of = (role: Role): AccessSubject => ({ role });
/** Внешний исполнитель: роль плюс тип контрагента — модуль работы задаёт он (ADR 0038). */
const wasteOperator: AccessSubject = { role: 'operator', counterpartyType: 'operator' };
const vehicleLessor: AccessSubject = { role: 'operator', counterpartyType: 'vehicle_lessor' };
/** Сервисная компания (ADR 0085) — третий тип с учётками: исполнитель заявок на обслуживание. */
const serviceCompany: AccessSubject = { role: 'operator', counterpartyType: 'service' };
/** The mechanization lessor (lessor receipt plan, P10) — the fourth type with accounts. */
const mechLessor: AccessSubject = { role: 'operator', counterpartyType: 'mech_lessor' };

/** Заказчики модуля обслуживания (ADR 0085): площадка и офис — по две роли с каждой стороны. */
const SERVICE_CUSTOMER_ROLES: Role[] = ['shtab', 'rukstroy', 'department', 'department_head'];

/** Оператор оргтехники (ADR 0086) — надстройка на своих базовых ролях. */
const officeOperators: AccessSubject[] = [
  { role: 'shtab', addons: ['office_equipment_operator'] },
  { role: 'department', addons: ['office_equipment_operator'] },
];

/**
 * Профиль без надстроек (ADR 0086) — субъект «роль как есть» (плюс тип контрагента у исполнителя).
 * Надстройка выдаётся поимённо, конкретной учётке, а роль означает «всем, кто так работает»: круги
 * этих двух ответов считаются по отдельности и сравниваются тоже по отдельности.
 */
const isPlainProfile = (s: AccessSubject): boolean => !s.addons?.length;

/** Роли, которым право даёт сама роль, — обратный поиск без профилей с надстройкой. */
const rolesWith = (permission: Permission): (Role | null)[] =>
  profilesWith(permission)
    .filter(isPlainProfile)
    .map((s) => s.role);

/** Профили, у которых право есть при надстройке (ADR 0086), — второй половиной того же поиска. */
const addonProfilesWith = (permission: Permission): AccessSubject[] =>
  profilesWith(permission).filter((s) => !isPlainProfile(s));

describe('матрица прав', () => {
  it('у каждой роли объявлен свой набор прав, и все права из него существуют', () => {
    const known = new Set<string>(PERMISSIONS);
    for (const role of ROLES) {
      expect(ROLE_PERMISSIONS[role], role).toBeDefined();
      for (const permission of ROLE_PERMISSIONS[role]) {
        expect(known.has(permission), `${role}: ${permission}`).toBe(true);
      }
    }
  });

  it('у каждого типа контрагента объявлен свой набор прав, и все права из него существуют', () => {
    const known = new Set<string>(PERMISSIONS);
    for (const type of COUNTERPARTY_TYPES) {
      expect(COUNTERPARTY_TYPE_PERMISSIONS[type], type).toBeDefined();
      for (const permission of COUNTERPARTY_TYPE_PERMISSIONS[type]) {
        expect(known.has(permission), `${type}: ${permission}`).toBe(true);
      }
    }
  });

  it('каждое право кому-то выдано: право без субъектов — забытая строка матрицы', () => {
    const orphaned = PERMISSIONS.filter((p) => profilesWith(p).length === 0);
    expect(orphaned).toEqual([]);
  });

  it('учётка без роли не может ничего', () => {
    for (const permission of PERMISSIONS) {
      expect(can(null, permission), permission).toBe(false);
      expect(can({ role: null }, permission), permission).toBe(false);
    }
    expect(permissionsFor(null)).toEqual([]);
  });

  it('администратор может всё', () => {
    for (const permission of PERMISSIONS) {
      expect(can(of('admin'), permission), permission).toBe(true);
    }
  });

  /**
   * Надстройка (ADR 0086) — третий источник прав, и в матрице она обязана оставаться добавкой:
   * профиль с надстройкой отличается от своей базовой роли ровно на её права — не больше и не в
   * другую сторону. Проверка идёт по всем профилям сразу, а не по одному штабу: следующая
   * надстройка попадёт сюда сама, и первое же лишнее право уронит тест — в том числе право,
   * приписанное надстройке вместо роли (тогда оно потерялось бы у всех, кому надстройку не выдали).
   */
  it('профиль с надстройкой = базовая роль плюс права надстройки', () => {
    const withAddons = ACCESS_PROFILES.filter((s) => !isPlainProfile(s));
    expect(withAddons).not.toEqual([]);
    for (const profile of withAddons) {
      const granted = (profile.addons ?? []).flatMap((addon) => ROLE_ADDON_PERMISSIONS[addon]);
      expect(new Set(permissionsFor(profile)), accessProfileLabel(profile)).toEqual(
        new Set([...permissionsFor({ role: profile.role }), ...granted]),
      );
    }
  });
});

describe('права ролей', () => {
  /**
   * Менеджер и диспетчер совпадали по правам буквально: роли различаются организационно, а работу
   * с заявками и справочниками ведут одинаково. ADR 0101 развёл их первым правом — коррекцией
   * задним числом (Р4), — и дальше расхождение только росло, всякий раз по одной причине: чинит и
   * рассылает тот, кому звонят.
   *
   * Проверка поэтому не «наборы равны», а «равны с точностью до названного расхождения», и
   * расхождение держится списком: право, тихо просочившееся в одну из ролей, обязано уронить тест,
   * а разошедшееся осознанно — прийти сюда строкой с объяснением, за что оно у диспетчера.
   *
   * С 10.09.2026 расхождение стало ДВУСТОРОННИМ (ADR 0181): круг заявителя оргтехники выдан
   * менеджеру матрицей, а диспетчеру он по-прежнему приходит набором «Оргтехника: заявитель».
   * Поэтому вычитаются теперь оба списка, а не один: односторонняя проверка молча пропустила бы
   * право, дописанное менеджеру сверх названного здесь круга. Решение
   * `docs/adr/0217-manager-auto-part-receipts.md` добавило ведение чеков автозапчастей.
   */
  it('диспетчер ведёт справочники наравне с менеджером и расходится с ним в обе стороны', () => {
    expect(can(of('dispatcher'), 'directories.write')).toBe(true);
    const DISPATCHER_ONLY: Permission[] = [
      // Коррекция задним числом (ADR 0101, Р4): расхождение «в портале одно, в жизни другое»
      // видит диспетчер — ему звонят с объекта про не ту машину.
      'waybills.correct',
      // Возврат заявки в «Новую»: заявку, взятую в работу по ошибке, снимают с неё в тот же день,
      // а не в следующий рабочий день администратора.
      'requests.rollbackStatus',
      // Рассылки (ADR 0093): расписание и аудитория писем — та же диспетчерская работа, и держать
      // её за администратором значило бы ходить к нему за каждым окном дней.
      'mailings.read',
      'mailings.manage',
      // Продление аренды механизации (план `docs/mechanization-module-plan.md`, Р9) — пятое
      // расхождение и решение заказчика: продлить значит согласиться платить дальше, а звонит
      // арендодателю диспетчер. Ведение аренды у ролей общее — расходятся они ровно продлением.
      'mechRequests.extend',
    ];
    /*
     * Обратная половина расхождения — круг заявителя оргтехники (ADR 0181, решение заказчика
     * 10.09.2026). У менеджера он стоит в матрице, у диспетчера приходит набором, и это осознанная
     * асимметрия: `manager` — временная роль-заплатка, и её строка в матрице уйдёт вместе с ней, а
     * поимённая выдача пережила бы удаление роли мусором в `grant_roles` и `user_grants`.
     *
     * Права здесь перечислены, а не взяты из `SERVICE_REQUEST_CUSTOMER_PERMISSIONS`: список,
     * сверяемый сам с собой, не поймал бы ни одного расширения — а расширение круга заказчика
     * обязано приезжать сюда строкой и объясняться, потому что вместе с ролями площадки оно
     * достаётся теперь и всей диспетчерской разом.
     */
    const MANAGER_ONLY: Permission[] = [
      'serviceRequests.read',
      'serviceRequests.create',
      'serviceRequests.update',
      'serviceRequests.delete',
      'serviceRequests.files',
      // Сообщение об аппарате, которого нет в справочнике (ADR 0165): тупик того же человека на
      // том же шаге выбора предмета, поэтому право живёт в общем списке заказчика и приезжает
      // менеджеру вместе с ним.
      'officeEquipment.propose',
      // `docs/adr/0217-manager-auto-part-receipts.md`: temporary `manager` needs the broader
      // workflow. The permission includes receipt creation and editing, but permanent deletion
      // remains administrator-only under `autoParts.delete`.
      'autoParts.manage',
      // The readings report of the garage header (ADR 0241): the owner named managers, not the
      // dispatcher's desk.
      'vehicleReadings.export',
    ];
    expect(
      [...ROLE_PERMISSIONS.dispatcher].filter((p) => !DISPATCHER_ONLY.includes(p)).sort(),
    ).toEqual([...ROLE_PERMISSIONS.manager].filter((p) => !MANAGER_ONLY.includes(p)).sort());
    for (const permission of DISPATCHER_ONLY) {
      expect(can(of('dispatcher'), permission), permission).toBe(true);
      expect(can(of('manager'), permission), permission).toBe(false);
    }
    for (const permission of MANAGER_ONLY) {
      expect(can(of('manager'), permission), permission).toBe(true);
      expect(can(of('dispatcher'), permission), permission).toBe(false);
    }
  });

  /**
   * The rule has two named exceptions. The driver (ADR 0102): no directory right at all — the
   * second contour holds on it, every label reaches the cabinet ready-made. The external executor
   * (owner decision O16, 04.12.2026): its role grants nothing, and its type grants only the narrow
   * `directories.readLimited`. Both are listed by name: a silent "except those who lack it" would
   * let through the next role that forgot the directories by oversight.
   */
  it('справочники целиком читают все внутренние роли, кроме водителя', () => {
    for (const role of ROLES) {
      if (role === 'driver' || role === 'operator') continue;
      expect(can(of(role), 'directories.read'), role).toBe(true);
    }
    expect(can(of('driver'), 'directories.read')).toBe(false);
    expect(can(of('operator'), 'directories.read')).toBe(false);
  });

  it('справочники правят только те, кто их ведёт', () => {
    // Роли различные: перебор субъектов несёт менеджера и диспетчера ещё и с надстройкой
    // «Оргтехника: ведение» (план профилей, Р5), а справочники ей не открываются — дубль роли в
    // ответе не утверждал бы ничего.
    expect([...new Set(profilesWith('directories.write').map((s) => s.role))]).toEqual([
      'admin',
      'manager',
      'dispatcher',
    ]);
  });

  /**
   * Справочник оргтехники (ADR 0085) — своя пара прав, а не общая справочниковая. Чтение шире
   * ведения ровно потому, что заявку на ремонт заводят по конкретной единице: не увидев карточек,
   * заказчик не выберет ту, которая сломалась. Перечислением, а не выборочными проверками: круг
   * читающих — это и есть решение, и роль, попавшая сюда по недосмотру, обязана уронить тест.
   *
   * С ADR 0086 ведение получают четвёртым способом — надстройкой «Оргтехника: ведение», — и это
   * не отменяет главного: ролью справочник по-прежнему ведут те же трое, кто ведёт остальные.
   * Круги считаются по отдельности (`rolesWith` против `addonProfilesWith`) именно поэтому: сложи
   * их в один список — и право, случайно выданное целой роли, затерялось бы среди выданных
   * поимённо, а тест бы этого не заметил.
   */
  it('справочник оргтехники: читают заказчики и наблюдатель, ведут те же, кто ведёт справочники', () => {
    expect(rolesWith('officeEquipment.read')).toEqual([
      'admin',
      'manager',
      'dispatcher',
      'shtab',
      'rukstroy',
      // Площадка (ADR 0112) — восьмая читающая роль, и появилась она здесь по решению №1 заказчика
      // (17.08.2026): оргтехника входит в `site` в минимальной комплектации, а значит после этапа 8
      // достанется и бывшему коменданту. Это единственное объявленное расширение доступа всей
      // реформы; наступает оно переводом учёток, а не этой строкой.
      'site',
      'department',
      'department_head',
      'observer',
    ]);
    expect(rolesWith('officeEquipment.write')).toEqual(['admin', 'manager', 'dispatcher']);
    // Ведение парка добавляет ровно одна надстройка — «Оргтехника: ведение», и достаётся она
    // тем двум базовым ролям, за которыми справочник закреплён (ADR 0086): площадке и офису.
    // Согласующего от ИТ здесь нет намеренно (Р54): он видит весь парк, но не правит его —
    // область и права это разные слои, и полномочие расширяет только первый.
    expect(addonProfilesWith('officeEquipment.write').map(accessProfileLabel)).toEqual([
      'Штаб + Оргтехника: ведение',
      // Площадка стоит рядом со штабом с шага prepare этапа 8 (ADR 0113): после перевода учёток
      // штаба в базовых ролях надстройки не останется, и дописана роль заранее — иначе перевод
      // отобрал бы надстройку у переведённого оператора молча.
      'Площадка + Оргтехника: ведение',
      'Отдел + Оргтехника: ведение',
      // Офисная пара — этап Э7 плана профилей (Р5, миграция B): ведение оргтехники бывает и
      // централизованным. Ведение справочника набор им добавляет «поверх» ролевого — право
      // `officeEquipment.write` у обеих ролей есть и так, и это не делает строку лишней: круг
      // держателей надстройки считается отдельно от круга ролей именно затем, чтобы совпадение
      // не выглядело правилом.
      'Менеджер + Оргтехника: ведение',
      'Диспетчер + Оргтехника: ведение',
    ]);
    // Чтение надстройки не расширяют: его базовые роли и так имеют, а больше его никому не дают.
    expect(addonProfilesWith('officeEquipment.read').map(accessProfileLabel)).toEqual([
      'Штаб + Оргтехника: ведение',
      'Площадка + Оргтехника: ведение',
      'Отдел + Оргтехника: ведение',
      'Менеджер + Оргтехника: ведение',
      'Диспетчер + Оргтехника: ведение',
      'Штаб + Оргтехника: ИТ-служба',
      'Площадка + Оргтехника: ИТ-служба',
      'Отдел + Оргтехника: ИТ-служба',
    ]);
    // Комендант закрыт целиком, как и в «Заказе ТС»: оргтехнику на площадке заказывает штаб, а
    // `directories.read` (оно у коменданта есть) карточку единицы не открывает — право своё.
    expect(can(of('commandant'), 'officeEquipment.read')).toBe(false);
    expect(can(of('commandant'), 'officeEquipment.write')).toBe(false);
    expect(can(of('commandant'), 'directories.read')).toBe(true);
    // Заказчики только читают: справочник ведёт ответственный за оргтехнику, а не тот, кто подаёт
    // заявку на ремонт. Ролью — никто из них: надстройка выдаётся учётке, и «штаб» вообще ей не
    // равен (иначе оператором оргтехники стал бы каждый штаб компании, ADR 0086).
    for (const role of [
      'shtab',
      'rukstroy',
      'department',
      'department_head',
      'observer',
    ] as Role[]) {
      expect(can(of(role), 'officeEquipment.write'), role).toBe(false);
    }
  });

  it('руководитель строительства ведёт заявки своего объекта и визирует технику (ADR 0025, 0031)', () => {
    expect(can(of('rukstroy'), 'vehicleRequests.create')).toBe(true);
    expect(can(of('rukstroy'), 'vehicleRequests.update')).toBe(true);
    expect(can(of('rukstroy'), 'vehicleRequests.delete')).toBe(true);
    expect(can(of('rukstroy'), 'vehicleRequests.approve')).toBe(true);
    // Статусы заявки ведут те, кто её обрабатывает: виза — не смена статуса.
    expect(can(of('rukstroy'), 'vehicleRequests.status')).toBe(false);
    expect(can(of('rukstroy'), 'directories.write')).toBe(false);
  });

  /**
   * Вывоз мусора у руководителя строительства и штаба — один набор прав (ADR 0031), а не два
   * похожих списка: разойдясь, они дадут двум заказчикам одного объекта разный портал.
   * Сравнением, а не перечислением: новое право вывоза у штаба обязано появиться и здесь.
   */
  it('руководитель строительства ведёт вывоз мусора наравне со штабом (ADR 0031)', () => {
    const wasteOf = (role: Role) =>
      permissionsFor(of(role))
        .filter((p) => p.startsWith('wasteRequests.'))
        .sort();
    expect(wasteOf('rukstroy')).toEqual(wasteOf('shtab'));
    expect(wasteOf('rukstroy')).not.toEqual([]);
    // Исполнение остаётся за теми, кто заявку обрабатывает: заказчик её только заводит.
    expect(can(of('rukstroy'), 'wasteRequests.status')).toBe(false);
    expect(can(of('rukstroy'), 'wasteRequests.assignOperator')).toBe(false);
  });

  it('визирует заказчик, а не тот, кто обрабатывает заявку', () => {
    // Заказчиков двое: объект и отдел (ADR 0040). Право визы у них одно, разводит их область —
    // руководитель строительства визирует свои объекты, руководитель отдела — свои отделы.
    expect(profilesWith('vehicleRequests.approve').map((s) => s.role)).toEqual([
      'admin',
      'rukstroy',
      'department_head',
    ]);
  });

  /**
   * Отдел (ADR 0040) — заказчик со стороны офиса. Сотрудник и руководитель отдела различаются
   * ровно визами, как штаб и руководитель строительства на объекте. Сравнением, а не
   * перечислением: новое право у сотрудника обязано появиться и у руководителя.
   *
   * **Виз теперь две** (план `docs/mechanization-approval-and-grants-plan.md`, Р2, Р5): заказ
   * техники и аренда механизации. Обе вычитаются вместе — иначе тест сказал бы «роли разошлись»
   * про разницу, которая и есть должность руководителя.
   */
  it('руководитель отдела = сотрудник отдела плюс визы (ADR 0040)', () => {
    const APPROVALS: Permission[] = ['vehicleRequests.approve', 'mechRequests.approve'];
    const withoutApprove = (role: Role) =>
      permissionsFor(of(role))
        .filter((p) => !APPROVALS.includes(p))
        .sort();
    expect(withoutApprove('department_head')).toEqual(withoutApprove('department'));
    for (const permission of APPROVALS) {
      expect(can(of('department_head'), permission), permission).toBe(true);
      expect(can(of('department'), permission), permission).toBe(false);
    }
  });

  /**
   * Вывоз мусора у отдела — набор заказчика, как у штаба (ADR 0062): заводит, правит и удаляет,
   * а ход заявки решают те, кто её исполняет. Перечислением, а не выборочной проверкой: смысл
   * набора в его границе, и «назначить исполнителя», попавшее сюда, обязано уронить тест.
   */
  it('отдел ведёт вывоз мусора как заказчик — без статусов и назначений (ADR 0062)', () => {
    for (const role of ['department', 'department_head'] as Role[]) {
      expect(
        [...permissionsFor(of(role)).filter((p) => p.startsWith('wasteRequests.'))].sort(),
        role,
      ).toEqual([
        'wasteRequests.create',
        'wasteRequests.delete',
        'wasteRequests.read',
        'wasteRequests.update',
      ]);
    }
  });

  /**
   * Правило видимости раздела (ADR 0062): право открывает модуль только вместе с непустой
   * областью. Права у отдела одни и те же — разводит их площадка, а не матрица.
   */
  it('вывоз мусора открыт отделу с площадкой и закрыт отделу без неё', () => {
    for (const role of ['department', 'department_head'] as Role[]) {
      const withObject = { ...of(role), departmentObjectIds: [OBJECT_A] };
      expect(canUse(withObject, 'wasteRequests.read'), role).toBe(true);
      const officeOnly = of(role);
      expect(can(officeOnly, 'wasteRequests.read'), role).toBe(true);
      expect(canUse(officeOnly, 'wasteRequests.read'), role).toBe(false);
      // «Заказ ТС» областью не сужается: заказчик там сам отдел, и он у роли всегда есть.
      expect(canUse(officeOnly, 'vehicleRequests.read'), role).toBe(true);
    }
  });

  it('область сужает раздел и у объектных ролей, а у остальных — нет', () => {
    expect(canUse({ role: 'shtab', constructionObjectIds: [OBJECT_A] }, 'wasteRequests.read')).toBe(
      true,
    );
    // Учётку объектной роли без объектов API активировать не даёт, но правило не должно
    // зависеть от того, удержался ли тот запрет.
    expect(canUse({ role: 'shtab' }, 'wasteRequests.read')).toBe(false);
    for (const role of ['admin', 'manager', 'dispatcher', 'observer'] as Role[]) {
      expect(canUse({ role }, 'wasteRequests.read'), role).toBe(true);
    }
    expect(canUse({ role: 'operator', counterpartyType: 'operator' }, 'wasteRequests.read')).toBe(
      true,
    );
    // Права нет — раздела нет, сколько бы области ни было.
    expect(
      canUse({ role: 'commandant', constructionObjectIds: [OBJECT_A] }, 'vehicleRequests.read'),
    ).toBe(false);
  });

  it('отдел работает в пределах отдела, а не объекта (ADR 0040)', () => {
    for (const role of ['department', 'department_head'] as Role[]) {
      expect(isDepartmentScopedRole(role), role).toBe(true);
      expect(isObjectScopedRole(role), role).toBe(false);
      expect(isPlaceScopedRole(role), role).toBe(true);
    }
    // Объектные роли на второй оси не оказываются: одна учётка — одна ось.
    for (const role of ['shtab', 'rukstroy'] as Role[]) {
      expect(isDepartmentScopedRole(role), role).toBe(false);
      expect(isPlaceScopedRole(role), role).toBe(true);
    }
  });

  /**
   * Наблюдатель (ADR 0033) — роль без единого действия: перечислением прав, а не выборочными
   * проверками, потому что смысл роли в том, чего у неё нет. Новое право, попавшее сюда по
   * недосмотру, обязано уронить этот тест.
   */
  it('наблюдатель только смотрит: одни права на чтение и ничего больше (ADR 0033)', () => {
    // Набор сверяется целиком, а не выборочно: смысл роли — в том, чего у неё нет, и право,
    // попавшее сюда по недосмотру, обязано ронять тест. Справочник оргтехники (ADR 0085) добавлен
    // осознанно: у наблюдателя сквозной просмотр, а карточка единицы — часть картины по компании.
    // Третий модуль заявок (ADR 0085) пришёл к нему тем же одним чтением: чтений стало три, а
    // действий по-прежнему ноль — именно это и делает роль наблюдателем. Недельная заявка пришла
    // так же: она переехала в общий список «Заказ автотехники» и объясняет продления заказов,
    // которые наблюдатель и так видит, — но ни собрать неделю, ни завизировать он не может.
    expect([...permissionsFor(of('observer'))].sort()).toEqual([
      'directories.read',
      // Четвёртый модуль заявок — механизация (Р9): тем же одним чтением, что и три предыдущих.
      'mechRequests.read',
      'officeEquipment.read',
      'serviceRequests.read',
      'vehicleRequests.read',
      'wasteRequests.read',
      'weeklyRequests.read',
    ]);
    // Ни одного права, которое не кончается на `.read`: перечень выше сверяет состав, а это —
    // правило, по которому он собран, и следующий модуль обязан прийти сюда одним чтением.
    for (const permission of permissionsFor(of('observer'))) {
      expect(permission.endsWith('.read'), permission).toBe(true);
    }
    // Все три модуля заявок видны целиком, без сужения по объекту.
    expect(isObjectScopedRole('observer')).toBe(false);
    expect(allowedStatusTransitions('new', of('observer'), 'waste')).toEqual([]);
    // Ход сервисной заявки наблюдателю закрыт так же, как ход двух остальных модулей: чтение
    // раздела не даёт ни одной дуги (полный перебор статусов — в `service-corridors.test.ts`).
    expect(allowedServiceStatusTransitions('new', of('observer'))).toEqual([]);
  });

  it('объектные роли работают в пределах своего объекта', () => {
    expect(isObjectScopedRole('shtab')).toBe(true);
    expect(isObjectScopedRole('rukstroy')).toBe(true);
    expect(isObjectScopedRole('commandant')).toBe(true);
    for (const role of ['admin', 'manager', 'dispatcher', 'operator', 'observer'] as const) {
      expect(isObjectScopedRole(role), role).toBe(false);
    }
    expect(isObjectScopedRole(null)).toBe(false);
  });

  it('штаб заводит заявки обоих модулей, но не ведёт их статусы', () => {
    expect(can(of('shtab'), 'wasteRequests.create')).toBe(true);
    expect(can(of('shtab'), 'vehicleRequests.create')).toBe(true);
    expect(can(of('shtab'), 'wasteRequests.status')).toBe(false);
    expect(can(of('shtab'), 'vehicleRequests.status')).toBe(false);
    expect(can(of('shtab'), 'directories.write')).toBe(false);
  });

  /**
   * Комендант — заказчик на объекте по одному модулю: вывоз мусора он ведёт наравне со штабом,
   * технику не заказывает вовсе. Вывоз — сравнением, а не перечислением: разойдясь, два заказчика
   * одной площадки получили бы разный портал на одну и ту же заявку.
   */
  it('комендант ведёт вывоз мусора наравне со штабом', () => {
    const wasteOf = (role: Role) =>
      permissionsFor(of(role))
        .filter((p) => p.startsWith('wasteRequests.'))
        .sort();
    expect(wasteOf('commandant')).toEqual(wasteOf('shtab'));
    expect(wasteOf('commandant')).not.toEqual([]);
    // Исполнение остаётся за теми, кто заявку обрабатывает: заказчик её только заводит.
    expect(can(of('commandant'), 'wasteRequests.status')).toBe(false);
    expect(can(of('commandant'), 'wasteRequests.assignOperator')).toBe(false);
  });

  /**
   * Модуль техники закрыт коменданту целиком — правом, а не спрятанной вкладкой: иначе чужой
   * заказ техники по его объекту открывался бы прямой ссылкой. Перечислением, потому что смысл
   * роли ровно в этом: право модуля, попавшее сюда по недосмотру, обязано уронить проверку.
   */
  it('комендант не заказывает технику: модуль закрыт целиком', () => {
    for (const permission of PERMISSIONS.filter((p) => p.startsWith('vehicleRequests.'))) {
      expect(can(of('commandant'), permission), permission).toBe(false);
    }
    expect([...permissionsFor(of('commandant'))].sort()).toEqual([
      'directories.read',
      // Механизация (Р9) — второй модуль коменданта, и это не расширение должности, а её предмет:
      // компрессор и тепловая пушка нужны тому же, кто отвечает за быт площадки. Ход аренды ему
      // по-прежнему не выдан — набор заказчика тот же, что в вывозе.
      'mechRequests.create',
      'mechRequests.delete',
      'mechRequests.read',
      'mechRequests.update',
      'wasteRequests.create',
      'wasteRequests.delete',
      'wasteRequests.read',
      'wasteRequests.update',
    ]);
  });

  /**
   * Административное — то, чего нет больше ни у кого: архив, учётки, аудит, удаление насовсем и
   * два права вокруг бумаги строгой отчётности. Откат заявки из этого списка ушёл: он теперь и у
   * диспетчера, и проверяется отдельно — держать его здесь значило бы утверждать неправду.
   */
  it('архив, учётки и удаление насовсем — только администратору', () => {
    const adminOnly: Permission[] = [
      'archive.read',
      'archive.restore',
      'records.purge',
      'users.manage',
      'audit.read',
      // Пустой бланк (ADR 0071): на начальном этапе — только администратору. Номер строгой
      // отчётности уходит на лист, задание в котором портал не печатает вовсе.
      'waybills.issueBlank',
      // Глубина коррекции (ADR 0101, Р37): за тридцатью днями начинается разрыв хронологии
      // журнала БСО, и объясняет его тот, кто за журнал отвечает. Само задним числом (Р4) — не
      // административное право: оно у диспетчера, и проверяется ниже.
      'waybills.correctBeyondLimit',
    ];
    for (const permission of adminOnly) {
      expect(
        profilesWith(permission).map((s) => s.role),
        permission,
      ).toEqual(['admin']);
    }
  });

  /**
   * Откат заявки назад по циклу административным правом быть перестал: `requests.rollbackStatus`
   * ушёл к диспетчеру — держать заявку в работе до чужого рабочего дня дороже, чем разрешить
   * снять её тому, кому про ошибку и звонят. Одно право покрывает оба отката — и «Закрыта» → «В
   * работе», и «В работе» → «Новая»: это шаг назад по тому же циклу, и второго права под него не
   * заводили, иначе «кто откатывает заявки» пришлось бы выяснять по двум строкам матрицы.
   *
   * Обратным поиском, а не двумя проверками `can`: держателей ровно двое, и третий, появившийся по
   * недосмотру, обязан уронить тест. Откат стирает нажитое заявкой в работе — назначенную технику,
   * факт, рейс и визу, — и раздаваться всем, кто ведёт заявки, он не должен.
   */
  it('откат заявки — у администратора и диспетчера, и больше ни у кого', () => {
    // Роли различные: диспетчер приходит в перебор дважды — сам по себе и с надстройкой
    // «Оргтехника: ведение» (план профилей, Р5). Право у него от роли в обоих случаях.
    expect([...new Set(profilesWith('requests.rollbackStatus').map((s) => s.role))]).toEqual([
      'admin',
      'dispatcher',
    ]);
    expect(can(of('manager'), 'requests.rollbackStatus')).toBe(false);
    /*
     * НАЗВАННОЕ СЛЕДСТВИЕ РАСШИРЕНИЯ «ВЕДЕНИЯ» НА ОФИСНЫЕ РОЛИ (план профилей оргтехники, Р5,
     * миграция B): само право у диспетчера прежнее, а вот ПАРА, которой спрашивается откат
     * статуса, у него собралась только теперь. `requests.rollbackStatus` есть по роли,
     * `serviceRequests.status` приходит набором — и вместе с ходом заявки диспетчеру открылся
     * откат, в этом модуле и только в нём. Решение принято заказчиком по умолчанию плана
     * («откатывает тот, кому звонят»), и записано оно здесь, чтобы не быть обнаруженным потом.
     */
    const dispatcherOperator: AccessSubject = {
      role: 'dispatcher',
      addons: ['office_equipment_operator'],
    };
    expect(can(dispatcherOperator, 'requests.rollbackStatus')).toBe(true);
    expect(can(dispatcherOperator, 'serviceRequests.status')).toBe(true);
    // У менеджера с тем же набором пары нет: откат ему ролью не выдан, и набор его не приносит.
    const managerOperator: AccessSubject = {
      role: 'manager',
      addons: ['office_equipment_operator'],
    };
    expect(can(managerOperator, 'requests.rollbackStatus')).toBe(false);
    expect(can(managerOperator, 'serviceRequests.status')).toBe(true);
  });

  /**
   * Пустой бланк — отдельное право, а не часть журнала листов. Те, кто листы выписывает каждый
   * день (менеджер и диспетчер), журнал ведут и бланки аннулируют — но лист без задания не
   * выписывают: он расходует номер строгой отчётности ни на что.
   */
  it('журнал листов ведут менеджер с диспетчером, а пустой бланк выписывает только админ', () => {
    for (const role of ['manager', 'dispatcher'] as const) {
      expect(can(of(role), 'waybills.read'), role).toBe(true);
      expect(can(of(role), 'waybills.cancel'), role).toBe(true);
      expect(can(of(role), 'waybills.issueBlank'), role).toBe(false);
    }
  });

  /**
   * Коррекция задним числом (ADR 0101, Р4) — первое право, которым диспетчер разошёлся с
   * менеджером. Разошёлся осознанно: расхождение «в портале одно, в жизни другое» видит диспетчер
   * — ему звонят с объекта про не ту машину, — и чинить это должен он, а не тот, к кому за этим
   * надо идти. Проверка перечислением, а не сравнением наборов: право, разъехавшееся обратно по
   * недосмотру, обязано уронить тест.
   */
  it('задним числом правит диспетчер, глубже тридцати дней — только администратор', () => {
    expect(can(of('dispatcher'), 'waybills.correct')).toBe(true);
    expect(can(of('manager'), 'waybills.correct')).toBe(false);
    expect(can(of('admin'), 'waybills.correct')).toBe(true);

    expect(can(of('dispatcher'), 'waybills.correctBeyondLimit')).toBe(false);
    expect(can(of('admin'), 'waybills.correctBeyondLimit')).toBe(true);
  });

  /**
   * Второе право без первого силы не имеет (`backdateGuard` спрашивает право раньше глубины),
   * поэтому в наборах ролей они идут вместе: субъект с одним лишь `correctBeyondLimit` получил бы
   * дейтпикер без нижней границы и 403 на первой же попытке.
   */
  it('право глубины не выдаётся в одиночку ни одной роли', () => {
    for (const role of ROLES) {
      const perms = permissionsFor(of(role));
      if (perms.includes('waybills.correctBeyondLimit')) {
        expect(perms, role).toContain('waybills.correct');
      }
    }
  });

  /**
   * Коррекция аннулирует бланк, поэтому `waybills.correct` без `waybills.cancel` — право, которым
   * нечего сделать: маршрут `POST /waybills/:id/cancel` закрыт `requirePermission('waybills.cancel')`
   * ещё до `backdateGuard`, и обладатель одной лишь коррекции упрётся в 403 раньше, чем сервер
   * вообще посмотрит на дату.
   *
   * Сегодня наборы совпадают, и проверка выглядит тавтологией — она и заведена ради того дня,
   * когда наборы разойдутся: расхождение обязано уронить тест здесь, а не обнаружиться отказом у
   * диспетчера в день, когда он чинит вчерашний рейс.
   */
  it('коррекция не выдаётся без права аннулировать: ею нечего было бы сделать', () => {
    for (const role of ROLES) {
      const perms = permissionsFor(of(role));
      if (perms.includes('waybills.correct')) {
        expect(perms, role).toContain('waybills.cancel');
      }
    }
  });
});

/**
 * Механизация (план `docs/mechanization-module-plan.md`, Р9) — четвёртый модуль заявок, и раздача
 * прав в нём устроена не так, как в трёх соседних: шестым правом заведено продление, разведённое
 * со сменой статуса. Проверяется здесь раздача и два её следствия — область раздела (Р10) и
 * перевод права статуса на модульную таблицу.
 */
describe('механизация: аренда малой механизации (Р9)', () => {
  /** Права модуля у субъекта — так их сравнивать между сторонами. */
  const mechOf = (subject: AccessSubject) =>
    permissionsFor(subject)
      .filter((p) => p.startsWith('mechRequests.'))
      .sort();

  /** Набор заказчика: просит технику, правит и удаляет свою просьбу, пока она «Новая». */
  const MECH_CUSTOMER = [
    'mechRequests.create',
    'mechRequests.delete',
    'mechRequests.read',
    'mechRequests.update',
  ];

  /**
   * Шесть ролей-заказчиков сравнением, а не шестью перечислениями: разойдись наборы, два заказчика
   * одной площадки получили бы разный портал на одну и ту же аренду. Комендант здесь наравне с
   * остальными — компрессор и тепловая пушка нужны тому же, кто отвечает за быт площадки.
   *
   * **Двое из шести отличаются ровно визой** (план `docs/mechanization-approval-and-grants-plan.md`,
   * Р2): у руководителя строительства и руководителя отдела к набору заказчика добавляется
   * `mechRequests.approve`. Это то же различие, которым они отличаются в заказе техники, и
   * проверяется оно вычитанием, а не вторым перечнем: припиши кто-нибудь визу третьей роли — и
   * сравнение с набором заказчика покраснеет у неё, а не промолчит.
   */
  it('заказчики просят технику, а ход аренды решает офис', () => {
    const MECH_APPROVERS: Role[] = ['rukstroy', 'department_head'];
    for (const role of [
      'shtab',
      'rukstroy',
      'commandant',
      'department',
      'department_head',
    ] as Role[]) {
      const expected = MECH_APPROVERS.includes(role)
        ? [...MECH_CUSTOMER, 'mechRequests.approve'].sort()
        : MECH_CUSTOMER;
      expect(mechOf(of(role)), role).toEqual(expected);
    }
    /*
     * Роль `site` в перечне выше НЕТ, и это главное утверждение этапа Э2 плана визы (Р4): модуль
     * ушёл из состава целевой роли и выдаётся набором «Заказ механизации» — поимённо и отзывно
     * галочкой. Три упраздняемые роли сохраняют его до перевода учёток: набор им нельзя объявить
     * совместимым, а снять право, не имея чем его вернуть, значило бы молча отобрать работу.
     */
    expect(mechOf(of('site'))).toEqual([]);
    // The office runs the rental: the deal with the lessor, the issue mark, the completion with the
    // facts — and attaches the lessor's invoice with it (lessor receipt plan, P4).
    const MECH_OFFICE = [...MECH_CUSTOMER, 'mechRequests.status', 'mechRequests.lessorReceipt'];
    expect(mechOf(of('manager'))).toEqual([...MECH_OFFICE].sort());
    expect(mechOf(of('dispatcher'))).toEqual([...MECH_OFFICE, 'mechRequests.extend'].sort());
    expect(mechOf(of('observer'))).toEqual(['mechRequests.read']);
    // Служба главного механика модуля не получает вовсе: своей техники у механизации нет ни
    // единицы, а чужая аренда — не парк компании.
    expect(mechOf(of('mechanic'))).toEqual([]);
    expect(mechOf(of('chief_mechanic'))).toEqual([]);
    // Внешнему исполнителю модуль закрыт целиком: учёток арендодателю механизации не заводят (Р6).
    for (const subject of [wasteOperator, vehicleLessor, serviceCompany]) {
      expect(mechOf(subject), accessProfileLabel(subject)).toEqual([]);
    }
  });

  /**
   * Продление — решение заказчика, а не нарезка прав: продлить аренду значит согласиться платить
   * дальше, и звонит арендодателю диспетчер. Обратным поиском: держателей ровно двое, и третий,
   * появившийся по недосмотру, обязан уронить тест — иначе право растворилось бы в «ведении».
   */
  it('продлевает аренду диспетчер, и больше никто, кроме администратора', () => {
    expect(rolesWith('mechRequests.extend')).toEqual(['admin', 'dispatcher']);
    expect(can(of('manager'), 'mechRequests.extend')).toBe(false);
    // Ведение аренды при этом у менеджера с диспетчером общее — расходятся они ровно продлением.
    expect(can(of('manager'), 'mechRequests.status')).toBe(true);
  });

  /**
   * Правило видимости раздела (ADR 0062, Р10) — то самое, ради чего права модуля стоят в
   * `MODULE_SCOPE`: отдел без площадок раздела не видит вовсе. Обе стороны проверяются вместе,
   * иначе строка `MODULE_SCOPE` могла бы просто отсутствовать и тест этого не заметил бы.
   */
  it('раздел открыт площадке и отделу с площадками — и закрыт отделу без них', () => {
    for (const role of ['department', 'department_head'] as Role[]) {
      expect(canUse({ ...of(role), departmentObjectIds: [OBJECT_A] }, 'mechRequests.read')).toBe(
        true,
      );
      // Право у роли есть, работать им не над чем: арендовать некуда.
      expect(can(of(role), 'mechRequests.read'), role).toBe(true);
      expect(canUse(of(role), 'mechRequests.read'), role).toBe(false);
    }
    expect(canUse({ role: 'shtab', constructionObjectIds: [OBJECT_A] }, 'mechRequests.read')).toBe(
      true,
    );
    expect(canUse({ role: 'shtab' }, 'mechRequests.read')).toBe(false);
    // Офису область не сужает ничего: своей оси у роли нет.
    for (const role of ['manager', 'dispatcher', 'observer'] as Role[]) {
      expect(canUse(of(role), 'mechRequests.read'), role).toBe(true);
    }
  });

  /**
   * Право статуса спрашивается **по модулю** (Р9): до механизации коридор считался дизъюнкцией
   * прав вывоза и техники, и третьему модулю его собственное `mechRequests.status` не открыло бы
   * ни одного хода.
   *
   * Вторая половина проверки — обещание, что перевод на таблицу ничего не сдвинул у живых
   * субъектов. Держится оно не на слово: у всех, кроме идущих своим коридором, права двух прежних
   * модулей есть вместе или отсутствуют вместе, а значит дизъюнкция и таблица отвечают одинаково.
   * Выдай завтра кому-нибудь одно право из двух — тест упадёт здесь, а не обнаружится коридором,
   * открывшимся не в том модуле.
   */
  it('ход аренды идёт своим правом, а коридоры вывоза и техники не сдвинулись', () => {
    expect(allowedStatusTransitions('new', of('manager'), 'mech')).toEqual([
      'confirmed',
      'cancelled',
    ]);
    expect(allowedStatusTransitions('new', of('shtab'), 'mech')).toEqual([]);
    // Откат — тем же правом, что у соседей: диспетчер снимает заявку с работы, а закрытую аренду
    // возвращает в работу для повторного завершения (Р11).
    expect(allowedStatusTransitions('done', of('dispatcher'), 'mech')).toEqual(['confirmed']);
    expect(allowedStatusTransitions('done', of('manager'), 'mech')).toEqual([]);
    // «Завершена» у аренды не бывает вовсе (Р8): хода в неё нет ни у кого, включая администратора.
    for (const from of REQUEST_STATUSES) {
      expect(allowedStatusTransitions(from, of('admin'), 'mech'), from).not.toContain('completed');
    }
    for (const profile of ACCESS_PROFILES) {
      // Исполнитель идёт своим коридором и модульной таблицы не касается: модуль ему выбирает тип
      // контрагента, а не право (`ROLE_STATUS_TRANSITIONS`), и его единственный ход — ниже.
      if (profile.role === 'operator') continue;
      expect(can(profile, 'wasteRequests.status'), accessProfileLabel(profile)).toBe(
        can(profile, 'vehicleRequests.status'),
      );
    }
    expect(allowedStatusTransitions('confirmed', wasteOperator, 'waste')).toEqual(['done']);
    expect(allowedStatusTransitions('confirmed', vehicleLessor, 'vehicle')).toEqual(['done']);
  });
});

/**
 * Служба главного механика — пара ролей вокруг парка: механик смотрит, главный механик ведёт.
 * Заводились они парой и разойтись должны осознанно, поэтому проверяется здесь не набор каждой по
 * отдельности, а граница между ними и общая граница службы: что она видит, чем из увиденного
 * распоряжается и чего не делает вовсе.
 */
describe('служба главного механика: механик смотрит, главный механик ведёт', () => {
  /**
   * The mechanic's set is listed, not sampled: the role is defined by what it lacks, and a right
   * added here by oversight must fail the test. The reads answer one question — what it takes to
   * answer for the equipment: the equipment itself (directories), where it is today (garage), with
   * which task it left (waybills), who drives (driver cards); and since ADR 0241 the readings and
   * vehicle requests the readings report carries. Auto parts have no read of their own: the receipt
   * list opens by the same `garage.read` (`docs/auto-parts-plan.md`, Р10; receipts plan, Р4).
   */
  it('the mechanic reads, runs maintenance and receipts, and exports the readings report', () => {
    expect([...permissionsFor(of('mechanic'))].sort()).toEqual([
      'autoParts.manage',
      'directories.read',
      'drivers.read',
      'garage.read',
      'vehicleMaintenance.read',
      'vehicleMaintenance.write',
      'vehicleReadings.export',
      'vehicleReadings.read',
      'vehicleRequests.read',
      'waybills.read',
    ]);
    // Everything else is reading. The exceptions are named: maintenance (readings plan, Р14) and
    // receipts (receipts plan, Р4) — the customer named the service as their keeper — and the
    // readings report (ADR 0241), which takes data out rather than changing it. A fourth exception
    // must reach review by name, not arrive silently.
    for (const permission of permissionsFor(of('mechanic'))) {
      expect(
        permission.endsWith('.read') ||
          permission.startsWith('vehicleMaintenance.') ||
          permission.startsWith('autoParts.') ||
          permission === 'vehicleReadings.export',
        permission,
      ).toBe(true);
    }
  });

  /**
   * The maintenance right stays self-sufficient (Р14): it is given as its own pair, and the
   * readings the service reads since ADR 0241 come with the report, not with the form. The
   * service still neither accepts a day nor corrects someone's reading.
   */
  it('the service runs maintenance and reads readings, but does not write them', () => {
    for (const role of ['mechanic', 'chief_mechanic'] as Role[]) {
      expect(can(of(role), 'vehicleMaintenance.read'), role).toBe(true);
      expect(can(of(role), 'vehicleMaintenance.write'), role).toBe(true);
      expect(can(of(role), 'vehicleReadings.read'), role).toBe(true);
      expect(can(of(role), 'vehicleReadings.export'), role).toBe(true);
      expect(can(of(role), 'vehicleReadings.write'), role).toBe(false);
    }
  });

  /**
   * Главный механик от механика отличается ровно тем, что ведёт, — и проверяется это сравнением, а
   * не вторым перечислением: новое чтение у механика обязано появиться и у главного, иначе двое из
   * одной службы увидят в портале разное. Ведения ровно два: людей в парк принимает ОГМ, и он же
   * списывает испорченный при печати бланк.
   */
  it('главный механик = механик плюс ведение водителей и аннулирование бланка', () => {
    const CHIEF_ONLY: Permission[] = ['drivers.write', 'waybills.cancel'];
    expect(
      [...permissionsFor(of('chief_mechanic'))].filter((p) => !CHIEF_ONLY.includes(p)).sort(),
    ).toEqual([...permissionsFor(of('mechanic'))].sort());
    for (const permission of CHIEF_ONLY) {
      expect(can(of('chief_mechanic'), permission), permission).toBe(true);
      expect(can(of('mechanic'), permission), permission).toBe(false);
    }
  });

  /**
   * The service's whole boundary: it runs requests in no module, does not edit directories and
   * does not rewrite others' work after the fact. Modules are swept by prefix, not sampled: a right
   * added to «Заказ ТС» or «Вывоз мусора» tomorrow joins the sweep by itself, and the service must
   * stay out of it. The one exception is reading vehicle requests (ADR 0241), which the readings
   * report carries.
   *
   * `directories.write` is closed on purpose: the model has no right for equipment alone, and this
   * one opens the **whole** section — objects, counterparties, tariffs. Until the right is split, a
   * mechanic reads equipment and whoever runs the directories registers it. Correction after the
   * fact (ADR 0101) edits others' work and stays with the dispatcher and the administrator.
   */
  it('requests beyond reading, directory editing and backdated correction are closed to the service', () => {
    for (const role of ['mechanic', 'chief_mechanic'] as Role[]) {
      expect(can(of(role), 'vehicleRequests.read'), role).toBe(true);
      for (const permission of PERMISSIONS.filter(
        (p) =>
          (p.startsWith('vehicleRequests.') && p !== 'vehicleRequests.read') ||
          p.startsWith('wasteRequests.'),
      )) {
        expect(can(of(role), permission), `${role}: ${permission}`).toBe(false);
      }
      for (const permission of ['directories.write', 'waybills.correct'] as Permission[]) {
        expect(can(of(role), permission), `${role}: ${permission}`).toBe(false);
      }
    }
  });

  /**
   * Своей оси области у службы нет: механик отвечает за технику компании, а не за площадку, и
   * «своего» объекта у него по должности не бывает — область у него как у менеджера, вся компания.
   * Перебором всех четырёх осей, а не одной: роль, приписанная любой из них, получила бы пустой
   * раздел вместо парка — в учётке нечего было бы заполнить, и гараж отвечал бы «ничего не видно»
   * там, где машины есть.
   */
  it('область у службы как у менеджера — вся компания, своей оси нет', () => {
    for (const role of ['mechanic', 'chief_mechanic'] as Role[]) {
      expect(isObjectScopedRole(role), role).toBe(false);
      expect(isDepartmentScopedRole(role), role).toBe(false);
      expect(isCounterpartyScopedRole(role), role).toBe(false);
      expect(isPersonScopedRole(role), role).toBe(false);
      expect(isPlaceScopedRole(role), role).toBe(false);
      // Правило видимости раздела (ADR 0062) к ним поэтому не применяется: право открывает гараж
      // само по себе, без набора площадок в учётке.
      expect(canUse(of(role), 'garage.read'), role).toBe(true);
    }
  });
});

/**
 * Права внешнего исполнителя (ADR 0038) следуют из типа его контрагента: роль отвечает «кем он
 * работает», тип — «по какому предмету». Проверки здесь именно про эту зависимость: одна роль
 * без контрагента модульных прав не даёт, а два типа не пересекаются ни одним модулем.
 */
describe('права внешнего исполнителя зависят от типа контрагента (ADR 0038)', () => {
  // Since O16 (04.12.2026) even the directory read comes from the type, as the narrow one.
  it('роль исполнителя сама по себе не даёт ничего', () => {
    expect([...permissionsFor(of('operator'))]).toEqual([]);
    expect(isCounterpartyScopedRole('operator')).toBe(true);
  });

  it('каждый тип с учётками читает справочники узко, а не целиком', () => {
    for (const type of COUNTERPARTY_TYPES_WITH_ACCOUNTS) {
      const subject: AccessSubject = { role: 'operator', counterpartyType: type };
      expect(can(subject, 'directories.readLimited'), type).toBe(true);
      expect(can(subject, 'directories.read'), type).toBe(false);
    }
  });

  it('оператор вывоза: свои заявки вывоза читает и закрывает, заказ ТС ему закрыт', () => {
    expect(can(wasteOperator, 'wasteRequests.read')).toBe(true);
    expect(can(wasteOperator, 'wasteRequests.status')).toBe(true);
    // Примечание исполнителя (ADR 0053) — не правка заявки: писать своё оператор может, менять
    // предмет заявки по-прежнему нет.
    expect(can(wasteOperator, 'wasteRequests.operatorComment')).toBe(true);
    expect(can(wasteOperator, 'wasteRequests.create')).toBe(false);
    expect(can(wasteOperator, 'wasteRequests.update')).toBe(false);
    expect(can(wasteOperator, 'wasteRequests.delete')).toBe(false);
    expect(can(wasteOperator, 'wasteRequests.assignOperator')).toBe(false);
    for (const permission of PERMISSIONS.filter((p) => p.startsWith('vehicleRequests.'))) {
      expect(can(wasteOperator, permission), permission).toBe(false);
    }
  });

  it('арендодатель ТС: те же права в заказе техники, что у оператора в вывозе', () => {
    const moduleOf = (subject: AccessSubject, prefix: string) =>
      permissionsFor(subject)
        .filter((p) => p.startsWith(prefix))
        .map((p) => p.slice(prefix.length))
        .sort();
    // Сравнением, а не перечислением: новое право у оператора вывоза — это решение про
    // исполнителя вообще, и здесь оно обязано появиться тоже (либо разойтись осознанно).
    //
    // Разошлись ровно на одном: примечание исполнителя (ADR 0053) заведено в вывозе мусора и в
    // заказе ТС не повторено. Там исполнитель появляется у заявки вместе с назначением машины
    // (ADR 0038), и до назначения «строки контрагента» у неё нет вовсе — вопрос решается своим
    // решением, а не переносом права.
    const WASTE_ONLY = ['operatorComment'];
    expect(moduleOf(vehicleLessor, 'vehicleRequests.')).toEqual(
      moduleOf(wasteOperator, 'wasteRequests.').filter((p) => !WASTE_ONLY.includes(p)),
    );
    expect(moduleOf(vehicleLessor, 'vehicleRequests.')).toEqual(['read', 'status']);
    expect(moduleOf(wasteOperator, 'wasteRequests.')).toEqual([
      'operatorComment',
      'read',
      'status',
    ]);
    // Вывоз мусора арендодателю закрыт целиком — ровно так же, как ему закрыт заказ ТС.
    for (const permission of PERMISSIONS.filter((p) => p.startsWith('wasteRequests.'))) {
      expect(can(vehicleLessor, permission), permission).toBe(false);
    }
  });

  it('исполнитель без контрагента не работает ни в одном модуле', () => {
    for (const permission of PERMISSIONS.filter((p) => p.endsWith('.read'))) {
      const allowed = can({ role: 'operator', counterpartyType: null }, permission);
      expect(allowed, permission).toBe(false);
    }
  });

  /**
   * Сервисная компания (ADR 0085) — исполнитель заявок на обслуживание оргтехники, и справочника
   * оргтехники у неё нет намеренно. Связи «единица ↔ обслуживающий её сервис» в портале не
   * существует: «его» техника в справочнике ничем не отмечена, и право означало бы доступ ко
   * всему парку компании — к каждому кабинету и к каждому инвентарному номеру. Реквизиты нужной
   * единицы приходят к нему снимком в самой заявке (Р10), и этого для ремонта достаточно.
   */
  it('сервисной компании справочник оргтехники закрыт (ADR 0085)', () => {
    const service = serviceCompany;
    expect(can(service, 'officeEquipment.read')).toBe(false);
    expect(can(service, 'officeEquipment.write')).toBe(false);
    // И это не особенность сервиса: справочник закрыт любому внешнему исполнителю.
    for (const subject of [wasteOperator, vehicleLessor, of('operator')]) {
      expect(can(subject, 'officeEquipment.read'), String(subject.counterpartyType)).toBe(false);
      expect(can(subject, 'officeEquipment.write'), String(subject.counterpartyType)).toBe(false);
    }
  });

  it('учётки заводятся только на тех контрагентов, за которых кто-то работает', () => {
    // The list is complete and in the order of the type enumeration itself: the service company
    // (ADR 0085) came third and the mechanization lessor fourth (lessor receipt plan, P10) — not as
    // lines of a second list, but because their types got permissions.
    expect([...COUNTERPARTY_TYPES_WITH_ACCOUNTS]).toEqual([
      'operator',
      'vehicle_lessor',
      'service',
      'mech_lessor',
    ]);
    // Поставщик (ADR 0051) — сторона договора, а не исполнитель: учётки на него не заводятся,
    // и войти в портал «от поставщика» нельзя. Генподрядчик и подрядчик — там же: их сотрудники
    // работают в портале под собственными ролями, а не «от контрагента».
    for (const type of ['general_contractor', 'contractor', 'supplier'] as CounterpartyType[]) {
      expect([...COUNTERPARTY_TYPES_WITH_ACCOUNTS], type).not.toContain(type);
      expect(counterpartyTypeHasAccounts(type), type).toBe(false);
    }
    expect(counterpartyTypeHasAccounts('service')).toBe(true);
    expect(counterpartyTypeHasAccounts('mech_lessor')).toBe(true);
    expect(counterpartyTypeHasAccounts(null)).toBe(false);
    for (const type of COUNTERPARTY_TYPES) {
      const hasAccounts = COUNTERPARTY_TYPES_WITH_ACCOUNTS.includes(type);
      expect(COUNTERPARTY_TYPE_PERMISSIONS[type].length > 0, type).toBe(hasAccounts);
    }
  });

  it('тип контрагента даёт права только роли, которая от контрагента и работает', () => {
    // У «Менеджера» контрагента не бывает, и подставленный тип его прав не меняет.
    const manager: AccessSubject = { role: 'manager', counterpartyType: 'vehicle_lessor' };
    expect([...permissionsFor(manager)].sort()).toEqual([...permissionsFor(of('manager'))].sort());
    expect(actsForCounterparty(manager, 'vehicle_lessor')).toBe(false);
    expect(actsForCounterparty(vehicleLessor, 'vehicle_lessor')).toBe(true);
    expect(actsForCounterparty(vehicleLessor, 'operator')).toBe(false);
  });

  it('профили доступа перечисляют исполнителя по разу на каждый тип контрагента', () => {
    // Four profiles: a type with permissions is a type someone works for in the portal, and it must
    // enter the sweep of "everyone who uses the portal" as its own subject. Listed, not counted: a
    // lost profile would be a subject the access tests stopped checking.
    expect(ACCESS_PROFILES.filter((s) => s.role === 'operator')).toEqual([
      wasteOperator,
      vehicleLessor,
      serviceCompany,
      mechLessor,
    ]);
    // Ровно по разу на тип с учётками — и в том же порядке: перечень профилей выводится из
    // матрицы, а не поддерживается вторым списком.
    expect(
      ACCESS_PROFILES.filter((s) => s.role === 'operator').map((s) => s.counterpartyType),
    ).toEqual([...COUNTERPARTY_TYPES_WITH_ACCOUNTS]);
    // Остальные роли — по одному профилю: контрагента у них нет. Профили с надстройкой (ADR 0086)
    // из этого счёта исключены намеренно: надстройка — не второй профиль роли, а третья ось
    // субъекта, и перечисляется она отдельно, следующей проверкой.
    expect(
      ACCESS_PROFILES.filter(isPlainProfile).filter((s) => s.role !== 'operator'),
    ).toHaveLength(ROLES.length - 1);
    expect(accessProfileLabel(vehicleLessor)).toBe(
      'Оператор (внешний исполнитель) — Арендодатель (ТС)',
    );
  });

  /**
   * Надстройка даёт свой различимый субъект (ADR 0086): «штаб» и «штаб с надстройкой» отвечают на
   * `can` по-разному, и перебор «всех, кто бывает в портале» обязан видеть обоих. Перечислением, а
   * не счётом пар: пара, попавшая сюда лишней, — это доступ, которого никто не назначал, а
   * пропавшая — субъект, которого перестали проверять тесты доступа.
   */
  it('профили доступа перечисляют пары «базовая роль × надстройка» (ADR 0086)', () => {
    /*
     * Коды наборов идут теми же строками, что надстройки (план профилей оргтехники, Р9): одна и та
     * же выдача читается двумя полями — права спрашивают надстройку, бизнес-профиль модуля
     * (сторона обсуждения) спрашивает код. Перечисляются оба поля, а не одно: субъект без кодов
     * прошёл бы перебор молча, и сторона «Ведение» у него не нашлась бы ни у одного профиля.
     */
    expect(ACCESS_PROFILES.filter((s) => !isPlainProfile(s))).toEqual([
      {
        role: 'shtab',
        addons: ['office_equipment_operator'],
        grantCodes: ['office_equipment_operator'],
      },
      // Площадка — третья базовая роль обеих надстроек с шага prepare этапа 8 (ADR 0113). Пар от
      // этого шесть, и все шесть обязаны перебираться тестами доступа: после перевода учёток
      // именно эти два субъекта останутся вместо площадочных.
      {
        role: 'site',
        addons: ['office_equipment_operator'],
        grantCodes: ['office_equipment_operator'],
      },
      {
        role: 'department',
        addons: ['office_equipment_operator'],
        grantCodes: ['office_equipment_operator'],
      },
      /*
       * Офисная пара «Ведения» (план профилей оргтехники, Р5, миграция B этапа Э7): у обеих ролей
       * своей оси области нет, и субъекты обязаны перебираться отдельно именно поэтому — предикат
       * видимости им ничего не сужает, а значит каждое право, которое им открылось, действует по
       * всей компании. ИТ-службе те же две роли НЕ дописаны намеренно: её набор несёт сквозную
       * область сам, и роль без оси сделала бы глобальной ещё и работу исполнителя.
       */
      {
        role: 'manager',
        addons: ['office_equipment_operator'],
        grantCodes: ['office_equipment_operator'],
      },
      {
        role: 'dispatcher',
        addons: ['office_equipment_operator'],
        grantCodes: ['office_equipment_operator'],
      },
      {
        role: 'shtab',
        addons: ['office_equipment_it_approver'],
        grantCodes: ['office_equipment_it_approver'],
      },
      {
        role: 'site',
        addons: ['office_equipment_it_approver'],
        grantCodes: ['office_equipment_it_approver'],
      },
      {
        role: 'department',
        addons: ['office_equipment_it_approver'],
        grantCodes: ['office_equipment_it_approver'],
      },
    ]);
    expect(accessProfileLabel({ role: 'shtab', addons: ['office_equipment_operator'] })).toBe(
      'Штаб + Оргтехника: ведение',
    );
  });
});

/**
 * Модуль заявок на обслуживание оргтехники (ADR 0085) — первый, чьи девять прав раздаются трём
 * разным сторонам сразу: заказчик заводит, оператор оргтехники решает, сервис работает. Проверяется
 * здесь именно раздача; какие переходы из этих прав следуют — в `service-corridors.test.ts`.
 */
describe('заявки на обслуживание оргтехники (ADR 0085)', () => {
  /** Права модуля у субъекта, без общего префикса: так их сравнивать между сторонами. */
  const moduleOf = (subject: AccessSubject) =>
    permissionsFor(subject)
      .filter((p) => p.startsWith('serviceRequests.'))
      .map((p) => p.slice('serviceRequests.'.length))
      .sort();

  /**
   * Список прав модуля — не второй перечень рядом с матрицей, а её же срез: он нужен и проверке
   * «открыт ли раздел», и тестам. Разъехавшись с матрицей, он молча перестал бы кого-нибудь
   * закрывать.
   */
  it('прав у модуля семнадцать, и список модуля выводится из матрицы', () => {
    // Четырнадцатым пришло «заводит заявку без аппарата»
    // (`serviceRequests.createWithoutEquipment`, ADR 0146, решение 6): своей двери у права нет —
    // заведение идёт через тот же `POST /service-requests`, и право лишь снимает с него требование
    // обязательного аппарата. В матрице его нет ни у одной роли: приходит оно двумя наборами
    // оргтехники — «Ведение» и «ИТ-служба».
    //
    // Пятнадцатым — «видит деньги и объём работ заявок» (`serviceRequests.finance`, план
    // `docs/office-equipment-requester-card-plan.md`, Р1). Своей двери у него нет тем более: оно не
    // открывает ручек вовсе, а расширяет ответ уже открытых. В матрице ролей его тоже нет ни у
    // одной — приходит оно теми же двумя наборами и типом контрагента `service`.
    //
    // Шестнадцатым — «переписывает объём работ по графам» (`serviceRequests.estimateRewrite`, план
    // `docs/office-equipment-free-estimate-and-executor-scope-plan.md`, Р2; миграция 0298). Дверь у
    // него своя (`PUT /:id/estimate/breakdown`), а держатель ровно один набор — «Ведение»: ни
    // ИТ-службе, ни исполнителю, ни сервисной компании оно не выдаётся, потому что те объём работ
    // ПИШУТ, а не переписывают чужой. В матрице ролей его тоже нет ни у одной строки.
    //
    // ПЕРВОЕ РАВЕНСТВО ЗДЕСЬ — НЕ ФОРМАЛЬНОСТЬ, И ИМЕННО ОНО ЛОВИТ ЗАБЫТУЮ СТРОКУ. Список модуля —
    // не второй перечень рядом со словарём, а его срез, и новое право модуля обязано приезжать в
    // оба места одной правкой. Разъехавшись, они молчат: словарь раздаёт право, а список модуля о
    // нём не знает — и всякий, кто спрашивает «что есть у этого модуля», получает неполный ответ.
    expect([...SERVICE_REQUEST_PERMISSIONS]).toEqual(
      PERMISSIONS.filter((p) => p.startsWith('serviceRequests.')),
    );
    // Семнадцатым — «отменяет заявку на обслуживание» (`serviceRequests.cancel`, workflow-fixes plan
    // Р2): дуги отмены ИТ-службы своим правом, а не через `status`. Держатель один набор — ИТ-служба;
    // ни «Ведению» (у него `status`), ни исполнителю, ни сервисной компании оно не выдаётся, и в
    // матрице ролей его нет ни у одной строки.
    expect(SERVICE_REQUEST_PERMISSIONS).toHaveLength(17);
    // Право без единого держателя — мёртвая строка матрицы: она выглядит как раздача доступа, а
    // означает «этого не может никто».
    for (const permission of SERVICE_REQUEST_PERMISSIONS) {
      expect(profilesWith(permission).length, permission).toBeGreaterThan(0);
    }
  });

  /**
   * Заказчиков четверо: обе роли площадки и обе роли офиса. Сравнением, а не четырьмя
   * перечислениями: разойдясь, два заказчика одной и той же заявки получили бы разный портал —
   * штаб завёл бы, а руководитель строительства не смог бы приложить к ней фотографию.
   */
  it('заказчик заводит, правит, удаляет и подшивает — и все четыре роли одинаково', () => {
    for (const role of SERVICE_CUSTOMER_ROLES) {
      expect(moduleOf(of(role)), role).toEqual(['create', 'delete', 'files', 'read', 'update']);
    }
    // Комендант закрыт целиком: оргтехника на площадке идёт через штаб, как и заказ техники.
    expect(moduleOf(of('commandant'))).toEqual([]);
    /*
     * Менеджер стал пятым заказчиком (ADR 0181): круг у него тот же самый, что у площадки и
     * отдела, — сравнение идёт с тем же перечнем, а не со своим списком, потому что расхождение
     * между «заказчиком с площадкой» и «заказчиком из офиса» живёт не в правах, а в слое стороны:
     * первого сужает его площадка, второго — авторство (`actsAsRequestCustomer`).
     */
    expect(moduleOf(of('manager'))).toEqual(['create', 'delete', 'files', 'read', 'update']);
    // Диспетчер ведёт справочник оргтехники, но не модуль заявок: круг заявителя приходит ему
    // набором «Оргтехника: заявитель», а не ролью, и в матрице его поэтому нет.
    expect(moduleOf(of('dispatcher'))).toEqual([]);
  });

  it('ход заявки заказчику не выдан: он её просит, а не ведёт', () => {
    for (const role of SERVICE_CUSTOMER_ROLES) {
      for (const permission of [
        'serviceRequests.assign',
        'serviceRequests.estimate',
        'serviceRequests.approveEstimate',
        'serviceRequests.status',
      ] as Permission[]) {
        expect(can(of(role), permission), `${role}: ${permission}`).toBe(false);
      }
    }
  });

  /**
   * Решения по заявке приходят надстройкой (ADR 0086), а не ролью: назначает сервис и принимает
   * работу один назначенный человек, а не всякий, кто завёл заявку. Обратным поиском — так видно,
   * что второго держателя у этих прав нет.
   */
  it('решения по заявке, включая назначение, — только у «Ведения» и администратора', () => {
    // Согласование сметы осталось только у «Ведения»: это подпись под деньгами.
    expect(rolesWith('serviceRequests.approveEstimate')).toEqual(['admin']);
    expect(addonProfilesWith('serviceRequests.approveEstimate').map(accessProfileLabel)).toEqual([
      'Штаб + Оргтехника: ведение',
      'Площадка + Оргтехника: ведение',
      'Отдел + Оргтехника: ведение',
      'Менеджер + Оргтехника: ведение',
      'Диспетчер + Оргтехника: ведение',
    ]);
    /*
     * Distribution is «Ведение» and the administrator only (ADR 0256, owner decision of 02.12.2026):
     * the IT service held `assign` from wave В5 of the request rework (§6.1) so that it could take
     * a foreign request by assigning itself, and lost it when its scope narrowed to the requests
     * assigned to it personally and the ones it authored.
     */
    expect(rolesWith('serviceRequests.assign')).toEqual(['admin']);
    expect(addonProfilesWith('serviceRequests.assign').map(accessProfileLabel)).toEqual([
      'Штаб + Оргтехника: ведение',
      'Площадка + Оргтехника: ведение',
      'Отдел + Оргтехника: ведение',
      'Менеджер + Оргтехника: ведение',
      'Диспетчер + Оргтехника: ведение',
    ]);
    // Смету оператор согласует, но не пишет: выданные одному субъекту, эти два права превратили бы
    // согласование в подпись под собственной работой (перебор коридоров — в service-corridors).
    for (const subject of officeOperators) {
      expect(can(subject, 'serviceRequests.approveEstimate'), accessProfileLabel(subject)).toBe(
        true,
      );
      expect(can(subject, 'serviceRequests.estimate'), accessProfileLabel(subject)).toBe(false);
    }
  });

  /**
   * Чего у ИТ-службы НЕТ — вторая половина теста 8 плана переработки заявок (§6.3): «ИТ-служба не
   * удаляет заявки, не принимает работу и не отменяет заявки произвольно».
   *
   * Проверяется это составом надстройки, а не отказом маршрута, и написать иначе нельзя: у самого
   * человека роль остаётся при нём, а роли заказчика (штаб, площадка, отдел) удаление своих заявок
   * в «Новой» дано законно (ADR 0085). Живая попытка удаления доказывала бы поэтому обратное —
   * что право пришло ролью. Здесь же спрашивается ровно то, что решает постановка: **надстройка
   * не добавляет ни `delete`, ни `status`** — и если однажды добавит, упадёт этот случай, а не
   * тихо разъедется матрица.
   */
  it('ИТ-служба не удаляет заявок и не двигает статус: надстройка этого не даёт', () => {
    const itService: AccessSubject[] = [
      { role: 'shtab', addons: ['office_equipment_it_approver'] },
      { role: 'site', addons: ['office_equipment_it_approver'] },
      { role: 'department', addons: ['office_equipment_it_approver'] },
    ];
    for (const subject of itService) {
      const label = accessProfileLabel(subject);
      // `status` — весь операторский коридор разом: приёмка работы и отмена из любого статуса.
      expect(can(subject, 'serviceRequests.status'), label).toBe(false);
      /*
       * Ходов исполнителя надстройка БОЛЬШЕ НЕ ДАЁТ (план
       * `docs/office-equipment-access-profiles-plan.md`, Э6; миграция 0262). `execute` и `files`
       * уехали в отдельный набор `office_equipment_executor`, потому что у ИТ-набора сквозная
       * область модуля: пока право лежало здесь, назначить сотрудника исполнителем можно было
       * только вместе с правом читать ВСЕ заявки компании. Профиль «Системный администратор»
       * выдаётся теперь парой кодов и не теряет ни одного действия — доказывает это `Т9` в
       * `grants-contracts.test.ts`, сравнивая эффективные права до и после по каждой из трёх
       * совместимых ролей.
       */
      expect(can(subject, 'serviceRequests.execute'), label).toBe(false);
      // Подписи под деньгами у ИТ-службы нет: своё право `serviceRequests.approveEstimate` несёт
      // надстройка «Ведения». К ручке согласования она с упрощением цикла проходит — но по
      // `serviceRequests.execute`, то есть как назначенный исполнитель, а не как согласующая
      // сторона: в очередь «Ждут меня» подпись ей не приходит (`isWaitingOn(_, 'approval')`).
      expect(can(subject, 'serviceRequests.approveEstimate'), label).toBe(false);
      /*
       * ВИЗЫ НАДСТРОЙКА БОЛЬШЕ НЕ ДАЁТ (план профилей оргтехники, Э9; миграция E). Виза упразднена
       * ещё планом упрощения цикла (Р10) — ни ручки, ни коридора, — и мёртвое право держали в
       * составе лишь потому, что на нём висело опознание стороны обсуждения. Опознание переехало
       * на код набора (Э3, Р9), после чего право и убрали.
       *
       * Проверяется здесь именно состав набора: «Системный администратор» стороной `it` быть не
       * перестал — это доказывает `office-equipment-profiles.test.ts` по коду.
       */
      expect(can(subject, 'serviceRequests.approveIt'), label).toBe(false);
    }
    // Удаление надстройка не добавляет никому: у трёх профилей выше оно есть, но приходит РОЛЬЮ —
    // ровно тем же правом заказчика, что и без надстройки. Сравнение с голой ролью это и говорит.
    for (const role of ['shtab', 'site', 'department'] as const) {
      const withAddon: AccessSubject = { role, addons: ['office_equipment_it_approver'] };
      expect(can(withAddon, 'serviceRequests.delete'), role).toBe(
        can(of(role), 'serviceRequests.delete'),
      );
    }
    // И ни одна надстройка модуля не раздаёт `delete` сама по себе — профиль без роли пуст.
    expect(
      can({ role: null, addons: ['office_equipment_it_approver'] }, 'serviceRequests.delete'),
    ).toBe(false);
  });

  /**
   * Исполнителя задаёт тип контрагента, а не роль (ADR 0038): «оператор» с контрагентом-сервисом
   * ведёт смету, тот же «оператор» с контрагентом вывоза не видит модуля вовсе. Заводить и править
   * заявки исполнитель не может ни в одном из трёх модулей — это граница модели.
   */
  it('сервисная компания ведёт смету и свою часть цикла, но заявок не заводит', () => {
    // `finance` — деньги его собственной сметы и его счёта (план
    // `docs/office-equipment-requester-card-plan.md`, Р2): подрядчик видит то, что сам и выставил.
    // `files` нет с ADR 0257 (section 2): подрядчик пишет по почте и в заявку не загружает —
    // документы кладёт «Ведение».
    expect(moduleOf(serviceCompany)).toEqual(['estimate', 'finance', 'read', 'status']);
    expect(can(serviceCompany, 'serviceRequests.files')).toBe(false);
    expect(moduleOf(wasteOperator)).toEqual([]);
    expect(moduleOf(vehicleLessor)).toEqual([]);
    // Право сметы — стороны исполнителя: вне контрагента `service` оно есть только у
    // администратора, и именно оно (а не имя роли) открывает ему шаги исполнителя.
    expect(profilesWith('serviceRequests.estimate').map(accessProfileLabel)).toEqual([
      'Администратор',
      'Оператор (внешний исполнитель) — Сервисная компания',
    ]);
  });

  /** Наблюдатель — сквозной просмотр без единого действия, тем же одним чтением (полный набор выше). */
  it('наблюдатель видит модуль и не делает в нём ничего', () => {
    expect(moduleOf(of('observer'))).toEqual(['read']);
  });
});

describe('переходы статусов следуют из прав', () => {
  it('роль без права на статус не меняет его вовсе', () => {
    expect(allowedStatusTransitions('new', of('shtab'), 'waste')).toEqual([]);
    expect(canTransitionStatus('new', 'confirmed', of('shtab'), 'waste')).toBe(false);
  });

  it('у исполнителя один переход — закрыть взятую в работу заявку, в любом из модулей', () => {
    for (const [subject, module] of [
      [wasteOperator, 'waste'],
      [vehicleLessor, 'vehicle'],
    ] as const) {
      expect(allowedStatusTransitions('confirmed', subject, module)).toEqual(['done']);
      expect(allowedStatusTransitions('new', subject, module)).toEqual([]);
      expect(canTransitionStatus('new', 'cancelled', subject, module)).toBe(false);
      // Завершает заявку тот, кто разбирает бумагу, а приносит её исполнитель (ADR 0135).
      expect(allowedStatusTransitions('done', subject, module)).toEqual([]);
    }
    // Без контрагента модульного права на статус нет — значит нет и перехода.
    expect(allowedStatusTransitions('confirmed', of('operator'), 'waste')).toEqual([]);
  });

  /**
   * Свой коридор исполнителя (`OPERATOR_STATUS_TRANSITIONS`) заменяет общий, а не дополняет его:
   * откаты приходят из `requestStatusRollbacks` мимо коридора, и появление там возврата «В работе»
   * → «Новая» исполнителя коснуться не должно. Снятие заявки с работы — решение заказчика, а
   * исполнителю оно стёрло бы уже назначенную ему машину.
   */
  it('коридор исполнителя не расширяется новыми откатами', () => {
    for (const [subject, module] of [
      [wasteOperator, 'waste'],
      [vehicleLessor, 'vehicle'],
    ] as const) {
      expect(allowedStatusTransitions('confirmed', subject, module)).toEqual(
        OPERATOR_STATUS_TRANSITIONS.confirmed,
      );
      expect(canTransitionStatus('confirmed', 'new', subject, module)).toBe(false);
    }
    expect(OPERATOR_STATUS_TRANSITIONS.confirmed).not.toContain('new');
  });

  it('откат закрытой заявки идёт от права, а не от имени роли', () => {
    expect(canTransitionStatus('done', 'confirmed', of('admin'), 'waste')).toBe(true);
    // Диспетчер получил дугу назад вместе с правом — не потому, что он диспетчер: у менеджера
    // права нет, и той же дуги у него нет тоже, хотя заявки они ведут одинаково.
    expect(canTransitionStatus('done', 'confirmed', of('dispatcher'), 'waste')).toBe(true);
    expect(can(of('manager'), 'requests.rollbackStatus')).toBe(false);
    expect(canTransitionStatus('done', 'confirmed', of('manager'), 'waste')).toBe(false);
  });

  /**
   * Возврат «В работе» → «Новая» — тот же откат по тому же праву: заявку, взятую в работу по
   * ошибке, снимают с неё, а не заводят второй такой же. Проверяется тем, что дуга приходит и
   * уходит вместе с правом: у двоих его держателей она есть, у менеджера — ровно того же круга
   * работы, но без права — её нет.
   *
   * Отличается этот откат последствием: он стирает назначенную технику, факт, рейс и визу, — и
   * потому дуга обязана оставаться привязанной к праву, а не к тому, кто «и так ведёт заявки».
   */
  it('возврат «В работе» → «Новая» доступен по тому же праву отката', () => {
    // Ход вперёд остаётся первым: откат дописывается к обычным переходам, а не вместо них.
    for (const role of ['admin', 'dispatcher'] as Role[]) {
      expect(can(of(role), 'requests.rollbackStatus'), role).toBe(true);
      expect(canTransitionStatus('confirmed', 'new', of(role), 'waste'), role).toBe(true);
      expect(allowedStatusTransitions('confirmed', of(role), 'waste'), role).toEqual([
        'done',
        'cancelled',
        'new',
      ]);
    }
    expect(can(of('manager'), 'requests.rollbackStatus')).toBe(false);
    expect(canTransitionStatus('confirmed', 'new', of('manager'), 'waste')).toBe(false);
    // Забрали только откат: заявку в работе менеджер по-прежнему и закрывает, и отменяет.
    expect(allowedStatusTransitions('confirmed', of('manager'), 'waste')).toEqual([
      'done',
      'cancelled',
    ]);
  });

  /**
   * Статус, которого нет в словаре сборки, — не выдумка теста, а обычное состояние выката: база
   * получает новое значение миграцией и сразу переводит в него заявки, а вкладка у человека
   * открыта прошлым выпуском портала. Ровно так «Завершена» (ADR 0135, миграции 0194/0195) уронила
   * список заявок на вывоз: спред `undefined` бросал `TypeError` при отрисовке первой же строки, и
   * страница гасла целиком.
   *
   * Проверяется у всех троих, кто читает таблицы: у общего цикла, у права отката (там спредов два)
   * и у своего коридора исполнителя. Пустой список — верный ответ: предложить ход по незнакомому
   * статусу порталу нечем, а решает переход всё равно сервер.
   */
  it('незнакомый статус не роняет портал, а закрывает переходы', () => {
    const unknown = 'archived' as RequestStatus;
    for (const module of ['waste', 'vehicle'] as const) {
      expect(allowedStatusTransitions(unknown, of('manager'), module), module).toEqual([]);
      expect(can(of('admin'), 'requests.rollbackStatus')).toBe(true);
      expect(allowedStatusTransitions(unknown, of('admin'), module), module).toEqual([]);
      expect(canTransitionStatus(unknown, 'new', of('admin'), module), module).toBe(false);
    }
    expect(allowedStatusTransitions(unknown, wasteOperator, 'waste')).toEqual([]);
  });
});

# Права ролей и как они устроены

Справочник по модели доступа портала: что может каждая учётка и где это проверяется.
Архитектурное обоснование — [ADR 0021](adr/0021-permissions-model.md),
[ADR 0038](adr/0038-executor-permissions-by-counterparty-type.md) и
[ADR 0106](adr/0106-assignable-permission-grants.md); здесь — актуальное состояние и карта кода.

Источник правды — `packages/contracts/src/permissions.ts`, но матрица ролей в нём отвечает только
за **одно слагаемое**. Право приходит учётке из четырёх источников — роль, тип контрагента,
надстройка роли и назначенный набор (§1), — и складывает их сервер, а не матрица. Если документ
разошёлся с кодом, прав код.

Модель посреди перехода (ADR 0106, 0112, 0113 и
[план реструктуризации](permissions-restructure-plan.md)): роль «Площадка» заведена и не назначена
никому, три площадочные роли и «Руководитель отдела»
работают как работали, а надстройки роли доживают рядом с наборами, из которых их же и читают.
Ниже описано сегодняшнее состояние; целевое — в плане.

---

## 1. Роли

| Код               | Название                       | Кто это                                                                        | Область видимости                |
| ----------------- | ------------------------------ | ------------------------------------------------------------------------------ | -------------------------------- |
| `admin`           | Администратор                  | Полный доступ, разбор ошибок                                                   | все записи, включая архив        |
| `manager`         | Менеджер                       | Ведёт заявки, справочники и чеки автозапчастей                                 | все записи                       |
| `dispatcher`      | Диспетчер                      | Как менеджер плюс коррекция задним числом, откат статуса и рассылки            | все записи                       |
| `shtab`           | Штаб                           | Заказчик со стороны объекта                                                    | только свои объекты              |
| `rukstroy`        | Руководитель строительства     | Второй заказчик на объекте; визирует технику                                   | только свои объекты              |
| `commandant`      | Комендант                      | Заказчик на объекте только по вывозу мусора; технику не заказывает             | только свои объекты              |
| `site`            | Площадка                       | Целевая роль реформы: три роли выше сходятся в неё. Заведена, учёток нет       | только свои объекты              |
| `department`      | Отдел                          | Сотрудник отдела; грузоперевозки, а на своих площадках — и спецтехнику         | свои отделы и их площадки        |
| `department_head` | Руководитель отдела            | Заказчик отдела с правом визы. Руководство отделом в справочнике задаёт не она | свои отделы и их площадки        |
| `operator`        | Оператор (внешний исполнитель) | Внешний исполнитель: что именно исполняет — решает тип его контрагента         | только заявки своего контрагента |
| `observer`        | Наблюдатель                    | Сквозной просмотр без единого действия                                         | все объекты, без архива          |
| `driver`          | Водитель                       | Кабинет водителя (ADR 0102): своё задание на дату и свои показания             | только строки про самого себя    |
| `mechanic`        | Механик                        | Служба главного механика: смотрит парк, листы, показания и заявки ТС, ведёт журнал ТО, выгружает отчёт о работе техники | весь парк, без ограничений       |
| `chief_mechanic`  | Главный механик                | Глава ОГМ: то же плюс ведение водителей и списание бланка                      | весь парк, без ограничений       |
| —                 | учётка без роли                | Зарегистрирована, не активирована                                              | ничего                           |

Ролей четырнадцать; объявлены они в `packages/contracts/src/enums.ts` (`ROLES`, `roleLabels`,
`roleColors`) и продублированы значением enum в БД (`role`, `apps/api/src/db/schema.ts`).

**«Площадка» заведена, но не назначена никому** ([ADR 0112](adr/0112-site-role-and-role-grants.md),
миграция `0152`). Это целевая объектная роль реформы: после перевода учёток (этап 8) в ней сойдутся
штаб, руководитель строительства и комендант, а разница между ними уедет в наборы — «Заказ техники»
и «Виза объекта». Состав роли не придуман, а **вычтен**: `site` = права `shtab` минус то, что
уезжает в эти два набора, и равенство «`shtab` = `site` + «Заказ техники»» держит тест
эквивалентности (`grants-contracts.test.ts`). Заведена она заранее потому, что каталог полномочий
ссылается на неё значением enum (`grant_roles.role`), а строку с несуществующим значением база не
примет. До перевода три старые роли живут и работают, а замещающие наборы их держателям уже выданы
и молчат: гейт совместимости пропустит их ровно в тот момент, когда роль станет `site`
([ADR 0113](adr/0113-role-migration-prepare.md), миграции `0155` и `0156`). Назначить упраздняемую
роль новой учётке API уже не даёт (`retiringRoleIssue`).

**`department_head` больше не означает «руководитель этого отдела» в справочнике.** Руководство —
свойство **связи** «человек ↔ отдел» (один и тот же сотрудник бывает главой ПТО и рядовым в
снабжении), и живёт оно признаком `user_departments.is_head` (миграция `0149`, план §11.1). Карточка
отдела показывает держателей признака при любой роли и не показывает роль без признака; прав он не
даёт и в расчёте доступа не участвует вовсе. Роль осталась и различается с «Отделом» ровно правом
визы — до этапа 9, когда она переедет в набор «Виза отдела».

**The chief mechanic's service** (migration `0138`) is a pair of roles around the fleet, with no
area axis on purpose: a mechanic answers for the company's equipment, not for a site. They read
the directories (`directories.read`), the day's snapshot (`garage.read`), the waybill journal with
printing (`waybills.read`) and driver cards (`drivers.read`); the chief mechanic also runs drivers
(`drivers.write`) and cancels a spoiled blank (`waybills.cancel`). Neither runs the equipment
directory: the model has no right for equipment alone, and `directories.write` opens the whole
section, from objects to tariffs.

The roles' **actions** are the maintenance journal
([ADR 0110](adr/0110-readings-intake-stats-maintenance.md)), which comes as its own pair
`vehicleMaintenance.read` / `.write` rather than through reading readings, and auto-part receipts
(`autoParts.manage`). Since [ADR 0241](adr/0241-readings-report-in-garage-header.md) both roles
also hold the readings report (`vehicleReadings.export`, the «Отчёт» button of the garage header)
with the two reads it requires — `vehicleReadings.read` and `vehicleRequests.read`, the owner's
choice of 02.11.2026: the service sees the «Показания» tab and the «Заказ ТС» section read-only,
and still neither accepts a day nor corrects a reading (`vehicleReadings.write`). The maintenance
right itself still implies no readings.

**Права выдаются не роли, а субъекту доступа** — четвёрке «роль, тип контрагента учётки,
надстройки, назначенные наборы» ([ADR 0038](adr/0038-executor-permissions-by-counterparty-type.md),
[ADR 0086](adr/0086-role-addons.md), [ADR 0106](adr/0106-assignable-permission-grants.md)).
Источники соединены `OR` и ни один из них права не отнимает: «отобрать» в этой модели означает «не
выдать». У большинства учёток из четырёх слагаемых заполнено одно — роль, — и субъект совпадает с
ней. У исполнителя тип контрагента решает, в каком модуле он работает:

| Subject              | Counterparty type | Module         | What it sees                                                            |
| -------------------- | ----------------- | -------------- | ----------------------------------------------------------------------- |
| Waste operator       | `operator`        | «Вывоз мусора» | requests assigned to its counterparty                                   |
| Vehicle lessor       | `vehicle_lessor`  | «Заказ ТС»     | requests its vehicles are assigned to                                   |
| Service company      | `service`         | «Оргтехника»   | service requests assigned to its company                                |
| Mechanization lessor | `mech_lessor`     | «Механизация»  | its rentals «В работе» in a narrow card; attaches their invoices (§9.5) |

Роль отвечает «кем человек работает», тип контрагента — «по какому предмету». Второй роли под
арендодателя нет намеренно: она отличалась бы от первой только модулем и требовала бы ручной
сверки двух одинаковых по смыслу списков прав.

**Надстройка роли** — третий источник прав ([ADR 0086](adr/0086-role-addons.md)): набор действий
**поверх** роли, для работы, которая является частью обязанностей человека, а не всей его работой.

| Надстройка                     | Кому можно навесить                                  | Что добавляет                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------ | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `office_equipment_operator`    | «Штаб», «Площадка», «Отдел», «Менеджер», «Диспетчер» | 15 прав: ведение справочника (`officeEquipment.write`), решения по заявке (`assign` / `approveEstimate` / `status` / `finance` / `hold` / `urgency` / `createWithoutEquipment`), раскладка объёма работ по графам (`estimateRewrite`), закупка расходников и полный круг заказчика (чтение обоих модулей, заведение, правка, удаление, файлы) |
| `office_equipment_it_approver` | «Штаб», «Площадка», «Отдел»                          | 9 прав: `serviceRequests.hold` / `.cancel` / `.finance` / `.createWithoutEquipment` (права `assign` у набора нет с ADR 0256), перемещение и разбор писем устройств (`officeEquipment.move` / `.telemetry`) плюс чтение обоих модулей и заведение заявки — и сквозная область двух модулей оргтехники |

Надстройка **не меняет область** — кроме набора ИТ-службы, которому сквозная область и есть весь
смысл (ADR 0096): координатор модуля решает по всему парку компании, оставаясь собой в остальных
модулях. Сквозная область при этом отвечает «видно», а не «моё»: правку и удаление чужой заявки она
не открывает — их держит сторона заказчика по собственной оси субъекта либо авторство
(`canChangeRequestAsCustomer`, план профилей оргтехники, Н8, решение заказчика 04.09.2026).
Заморозка, работа исполнителем по назначению и подшивка документов сквозной областью открыты по-прежнему.
**The set can no longer assign or reassign executors** (ADR 0256, owner decision of 02.12.2026):
requests are distributed by «Ведение» and the administrator only, and `serviceRequests.assign` is
taken off the set (catalog migration `*_office_equipment_it_drop_assign.sql`, which also raises the
holders' `auth_version`). Everything that hung on the right goes with it, for the IT profile only:
assignment and reassignment, executor candidates (`GET /executor-candidates`), the bulk «assign»
operation, the `operator` side of the «Ждут меня» queue and the distributor's hints
(`canCoordinateServiceRequests`). «Ведение» and the administrator keep all of it. The admission to
the bulk mode stays with the IT service, through the hold and the cancel. Estimate-exemption
disputes (opening and resolving) also asked the right, but they are gone for everyone, not for the
IT profile alone (ADR 0257): the contract predicates answer «no» to every subject and the doors
answer 422. Самой визы у набора больше нет: она упразднена вместе с ручкой `PATCH /:id/it-approval`, а
мёртвое право `serviceRequests.approveIt` снято из состава миграцией `0269` (план профилей
оргтехники, Э9) — в словаре прав и в матрице администратора оно осталось.
**Отмена заявки ИТ-службой — своё право `serviceRequests.cancel`** (ADR 0174, волна 2; план
`office-equipment-workflow-fixes-plan.md`, Р2), а не `serviceRequests.status`: то открывает весь
операторский коридор — приёмку работы, возврат на доработку и, вместе с `requests.rollbackStatus`,
административные откаты, — а ровно это у ИТ-службы заказчик просил забрать. Право открывает три
дуги: «Новая», «В работе», «Отложена» → «Отменена» (`SERVICE_CANCEL_TRANSITIONS`), причина обязательна
как у любой отмены. Дверь статуса (`PATCH /:id/status`) пускает по `status` либо по `cancel`, но
право на ход в любой статус, кроме «Отменена», по-прежнему спрашивает `status`
(`holdsServiceStatusRight`): иначе дуга «Вернуть в «Новую»», которую коридор отдаёт держателю права
распределения (у ИТ-службы его с ADR 0256 нет, но собранный руками набор с `assign` и `cancel`
возможен — ADR 0106), вернулась бы чёрным ходом. У «Ведения» права нет — у него `status`; сервисной
компании оно не выдаётся, и её сторона отвечает вместо остальных (отменять она не может ни при
каких наборах). Право работает внутри области действий исполнителя (ADR 0179) — когда рубильник
`service_request_executor_scope` включён (с 12.10.2026 ключ включён миграцией): тогда ИТ-служба видит
и отменяет только заявки, где она назначена или автор (ADR 0256 убрал из области «снятых с заявки»),
а чужую взять не может — назначает «Ведение» либо администратор; при выключенном рубильнике (аварийный
откат) область набора — весь модуль, и отменять она может любую заявку модуля.

Ответственный «на всю компанию» заводится набором объектов в учётке (ADR 0039), а не расширением
надстройки. Список допустимых базовых ролей — `ROLE_ADDON_BASE_ROLES`; несовместимую пару не создаёт
API учёток и не признаёт сама матрица.

**An add-on is no longer stored anywhere of its own.** Both add-ons live in the database as system
**grants** with the same codes (ADR 0106; step 1e dropped the former `user_role_addons` table and
its `role_addon` type). The principal's `addons` field is derived (the intersection of granted codes
with the system codes, `systemAddonsOf`), and the module-wide scope is read by grant codes
(`hasModuleWideScope(p.grantCodes, …)`). The same grant is therefore visible both as an add-on and
as a grant, and both sources answer a right identically. `role-addons.ts` and the `addons` field
stay while portal bundles in the field read them; removing them is a separate step behind the
client floor.

**Назначаемое полномочие (набор)** — четвёртый источник
([ADR 0106](adr/0106-assignable-permission-grants.md)): именованный список прав, который выдаётся
учётке поверх роли и **действует, только пока совместим с её ролью** (§7.1). Состав набора живёт в
базе (`grants`, `grant_permissions`, `grant_roles`), а не в матрице: администратор собирает набор в
интерфейсе, без выката. Кодом заведены тринадцать
поставочных наборов каталога — два системных (перенесённые надстройки), четыре административных,
три ролевых и четыре модульных:

| Набор                             | Код                            | Кому (роли)                                | Что даёт                                                                                                                                                                                             |
| --------------------------------- | ------------------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Оператор (оргтехника)             | `office_equipment_operator`    | штаб, площадка, отдел, менеджер, диспетчер | ведение справочника и решения по заявке на обслуживание                                                                                                                                              |
| Оргтехника: ИТ-служба             | `office_equipment_it_approver` | штаб, площадка, отдел                      | заморозка, отмена, деньги, перемещение аппаратов (без назначения — ADR 0256) плюс сквозная область оргтехники при выключенном ключе области исполнителя |
| Обмен справочниками               | `directory_exchange`           | диспетчер, менеджер                        | `directories.export` / `.import`                                                                                                                                                                     |
| Архивариус                        | `archivist`                    | диспетчер, менеджер                        | `archive.read` / `.restore`                                                                                                                                                                          |
| Аудитор                           | `auditor`                      | диспетчер, менеджер                        | `audit.read`                                                                                                                                                                                         |
| Бланки строгой отчётности         | `strict_report_blanks`         | диспетчер, менеджер                        | `waybills.issueBlank`                                                                                                                                                                                |
| Заказ техники                     | `vehicle_ordering`             | площадка                                   | ведение заказов ТС (4 права) и недельных заявок (3 права)                                                                                                                                            |
| Виза объекта                      | `site_approval`                | площадка                                   | `vehicleRequests.approve`, `weeklyRequests.approve`                                                                                                                                                  |
| Виза отдела                       | `department_approval`          | отдел, менеджер                            | `vehicleRequests.approve`, `mechRequests.approve`; у менеджера — в пределах «Отделов визы» учётки и их площадок (ADR 0245, §9.1)                                                                      |
| Оргтехника: номенклатура          | `office_equipment_consumables` | штаб, площадка, отдел                      | `officeEquipmentConsumables.manage` / `.stock`                                                                                                                                                       |
| Оргтехника: исполнитель           | `office_equipment_executor`    | штаб, площадка, отдел                      | работа руками по назначению: `serviceRequests.read` / `.execute` / `.files`                                                                                                                          |
| Оргтехника: заявитель             | `office_equipment_requester`   | диспетчер                                  | круг заказчика роли без своей оси (7 прав); изменяющие действия сужены авторством (§8). Менеджера в списке нет с 10.09.2026 (ADR 0181): круг у него в матрице, и набор не добавил бы ни одного права |
| Вывоз мусора: аудит распознавания | `waste_ticket_audit`           | диспетчер, менеджер                        | `wasteRequests.ticketAudit`                                                                                                                                                                          |
| Файлы: разбор карантина           | `files_quarantine_audit`       | диспетчер, менеджер                        | `files.quarantineAudit` — единственное право набора; держателей по умолчанию нет, выдаётся поимённо на разбор инцидента                                                                              |

**Четыре набора модуля «Орг.техника» — это и есть его четыре бизнес-профиля минус один**
(план [профилей](office-equipment-access-profiles-plan.md), Р2): «Заявитель» и «Ведение» выдаются
одним кодом каждый, «Системный администратор» — парой `…_it_approver` + `…_executor` (координация
и работа руками разведены, потому что область у половин разная), а «Сервисный центр» наборами не
выдаётся вовсе: он выражен парой «роль `operator` + тип контрагента `service`», и любой набор
модуля отбивается ему барьером выдачи. Реестр профилей —
`packages/contracts/src/office-equipment-profiles.ts`.

The four administrative sets were created (migration `0150`) and are held by nobody: they take
work that needs no administrator off the administrator, but whom to give it to is not the code's
decision. The three role sets (`0153`) replace the retiring roles and were already given to the
holders of the old roles by the prepare step — silently, before the transfer (`0155`, `0156`). Free
assembly is not unlimited either: six permissions are never given by a set
(`NON_GRANTABLE_PERMISSIONS` — `records.purge`, `users.manage`, `waybills.correctBeyondLimit`,
`autoParts.delete` and both driver cabinet permissions), so 81 of 87 are assignable. What else
guards a grant — the requirements between permissions, the conflicts of duties and the "axis ×
module" matrix — see §7.1.

## 2. Матрица прав

`ROLE_PERMISSIONS` в [permissions.ts](../packages/contracts/src/permissions.ts). Права
перечислены полностью и явно, без наследования: «роль X = роль Y плюс N прав» прячет расширение
доступа, а здесь каждое расширение видно строкой в диффе.

**Матрица — только ролевое слагаемое.** «Что учётка может» складывается из четырёх источников (§1),
и прочерк в клетке означает «роль этого права не даёт», а не «у человека его нет»: сверх роли право
приходит типом контрагента, надстройкой и назначенным набором. Ход заявки на обслуживание
оргтехники (`assign`, `approveEstimate`, `status`) поэтому пуст у всех ролей, кроме
администратора, — его выдают поимённо, набором. Виза ИТ (`approveIt`) пуста по другой причине: она
упразднена, и после уборки Э9 её нет ни в одном наборе — право осталось только в матрице
администратора и ничего не открывает. У роли `site` по той же причине пусты заказ ТС,
недельная заявка и обе визы: они уехали в наборы «Заказ техники» и «Виза объекта».

The dictionary holds 88 rights, 14 roles. Only the administrator has the full set; then, in
descending order (09.11.2026, after ADR 0248): manager 46, dispatcher 43, construction head 26,
shtab and department head 23 each, department 21, site and chief mechanic 12 each, mechanic 10,
commandant 9, observer 7, driver 2, external executor 0 — since 04.12.2026 (owner decision O16)
every executor right, the narrow directory read included, comes from the counterparty type.

**Менеджер обошёл диспетчера в этом ряду 10.09.2026** ([ADR 0181](adr/0181-manager-service-requester.md)):
круг заказчика оргтехники выдан ему матрицей роли, а диспетчеру тот же круг по-прежнему приходит
набором «Оргтехника: заявитель». Асимметрия названа решением заказчика: `manager` — временная
роль-заплатка, и всё, что она раздаёт, обязано уходить вместе с её строкой в матрице, а не строкой
в `grant_roles` и выдачами в `user_grants`.

С 30.09.2026 менеджер также ведёт чеки автозапчастей
([ADR 0217](adr/0217-manager-auto-part-receipts.md)). Диспетчеру остаётся только чтение чеков по
`garage.read`: расширение относится к временной роли менеджера, а не ко всему офису.

| Право                             | admin | manager | dispatcher | shtab | rukstroy | commandant | site | department | department_head | operator | observer |
| --------------------------------- | :---: | :-----: | :--------: | :---: | :------: | :--------: | :--: | :--------: | :-------------: | :------: | :------: |
| `directories.read`                |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     ✅     |  ✅  |     ✅     |       ✅        |    —     |    ✅    |
| `directories.readLimited`         |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —¹    |    —     |
| `directories.write`               |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `directories.export`              |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `directories.import`              |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `wasteRequests.read`              |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     ✅     |  ✅  |     ✅     |       ✅        |    —¹    |    ✅    |
| `wasteRequests.create`            |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     ✅     |  ✅  |     ✅     |       ✅        |    —     |    —     |
| `wasteRequests.update`            |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     ✅     |  ✅  |     ✅     |       ✅        |    —     |    —     |
| `wasteRequests.delete`            |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     ✅     |  ✅  |     ✅     |       ✅        |    —     |    —     |
| `wasteRequests.status`            |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —¹    |    —     |
| `wasteRequests.assignOperator`    |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `wasteRequests.operatorComment`   |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —¹    |    —     |
| `vehicleRequests.read`            |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     —      |  —   |     ✅     |       ✅        |    —¹    |    ✅    |
| `vehicleRequests.create`          |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     —      |  —   |     ✅     |       ✅        |    —     |    —     |
| `vehicleRequests.update`          |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     —      |  —   |     ✅     |       ✅        |    —     |    —     |
| `vehicleRequests.delete`          |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     —      |  —   |     ✅     |       ✅        |    —     |    —     |
| `vehicleRequests.status`          |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —¹    |    —     |
| `vehicleRequests.approve` (виза)  |  ✅   |    —    |     —      |   —   |    ✅    |     —      |  —   |     —      |       ✅        |    —     |    —     |
| `weeklyRequests.read`             |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     —      |  —   |     ✅     |       ✅        |    —¹    |    ✅    |
| `weeklyRequests.create`           |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     —      |  —   |     —      |        —        |    —     |    —     |
| `weeklyRequests.update`           |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     —      |  —   |     —      |        —        |    —     |    —     |
| `weeklyRequests.approve` (виза)   |  ✅   |    —    |     —      |   —   |    ✅    |     —      |  —   |     —      |        —        |    —     |    —     |
| `mechRequests.read`               |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     ✅     |  —   |     ✅     |       ✅        |    —¹    |    ✅    |
| `mechRequests.create`             |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     ✅     |  —   |     ✅     |       ✅        |    —     |    —     |
| `mechRequests.update`             |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     ✅     |  —   |     ✅     |       ✅        |    —     |    —     |
| `mechRequests.delete`             |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     ✅     |  —   |     ✅     |       ✅        |    —     |    —     |
| `mechRequests.status`             |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `mechRequests.extend`             |  ✅   |    —    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `mechRequests.lessorReceipt`      |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —¹    |    —     |
| `mechRequests.approve` (виза)     |  ✅   |    —    |     —      |   —   |    ✅    |     —      |  —   |     —      |       ✅        |    —     |    —     |
| `drivers.read`²                   |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `drivers.write`²                  |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `waybills.read`²                  |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `waybills.cancel`²                |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `waybills.files`                  |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `waybills.issueBlank`             |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `waybills.correct`                |  ✅   |    —    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `waybills.correctBeyondLimit`     |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `serviceRequests.read`            |  ✅   |   ✅    |     —      |  ✅   |    ✅    |     —      |  ✅  |     ✅     |       ✅        |    —¹    |    ✅    |
| `serviceRequests.create`          |  ✅   |   ✅    |     —      |  ✅   |    ✅    |     —      |  ✅  |     ✅     |       ✅        |    —     |    —     |
| `serviceRequests.update`          |  ✅   |   ✅    |     —      |  ✅   |    ✅    |     —      |  ✅  |     ✅     |       ✅        |    —     |    —     |
| `serviceRequests.delete`          |  ✅   |   ✅    |     —      |  ✅   |    ✅    |     —      |  ✅  |     ✅     |       ✅        |    —     |    —     |
| `serviceRequests.assign`          |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `serviceRequests.estimate`        |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —¹    |    —     |
| `serviceRequests.approveEstimate` |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `serviceRequests.estimateRewrite` |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `serviceRequests.approveIt`       |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `serviceRequests.status`          |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —¹    |    —     |
| `serviceRequests.cancel`⁷         |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `serviceRequests.files`           |  ✅   |   ✅    |     —      |  ✅   |    ✅    |     —      |  ✅  |     ✅     |       ✅        |    —¹    |    —     |
| `serviceRequests.finance`         |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —¹    |    —     |
| `officeEquipment.read`            |  ✅   |   ✅    |     ✅     |  ✅   |    ✅    |     —      |  ✅  |     ✅     |       ✅        |    —     |    ✅    |
| `officeEquipment.write`           |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `garage.read`²                    |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `autoParts.manage`²               |  ✅   |   ✅    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `driverCabinet.read`²             |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `driverCabinet.submit`²           |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `vehicleReadings.read`            |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `vehicleReadings.write`           |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `vehicleMaintenance.read`²        |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `vehicleMaintenance.write`²       |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `archive.read`                    |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `archive.restore`                 |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `requests.rollbackStatus`         |  ✅   |    —    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `records.purge`                   |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `files.manageAny`                 |  ✅   |   ✅    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `files.quarantineAudit`           |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `users.manage`                    |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `audit.read`                      |  ✅   |    —    |     —      |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `mailings.read`                   |  ✅   |    —    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |
| `mailings.manage`                 |  ✅   |    —    |     ✅     |   —   |    —     |     —      |  —   |     —      |        —        |    —     |    —     |

¹ Колонка `operator` — только общая часть роли, и модулей в ней нет вовсе. Модульные права
исполнителя приходят из типа его контрагента (см. ниже), поэтому в клетке прочерк с пометкой, а не
пустое место: право у такой учётки бывает, но не от роли.

² The table has no columns for the chief mechanic's service and the driver: `mechanic`,
`chief_mechanic` and `driver` do not work in request modules, and their sets are described in §1.
Beyond the common `directories.read`: the mechanic — `garage.read`, `waybills.read`,
`drivers.read`, `autoParts.manage`, the pair `vehicleMaintenance.*` and, since ADR 0241,
`vehicleReadings.read`, `vehicleRequests.read` and `vehicleReadings.export`; the chief mechanic also
`waybills.cancel` and `drivers.write`; the driver — exactly the two cabinet rights and **nothing**
else, `directories.read` included.

The executors' module permissions are listed by a matrix of their own —
`COUNTERPARTY_TYPE_PERMISSIONS` in the same file:

| Permission                       | waste operator (`operator`) | vehicle lessor (`vehicle_lessor`) | service company (`service`) | mechanization lessor (`mech_lessor`) |
| -------------------------------- | :-------------------------: | :-------------------------------: | :-------------------------: | :----------------------------------: |
| `directories.readLimited`¹⁰      |             ✅              |                ✅                 |             ✅              |                  ✅                  |
| `wasteRequests.read`             |             ✅              |                 —                 |              —              |                  —                   |
| `wasteRequests.status`           |             ✅              |                 —                 |              —              |                  —                   |
| `wasteRequests.operatorComment`⁴ |             ✅              |                 —                 |              —              |                  —                   |
| `vehicleRequests.read`           |              —              |                ✅                 |              —              |                  —                   |
| `vehicleRequests.status`         |              —              |                ✅                 |              —              |                  —                   |
| `weeklyRequests.read`⁵           |              —              |                ✅                 |              —              |                  —                   |
| `serviceRequests.read`           |              —              |                 —                 |             ✅              |                  —                   |
| `serviceRequests.estimate`³      |              —              |                 —                 |             ✅              |                  —                   |
| `serviceRequests.status`         |              —              |                 —                 |             ✅              |                  —                   |
| `serviceRequests.files`⁹         |              —              |                 —                 |              —              |                  —                   |
| `serviceRequests.finance`⁶       |              —              |                 —                 |             ✅              |                  —                   |
| `mechRequests.read`              |              —              |                 —                 |              —              |                  ✅                  |
| `mechRequests.lessorReceipt`⁸    |              —              |                 —                 |              —              |                  ✅                  |

³ Смета — работа исполнителя: он один знает, что именно менял и почём. Согласует её оператор
оргтехники, и эти два права никому не выдаются вместе (кроме администратора, разбирающего ошибки) —
иначе согласование стало бы подписью под собственной работой. Справочника оргтехники у сервисной
компании нет вовсе: «её» техника в справочнике ничем не отмечена, а реквизиты нужной единицы
приходят снимком в самой заявке.

⁹ The service company holds no upload right since ADR 0257 (section 2): it writes by email, and a
mailed act or invoice is filed by «Ведение» into «Документы» with its kind — never posted to the
chat, because the requester reads the chat and a file uploaded there is visible to every reader of
the discussion (ADR 0254 decision 3), while a document of «Документы» is seen by the finance
audience only (ADR 0160). The contractor can still write in the chat, and what he attaches there
is seen by the requester. The row stays in the table so that the absence is a visible decision, not
an omission; `POST /:id/files` and `DELETE /:id/files/:fileId` answer 403 to it, which closes upload
and removal of its own files at once. The line is code (`COUNTERPARTY_TYPE_PERMISSIONS`), not a
database grant.

⁴ Примечание исполнителя в заявке вывоза (ADR 0053) — не правка заявки: предмет и ход её оно не
меняет, а сказать площадке «будем после 15:00» исполнитель должен. Это одно из двух мест, где наборы
двух исполнителей разошлись: в заказе ТС исполнитель появляется у заявки вместе с назначением
машины, и до назначения «строки контрагента» у неё нет вовсе. Расхождение осознанное и закреплено
тем же тестом-сравнением.

⁵ Недельная заявка (документ-основание над заказами ТС) арендодателю открыта на чтение — вторая
осознанная разница между исполнителями. Видит он в ней не площадку, а свои строки: единственный
фактор видимости — его техника в составе, и весь состав документа ему не показывают вовсе
(`seesWholeWeeklyRequest`). Заводить и визировать неделю он не может — за себя решает площадка.

⁶ Деньги заявки — смета, её итог, согласование и факт по акту (ADR 0160). Право отвечает не на
вопрос «что можно сделать», а на «что видно»: без него карточка, список, история и прямая ссылка на
документ приходят **без финансовой части**, а из документов остаются вложения и гарантийный талон.
Сервисной компании оно положено — это её собственная смета и её счёт; заказчику и наблюдателю не
выдаётся. Внутреннему исполнителю деньги открывает не право, а назначение на конкретную заявку
(`isServiceExecutor`), поэтому в наборах модуля его нет у того, кто чинит, — только у тех, кто
ведёт модуль и решает по деньгам.

⁷ Отмена заявки (ADR 0174, волна 2) — право ИТ-службы, а не роли: в матрице ролей его нет ни у
одной строки, администратор получает его полным словарём, держит его только системный набор
«Оргтехника: ИТ-служба». «Ведению» оно не нужно (у него `serviceRequests.status` с теми же дугами
отмены), сервисной компании не выдаётся.

⁸ The mechanization lessor (ADR 0248) reads his rentals «В работе» and attaches their invoices —
no status, no edit, no visa: the deal, the issue and the completion stay the office's. These two
permissions are the whole of his powers. The grant matrix keeps the mechanization × counterparty
cell `forbidden`, so no set adds to them, and the module refuses him every route but his three doors
(§9.5).

¹⁰ The executor's directory read (owner decision O16, 04.12.2026,
[ADR 0263](adr/0263-executor-directories-narrow-read.md)). The role no longer grants
`directories.read`; the type grants the narrow read: all sites without their waste operators, all
departments by code and name only (no heads, no sites: the answer carries `heads: []` and
`objects: []`), and the counterparties of the executor's own type. A narrow counterparty row keeps
its shape: id, name, type, `isActive` and the timestamps (`createdAt`, `updatedAt`, `deletedAt`),
all accepted as they are; INN, e-mail, comment, synonyms and site links are emptied. No executor
holds `directories.read` from any source, which is why its cell above is a plain dash.
Four module dictionaries open by the module's own read instead:
container types and the price lookup by `wasteRequests.read` (the lookup only for the caller's own
operator), the vehicle classification and the fleet by `vehicleRequests.read` (the fleet only the
lessor's own vehicles). Every other directory door — counterparty by id and name resolution,
warehouses, waste types, the price list, vehicle kinds, types, specs, categories, models,
trailers, mechanization models, fuel norms — answers an executor 403: no executor screen calls it.
The narrow read is not grantable: it comes from the type only. The grant matrix keeps
`directories × counterparty` `forbidden`, so no new set gives an executor the full read, and since
07.12.2026 a set assigned before the ban does not either: for counterparty-scoped roles a set
permission whose cell is `forbidden` is dropped where the account's permissions are computed
(`setPermissionApplies`), so the session, `can` and mailing audiences agree.

У генподрядчика и подрядчика набор пуст: за них в портале работают сотрудники под собственными
ролями, и учётку на такого контрагента завести нельзя (`COUNTERPARTY_TYPES_WITH_ACCOUNTS`
выводится из этой же матрицы).

Что стоит читать по этой таблице:

- **Модули закрываются целиком правом на чтение.** Исполнителю открыт ровно один модуль — тот,
  что назван типом его контрагента; второй закрыт так же, как раньше «Заказ ТС» был закрыт
  оператору вывоза (ADR 0010, ADR 0038). Свободная сборка наборов это правило первым и ломала бы —
  набор из одного `vehicleRequests.status` открыл бы прямой вызов смены статуса тому, кто раздела
  не видит, — поэтому у выдачи есть своя таблица требований (`PERMISSION_REQUIRES`, §7.1).
- **Два исполнителя устроены почти одинаково.** Совпадение наборов закреплено тестом-сравнением, а
  не перечислением: новое право у оператора вывоза обязано появиться и у арендодателя — либо
  разойтись осознанно, строкой в диффе. Разошлись они пока в двух местах: примечание исполнителя у
  вывоза и чтение недельной заявки у арендодателя.
- **The mechanization lessor is unlike them by design.** He holds no status permission: he attaches
  the receipt, and the office records the deal, the issue and the completion. That is also why the
  executor status gate of `cycleTransitions` — a disjunction over modules — stays unreachable for
  mechanization instead of being removed (ADR 0248).
- **Заказчик и исполнитель разведены.** `shtab` и `rukstroy` заявку заводят и правят, но статусы
  («в работе», «выполнена») и назначение оператора — не их: это граница модели, а не особенность
  роли.
- **Заказчиков со стороны компании двое: объект и отдел** ([ADR 0040](adr/0040-department-scope.md)).
  Пары устроены одинаково — сотрудник и тот, кто визирует, — и различаются внутри пары ровно
  правом визы. Вывоз мусора у отдела есть ([ADR 0062](adr/0062-department-object-link.md)), но
  заказчиком там всегда объект, поэтому работает право только у отдела с площадками: остальному
  офису раздел закрывает **пустая область** (`canUse`), а не отсутствие строки в матрице. Площадок
  у отдела столько, сколько ему назначили ([ADR 0144](adr/0144-department-objects-set.md)):
  гарантийный отдел отвечает за все сданные объекты сразу, и область считается по их набору
  (`department_construction_objects`), а не по одному полю карточки. Неделю обе роли отдела читают,
  но не ведут: неделя описывает занятость площадки, а решает по ней штаб — и читают они её по тому
  же набору, то есть тем шире, чем больше у отдела площадок (ниже, «Следствие набора площадок»).
- **A department with sites has two axes in vehicle orders at once**
  ([ADR 0201](adr/0201-department-special-equipment.md)): its own requests (the customer is the
  department) **and** the requests of its sites (the customer is the object). Three consequences: it
  orders on-site work itself, picking one of its sites, and may name a site as the customer of a
  freight request too; it sees and edits the requests of its sites like the site staff do, while
  they are "new"; the department head approves them, and their own one by the fact of creating it.
  The type corridor remains a scope, not a permission: a department without sites answers as before —
  freight only.
- **`shtab` и `rukstroy` различаются двумя правами** — `vehicleRequests.approve` и
  `weeklyRequests.approve` ([ADR 0031](adr/0031-rukstroy-waste-requests.md)), то есть визой заявки
  и визой недельного пакета. Раздельными оставлены намеренно: организационно это разные люди.
  Совпадение по вывозу закреплено тестом-сравнением, а не перечислением, — новое право вывоза у
  штаба обязано появиться и у руководителя строительства.
- **`commandant` — штаб без модуля техники.** На площадке вывозом мусора занимается комендант, а
  технику заказывают штаб и руководитель строительства. Вывоз он ведёт наравне со штабом
  (совпадение закреплено тестом-сравнением), заказ ТС закрыт целиком правом на чтение — иначе
  чужая заявка на технику по его объекту открывалась бы прямой ссылкой.
- **`manager` и `dispatcher` разошлись четырьмя правами** — `waybills.correct`,
  `requests.rollbackStatus`, `mailings.read` и `mailings.manage`. Причина у всех четырёх одна:
  чинит и рассылает тот, кому звонят с объекта. Справочники они по-прежнему ведут наравне, и
  дальнейшее расхождение вводится правкой матрицы, а не кодом.
- **`observer` не имеет ни одного действия** ([ADR 0033](adr/0033-observer-role.md)). Смысл роли —
  в том, чего у неё нет, поэтому тест сверяет её набор прав целиком: право, попавшее сюда по
  недосмотру, роняет проверку.
- **`directories.read` is held by every internal role of the main portal** and is not counted as
  an access extension: without it neither a site filter nor a vehicle type name in a list can be
  drawn. Two exceptions. The driver: its cabinet reads no directory, every label comes ready-made
  (ADR 0102). The external executor (owner decision O16, 04.12.2026): it reads the directories
  only as far as its own work needs — `directories.readLimited` and module dictionaries, footnote
  ¹⁰ of the executor matrix.
- **Вести справочник и удалить из него запись насовсем — разные права**
  ([ADR 0060](adr/0060-directory-record-purge.md)). Менеджер и диспетчер по `directories.write`
  заводят записи и гасят их (деактивация или архив), а `records.purge` открывает вторую,
  необратимую половину: маршруты `DELETE …/purge` во всех справочниках сносят погашенную запись
  из базы. Право одно на весь раздел, как и `directories.write`, и есть только у администратора.
- **Вести заявку и распоряжаться её архивом — тоже разные права**
  ([ADR 0070](adr/0070-request-archive-tab.md)). Заявку заводят и удаляют многие — площадка,
  менеджер, диспетчер, — а удалённая уходит на вкладку «Архив» обоих модулей, открытую
  `archive.read`. Вернуть её оттуда разрешает `archive.restore`, снести насовсем — `records.purge`
  (`DELETE /vehicle-requests/:id/purge`, `DELETE /waste-requests/:id/purge`), и ролью оба права
  выданы только администратору. Разница между ними теперь и в другом: пару архива раздают набором
  «Архивариус», а `records.purge` не выдаётся набором вовсе — оно в списке невыдаваемых. Удаление
  насовсем возможно лишь из архива: живую заявку сервер отклоняет 409.
- **Справочник оргтехники закрыт своей парой прав**
  ([ADR 0085](adr/0085-office-equipment-module.md)). `directories.read` does not fit reading: every
  internal role holds it, the commandant included, and a unit's card tells not only «что стоит»
  but «что с ней делали». `directories.write` не годится для
  ведения: оно открывает весь раздел справочников, а ответственному за оргтехнику нужен один.
  Отсюда `officeEquipment.read` (заказчики, наблюдатель и те, кто ведёт справочники) и
  `officeEquipment.write` (администратор, менеджер, диспетчер — и набор «Оператор (оргтехника)»,
  ADR 0086, ADR 0106). У внешней сервисной компании права нет вовсе: «её» техника в
  справочнике ничем не отмечена, и право открыло бы весь парк — реквизиты нужной единицы приходят
  снимком в самой заявке.
- **Гараж закрыт своим правом, а не суммой прав источников**
  ([ADR 0076](adr/0076-garage-day-view.md)). Срез дня собран из рейсов, заказов, недельных листов и
  статусов машин, но `garage.read` не выводится из их прав: показывает он **весь парк** — кто за
  рулём каждой машины и чем занят её день, — а не одну свою строку, как заявка, чей контакт
  водителя с ADR 0122 открыт заказчику. Связка «`drivers.read` и
  `vehicleRequests.read`» ответила бы на «есть ли из чего собрать», а не на «положен ли человеку
  раздел», и закрыть гараж, оставив справочник водителей, стало бы нечем. Право только на чтение:
  действий в разделе нет вовсе.
- **The maintenance right does not open readings**
  ([ADR 0110](adr/0110-readings-intake-stats-maintenance.md)). `vehicleMaintenance.read` gives the
  maintenance journal, the vehicle summary and the act scan; `vehicleReadings.read` gives intake,
  statistics, the readings journal, the books and dashboard photos. The mechanics hold both since
  ADR 0241, but for the readings report, not for the form; the boundary is still held by
  **separate routes**, not conditional fields: сводка `/vehicle-maintenance/vehicles/:id/summary`
  самодостаточна и отдаёт даже последний одометр с датой (без него «8 340 км с ТО» нечем
  проверить), а полную карточку машины портал собирает композицией двух ответов. Поле, исчезающее
  по чужому праву, было бы тем же смешением прав, только спрятанным в сериализатор.

  | Что                                                  | `vehicleMaintenance.read` | `vehicleReadings.read` |
  | ---------------------------------------------------- | :-----------------------: | :--------------------: |
  | сводка ТО, история записей, скан акта                |            да             |          нет           |
  | последний одометр с датой снятия                     |            да             |           да           |
  | журнал показаний, приросты, аномалии, комментарии    |            нет            |           да           |
  | фотографии приборной панели и чеков заправки         |            нет            |           да           |
  | статистика, карточка машины, выгрузки, реестр приёма |            нет            |           да           |

  Колонки ТО в выгрузке среза приходят целиком либо не приходят вовсе: пустая колонка «Дата ТО»
  соврала бы про парк, а отсутствие колонки не говорит про ТО ничего.

- **Выписать лист и выписать пустой бланк — разные права**
  ([ADR 0071](adr/0071-blank-waybill-and-form3-task.md)). Обычная выписка отдельного права не
  имеет: лист рождается из работы по заявкам, и разрешает его `vehicleRequests.status`. Лист по
  рейсу без заявок — это израсходованный номер строгой отчётности, задание в котором портал не
  печатает вовсе, поэтому у него своё право `waybills.issueBlank`: ролью оно выдано одному
  администратору, а поимённо раздаётся набором «Бланки строгой отчётности». Машина, водитель и дата
  остаются обязательными и для него: пустым бывает задание, а не реквизиты.

## 3. Разделы портала

Состав разделов, их права, порядок меню и порядок стартовой страницы задаёт один реестр —
`packages/contracts/src/portal-sections.ts` ([ADR 0121](adr/0121-portal-sections-registry.md)). Его
спрашивают все трое: меню и нижняя навигация (`openShellSections`), гейты маршрутов
(`RequireSection`) и стартовая страница (`startSection`). Таблица ниже описывает то же самое
словами — кому раздел достаётся и почему; расходиться с реестром она не имеет права, и правится
вместе с ним. Строки идут в порядке меню; кабинет водителя пункта меню не имеет и стоит последним.

| Раздел            | Право                                                                                             | Кому виден                                                                                                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Вывоз мусора      | `wasteRequests.read`                                                                              | офис, площадочные роли, наблюдатель; отделу — только при площадках у его отдела; из исполнителей — оператор вывоза                                                                                                                        |
| Заказ ТС          | `vehicleRequests.read`                                                                            | все, кроме коменданта, площадки и исполнителей; площадке — набором «Заказ техники», арендодателю — типом контрагента                                                                                                                      |
| Путевые листы     | `waybills.read`                                                                                   | `admin`, `manager`, `dispatcher`, механик и главный механик — журнал бланков с печатью                                                                                                                                                    |
| Гараж             | `garage.read`                                                                                     | `admin`, `manager`, `dispatcher`, механик и главный механик — для службы это стартовый раздел                                                                                                                                             |
| Орг.техника       | `serviceRequests.read` или `officeEquipment.read`                                                 | заказчики (штаб, площадка, рукстрой, отделы, `manager`), наблюдатель, сервисная компания, администратор; `dispatcher` — по второму праву, справочником техники (модуля заявок у роли нет), либо набором «Оргтехника: заявитель»           |
| Справочники       | `directories.write` или `officeEquipment.write`                                                   | `admin`, `manager`, `dispatcher`; по второму праву — ответственный за оргтехнику, и ему видна одна вкладка                                                                                                                                |
| Администрирование | `ADMIN_PAGE_PERMISSIONS`: `users.manage`, `mailings.read`, `directories.export`, `manuals.manage` | `admin`; `dispatcher` — по `mailings.read`; плюс любой держатель одного из этих прав, выданных полномочием (ADR 0106) — например, набором «Обмен справочниками». Страница из вкладок под разными правами — потому список, а не одно право |
| Кабинет водителя  | роль из `PERSON_SCOPED_ROLES` (сегодня одна — `driver`) **и** `driverCabinet.read`                | только водитель: право есть и у администратора, но контур закрыт ролью — выйти из кабинета нечем (ADR 0102)                                                                                                                               |

Вкладка **«Пользователи»** разделена на две подвкладки: учётные записи и **«Аудит»**
([ADR 0088](adr/0088-user-audit-tab.md)). Журнал закрыт своим правом `audit.read`, а не правом
вкладки: разбирать историю доступов и выдавать доступы — разные занятия, и то, что сегодня оба
права есть только у `admin`, ничего не обещает на завтра. Показывает он закрытый реестр действий по
учёткам (`USER_AUDIT_ACTIONS`), а не журнал целиком.

Вкладка **«Права»** — витрина самой этой модели (`docs/permissions-tab-plan.md`): кто что может,
над какими строками и **какими источниками** право выдано — ролью, типом контрагента, надстройкой
или набором (`permissionSources`; источников у одного права бывает несколько, и «первый найденный»
на таком субъекте отвечает не неточно, а неверно). Срезов четыре: люди, профили матрицы
(`ACCESS_PROFILES` с числом живых учёток на каждом), обратный по правам — и **«Полномочия»**
(ADR 0106): каталог наборов, конструктор состава и реестр выдач. Первые три по-прежнему ничего не
делают — анализ не смешивается с выдачей, — а четвёртый и есть то место, где доступ правят.
Открыта вкладка целиком тем же `users.manage`; второго права, которым набирают права, модель не
заводит намеренно. Подписи прав и их разбивка по модулям лежат в
`packages/contracts/src/permission-catalog.ts` — отдельно от матрицы, но `Record`'ом по всем
правам: новое право обязано получить подпись, иначе сборка не пройдёт.

Вкладка **«Архив»** есть в обоих модулях заявок и открыта праву `archive.read`, то есть
администратору (ADR 0070). Показывает удалённые заявки и два действия над ними: восстановление
(`archive.restore`) и удаление насовсем (`records.purge`). Каждое действие спрашивает своё право,
и кнопка идёт за правом, а не за вкладкой.

**Рейс** — место, где впервые понадобились **два права сразу**: `waybills.read` **и**
`vehicleRequests.status` (ADR 0050 п. 11). В рейсе виден водитель — те же персональные данные, что
в листе, — и рядом лежат чужие заявки, поэтому одного права на ход заявок мало: оно есть у внешнего
арендодателя (ADR 0038), которому рейсы собственного парка не положены. Пара эта никуда не делась
с упразднением вкладки «Маршруты» (ADR 0120) — изменилось место, где условие спрашивают: не «видна
ли вкладка», а «открывается ли запись». Спрашивают его двое, одним правилом (`canOpenRoute`):
ссылка на рейс, которая без права остаётся обычным текстом, и держатель параметров адреса `route` и
`routes`, который без права снимает параметр и говорит об этом. Разойдись эти два места, прямая
ссылка из письма открывала бы то, чего в интерфейсе роли не показывают.

Той же парой закрыты все ручки `/api/v1/vehicle-routes` и рейсовые ручки в карточке заявки —
подсказка `GET /vehicle-requests/:id/route-prefill`, рейс дня, ЭСМ-2, перебазировки и предпросмотр
статуса. Коррекция задним числом добавляет к паре третье право, `waybills.correct`
(ADR 0101): конъюнкция — обычная форма условия, а не исключение, и каждый её член обязателен
отдельно (это доказывает перебор по условию, §11).

**Контакт водителя в заявке** — случай обратный, и он уточняет ADR 0037 п. 13
([ADR 0122](adr/0122-driver-contact-for-customers.md)). Имя и телефон того, кто по заявке приедет
(`GET /vehicle-requests/:id/driver`), и план дней линейного заказа
(`GET /vehicle-requests/:id/days`) закрыты правом на саму заявку — `vehicleRequests.read`, а не
`waybills.read`, как было. Разница с рейсом в том, что показано: рейс — это чужие заявки и весь
день машины, а здесь одна своя строка. Прежнее право оставляло без ответа ровно того, кто машину и
встречает: у заказчиков — штаба, руководителя строительства, отдела и его руководителя, коменданта,
площадки — журнала бланков нет и по матрице не будет, и фамилию с номером они спрашивали у
диспетчера голосом. Границей персональных данных остались карточка водителя со СНИЛС и
удостоверением (`drivers.read`) и сам бланк (`waybills.read`) — то, что покидает систему
документом. Планирование дней прав не потеряло: оно по-прежнему за той же парой, что и рейс, — на
экране это колонка действий, которой у заказчика нет вовсе.

The **«Гараж»** section ([ADR 0076](adr/0076-garage-day-view.md)) is a slice of the day: the tabs
«Техника», «Водители» and «Показания», with a shared date in the address (`?tab=&date=`). It is
opened by `garage.read` and is **read-only**: the slice itself has no action at all, and the numbers
of requests, routes and blanks lead to their own modules — a request and a route open in a window
over the slice (ADR 0120), a blank leads to the waybill journal. Every link asks for the right by
its own rule (`utils/links.ts` returns `null` where the record is not the role's, and the number
stays plain text): an account with the garage but without `vehicleRequests.read` reads request
numbers but cannot open them (the mechanics read requests since ADR 0241). The same `garage.read`
closes all five handles of `/api/v1/garage`.

The fifth handle is the «График» window of the «Водители» tab,
`GET /api/v1/garage/drivers/:personId/schedule?month=YYYY-MM` (owner's decisions of 28.10.2026):
one driver's month — the shifts the readings module expects a reading for, the status of each, and
the days the person is named for work without paper on him. It takes **exactly the right and the
people of the list** `GET /garage/drivers`: `garage.read`, and a person outside the list (not a
driver by `driverCondition`, or deleted) answers 404, so the handle cannot be used to read the
month of someone the list does not show. No new permission and no grant change. Two parts of the
answer go by `vehicleReadings.read`, the way the odometer of the «Техника» row does: the reason a
shift was closed «нет данных» is readings content and is absent from the answer without the right
(absent, not `null`); and the window's door to the person's day in the intake registry is shown
only with it, since the «Показания» tab is closed without it. The reading status itself («передано»,
«не передано»…) is the garage's, as the readings column of the «Техника» row is.

Вкладка **«Показания»** ([ADR 0103](adr/0103-vehicle-readings.md),
[ADR 0110](adr/0110-readings-intake-stats-maintenance.md)) — исключение из «только на чтение», и
живёт она под своими правами: сама вкладка и обе её подвкладки («Приём» и «Статистика») открыты
`vehicleReadings.read`, кнопки приёма дня и правки чужого показания — `vehicleReadings.write`.
The mechanics see the tab read-only since ADR 0241: without `vehicleReadings.write` they neither
accept a day nor correct a reading. Колонки строки «Техника» идут каждая за своим правом:
одометр — при `vehicleReadings.read` (без права поля нет в ответе вообще: `null` означал бы
«показаний не было», то есть неправду про парк), состояние ТО — при `vehicleMaintenance.read` и
своей ручкой `/api/v1/vehicle-maintenance/snapshot`. Из той же строки открывается сводка ТО
(`?maintenance=<id>`); второй её вход — справочник техники.

Фиксированной стартовой страницы у портала нет: «Вывоз мусора» закрыт руководителю строительства
(ADR 0025), «Заказ ТС» — оператору вывоза (ADR 0010), и жёсткая ссылка отправляла бы часть людей
туда, откуда их тут же выкидывает обратно. Стартовый раздел считает `startSection`
(`portal-sections.ts`) — первый открытый учётке по полю `startOrder`, тем же предикатом
`isSectionOpen`, каким раздел попадает в меню и пропускает гейт; водителю так достаётся его кабинет,
службе главного механика — «Гараж». Стартовый порядок намеренно не совпадает с порядком меню: это
разные вопросы, и «Орг.техника», пятая в меню, замыкает стартовый перебор (ADR 0121). Since ADR 0241
the garage precedes «Заказ ТС» in the start order: the mechanics read requests now and must still
land in the garage; every other role with both sections starts at «Вывоз мусора».

Учётке, которой не открыт **ни один** раздел, портал показывает экран
(`apps/web/src/pages/no-sections/NoSectionsPage.tsx`) — «разделы вам пока не назначены», внутри каркаса, с
поддержкой и выходом. Редиректа отсюда нет ни на смену пароля, ни куда-либо ещё: прежний перебор
кончался адресом `/change-password`, и проблема доступа приезжала к человеку формой смены пароля,
которая ему не помогала. Единственный законный редирект на эту форму — `mustChangePassword`.

Расписания рассылок адресуются **правом**, а не ролью
([ADR 0111](adr/0111-mailing-permission-audience.md), миграция `0151`): «кому нужна эта сводка» —
вопрос о работе, и отвечает на него `mailing_schedule_permissions`. Право считается эффективным —
роль, набор с тем же гейтом совместимости, тип контрагента, — поэтому держатель полномочия попадает
в рассылку, ради которой полномочие и выдали, а перевод ролей аудиторию не обнуляет.

Two limits since 07.12.2026 (owner decision O16). For an external executor a set permission the
grant-scope matrix forbids does not count, in a mailing audience as everywhere else
(`setPermissionApplies`). And one permission is not an address at all: `directories.readLimited`,
held by every external executor account — the form does not offer it and the server refuses it in
a schedule (`isMailingAddressable`).

## 4. Статусы заявки

Рабочий цикл линейный: **Новая → В работе → Выполнена**. Отменить можно только незакрытую заявку;
«Выполнена» и «Отменена» терминальны (`requestStatusTransitions` в `enums.ts`).

| Роль                                                  | из «Новая»                                | из «В работе»                            | из «Выполнена»         | из «Отменена»       |
| ----------------------------------------------------- | ----------------------------------------- | ---------------------------------------- | ---------------------- | ------------------- |
| `admin`, `dispatcher`                                 | В работе, Отменена                        | Выполнена, Отменена, **→ Новая** (откат) | **→ В работе** (откат) | **→ Новая** (откат) |
| `manager`                                             | В работе, Отменена                        | Выполнена, Отменена                      | —                      | —                   |
| `operator` (в своём модуле)                           | —                                         | **Выполнена**                            | —                      | —                   |
| площадочные роли, роли отдела, `observer`, служба ОГМ | нет права на статус — переходов нет вовсе |                                          |                        |                     |

Диспетчер стоит рядом с администратором не по должности, а по праву: `requests.rollbackStatus`
выдано обоим (ADR 0101 и решение о том, что чинит тот, кому звонят), а у менеджера его нет — отсюда
разные строки у ролей, которые в остальном совпадают.

Правила выведены из прав, а не из имён ролей: откат — это `requests.rollbackStatus`, собственный
коридор исполнителя описан таблицей `ROLE_STATUS_TRANSITIONS`, куда добавляется следующая такая
роль. Коридор задан ролью, а не типом контрагента: «закрыть то, что выполнил» — одно и то же
действие в обоих модулях. Вход в функцию — `allowedStatusTransitions(from, subject)`.

Откаты перечислены таблицей `requestStatusRollbacks` и дописываются к обычным переходам, а не
заменяют их: у администратора из «В работе» остаются и «Выполнена», и «Отмена». Коридор исполнителя
они не расширяют — он подменяет общий список целиком.

Один из откатов, **«В работе» → «Новая»**, отличается от прочих: он **стирает всё, что заявка
нажила в работе** (`transitionResetsWork`) — назначенную технику, факт, рейс, визу; у вывоза мусора
— факт и талоны. Иначе «Новая» с назначенной машиной и визой означала бы, что заявку и не снимали с
работы. Остальные откаты, наоборот, прежние данные берегут: повторное закрытие обходится уже
предъявленным фактом, а отменённая заявка остаётся историей того, чем её собирались выполнять.

Дополнительные условия перехода (не права, а состояние записи — отсюда 422, а не 403):

- отмена требует причины (`statusChangeRequiresReason`);
- возврат «В работе» → «Новая» требует её же: без объяснения в истории осталась бы пара переходов,
  по которой не понять, ошиблись машиной, отказался исполнитель или заявку завели не тому объекту.
  Схема тела запроса причину здесь не требует — она знает только целевой статус, а решает пара
  «откуда → куда», и спрашивает её сервер;
- он же запрещён заявке с **действующим путевым листом** (`ROLLBACK_WAYBILL_MESSAGE`, ответ 409 —
  как и прочие отказы из-за выданного бланка): стёртая заявка снова пойдёт в чей-то рейс, и одна
  работа окажется сразу в двух документах. Отмене лист не мешает — отменённая заявка остаётся
  талоном выданного бланка (ADR 0050);
- «Заказ ТС» → «В работе» требует **визы** и **назначенной машины** (ADR 0025, 0027);
- «Заказ ТС» → «Выполнена» требует факта выполнения там, где есть машина со ставкой (ADR 0029).

Визы возврат в «Новую» не требует, хотя ведёт назад: он визу как раз стирает, а снять её у заявки
«В работе» иначе нечем (`isApprovalChangeable`) — завизированная по ошибке заявка осталась бы
запертой.

### 4.1. Заявка на обслуживание оргтехники — свой цикл

У модуля «Орг.техника» собственный перечень статусов и **три коридора** вместо одного
([ADR 0085](adr/0085-office-equipment-module.md)): между «приняли» и «сделали» стоит смета, которую
согласует заказчик, а после работ — приёмка.

| Субъект               | Что двигает                                                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| сервисная компания    | взять в диагностику, отказаться, предъявить смету, переоткрыть её, закрыть работы                                 |
| оператор оргтехники   | назначить и переназначить сервис, согласовать или отклонить смету, принять работу, вернуть на доработку, отменить |
| администратор         | **объединение** обоих коридоров плюс откаты                                                                       |
| заказчик, наблюдатель | ничего: заявку заводят и правят, но её ход решают исполнитель и оператор                                          |

Вход один — `allowedServiceStatusTransitions(from, subject)`; коридор разбирается по правам, а не по
имени роли. Общей таблицы «для всех, кроме исполнителя» нет намеренно: у надстройки есть
`serviceRequests.status`, и по общей таблице она смогла бы выполнить шаги сервиса.

Переход, у которого есть содержание, делается **своей ручкой** (назначение, смета, согласование,
закрытие, приёмка): `PATCH /status` принимает только отмену и административные откаты — так проверка
условия перехода не может разъехаться с проверкой данных этого перехода.

## 5. Область видимости — второй слой

Право отвечает на «что роль может делать», область — «над какими строками». Смешение слоёв даёт
либо 403 на собственной заявке, либо доступ к чужой.

**Осей четыре, и роль работает ровно на одной**: объект строительства, отдел, контрагент и работник
справочника. Списки — `OBJECT_SCOPED_ROLES`, `DEPARTMENT_SCOPED_ROLES`, `COUNTERPARTY_SCOPED_ROLES`
и `PERSON_SCOPED_ROLES` в `enums.ts`; классификатор, отвечающий «какая ось у этой роли», один на
портал, на слой области и на барьер выдачи наборов — `roleScopeAxis` (обёртка над витринным
`scopeAxisOf`). Второй разбор ролей по спискам ошибся бы в самую дорогую сторону: роль с осью
попала бы в «оси нет», где ограничений не бывает.

| Ось (роли)                                            | Ограничение                                                                           | Реализация                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| объект (`shtab`, `rukstroy`, `commandant`, `site`)    | вывоз мусора — только свои объекты                                                    | `placeObjectVisibilityWhere`, `assertPlaceObjectScope`                         |
| объект                                                | заказ ТС — только заявки своих объектов                                               | `vehicleRequestVisibilityWhere`, `assertRequestScope`                          |
| объект                                                | недельная заявка — только свои площадки                                               | `weeklyRequestReadScope`, `assertWeeklyRequestScope`                           |
| отдел (`department`, `department_head`)               | заказ ТС — заявки своих отделов **и** своих площадок (ADR 0201); чужая площадка чужая | `vehicleRequestVisibilityWhere`, `assertRequestScope`, `departmentOwnsRequest` |
| все без своей оси                                     | заказ ТС — заявку **от лица отдела** заводит любой, кому отдел виден (ADR 0123)       | подбор «Объект/отдел», `assertRequestScope` не ослаблен                        |
| отдел                                                 | вывоз мусора — только площадки своего отдела (ADR 0062, набором — ADR 0144)           | те же функции по `departmentObjectIds`                                         |
| отдел                                                 | грузоперевозки всегда, спецтехника — пока есть хоть одна площадка (ADR 0201)          | `assertVehicleRequestTypeAllowed` (403)                                        |
| объект и отдел                                        | правят и удаляют заявку **только в статусе «Новая»**                                  | `assertObjectRoleEditable` (`isPlaceScopedRole`)                               |
| все, включая офис                                     | **заказчика** заявки меняют только у «Новой» — иначе 422 (ADR 0123)                   | `REQUEST_CUSTOMER_LOCKED_MESSAGE` в `routes/vehicle-requests`                  |
| объект и отдел                                        | заявку на обслуживание — только до назначения сервиса                                 | `assertServiceRequestEditable`                                                 |
| объект и отдел                                        | оргтехника: объект единицы, свои отделы (в справочнике — плюс неразмеченная техника)  | `officeEquipmentScopeWhere`, `serviceRequestScopeWhere`                        |
| контрагент — оператор вывоза                          | только заявки вывоза своего контрагента                                               | `operatorVisibilityWhere`, `assertOperatorScope`                               |
| контрагент — арендодатель ТС                          | только заявки, на которые назначена его техника                                       | `lessorVisibilityWhere`, `assertLessorScope`                                   |
| counterparty — mechanization lessor                   | his rentals «В работе», by his three doors; other routes 403, a foreign rental 404    | door guard, `mechLessorVisibilityWhere`, `assertMechScope` (§9.5)              |
| контрагент — сервисная компания                       | только назначенные ей заявки на обслуживание                                          | `serviceExecutorVisibilityWhere`, `assertServiceRequestScope`                  |
| контрагент в чужом модуле                             | не видит ничего (явным условием, а не отсутствием права)                              | те же функции                                                                  |
| работник (`driver`)                                   | только строки про самого себя                                                         | предиката нет: кабинет не принимает `personId` ниоткуда                        |
| все без `archive.read`                                | удалённая запись по прямому id → **404**                                              | `assertArchiveVisible`                                                         |
| everyone with an axis                                 | company-wide exports (readings report, analytics summary): 403, never a cut book (ADR 0240) | `assertWholeOrganizationScope`                                                 |
| без своей оси (`admin`, офис, `observer`, служба ОГМ) | ничем не ограничены (кроме архива)                                                    | —                                                                              |

Общий предикат `isPlaceScopedRole` отвечает «работает ли роль в пределах подразделения» — им заданы
правила, одинаковые для обеих площадочных осей («правит только Новую», «область обязательна при
активации»). Это по одному списку на всё: по ним API требует объект или отдел при активации, форма
учётки показывает поле, а проверки доступа сужают выборку. Роли по имени эти проверки не
спрашивают — и роль `site` встала в объектную ось одной строкой в `OBJECT_SCOPED_ROLES`, не
потребовав больше ничего.

**Недельная заявка — образец того, как область пишется сегодня: парой «право + ось», без единого
имени роли** (`weeklyRequestReadScope`, `managesWeeklyRequestObject`). Право отвечает «положено ли
вообще»: у коменданта и у площадки недельных прав нет, и объектная ось им модуля не открывает. Ось
отвечает «над какими площадками»: объектная — свои объекты, отдельская — площадки отдела (ADR 0062,
набором — ADR 0144), контрагент — «есть ли моя техника в составе» (и тогда документ показывается
только своими строками, `seesWholeWeeklyRequest`), работник — ни одной. Последняя ветка — «оси
нет» — означает «все площадки» и безопасна ровно потому, что право спрошено первым. Поимённых
списков ролей здесь больше нет намеренно: условие `role === 'shtab' || role === 'rukstroy'`
переживёт слияние ролей синтаксически целым и пустым по смыслу — модуль молча закроется перед теми,
кто его ведёт.

**Следствие набора площадок: область отдела растёт сразу в двух модулях, а не в одном.** У роли
отдела есть не только права вывоза, но и `weeklyRequests.read`, а отдельская ось у
`weeklyRequestReadScope` — те же `departmentObjectIds`. Значит, каждая назначенная отделу площадка
открывает его сотрудникам и **недельные заявки этой площадки целиком** — состав, сроки, историю;
вести и визировать неделю отдел по-прежнему не может (`assertWeeklyRequestScope` требует объектной
оси). С одной площадкой это была одна неделя, с набором — столько, сколько площадок. Так принято
заказчиком 28.08.2026 ([ADR 0144](adr/0144-department-objects-set.md)) осознанно: локального
исключения модель не выражает — чтобы отдать отделу вывоз без недель, пришлось бы убрать
`weeklyRequests.read` из ролей отдела и вернуть его нынешним держателям системным полномочием, и
сделать это **до** назначения площадок, иначе получилось бы временное расширение доступа. Тем же
решением принята и вторая цена набора: очередь заявок вывоза на площадке — **общая**. Проверки
авторства в модуле нет, область считается по объекту, поэтому отдел правит и безвозвратно удаляет
чужие «Новые» заявки всех своих площадок наравне со штабом (статус менять не может — права
`wasteRequests.status` у роли нет).

Область арендодателя выражается подзапросом по назначению
(`vehicle_request_assignments → vehicles.lessor_id`, `assignedLessorWhere` в
`routes/vehicle-requests.ts`): своего поля исполнителя у заявки ТС нет — исполнитель появляется в
ней вместе с назначенной машиной (ADR 0027). Отсюда следствие: **«Новую» заявку арендодатель не
видит** — до назначения она ничья. У сервисной компании то же самое: до назначения заявка на
обслуживание ей не видна.

The mechanization lessor's scope is the rental's own `lessor_id`: a rental names its lessor in the
deal, there is no assignment to join. So he never sees a «Новая» either (it has no deal), and he
loses a rental the moment it leaves «В работе» or its deal names another lessor. That axis is the
second line only; the first is the module's door guard (§9.5).

**Область меняет ровно один источник прав — набор «Оргтехника: ИТ-служба»** (ADR 0096, ADR 0106
решение 2): в двух модулях оргтехники его держатель не сужается ничем, оставаясь собой во всех
прочих. Спрашивается это по кодам наборов учётки (`hasModuleWideScope(p.grantCodes, …)`), а не по
надстройкам: источник области обязан быть тем же, что источник прав. Расширение — кодовое свойство
конкретного системного набора: `GRANT_MODULE_WIDE_SCOPE` типизирован системными кодами, и собрать
«видеть чужой объект» в конструкторе нечем. Что набор не расширяет область там, где области нет
вовсе, стережёт отдельный барьер выдачи (§7.1).

**With the key `service_request_executor_scope` on, the map is not read at all** (ADR 0179), and a
holder of the executor profile alone — the IT set, the executor set or both, without «Ведение» and
not an administrator (`actsAsServiceExecutorOnly`) — sees **the requests assigned to them personally
and the ones they authored**. Since ADR 0256 the removed-from trace (`service_request_past_executors`)
no longer widens the scope: a person taken off a request stops seeing it; the table is still written
and no longer read. «Ведение» works with its role's scope plus authorship, the administrator sees
everything. Distribution is closed to this profile (it holds no `serviceRequests.assign`).

`observer` в объектные роли **не входит намеренно**: роль заводится ради общей картины по
компании. «Наблюдатель за одним объектом» — это другая роль (строка в матрице и в
`OBJECT_SCOPED_ROLES`), а не переделка этой. У службы главного механика оси нет по той же причине,
только с другой стороны: она отвечает за технику компании, а не за площадку.

## 6. Учётные записи

Правила активации (`apps/api/src/routes/users.ts`, право `users.manage`):

| Инвариант                                                                                         | Почему                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| нельзя активировать учётку без роли                                                               | активная учётка без роли не попадает ни под одно ограничение                                                                                                                                                                                                                                                                                                                                                                                                  |
| нельзя активировать учётку с неподтверждённым адресом                                             | доступ выдаётся тому, кто доказал, что ящик его: иначе заявку подал бы кто угодно на чужой адрес (ADR 0072). Учётки, заведённые администратором, подтверждены по факту создания                                                                                                                                                                                                                                                                               |
| `department` / `department_head` требуют хотя бы одного отдела; объекты и отделы вместе не бывают | учётка работает ровно на одной оси: отдел — офис, объект — площадка (ADR 0040). Держат схема (`createUserSchema`) и сервер (`resolveDepartmentIds`)                                                                                                                                                                                                                                                                                                           |
| объектные роли (`shtab` / `rukstroy` / `commandant` / `site`) требуют хотя бы одного объекта      | без объекта роль не ограничена ничем и одновременно не видит ничего. Держит API (`resolveObjectIds`), не БД: с переходом на набор (ADR 0039, миграция `0063`) CHECK `users_rukstroy_object_check` снят — он читал колонку своей строки                                                                                                                                                                                                                        |
| `operator` requires a counterparty of a type with accounts (`COUNTERPARTY_TYPES_WITH_ACCOUNTS`)   | the counterparty sets both the scope and the module of work: waste operator, vehicle lessor, service company or mechanization lessor (CHECK `users_operator_counterparty_check`, migration `0023`; the type is checked by the service)                                                                                                                                                                                                                        |
| нельзя сменить тип контрагента, на котором висят учётки                                           | тип задаёт их права: правка карточки справочника молча перевела бы исполнителя в другой модуль (409)                                                                                                                                                                                                                                                                                                                                                          |
| смена контрагента у учётки ⇒ `authVersion + 1`                                                    | это смена модуля и области сразу — как и смена роли                                                                                                                                                                                                                                                                                                                                                                                                           |
| правка отдела в справочнике (руководители, площадки) ⇒ `authVersion + 1` затронутым               | признак `is_head` живёт в строке связи, а связь задаёт область: назначенный из карточки отдела видит заявки этого отдела с ближайшего запроса, снятый — перестаёт. Смена набора площадок меняет область всем, кто в отделе состоит (ADR 0062, набором — ADR 0144), поэтому вместе с `authVersion` в той же транзакции отзываются и refresh-сессии затронутых: счётчик гасит выданные access-токены, а живая сессия иначе прозрачно выдала бы новый (ADR 0144) |
| `driver` требует работника справочника                                                            | кабинет показывает задание конкретного человека и берёт его из принципала: без связи показывать нечего. Держат и API (`resolvePersonBinding`), и БД (CHECK `users_driver_person_check`, миграция `0131`); уволенного водителя (`persons.deleted_at`) принципал не пускает вовсе                                                                                                                                                                               |
| `observer` не требует ни объекта, ни контрагента                                                  | привязывать нечего — роль видит всё (миграция `0054` добавляет только значение enum)                                                                                                                                                                                                                                                                                                                                                                          |
| нельзя деактивировать себя или сменить себе роль                                                  | защита от самоблокировки                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| адрес учётки с ролью `admin` меняет только её владелец — и с вводом своего пароля                 | смена адреса переносит вход целиком и тихо (ADR 0092): иначе один администратор увёл бы полный доступ другого на свой ящик. Потерявшему ящик сбрасывают пароль, дальше он меняет адрес сам                                                                                                                                                                                                                                                                    |
| смена адреса ⇒ `authVersion + 1`, отзыв сессий и гашение живых ссылок из писем                    | сменился логин, и адрес меняют в том числе после потери или угона ящика: ссылка сброса, ушедшая на прежний ящик, иначе осталась бы ключом от учётки (ADR 0092)                                                                                                                                                                                                                                                                                                |
| у нерассмотренной заявки адрес не меняют                                                          | заявка — утверждение заявителя о себе: переписав адрес и одобрив её, администратор выдал бы доступ ящику, который заявку не подавал (ADR 0092)                                                                                                                                                                                                                                                                                                                |
| смена роли, набора объектов, надстроек или деактивация ⇒ `authVersion + 1`                        | все выданные токены немедленно недействительны: сменившаяся область — это другие видимые заявки                                                                                                                                                                                                                                                                                                                                                               |
| выдача и отзыв полномочия ⇒ `authVersion + 1` держателю                                           | набор меняет права так же, как роль, и меняется он мимо карточки учётки — своими маршрутами `/users/:id/grants` (ADR 0106). Правка состава набора поднимает версию **каждому** держателю: та же транзакция, что и запись                                                                                                                                                                                                                                      |
| упраздняемую роль назначить нельзя                                                                | `shtab`, `rukstroy`, `commandant` и `department_head` ждут перевода, и заведённый между prepare и переводом «новый штаб» остался бы без замещающих наборов (ADR 0113). Проверяется **переход** роли, а не значение: у действующей учётки прежняя роль сохраняется, иначе её нельзя было бы даже отредактировать                                                                                                                                               |

Регистрация самостоятельная, но создаёт учётку с `isActive: false` и `role: null` — доступ выдаёт
только администратор.

---

Дальше — карта кода: где именно каждое из правил выше проверяется.

## 7. Слой 1 — право (общий пакет + preHandler)

### 7.1. `@technic/contracts` — словарь прав и конвейер источников

[`packages/contracts/src/permissions.ts`](../packages/contracts/src/permissions.ts):

```text
PERMISSIONS                    — flat list of permissions (const tuple → type Permission), 87
isPermission(value)            — guard of the "base → code" border: a set's permission is stored as text
ROLE_PERMISSIONS               — Record<Role, Permission[]>, a full explicit list per role
COUNTERPARTY_TYPE_PERMISSIONS  — Record<CounterpartyType, Permission[]>, the executor's module
ROLE_ADDON_PERMISSIONS         — Record<RoleAddon, Permission[]>, what an add-on adds
AccessSubject                  — { role, counterpartyType?, addons?, grantPermissions? }
ACCESS_PROFILES                — 25 distinguishable shipped subjects: roles, role × counterparty
                                 type, role × add-on
```

**Право у субъекта складывается из четырёх источников, и спрашиваются они в одном порядке: роль →
надстройки → наборы → тип контрагента.** Порядок влияет только на то, каким источником право
объясняется первым; на ответ «есть или нет» — нет, потому что источники соединены `OR` и ни один
из них права не отнимает.

| Функция                                   | Назначение                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------- |
| `can(subject, permission)`                | основной предикат; без роли → всегда `false`                                    |
| `canUse(subject, permission)`             | право **и** непустая область, в которой оно применимо (ADR 0062) — для разделов |
| `permissionsFor(subject)`                 | все права субъекта (витрина, ответы сессии)                                     |
| `permissionSources(subject, permission)`  | **все** источники права, в порядке `can`; пустой список = права нет             |
| `permissionSource(subject, permission)`   | первый из них — обёртка, оставленная ради прежних читателей                     |
| `effectiveDelta(before, after)`           | что реально появится и реально уйдёт: предпросмотр выдачи и отзыва              |
| `profilesWith(permission)`                | обратный поиск (подсказки интерфейса, тесты)                                    |
| `actsForCounterparty(subject, type)`      | «работает ли учётка от контрагента такого типа»                                 |
| `accessProfileLabel(subject)`             | человекочитаемое имя субъекта                                                   |
| `allowedStatusTransitions(from, subject)` | доступные статусы с учётом права                                                |
| `canTransitionStatus(from, to, subject)`  | предикат перехода                                                               |

`can` принимает субъект, а не роль, намеренно: у исполнителя роль сама по себе не содержит
модульных прав, и `can(p.role, 'wasteRequests.read')` молча отвечал бы «нет». Типы несовместимы —
такие места находит компилятор.

Источники **множественны**, и `permissionSources` возвращает список, а не первый найденный, тоже
намеренно: одно право штатно приходит и от роли, и от набора, а на переходных шагах — ещё и от
надстройки, из которой набор перенесён. «Первый найденный» на таком субъекте отвечает не неточно,
а неверно: витрина объяснит доступ должностью, хотя набор даёт то же право, а расчёт «что уйдёт при
отзыве» получится прямо обратным. По той же причине `effectiveDelta` принимает субъекты целиком и
считает разницу по всем источникам: снятие набора отбирает право только если его не даёт больше
никто.

**Гейт: набор действует, только пока совместим с ролью учётки.** Права наборов приходят на субъект
**готовым списком** (`grantPermissions`), а не выводятся матрицей из кодов: состав набора живёт в
базе (`grant_permissions`), и знай его матрица — она перестала бы быть данными. Считает список
сервер, и там же, в соединении с `grant_roles` по роли учётки, стоит сам гейт
(`grantPermissionsExpr`, `services/user-scopes.ts`). Держатель набора, которому сменили роль мимо
формы — правкой в базе, восстановлением из архива, будущим переводом ролей, — остаётся в списке
выданного и прав по нему не получает. Второго гейта в матрице поэтому нет: два ответа на один
вопрос хуже одного. На этом же гейте держится шаг prepare перевода ролей — замещающие наборы
выданы заранее и молчат, пока роль не станет `site`.

Что можно собрать в набор, решают ещё четыре таблицы — в
[`grants.ts`](../packages/contracts/src/grants.ts) и
[`grant-scope.ts`](../packages/contracts/src/grant-scope.ts), отдельно от матрицы: она отвечает
«кому положено право», а они — «что нельзя выдать»:

- `NON_GRANTABLE_PERMISSIONS` — пять прав, которые не выдаются набором вовсе (`records.purge`,
  `users.manage`, `waybills.correctBeyondLimit` и оба права кабинета водителя); назначаемых
  поэтому 52;
- `PERMISSION_REQUIRES` — what a subject must hold for a right to make sense: checked against the
  account's **resulting** permissions, not inside a grant. A missing row reads as "no requirement
  declared", not as "the right stands alone". The readings report right (`vehicleReadings.export`)
  requires both `vehicleReadings.read` and `vehicleRequests.read`: its rows are vehicle requests by
  day ([ADR 0240](adr/0240-readings-report-by-request-days.md), approved by the owner on
  02.11.2026);
- `GRANT_CONFLICTS` — что нельзя свести в одном человеке (смету составляет и согласует не один и
  тот же);
- `GRANT_SCOPE_MATRIX` — «ось роли × модуль»: где у модуля вообще есть предикат области. Клетка
  `forbidden` означает, что предиката нет, и роли с осью право этого модуля набором не выдают —
  иначе площадочная учётка получила бы вместе с ним данные всей компании (журнал листов, гараж,
  водители). Сомнение решается в пользу запрета: неверный запрет виден администратору сразу,
  неверное разрешение — никогда.

Собирает все барьеры в одном месте `validateGrantAssignment`; зовут её и каталог, и выдача
конкретной учётке.

Матрица лежит в **общем** пакете, а не на сервере: API проверяет права на каждом маршруте, портал
теми же функциями решает, показывать ли пункт меню и кнопку. Но **список прав портал больше не
выводит сам** — с наборами он этого и не может: их состав заводится в проде. Список приходит с
сервера (§10).

### 7.2. Принципал

`apps/api/src/auth/principal.ts` грузит пользователя из БД на каждом запросе — роли из старого JWT
не доверяем. Удалённый, деактивированный или уволенный водитель → `null` → 401. В принципале лежит
и область: `constructionObjectIds`, `departmentIds`, `departmentObjectIds`, `counterpartyId`,
`counterpartyType` и `personId`, а также `authVersion` для отзыва токенов. Принципал наследует
`AccessSubject`, поэтому передаётся в `can` как есть.

Наборы приходят тем же запросом и **двумя разными полями**, потому что отвечают на разные вопросы:

- `grantCodes` — что учётке **выдано**. Совместимость с ролью здесь не спрашивается: витрина обязана
  показывать выданный набор и тогда, когда роль сменили и прав он больше не даёт. Их же читает
  область — сквозная область ИТ-набора (`hasModuleWideScope`);
- `grantPermissions` — что **действует**: гейт совместимости стоит внутри выражения. Здесь же
  проходит граница «база → код»: право хранится текстом, и строку-сироту (право, снятое из словаря
  выкатом) отсеивает `isPermission`. Дальше по коду фильтровать нечего — тип это и обещает;
- `addons` — a derived field: the intersection of `grantCodes` with the system codes
  (`systemAddonsOf`). The add-ons have no table of their own: step 1e of ADR 0106 dropped
  `user_role_addons`.

`authVersion` — то, чем гасятся сессии при смене прав: `app.authenticate` сверяет его с `av` из
токена на каждом запросе, и несовпадение означает 401. Поднимает его всё, что меняет доступ, —
смена роли, области, контрагента, работника, выдача и отзыв полномочия, правка состава набора у
всех его держателей, деактивация. Иначе изменение доступа вступало бы в силу «когда-нибудь»: пока
не истечёт выданный токен.

### 7.3. Стражи маршрута

`apps/api/src/auth/plugin.ts` декорирует Fastify:

| Декоратор                           | Что делает                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------- |
| `app.authenticate`                  | Bearer → `verifyAccessToken` → `loadPrincipal`; сверяет `authVersion` с `av` из токена        |
| `app.requirePermission(perm, msg?)` | `can(p, perm)` по всему субъекту, иначе 403; помечает страж `guard.authz = perm`              |
| `app.authorizeInHandler(reason)`    | доступ зависит от самой записи, проверка — в обработчике; `guard.authz = 'handler:<причина>'` |

Пометка `authz` нужна не коду, а тестам доступа (§11): полностью забытая проверка ничем не
отличается от намеренно открытого маршрута и не ломает ни один другой тест. Сверяется она не сама с
собой, а с манифестом — независимым ожиданием по каждому маршруту
(`apps/api/src/lib/access-manifest.ts`, §11).

Применение (`apps/api/src/routes/vehicle-requests.ts`):

```ts
const auth = { preHandler: [app.authenticate, app.requirePermission('vehicleRequests.read')] };
const canCreate = {
  preHandler: [app.authenticate, app.requirePermission('vehicleRequests.create')],
};
const canApprove = {
  preHandler: [
    app.authenticate,
    app.requirePermission(
      'vehicleRequests.approve',
      'Визировать заявки может руководитель строительства',
    ),
  ],
};
```

### 7.4. Право нельзя обойти соседним маршрутом

Право спрашивается везде, где действие выполняется, а не только там, где оно названо:

- `wasteRequests.assignOperator` проверяется `assertCan` и в создании, и в правке заявки — одного
  поля `operatorCounterpartyId` в общей схеме хватило бы, чтобы назначить оператора мимо
  `PATCH /:id/operator`;
- `archive.read` проверяется не только в списках, но и в карточке, истории и карточке справочника
  (`assertArchiveVisible`) — выдача по прямому id обходила фильтр списка при известном UUID;
- восстановление техники — `archive.restore`, как у контрагентов и заявок, а не
  `directories.write`;
- срез архива в списке заявок (`archive=only`, ADR 0070) спрашивает то же `archive.read`, что и
  карточка: иначе вкладку можно было бы открыть подобранным параметром в адресной строке.

## 8. Слой 2 — область (по конкретной записи)

Весь слой — в [`apps/api/src/lib/access.ts`](../apps/api/src/lib/access.ts):

| Функция                                               | Результат      | Что делает                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assertCan(p, perm, msg?)`                            | 403            | право внутри обработчика, когда оно зависит от тела запроса                                                                                                                                                                                                                                                                                                                                       |
| `placeObjectVisibilityWhere(p, objectIdCol)`          | SQL            | площадка записи: объектной роли — свои объекты, роли отдела — площадки её отделов; пустой набор даёт нулевой UUID → «не видит ничего», а не «видит всё»                                                                                                                                                                                                                                           |
| `assertPlaceObjectScope(p, objectId, moduleLabel)`    | 403            | тот же вопрос по одной записи; отделу без площадок отказ объясняют их отсутствием, модуль в тексте — параметром                                                                                                                                                                                                                                                                                   |
| `vehicleRequestVisibilityWhere(p, objCol, depCol)`    | SQL            | заказ ТС: объектная ось сравнивается с объектом заявки, у роли отдела складываются две — её отдел и её площадки (ADR 0201)                                                                                                                                                                                                                                                                        |
| `assertRequestScope(p, customer)`                     | 403            | то же по одной заявке; у объектной роли заявка отдела чужая, у отдела ответ считает `departmentOwnsRequest` — свой отдел ∨ своя площадка                                                                                                                                                                                                                                                          |
| `operatorVisibilityWhere(p, operatorCol)`             | SQL            | оператору вывоза — только его контрагент                                                                                                                                                                                                                                                                                                                                                          |
| `lessorVisibilityWhere(p, lessorCol)`                 | SQL            | арендодателю — только его техника; исполнителю чужого модуля — ничего                                                                                                                                                                                                                                                                                                                             |
| `mechLessorVisibilityWhere(p, lessorCol)`             | SQL            | the mechanization lessor — only his counterparty's rentals, by the request's own `lessor_id`; an executor of another type — nothing; joined with the site axis in `mechScopeWhere`                                                                                                                                                                                                                |
| `officeEquipmentScopeWhere(p, objCol, ownerCol)`      | SQL            | справочник оргтехники: объект единицы либо отдел-владелец плюс неразмеченные                                                                                                                                                                                                                                                                                                                      |
| `serviceRequestVisibilityWhere(p)`                    | SQL            | заявки на обслуживание — **одним** условием: заказчик (объект техники и оба отдела снимка) ∨ подрядчик ∨ назначенный сотрудник с `execute`. Оси приватны: наружу отвечает только эта пара                                                                                                                                                                                                         |
| `assertServiceRequestVisible(p, row)`                 | 403            | то же по одной заявке, с чтением назначения; `assertServiceRequestScope` — её синхронная половина «заказчик»                                                                                                                                                                                                                                                                                      |
| `assertOfficeEquipmentScope` / `…ServiceRequestScope` | 403            | они же по одной записи; обе первым делом спрашивают сквозную область (`hasModuleWideScope`)                                                                                                                                                                                                                                                                                                       |
| `assertActsAsRequestCustomer(p, row)`                 | 403            | страж авторства (`actsAsRequestCustomer`) на ОБЩЕМ входе изменяющих ручек: **заявитель у роли без своей оси** меняет только заявки, которые завёл сам. Заявительский слой опознаётся двумя признаками — выданным кодом набора «Заявитель» либо самой ролью из `OFFICE_EQUIPMENT_ROLE_REQUESTERS` (`manager`, ADR 0181). Роли с осью и другие наборы модуля правило не сужает — у них своя область |
| `weeklyRequestReadScope(p)`                           | описание       | область чтения недели парой «право + ось»: `all`, `objects`, `lessor` или `none`; в SQL её переводит `services/weekly-request-access.ts`                                                                                                                                                                                                                                                          |
| `assertWeeklyRequestScope(p, objectId)`               | 403            | ведение недели: только своя площадка, а у ролей без объектной оси — ни одной                                                                                                                                                                                                                                                                                                                      |
| `assertObjectRoleEditable(p, status, action)`         | 403            | заказчик обеих осей правит и удаляет только «Новую»                                                                                                                                                                                                                                                                                                                                               |
| `assertServiceRequestEditable(p, row, action)`        | 403            | то же у оргтехники, плюс СТОРОНА заказчика (`canChangeRequestAsCustomer`, Н8): состояние спрашивается **строкой**, а не статусом («Новой» зовётся и заявка с назначенным исполнителем), а сторона — по собственной оси субъекта либо по авторству                                                                                                                                                 |
| `assertServiceRequestDeletable(p, row)`               | 403            | удаление у оргтехники — своё правило состояния («Назначенную» ещё удаляют, а править её уже нельзя») и та же сторона заказчика, что у правки                                                                                                                                                                                                                                                      |
| `assertVehicleRequestTypeAllowed(p, type)`            | 403            | коридор типов роли расширяет её область (ADR 0201): отдел — грузоперевозки, спецтехника только с площадкой                                                                                                                                                                                                                                                                                        |
| `assertOperatorScope(p, counterpartyId)`              | 403            | оператор вывоза — только заявки своего контрагента                                                                                                                                                                                                                                                                                                                                                |
| `assertLessorScope(p, lessorId)`                      | 403            | арендодатель — только заявки, на которые вышла его техника                                                                                                                                                                                                                                                                                                                                        |
| `assertMechScope(p, row)`                             | 403 / **404**  | one mechanization request on both axes: the site (403 for site roles) and the lessor (404: which ids exist is not an external party's business); asked at every door of the module                                                                                                                                                                                                                |
| `assertArchiveVisible(p, deletedAt, msg)`             | **404**        | удалённая запись без `archive.read` как бы не существует                                                                                                                                                                                                                                                                                                                                          |
| `archiveWhere(p, filter, deletedAtCol)`               | SQL            | что список делает с архивом (ADR 0070); без `archive.read` любое значение означает «без архива»                                                                                                                                                                                                                                                                                                   |
| `canApproveRequest(p, customer)`                      | предикат       | право визы **и** заказчик из своих (объект или отдел)                                                                                                                                                                                                                                                                                                                                             |
| `canApproveWeeklyRequest(p, objectId)`                | предикат       | то же у недельного пакета                                                                                                                                                                                                                                                                                                                                                                         |
| `canConfirmShifts` / `assertShiftApprover`            | предикат / 403 | смены подтверждает тот, кто мог бы завести эту заявку                                                                                                                                                                                                                                                                                                                                             |
| `approvesOwnRequestOnCreate(p, customer)`             | предикат       | ставится ли виза сама при создании (§9.1); у недели — `approvesOwnWeeklyRequest`                                                                                                                                                                                                                                                                                                                  |
| `assertTransitionAllowed(p, from, to)`                | 403 / 400      | переход с разбором причины отказа                                                                                                                                                                                                                                                                                                                                                                 |

Коды ответов выбраны осознанно:

- `assertArchiveVisible` → **404**, потому что сам факт существования удалённой заявки под
  известным id — тоже не дело запросившего;
- `assertTransitionAllowed` → **403** при откате (переход существует, но не для этой учётки) и
  **400** при несуществующем переходе; исполнителю отдельно объясняют его единственный переход.
  Возврат «В работе» → «Новая» отвечает по тому же правилу: менеджеру — 403, а не 400, потому что
  переход есть. Текст отказа при этом называет одного администратора («вернуть заявку в предыдущий
  статус может только администратор»), хотя право отката есть и у диспетчера, — сообщение отстало
  от матрицы, доступ считается верно;
- отказ вернуть в «Новую» заявку с действующим путевым листом — **409**
  (`ROLLBACK_WAYBILL_MESSAGE`), тем же кодом, что и заморозка рейса выписанным листом
  (`ROUTE_FROZEN_MESSAGE`): мешает не право и не тело запроса, а выданная бумага, и снимается это
  аннулированием листа.

## 9. Особые случаи

### 9.1. Виза руководителя строительства (ADR 0025, 0032)

- Маршрут один — `PATCH /:id/approval`, постановка и снятие: у них одно право, одна область и
  один инвариант «пока заявка Новая». Отдельные маршруты разошлись бы в проверках при первой же
  правке.
- Право `vehicleRequests.approve` даёт маршрут, `assertObjectScope` — область: чужую заявку
  руководитель не визирует, даже видя её.
- **Автовиза следует из ответственности за объект, а не из права визы**
  ([ADR 0032](adr/0032-approval-not-automatic-for-admin.md)):

  ```ts
  approvesOwnRequestOnCreate = isPlaceScopedRole(p.role) && canApproveRequest(p, customer);
  ```

  То есть сама собой виза возникает только у того, кто отвечает за подразделение заказчика: у
  `rukstroy` на своём объекте и у `department_head` в своём отделе. У администратора право визы
  есть, но заявку он заводит **не за себя** — его заявка ждёт визы наравне с остальными. Проверять
  здесь `role !== 'admin'` нельзя: следующая роль с правом визы и без подразделения повторила бы ту
  же ошибку молча. У недельного пакета правило то же и своей функцией
  (`approvesOwnWeeklyRequest`), но ось там только объектная: неделя принадлежит площадке.

- Существенная правка чужой завизированной заявки визу снимает: согласовано было то, что
  руководитель видел. **Смена заказчика — существенная правка** (ADR 0123): перенос заявки с
  объекта на отдел иначе оставил бы визу руководителя строительства на подразделении, о котором он
  ничего не решал. Правка самим визирующим визу не снимает — он подтверждает изменение фактом
  правки. У заявки, уже взятой в работу, виза правкой **не снимается** (ADR 0044): вернуть её нечем,
  и заявка осталась бы «в работе» и «ждущей визы» разом.
- Перевод в работу без визы → **422**: право на переход есть, не хватает состояния заявки.
- **Досрочное завершение заказа спецтехники** (ADR 0044) — вторая виза того же руководителя, теперь
  на изменение уже работающего заказа. Просит сокращение срока тот, у кого есть
  `vehicleRequests.update` и заявка в его области (площадка, диспетчер, менеджер); ограничение
  «объектная роль правит только "Новую"» здесь намеренно не действует — действие придумано для
  заявки в работе. Решает `vehicleRequests.approve` плюс область (`canApproveRequest`), запрос
  визирующего применяется сразу (`approvesOwnRequestOnCreate`, как и автовиза при заведении).
  Сокращение `date_to` обычной правкой у заявки «В работе» → **422**: иначе виза обходится в один
  шаг.
- **A grant-given visa of an axis-less role acts within visa departments**
  ([ADR 0245](adr/0245-manager-department-visa.md)). «Виза отдела» is compatible with `manager`;
  when a role has no axis and its matrix row lacks the visa (`visaLimitedToApprovalDepartments` in
  `packages/contracts/src/visa-scope.ts`), the visa is limited to the account's «Отделы визы»
  (`user_approval_departments`) and their sites — the department head's answer: department and site
  orders, mechanization rentals filed by the department on its site, never an extension. The
  administrator (visa from the matrix) is unchanged. Visa departments are not a scope axis: the
  manager still sees the whole company. `PATCH /:id/approval` asks `canApproveRequest` on top of the
  scope check, because for an axis-less role the scope check passes every row. A held visa needs at
  least one visa department (account form and point assignment refuse otherwise); no auto-visa.

### 9.2. Доступ к файлу (ADR 0021 п. 11)

Единственный случай `authorizeInHandler`: право на файл не выводится из роли.
`decideFileAccess` в `apps/api/src/routes/files.ts`:

```ts
if (linkage.visibleWaste && can(p, 'wasteRequests.read')) return true;
// …и по такой же строке на каждый модуль: заказ ТС, оргтехника, путевые листы, ТО, показания —
// плюс своя ветка водителя (`ownDriverReading` и `driverCabinet.read`)
return !linkage.linkedAnywhere && !!uploadedBy && uploadedBy === p.id;
```

- Авторство открывает только **ещё не привязанный** файл: так работает форма — файл грузится до
  сохранения заявки. После привязки файл живёт по правилам своей заявки, иначе загрузивший
  сохранял бы доступ и после смены роли, объекта или контрагента.
- Связи ищутся только по доступным учётке модулям: ограничения видимости написаны про штаб и
  исполнителя и роль без прав ничем не сужают — без проверки права учётка без роли скачивала бы
  вложение любой заявки вывоза по известному id. В ветке заказа ТС к заявке присоединяется
  назначение: вложения арендодателю открыты по тому же правилу, что и сами заявки.
- **Mechanization (ADR 0248):** the requester's attachments never open for the mechanization
  lessor, even of his own rental and by a known id. Invoice versions open by their own flag
  `visibleMechLessorReceipt` under `mechRequests.read`: for the office within `mechScopeWhere`; of an
  archived request too for a holder of `archive.read` in his scope, while that request's attachments
  stay closed; for the lessor only the versions of the current deal of his rental «В работе».
- Отдельного права на скачивание в модели нет: видит заявку — видит и её вложения. Наблюдателю,
  соответственно, доступны и вложения, и суммы в карточке.
- **Office equipment, files of the discussion (ADR 0254)** — a door of their own, beside the
  request's documents and under a different rule. Who opens a file is three conditions, asked in the
  one SQL of the download (`visibleChat`, with `serviceChatAudienceWhere`) and by one contract
  function in the feed, the history and the letters (`isChatAttachmentVisible`); who attaches one is
  the fourth line:
  - the **request is visible** to the reader — the call the list uses (`serviceRequestVisibilityWhere`),
    the archive opening to `archive.read` exactly as for documents; a reader who does not see the
    request does not reach its files by a known id;
  - the **audience of the message** cuts the file: `all` (a portal upload) is open to every reader of
    the discussion, `service` (a file that came by mail) only to the finance audience — «Ведение», IT,
    an assigned contractor, a named executor — never to the requester audience, who is told only
    how many files are hidden;
  - the **consumables rule (Р7)**: the contractor's side on a `consumable` request sees no file of the
    discussion at all, whatever its audience, and cannot attach one (403 on `POST …/:id/messages`
    with `fileIds`);
  - the **right to attach** is the right to write (`canWriteChat`), not `serviceRequests.files`; the
    document-kind policy of the request is not consulted. A refusal on download is the usual `404`.
- **У вложений парка условие одно — связь, потому что области у их модулей нет.** Скан акта ТО
  открывает `vehicleMaintenance.read`, фотографию приборной панели — `vehicleReadings.read`, и это
  разные ветки, а не одна ([ADR 0110](adr/0110-readings-intake-stats-maintenance.md)): на первой
  держится единственный доступ службы механика к собственным актам, вторая её не касается вовсе.
  Своя ветка есть и у водителя — фотография показания из его отчёта открывается по
  `driverCabinet.read` плюс совпадению `person_id`: права на парк у него нет, и без этой ветки он
  не открыл бы собственный снимок, а по одному лишь праву кабинета получил бы чужие по угаданному
  id.
- Перечень таблиц привязки живёт в функции БД `file_is_linked` (миграция `0133`), и новая связь
  обязана попасть в неё **той же миграцией**, что заводит таблицу: цена забытой ветки не «лишний
  доступ», а безвозвратно удалённый из S3 документ — уборка сносит файлы, не привязанные ни к чему.

**Карантин — единственный запрет, стоящий РАНЬШЕ всех этих ветвей** (план
[освобождения от согласования](office-equipment-on-site-and-invoice-estimate-plan.md), Р6 п. 4).
Ошибочно загруженный секретный или чужой документ закрывается отметкой у самого файла, и отказ читается
первой строкой `canAccessFile` — раньше вывоза, техники, оргтехники, путевых листов, парка и раньше
ветки автора загрузки. Единственный вход — право `files.quarantineAudit`, выдаваемое набором поимённо
на разбор инцидента; наружу запрет отвечает тем же `404`, что невидимый файл (иначе перебор
идентификаторов по разнице кодов читал бы, что у заявки есть запертая бумага).

Почему запрет такой резкий. Файл-основание денежного решения в модуле оргтехники **не снимается
никогда**, и без карантина ошибочно загруженные персональные данные стали бы неустранимым инцидентом.
Отсюда же три правила вокруг: карантинный файл не удаляется (ни автором, ни `files.manageAny` — отказ
`409` вместо тихого сноса), уборка неподшитых файлов его не берёт, и в новую подшивку он не идёт. Имя
файла само бывает персональными данными, поэтому наружу оно не уходит ни из одного сборщика вложений —
правило живёт одной функцией, а не копией в каждом модуле.

Чего карантин не обещает: уже выданная подписанная ссылка на скачивание работает до истечения своего
срока (умолчание — две минуты), отзыва таких ссылок в системе нет.

### 9.3. Driver readings in the request shift table (D10, 27.10.2026)

The shift table of a special-equipment request reads the driver's submitted readings as the day's
numbers ([ADR 0184](adr/0184-vehicle-request-shifts.md), section «Driver readings as the day's
numbers»; [plan](readings-shifts-merge-plan.md) D1, D10). Readings themselves live behind
`vehicleReadings.read`, while the shift table is read by everyone who can read the request — the
site, the requester and, through `assertLessorScope`, a lessor. The owner split the data by
purpose (survey of 27.10.2026, Q8):

- **Numbers to every reader of the request.** The day's effective hours and refuelling, the
  «по водителю» mark (`source`) and the driver's numbers of the day (`driverDay`: hours, liters, the
  clean flag, «since» and the fingerprint the doors check) come with `GET /vehicle-requests/:id/shifts`
  and with every shift door's answer, under the request's own scope. The site signs these numbers;
  hiding them from it would have it sign a day it cannot see.
- **Diagnostics by right.** Driver names, the reading comment, the `no_data` reason, report states,
  discrepancy kinds and the reasons a day is not clean go into the `driver` block, which the server
  fills only for a principal with `vehicleReadings.read` (`shiftsResponse` asks `can`). Without the
  right the key is absent, not empty: the portal shows the mark and the numbers and nothing else.

The same split holds for the driver's times of stage 3 ([plan](readings-shifts-merge-plan.md) §8):

- the day's shift time taken from the readings and the driver's intervals (`driverDay.startedAt`,
  `endedAt`, `intervals`, `timeIssue`) are numbers of the day and go to every reader of the request;
- `GET /vehicle-requests/:id/route-time` — a freight request's recorded stop times and its share of
  the route time — is read under `vehicleRequests.read` and the request's own scope
  (`assertRequestScope`, `assertLessorScope`), like the shift table. The times, the share and the
  reasons it is missing go to every reader, the lessor included: its invoice is checked against
  them. The `driver` block (names, report states, the `no_data` reason, the reading comment) is
  filled only for `vehicleReadings.read`.

No new permission was added, and no role gained one: the change widens what an existing reader of
the request sees, and it is recorded here because access is a protected area.

### 9.4. Documents of a vehicle request (ADR 0235, 28.10.2026)

The card's documents table ([ADR 0235](adr/0235-rental-completion-and-request-documents.md),
owner decisions D7, D8) holds the requester's attachments and typed, dated paper in one link
table, `vehicle_request_files.kind`. No permission was added:

- **Reading** — `GET /vehicle-requests/:id/documents` under `vehicleRequests.read` and the request's
  own scope (`assertArchiveVisible`, `assertRequestScope`, `assertLessorScope`); downloading a file
  of either kind follows the same link in `GET /files/:id/download` (§9.2).
- **Adding** — `POST /vehicle-requests/:id/documents` under `vehicleRequests.status`: adding paper
  is running the request. The lessor holds the permission through its counterparty type and is
  held to its own requests by `assertLessorScope`; the status corridor («В работе», «Выполнена»,
  «Отменена») is checked under the request lock by `canAddVehicleRequestDocument`.
- **Removing** — `DELETE /vehicle-requests/:id/documents/:fileId`, the same guard; a document only,
  by its uploader (`files.uploaded_by`) while they may add, or by `role === 'admin'` at any time
  (`canRemoveVehicleRequestDocument`). A requester's attachment is removed by the request editor
  alone, and the editor never sees a document.

### 9.5. The mechanization lessor (ADR 0248, 09.11.2026)

An account of a `mech_lessor` counterparty holds exactly its type's list — `mechRequests.read` and
`mechRequests.lessorReceipt` — and nothing can add to it: the `mech × counterparty` cell of the
grant matrix stays `forbidden`, so barrier 3 refuses every `mechRequests.*` permission to the
executor role, in a set and at assignment. `mechRequests.lessorReceipt` is also held by the office
(manager, dispatcher), and `mechRequests.status` requires it for every account (§7.1).

**His doors.** The module refuses an executor account by default: every route of the mechanization
instance carries the door guard (`routes/mech-lessor-door.ts`) as its first `preValidation`, which
answers 403 «Арендодателю доступен только список его аренд» before validation unless the route is
marked `mechLessorDoor`. A route added tomorrow is closed to him until someone marks it. The marked
doors:

| Door                                            | What he gets                                                                                              |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/mech-requests/lessor-rentals`      | his rentals «В работе» in his own DTO; filters «Период аренды» and «Счёт», soonest return first            |
| `GET /api/v1/mech-requests/lessor-rentals/:id`  | one rental; 404 when it is not his, not in work or archived                                               |
| `POST /api/v1/mech-requests/:id/lessor-receipt` | attach or replace his invoice: over a pending or rejected one only, 20 versions per account within a deal |

An office account at his two reads gets 403 from the handler: the reply would be the lessor's shape.

**Behind the guard** the lessor axis narrows every read and write of the module to his
counterparty's rentals (`mechScopeWhere`, `assertMechScope`), and one predicate,
`isMechLessorRentalVisible` (his counterparty, «В работе», not archived) with its SQL twin, decides
his reads, his attach and his files. The axis alone would still answer him on the office doors in
the office DTO — department, requester, comment, money, every status. The guard is what keeps the
narrow view, and it is pinned twice: `route-authorization.test.ts` (present and first on every
mechanization route) and `mech-lessor-scope.db.test.ts` (every unmarked manifest route answers a
real lessor account 403 with an empty body).

**What he sees** is an allow-list DTO built field by field: number, status, model, site and its
address, dates, his rate and unit, the person who meets the machine, and the invoice versions of the
current deal (`mech_requests.deal_no`) without staff names or internal reasons — only a rejection's
reason. No department, requester, comment, requester's files, visa, worked units, final cost,
extension or card history.

**Directories:** since 04.12.2026 (owner decision O16) he reads them as every executor does — the
narrow read of footnote ¹⁰ in §1; no separate closure. **Not closed by this release:** deactivating
his counterparty does not end his accounts' sessions — to cut a lessor off, deactivate
his accounts (`docs/runbook.md`).

### 9.6. The list of unmatched reply letters (ADR 0258, 02.12.2026)

A reply by mail that the intake could not place in a discussion waits on a list for a person. The
list is read, and its letters attached to a request or discarded, by **the administrator and the
holder of «Ведение»** — one contracts predicate, `canHandleUnmatchedServiceMail`, which is
`actsAsServiceOperator` (the code of the set `office_equipment_operator` or the `admin` role, never
a contractor, even one who was handed the set by hand). The routes ask it in the handler and the
portal asks it to decide whether the tab exists, so the two cannot disagree.

| Door                                                  | What it does                                                                                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/service-reply-mail/letters/summary`      | `{ count, intakeSeen }`: the badge, and whether the intake has ever left a trace (the tab is shown then)      |
| `GET /api/v1/service-reply-mail/letters`              | the unmatched letters, newest first, paged; a preview of the text                                             |
| `GET /api/v1/service-reply-mail/letters/:id`          | one letter whole: text, sender, attachment names, the request its subject named (if the reader sees it)       |
| `POST /api/v1/service-reply-mail/letters/:id/attach`  | the letter becomes a `mail` message of the request whose number is given; the operator is recorded           |
| `POST /api/v1/service-reply-mail/letters/:id/discard` | the letter becomes `ignored / discarded`; the operator and an optional note are recorded                      |

**Two locks, the second is the real one.** The route guard is the module's read right
(`serviceRequests.read`, the manifest rows in `access-manifest.ts`): it only says «this person works
in the module». The handler then asks `canHandleUnmatchedServiceMail` FIRST, before any read, and
answers a refused person 403 «Нераспознанные письма разбирает ведущий заявки». A permission could
not be the door: `serviceRequests.status`, the closest, is the contractor's too, and a set's code is
not a permission. What proves it: `access-conditions.test.ts` (the guard asks `serviceRequests.read`;
a subject with the right and no code gets the handler's refusal, which the sweep names), and on a
database `service-reply-mail-letters.db.test.ts` (the administrator and «Ведение» in; a requester, a
contractor and a reader of another site get 403 on every route; nobody signed in gets 401); the
contracts test pins the predicate. `route-authorization.test.ts` only checks that every route has a
guard, and does not say who is admitted.

**The area of the role still applies (ADR 0258, L1).** «Ведение» keeps its role's area, so a letter is
visible to a reader when it names no request (`request_id IS NULL`: no number, two numbers, a number
that names nothing — it has no area to check, and every holder of the right sees it) or when the
request it names is visible to him by `serviceRequestVisibilityWhere`; the administrator's
visibility is unrestricted. One SQL condition (`visibleLetterWhere`) serves the summary — **the badge
counts only the letters the reader can see** — the list with its total, the one-letter view, the
discard and the attach; outside the area the last three answer 404, as for a letter that does not
exist. `intakeSeen` in the summary is global: it says nothing about any letter's content.

**The request an attach names.** It must exist and not be archived (404), be visible to the operator
by the module's own visibility (`serviceRequestVisibilityWhere`, 403 outside it) and be open
(`chat_frozen`, 409, the send route's own code). The message has NO author, whoever the sender is —
the operator vouches for where the letter belongs and nothing about who wrote it — and names the
sender by address; its files are the service's (`audience = 'service'`), hidden from the requester
and refused to a contractor on a consumables request, exactly as the intake writes them.

**The raw letter is never handed out.** The portal shows the text the intake extracted and the
attachments' names; the raw copy is read by the server alone, for the attach, and is deleted after
`SERVICE_REPLY_MAIL_RAW_TTL_DAYS` by a delayed job. A letter whose raw is gone can only be discarded.

## 10. Портал: права приходят с сервера

| Уровень                 | Файл                                                      | Механизм                                                                                                                                          |
| ----------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Контекст                | `apps/web/src/auth/AuthContext.tsx`                       | `can` — поиск по списку `AuthUser.permissions`, посчитанному сервером; `canUse` добавляет к нему область                                          |
| Маршруты                | `apps/web/src/App.tsx`                                    | ветка разделов — циклом по `SHELL_SECTIONS`, каждый под `<RequireSection id={section.id} />`; `RequirePermission` остался подстраницам (ADR 0121) |
| Редирект                | `apps/web/src/auth/ProtectedRoute.tsx`                    | отказ гейта → `/`, а стартовый раздел считает `startSection` по `startOrder`; разделов нет ни одного — `NoSectionsPage` вместо редиректа          |
| Меню и нижняя навигация | `apps/web/src/components/AppLayout.tsx`                   | пункты — из `openShellSections({ role, canUse })`, тем же предикатом, что и гейты; каркасу остаются иконка и бейдж                                |
| Кнопки и колонки        | `WasteRequestsPage.tsx`, `widgets/vehicle-request-feed`, `widgets/weekly-request-workspace` | Права приходят из `useAuth`; состояние недели уточняют предикаты контрактов                                                                       |

**«Та же матрица» на портале больше не работает, и это не оптимизация, а необходимость** (ADR 0106,
§10.1 плана). Пока набор прав задавала роль, портал выводил их сам: матрица лежит в общем пакете,
роль приходит в ответе, и оба ответа — свой и серверный — совпадали по построению. Со свободной
сборкой полномочий состав набора живёт в базе (`grant_permissions`) и заводится в проде: матрица о
нём не знает и знать не должна. Вывести права из роли клиент теперь **не может** — он их
спрашивает, и список приходит во всех четырёх ответах, устанавливающих или обновляющих сессию:
вход, `refresh`, `/auth/me` и смена пароля. Одного `/auth/me` мало: меню рисуется уже по ответу
входа, а `refresh` после `authVersion + 1` — тот самый момент, когда права меняются посреди работы.
Список при этом управляет только тем, что человек видит: решение по запросу принимает сервер, на
своём субъекте. Разъехавшиеся ответы дают либо кнопку, ведущую в 403, либо действие, которое видно
и запрещено.

Область остаётся за контрактами: отдельным полем сервер её не отдаёт, и `canUse` спрашивает у
матрицы **только её** — право подставляется уже спрошенное, назначенным
(`scopedCanUse({ ...user, grantPermissions: [permission] }, permission)`). Повторять правило области
на портале значило бы завести ему вторую копию вне контрактов.

Два правила интерфейса:

1. **Раздел закрывается правом, а не списком ролей.** Список пришлось бы вручную держать в
   согласии с API.
2. **Действие, недоступное роли навсегда, скрыто, а не выключено**
   ([ADR 0033](adr/0033-observer-role.md) п. 6). `disabled` означает «не сейчас» (заявку уже взяли
   в работу, объектная роль опоздала). У роли без права «не сейчас» не наступит никогда, и
   выключенная кнопка обещает действие, которого нет: при отсутствии `update` и `delete` в строке
   остаётся только «Открыть карточку» — и на десктопе, и в меню карточки на телефоне.

Область видимости на портале спрашивается тем же предикатом, что на сервере:
`isObjectScopedRole(user?.role)`, а не `hasRole('shtab')`. От неё зависят сужение фильтра по
объекту, подстановка объекта в форму и правка только «Новой» заявки; оставленный список ролей
разошёлся бы с `OBJECT_SCOPED_ROLES` молча. Все три вопроса задаются одному месту —
`useObjectScope` (`apps/web/src/hooks/useObjectScope.ts`): объектов у учётки набор (ADR 0039), и
поле объекта заперто, только когда объект один. С несколькими выбор открыт, но сужен до своих —
подставленный за человека первый объект набора завёл бы заявку не на ту площадку.
Исполнитель узнаётся так же — не по роли, а по
`actsForCounterparty(user, 'operator' | 'vehicle_lessor')`: от этого зависят скрытая колонка
«Оператор» в вывозе и скрытый фильтр «Арендодатель» в журнале заказа ТС — своё значение там
одинаково во всех строках. The mechanization lessor is recognised by `isMechLessorSubject(user)`:
`MechRequestsPage` gives him his own page (a lazy chunk) and never mounts the office tabs, whose
routes would refuse him; «Механизация» is his only section and so his start page.

## 11. Тесты — независимые уровни, а не один перебор

| Тест                                             | Отвечает на вопрос                    | Метод                                                                                                                                                                        |
| ------------------------------------------------ | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/test/permissions.test.ts`              | «что роль может»                      | чистая проверка матрицы: все права кому-то выданы, admin может всё, учётка без роли — ничего, наблюдатель — ровно шесть чтений                                               |
| `apps/api/test/grants-contracts.test.ts`         | «что можно собрать в набор»           | невыдаваемые права, требования, конфликты, матрица «ось × модуль», источники права, `effectiveDelta` и тест эквивалентности старых ролей новой паре «роль + наборы»          |
| `apps/api/test/role-migration-contracts.test.ts` | «кого куда переводят»                 | таблица перевода: равенство «старая роль = целевая плюс наборы», единственное объявленное расширение, закрытый вход в упраздняемые роли                                      |
| `apps/api/test/access-scope.test.ts`             | «над какими строками»                 | второй слой: объект, отдел, контрагент, архив, автовиза, сквозная область ИТ-набора; недельная область — перебором `Record<Role, …>`, где новая роль обязана получить строку |
| `apps/api/test/route-authorization.test.ts`      | «объявлена ли проверка вообще»        | собирает маршруты **из готового приложения** (`buildApp({ onRoute })`) и требует пометку `authz` у каждого                                                                   |
| `apps/api/test/access-manifest.test.ts`          | «совпадает ли объявленное с фактом»   | сверяет манифест (`src/lib/access-manifest.ts`) с тем, чем маршрут закрыт на самом деле: строка на каждый маршрут, маршрут на каждую строку                                  |
| `apps/api/test/access-conditions.test.ts`        | «обязательно ли каждое право условия» | синтетический субъект «роль без прав плюс ровно эти права»: минимальный разрешающий набор, минус каждое право по очереди, пустой набор                                       |
| `apps/api/test/access-matrix.test.ts`            | «привязано ли _правильное_ право»     | настоящие HTTP-запросы под каждым субъектом из `ACCESS_PROFILES` с заглушенной БД: 403 ровно у тех, кому запрещено                                                           |
| `apps/web/test/permissions-ui.test.tsx`          | «совпадает ли портал с моделью»       | меню, нижняя навигация и закрытие разделов по правам                                                                                                                         |
| `apps/web/test/permissions-from-server.test.tsx` | «портал слушается сервера»            | право сверх роли открывает раздел, снятое из списка — закрывает его при той же роли                                                                                          |
| `apps/api/test/auth-session-permissions.test.ts` | «does the session carry every right»  | G1 without a database: `makeAuthUser` equals `permissionsFor` on every subject the contracts describe; the SQL side is `auth-permissions.db.test.ts`                         |
| `apps/web/test/permission-oracle.test.ts`        | «does the portal ask only the list»   | screens and predicates with the portal's `can` over the shipped list equal the server oracle, also on an account the matrix cannot read; the lint guard is live              |

Уровни устроены так, чтобы **никто не проверял код его же собственным утверждением**. Страж
(`route-authorization`) ловит только полностью забытую проверку: правильность привязанного права он
не знает, потому что берёт её у самого стража. Поэтому рядом стоят две независимые записи
ожидания — манифест, написанный правами и ревьюимый руками, и перечни `access-matrix`, написанные
должностями («карточки водителей читает служба главного механика, а арендодатель — нет»).
Перепутанное на маршруте право почти всегда меняет состав ролей, и вторая запись ловит первую.
Перебор по условию доказывает, что объявленное условие **работает**, — но не знает, верно ли оно
объявлено; матрица знает, но не видит конъюнкции по частям. Ни один из уровней не заменяет
соседний.

Отдельная порода проверок — **тесты полноты**: перечисления, построенные `Record`'ом по `ROLES`,
`PERMISSIONS` или `PERMISSION_MODULES`. Их смысл в том, что новая роль, право или модуль не
собираются, пока про них не приняли решение: строка недельной области на каждую роль, подпись и
модуль на каждое право, клетка матрицы «ось × модуль» на каждую пару. Забытая строка иначе означала
бы `undefined` — то есть «не запрещено», худшее из значений.

Страж заодно фиксирует два инварианта архитектуры: доступ «по самой записи» оставлен **только**
файлам, а «Вывоз мусора» закрыт правами `wasteRequests.*`, а не запретами для отдельных ролей.

## 12. Как добавить роль или вид исполнителя

Процедуры реформы — «ввести полномочие», «упразднить роль», «ввести и снять право» — описаны в
[плане реструктуризации](permissions-restructure-plan.md) §17 и повторяться здесь не будут: у них
одно место, и второе разошлось бы с первым. Ниже только то, что относится к сегодняшнему коду.

**Роль вводится, когда у неё появляется своя ось области** — либо когда это должность с глобальной
областью и самостоятельным набором прав, который не собирается из существующих полномочий (план
§11). Всё остальное — полномочие: набор в интерфейсе, без кода и выката.

1. Строка в `ROLES` + подпись в `roleLabels` + цвет в `roleColors` (`enums.ts`).
2. Строка в `ROLE_PERMISSIONS` (`permissions.ts`) — полным списком, без наследования.
3. Миграция: `ALTER TYPE role ADD VALUE '<code>'` отдельным файлом (в той же миграции значение
   использовать нельзя — ограничение Postgres).
4. Если роль работает в пределах подразделения — добавить в `OBJECT_SCOPED_ROLES` либо
   `DEPARTMENT_SCOPED_ROLES` (ADR 0040); обязательность набора проверяют `resolveObjectIds` /
   `resolveDepartmentIds`, CHECK'ом это больше не выражается. Ось у роли ровно одна, и от неё же
   зависит, что роли можно выдать набором (`GRANT_SCOPE_MATRIX`).
5. Если роль ограничена по типам заявки или у неё свой коридор статусов — строки в
   `ROLE_VEHICLE_REQUEST_TYPES` и `ROLE_STATUS_TRANSITIONS`.
6. Совместимость с наборами — `grant_roles`, то есть данные: поставочные наборы называют роли в
   `ADMIN_GRANTS` / `ROLE_GRANTS` плюс строка миграции, собранные администратором — в интерфейсе.
7. Тесты: `permissions.test.ts`, строки ролей в `access-matrix.test.ts` и перечисления, построенные
   `Record`'ом по `ROLES` (недельная область в `access-scope.test.ts`, ось роли в
   `grants-contracts.test.ts`) — без них сборка не пройдёт.

Маршруты, меню и кнопки править не нужно: они спрашивают права, а не имена ролей. Роль
«Наблюдатель» серверного кода не потребовала вовсе, а роль «Площадка» — ровно одной строки в
`OBJECT_SCOPED_ROLES`: это и есть проверка модели ADR 0021.

**Новый вид внешнего исполнителя** роли не требует вовсе (ADR 0038):

1. Значение в `COUNTERPARTY_TYPES` (`counterparties.ts`) + подпись и цвет, если типа ещё нет.
2. Строка в `COUNTERPARTY_TYPE_PERMISSIONS` (`permissions.ts`) — модуль и набор прав в нём.
3. Область видимости: функция вида `lessorVisibilityWhere` + проверка по записи
   (`assertLessorScope`) в маршрутах модуля — список, карточка, история, смена статуса, файлы.
4. Строки субъекта в `permissions.test.ts` и `access-matrix.test.ts`.

Форма учётки, меню и коридор статусов подстроятся сами: список доступных типов выводится из
матрицы, разделы — из прав, коридор задан ролью исполнителя.

**Новое полномочие кодом не заводится.** Набор создаётся в интерфейсе — имя, роли, права
чекбоксами, сохранить, — и с этого момента действует у своих держателей: ни строки в матрице, ни
миграции, ни выката. Кодом описаны только поставочные девять (§1), и причины у них разные: два
переносят надстройки, три замещают упраздняемые роли — то есть описывают перевод, а не доступ, —
а четыре административных приехали стартовой поставкой каталога. Барьеры выдачи при этом остаются
кодом — их не собрать в интерфейсе и не обойти им: невыдаваемые права, требования, конфликты
обязанностей и матрица «ось × модуль» (§7.1).

**No new role add-on is ever created**: grants replaced add-ons
([ADR 0106](adr/0106-assignable-permission-grants.md) develops
[ADR 0086](adr/0086-role-addons.md)), and what used to be an add-on is now a grant. The two live ones
are stored as system grants with the same codes and read from them; their own table is gone (step
1e), and `role-addons.ts` stays only for the derived `addons` field read by portal bundles in the
field. The only thing of them that will remain in code is the module-wide scope of the IT grant, and
it already moved to grant codes (`GRANT_MODULE_WIDE_SCOPE`).

## 13. Связанные ADR

| ADR                                                           | О чём                                               |
| ------------------------------------------------------------- | --------------------------------------------------- |
| [0010](adr/0010-counterparties.md)                            | контрагенты и роль «Оператор»                       |
| [0021](adr/0021-permissions-model.md)                         | единая модель прав: матрица вместо списков ролей    |
| [0025](adr/0025-vehicle-request-approval.md)                  | виза руководителя строительства                     |
| [0031](adr/0031-rukstroy-waste-requests.md)                   | руководитель строительства ведёт вывоз мусора       |
| [0032](adr/0032-approval-not-automatic-for-admin.md)          | автовиза — только у отвечающего за объект           |
| [0033](adr/0033-observer-role.md)                             | роль «Наблюдатель»                                  |
| [0038](adr/0038-executor-permissions-by-counterparty-type.md) | права исполнителя следуют из типа его контрагента   |
| [0039](adr/0039-user-multiple-objects.md)                     | учётка привязана к нескольким объектам              |
| [0040](adr/0040-department-scope.md)                          | отдел — вторая ось области видимости                |
| [0050](adr/0050-vehicle-routes.md)                            | маршруты: рейс закрыт парой прав                    |
| [0085](adr/0085-office-equipment-module.md)                   | оргтехника: свои права у справочника                |
| [0086](adr/0086-role-addons.md)                               | надстройка роли — третья ось субъекта               |
| [0102](adr/0102-driver-cabinet.md)                            | кабинет водителя и четвёртая ось — работник         |
| [0106](adr/0106-assignable-permission-grants.md)              | назначаемые полномочия — четвёртый источник права   |
| [0110](adr/0110-readings-intake-stats-maintenance.md)         | ТО и показания: соседние права, разные ручки        |
| [0111](adr/0111-mailing-permission-audience.md)               | адресация рассылок правом вместо роли               |
| [0112](adr/0112-site-role-and-role-grants.md)                 | роль «Площадка» и ролевая часть каталога            |
| [0113](adr/0113-role-migration-prepare.md)                    | перевод ролей: снимок, наборы заранее, вход закрыт  |
| [0120](adr/0120-record-windows-over-page.md)                  | рейс и заявка окнами: право спрашивает не вкладка   |
| [0121](adr/0121-portal-sections-registry.md)                  | разделы портала: один реестр на меню, гейты и старт |
| [0122](adr/0122-driver-contact-for-customers.md)              | контакт водителя открыт правом на саму заявку       |

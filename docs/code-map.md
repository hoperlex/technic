# Карта кода: логические области портала

Дерево каталогов не совпадает с логикой работы: один сценарий проходит через контракты, маршруты и сервисы api, схему, слои портала, worker и тесты. Эта карта отвечает на вопрос «куда идти с таким изменением» — и только на него.

Чего здесь нет: перечня файлов и символов (его дешевле получить `rg` и языковым сервером) и копии машинных реестров. Состав разделов портала лежит в [portal-sections.ts](../packages/contracts/src/portal-sections.ts), матрица прав — в [permissions.ts](../packages/contracts/src/permissions.ts) и [access-model.md](access-model.md); карта на них ссылается, а не переписывает.

Полноту карты стережёт `pnpm check:docs`: каждый идентификатор раздела портала назначен ровно одному блоку, каждый файл `apps/api/src/routes/*.ts` покрыт хотя бы одним, и все названные пути существуют. Устаревший путь здесь — дефект, а не история: карта описывает сегодняшнее состояние.

Домены те же, что у [указателя решений](adr/README.md), — иначе вышли бы две несовпадающие классификации одного портала.

## Вывоз мусора

- Домен: `вывоз-мусора`
- Источник истины: [waste-requests.ts](../packages/contracts/src/waste-requests.ts) (предикаты, DTO, подписи; схемы разбора тел и запросов — в [waste-request-schemas.ts](../packages/contracts/src/waste-request-schemas.ts), портал их не импортирует), [waste-tariffs.ts](../packages/contracts/src/waste-tariffs.ts), [waste-tickets.ts](../packages/contracts/src/waste-tickets.ts)
- Разделы портала: `waste`
- API-маршруты: [waste-requests.ts](../apps/api/src/routes/waste-requests.ts), [waste-tariffs.ts](../apps/api/src/routes/waste-tariffs.ts), [waste-types.ts](../apps/api/src/routes/waste-types.ts), [waste-tickets.ts](../apps/api/src/routes/waste-tickets.ts)
- Остальной API: [waste-request-vehicles.ts](../apps/api/src/services/waste-request-vehicles.ts), [waste-pricing.ts](../apps/api/src/services/waste-pricing.ts)
- Web: [waste](../apps/web/src/pages/waste), [waste-request-feed](../apps/web/src/widgets/waste-request-feed), [waste-request-view](../apps/web/src/widgets/waste-request-view), [waste-request-editor](../apps/web/src/features/waste-request-editor), [waste-request-lifecycle](../apps/web/src/features/waste-request-lifecycle), [waste-operator-assignment](../apps/web/src/features/waste-operator-assignment), [waste-request-completion](../apps/web/src/features/waste-request-completion), [waste-request-comment](../apps/web/src/features/waste-request-comment), [waste-ticket-attach](../apps/web/src/features/waste-ticket-attach), [waste-request](../apps/web/src/entities/waste-request)
- Тесты: `waste-request-*.db.test.ts`, `waste-tickets*.db.test.ts`, `waste-contracts.test.ts`
- Композиция: [WasteRequestsPage](../apps/web/src/pages/waste/WasteRequestsPage.tsx) держит URL и права вкладок, [WasteRequestsTab](../apps/web/src/pages/waste/WasteRequestsTab.tsx) лениво собирает рабочий список, редактор, lifecycle и карточку.
- Решения: [ADR 0009](adr/0009-waste-pricing.md), [ADR 0035](adr/0035-waste-fact-by-volume.md), [ADR 0135](adr/0135-waste-request-completed.md), [ADR 0230](adr/0230-request-local-drafts.md), [ADR 0250](adr/0250-snow-removal-request.md) (вывоз снега: тип заявки, служебный тип «Снег», ручная стоимость)

## Заказ ТС

- Домен: `заказ-тс`
- Источник истины: [vehicle-requests.ts](../packages/contracts/src/vehicle-requests.ts), [vehicle-request-documents.ts](../packages/contracts/src/vehicle-request-documents.ts), [vehicle-rental-completion.ts](../packages/contracts/src/vehicle-rental-completion.ts) (rental closing rules apart from `vehicle-requests.ts`, which the portal entry loads), [weekly-vehicle-requests.ts](../packages/contracts/src/weekly-vehicle-requests.ts), [assignment-periods.ts](../packages/contracts/src/assignment-periods.ts)
- Разделы портала: `vehicle-requests`
- API-маршруты: [vehicle-requests.ts](../apps/api/src/routes/vehicle-requests.ts), [vehicle-request-assignment.ts](../apps/api/src/routes/vehicle-request-assignment.ts), [vehicle-request-assignment-correction.ts](../apps/api/src/routes/vehicle-request-assignment-correction.ts), [vehicle-request-assignment-repair.ts](../apps/api/src/routes/vehicle-request-assignment-repair.ts), [vehicle-request-period.ts](../apps/api/src/routes/vehicle-request-period.ts), [vehicle-request-day-batch.ts](../apps/api/src/routes/vehicle-request-day-batch.ts), [vehicle-request-documents.ts](../apps/api/src/routes/vehicle-request-documents.ts) (the card's documents table: the requester's attachments and typed, dated paper in one link table, `vehicle_request_files.kind`), [vehicle-routes.ts](../apps/api/src/routes/vehicle-routes.ts), [weekly-vehicle-requests.ts](../apps/api/src/routes/weekly-vehicle-requests.ts)
- Other API: [assignment-command.ts](../apps/api/src/services/assignment-command.ts), [assignment-period.ts](../apps/api/src/services/assignment-period.ts), [vehicle-request-day-batch.ts](../apps/api/src/services/vehicle-request-day-batch.ts) (a day batch uses one transaction per day because allocating a form number holds the series row until commit), [weekly-request-apply.ts](../apps/api/src/services/weekly-request-apply.ts), [weekly-request-annul.ts](../apps/api/src/services/weekly-request-annul.ts), [weekly-request-return.ts](../apps/api/src/services/weekly-request-return.ts) and [weekly-request-continuation.ts](../apps/api/src/services/weekly-request-continuation.ts) (the order the visa opens for a rental extension past the month border and puts into work — ADR 0238), [weekly-request-reversal.ts](../apps/api/src/services/weekly-request-reversal.ts) (the weekly visa applies the week in the same transaction and, when history is read, leads ESM-2 paper by the `/period` door's segment plan — ADR 0220; annulment and the return for re-approval roll it back with one engine and differ only in the header — the composition lives at the week level because the command canon handles one order)
- Web: [vehicle](../apps/web/src/pages/vehicle), [vehicle-request-feed](../apps/web/src/widgets/vehicle-request-feed), [vehicle-request-editor](../apps/web/src/widgets/vehicle-request-editor), [vehicle-request-editor model](../apps/web/src/features/vehicle-request-editor), [vehicle-request-lifecycle](../apps/web/src/widgets/vehicle-request-lifecycle), [vehicle-request-lifecycle model](../apps/web/src/features/vehicle-request-lifecycle), [vehicle-assignment-dialog](../apps/web/src/widgets/vehicle-assignment-dialog), [vehicle-assignment model](../apps/web/src/features/vehicle-assignment), [vehicle-request-view](../apps/web/src/widgets/vehicle-request-view), [vehicle-request-documents](../apps/web/src/features/vehicle-request-documents), [vehicle-request-history](../apps/web/src/widgets/vehicle-request-history), [vehicle-request-filters](../apps/web/src/features/vehicle-request-filters), [vehicle-ownership-filter](../apps/web/src/features/vehicle-ownership-filter) (own/rental select shared by the four tabs; a slice of its own so "On site" and the archive do not pull the fleet directory through `vehicle-request-filters`), [weekly-request-workspace](../apps/web/src/widgets/weekly-request-workspace), [weekly-request-create](../apps/web/src/features/weekly-request-create), [route-modal-host](../apps/web/src/widgets/route-modal-host), [vehicle-route-windows](../apps/web/src/widgets/vehicle-route-windows), [route-modal state](../apps/web/src/features/route-modal), [vehicle-route-trailer](../apps/web/src/features/vehicle-route-trailer), [backdated-operation](../apps/web/src/features/backdated-operation), [waybill-issue](../apps/web/src/features/waybill-issue), [vehicle-request](../apps/web/src/entities/vehicle-request), [vehicle-route](../apps/web/src/entities/vehicle-route), [weekly-request](../apps/web/src/entities/weekly-request)
- Общие окна: [route-windows](../apps/web/src/app/route-windows) — app-композиция URL-хоста над заявками, гаражом и журналом листов ([ADR 0120](adr/0120-record-windows-over-page.md)).
- Тесты: `vehicle-request-*.db.test.ts`, `weekly-*.db.test.ts`, `assignment-*.db.test.ts`
- Решения: [ADR 0004](adr/0004-vehicle-requests.md), [ADR 0104](adr/0104-vehicle-request-lead-time.md), [ADR 0173](adr/0173-vehicle-request-copy.md), [ADR 0206](adr/0206-vehicle-request-copy-any-status.md), [ADR 0207](adr/0207-vehicle-request-day-batch.md), [ADR 0218](adr/0218-weekly-request-annulment.md), [ADR 0219](adr/0219-weekly-request-return.md), [ADR 0220](adr/0220-weekly-visa-segment-paper.md), [ADR 0230](adr/0230-request-local-drafts.md), [ADR 0235](adr/0235-rental-completion-and-request-documents.md), [ADR 0238](adr/0238-rental-month-cut.md), [ADR 0239](adr/0239-freight-trip-cargo-name.md), [ADR 0243](adr/0243-vehicle-change-date.md)

## Путевые листы и ЭСМ

- Домен: `путевые-листы`
- Источник истины: [waybills.ts](../packages/contracts/src/waybills.ts), [waybill-task-rows.ts](../packages/contracts/src/waybill-task-rows.ts)
- Разделы портала: `waybills`
- API-маршруты: [waybills.ts](../apps/api/src/routes/waybills.ts)
- Остальной API: [esm2-plan.ts](../apps/api/src/services/esm2-plan.ts), [waybill-esm2.ts](../apps/api/src/services/waybill-esm2.ts), [waybill-issue-record.ts](../apps/api/src/services/waybill-issue-record.ts) (the `issue_warnings` envelope with its journal reader; an unreadable envelope reads «not checked», never «clean» — ADR 0108)
- Web: [waybills](../apps/web/src/pages/waybills)
- Тесты: `waybill-*.db.test.ts`, `esm2-*.db.test.ts`, `waybill-contracts.test.ts`
- Решения: [ADR 0037](adr/0037-freight-transport-waybill.md), [ADR 0060](adr/0060-esm2-weekly-waybill.md), [ADR 0108](adr/0108-request-trips-and-route-points.md), [ADR 0148](adr/0148-print-timeout-ladder.md)

## Механизация

- Домен: `механизация`
- Источник истины: [mech-requests.ts](../packages/contracts/src/mech-requests.ts), [mech-request-extensions.ts](../packages/contracts/src/mech-request-extensions.ts) (the extension visa: who decides, what the rental allows, the portal's buttons), [mech-lessor-receipts.ts](../packages/contracts/src/mech-lessor-receipts.ts) (the lessor's invoice: statuses, bodies, the office and lessor DTOs, the attach/decision/waiver/completion gates, the lessor's rental predicate and the version cut by deal, the buttons — kept out of `mech-requests.ts`, which the portal entry loads), [mech-approval.ts](../packages/contracts/src/mech-approval.ts) (the visa circle of a rental, asked by the request visa, the extension and the invoice; refuses executors), [mech-models.ts](../packages/contracts/src/mech-models.ts)
- Разделы портала: `mechanization`
- API-маршруты: [mech-requests.ts](../apps/api/src/routes/mech-requests.ts), [mech-request-extension.ts](../apps/api/src/routes/mech-request-extension.ts) (the three `/:id/extension` doors; the old `PATCH /:id/extend` stays in `mech-requests.ts` until release R2), [mech-request-lessor-receipt.ts](../apps/api/src/routes/mech-request-lessor-receipt.ts) (the three `/:id/lessor-receipt` doors: attach, decide, «без счёта»), [mech-lessor-rentals.ts](../apps/api/src/routes/mech-lessor-rentals.ts) (the mechanization lessor's two reads, his own DTO), [mech-lessor-door.ts](../apps/api/src/routes/mech-lessor-door.ts) (the door guard: every route of the module refuses an executor account unless its config marks it `mechLessorDoor` — a new route is closed to the lessor by default — ADR 0248), [mech-models.ts](../apps/api/src/routes/mech-models.ts)
- Остальной API: [mech-request-guards.ts](../apps/api/src/services/mech-request-guards.ts), [mech-request-list.ts](../apps/api/src/services/mech-request-list.ts) (`mechScopeWhere`: the site axis and the lessor axis in one function for the list, the journal and the export), [mech-request-extension.ts](../apps/api/src/services/mech-request-extension.ts) (the pending request is dropped under the request's lock — by withdrawal, completion and the revoked issue mark), [mech-lessor-receipt.ts](../apps/api/src/services/mech-lessor-receipt.ts) (invoice versions under the request's lock, the views per audience, retirement on a deal change and a return to «Новая»), [mech-lessor-rentals.ts](../apps/api/src/services/mech-lessor-rentals.ts) (the lessor's DTO built field by field from its own narrow query), [access.ts](../apps/api/src/lib/access.ts) (`mechLessorVisibilityWhere`, `assertMechScope`)
- Web: [mech](../apps/web/src/pages/mech), [lessor](../apps/web/src/pages/mech/lessor) (the lessor's page — his rentals in work and a narrow card; a lazy chunk the office route never loads), [mech-lessor-receipt](../apps/web/src/features/mech-lessor-receipt) (upload, visa and reason windows, the invoice block and its versions), [mech-request](../apps/web/src/entities/mech-request), [FilePreviewFrame](../apps/web/src/entities/file/ui/FilePreviewFrame.tsx) and [PdfPages](../apps/web/src/entities/file/ui/PdfPages.tsx) (the invoice preview: PDF pages drawn by pdf.js in a lazy chunk; its worker, CMaps and fonts are served from the portal's origin by [pdfjs-assets.ts](../apps/web/scripts/pdfjs-assets.ts))
- Тесты: `mech-*.db.test.ts`, `mech-ordering-grant.db.test.ts`, `mech-lessor-receipt-contracts.test.ts`, `mech-lessor-scope.db.test.ts` (the lessor's scope against the access manifest on real lessor accounts), web `mech-lessor-*.test.tsx`
- Решения: [ADR 0152](adr/0152-mechanization-module.md), [ADR 0171](adr/0171-mechanization-site-approval.md), [ADR 0175](adr/0175-mechanization-assignable-grant.md), [ADR 0230](adr/0230-request-local-drafts.md), [ADR 0248](adr/0248-mechanization-lessor-receipt.md), [ADR 0251](adr/0251-mechanization-lessor-invoice-and-day-rate.md) (the lessor's invoice instead of «чек», a rate per day)

## Орг.техника и обслуживание

- Домен: `оргтехника`
- Источник истины: [service-requests.ts](../packages/contracts/src/service-requests.ts), [office-equipment.ts](../packages/contracts/src/office-equipment.ts), [office-equipment-profiles.ts](../packages/contracts/src/office-equipment-profiles.ts)
- Разделы портала: `office-equipment`
- API-маршруты: [service-requests.ts](../apps/api/src/routes/service-requests.ts), [office-equipment.ts](../apps/api/src/routes/office-equipment.ts), [office-equipment-types.ts](../apps/api/src/routes/office-equipment-types.ts), [office-equipment-models.ts](../apps/api/src/routes/office-equipment-models.ts), [office-equipment-candidates.ts](../apps/api/src/routes/office-equipment-candidates.ts), [office-equipment-consumables.ts](../apps/api/src/routes/office-equipment-consumables.ts), [office-equipment-purchases.ts](../apps/api/src/routes/office-equipment-purchases.ts), [internal-service-requests.ts](../apps/api/src/routes/internal-service-requests.ts), [office-equipment-telemetry.ts](../apps/api/src/routes/office-equipment-telemetry.ts), [internal-device-mail.ts](../apps/api/src/routes/internal-device-mail.ts), [device-mail-review.ts](../apps/api/src/routes/device-mail-review.ts), [device-mail-identities.ts](../apps/api/src/routes/device-mail-identities.ts), [device-mail-rules.ts](../apps/api/src/routes/device-mail-rules.ts), [device-poll.ts](../apps/api/src/routes/device-poll.ts)
- Остальной API: [service-request-mail.ts](../apps/api/src/services/service-request-mail.ts), [service-request-mail-audience.ts](../apps/api/src/services/service-request-mail-audience.ts), [service-request-requester-mail.ts](../apps/api/src/services/service-request-requester-mail.ts) (letters to the request author: its own planner and switches, independent of the service letters — ADR 0227), [service-estimate-revision.ts](../apps/api/src/services/service-estimate-revision.ts) (формат действующей ревизии объёма работ и SQL-редакция правила закрывающего документа; с ADR 0257 SQL-редакцию не зовёт никто, её держит только матричный тест), [device-snmp](../apps/api/src/services/device-snmp) (опрос аппаратов по сети: BER, клиент SNMP, реестр целей — модуль не знает ни про Fastify, ни про базу и готов к переезду на узел в офисной сети)
- Web: [service](../apps/web/src/pages/service), [service-request](../apps/web/src/entities/service-request)
- Тесты: `service-request-*.db.test.ts` (the hand-led cycle of ADR 0257 is held by `service-request-resolve`, `service-request-gates` and `service-request-auto-close`), `service-closing-document-matrix.db.test.ts` (the SQL/TS closing-document rule, the one survivor of the estimate-format suite), `service-estimate-*.test.ts` (only the guards of the stored records of the retired estimate circle that old rows still carry — constraints, revision records, the submit body of old clients; the suites of its doors were removed with ADR 0257), `service-corridors.test.ts`, `office-equipment-*.db.test.ts`
- Решения: [ADR 0085](adr/0085-office-equipment-module.md), [ADR 0125](adr/0125-service-request-cycle-changes.md), [ADR 0174](adr/0174-service-request-internal-repair-without-estimate.md), [ADR 0205](adr/0205-device-network-poll.md), [ADR 0230](adr/0230-request-local-drafts.md), [ADR 0232](adr/0232-service-request-forced-completion-without-document.md), [ADR 0236](adr/0236-office-equipment-several-open-requests.md)

## Гараж, показания и ТО

- Домен: `гараж`
- Источник истины: [garage.ts](../packages/contracts/src/garage.ts), [garage-driver-schedule.ts](../packages/contracts/src/garage-driver-schedule.ts) (a driver's month: the status of a shift's reading and the month's numbers), [vehicle-readings.ts](../packages/contracts/src/vehicle-readings.ts), [reading-times.ts](../packages/contracts/src/reading-times.ts), [vehicle-maintenance.ts](../packages/contracts/src/vehicle-maintenance.ts)
- Разделы портала: `garage`
- API-маршруты: [garage.ts](../apps/api/src/routes/garage.ts), [vehicle-readings.ts](../apps/api/src/routes/vehicle-readings.ts), [vehicle-readings-stats.ts](../apps/api/src/routes/vehicle-readings-stats.ts), [vehicle-maintenance.ts](../apps/api/src/routes/vehicle-maintenance.ts)
- Остальной API: [readings-intake.ts](../apps/api/src/services/readings-intake.ts), [reading-times.ts](../apps/api/src/services/reading-times.ts), [vehicle-maintenance.ts](../apps/api/src/services/vehicle-maintenance.ts), [garage-driver-schedule.ts](../apps/api/src/services/garage-driver-schedule.ts) (the «График» window: shifts due a reading by the readings module's own fragments, plus the days a driver is named without paper)
- Web: [garage](../apps/web/src/pages/garage), [vehicle-reading](../apps/web/src/entities/vehicle-reading), [readings-report-export](../apps/web/src/features/readings-report-export) (the «Отчёт» button of the header and the readings report form, shared with «Выгрузки»)
- Тесты: `vehicle-readings*.db.test.ts`, `vehicle-maintenance*.db.test.ts`, `garage-*.db.test.ts`
- Решения: [ADR 0076](adr/0076-garage-day-view.md), [ADR 0103](adr/0103-vehicle-readings.md), [ADR 0126](adr/0126-assignment-periods.md), [ADR 0234](adr/0234-driver-shift-and-stop-times.md), [ADR 0240](adr/0240-readings-report-by-request-days.md), [ADR 0241](adr/0241-readings-report-in-garage-header.md)

## Кабинет водителя

- Домен: `кабинет-водителя`
- Источник истины: [driver-cabinet.ts](../packages/contracts/src/driver-cabinet.ts), [reading-times.ts](../packages/contracts/src/reading-times.ts), [vehicle-readings.ts](../packages/contracts/src/vehicle-readings.ts) (`driverReadingCompletenessIssues`: what a whole block of the driver is)
- Разделы портала: `driver-cabinet`
- API-маршруты: [driver.ts](../apps/api/src/routes/driver.ts)
- Остальной API: [driver-assignment.ts](../apps/api/src/services/driver-assignment.ts)
- Web: [driver](../apps/web/src/pages/driver), [driver-cabinet](../apps/web/src/entities/driver-cabinet)
- Тесты: `driver-cabinet*.db.test.ts`, `driver-routes-mail.db.test.ts`
- Решения: [ADR 0102](adr/0102-driver-cabinet.md), [ADR 0129](adr/0129-driver-cabinet-readings-first.md), [ADR 0234](adr/0234-driver-shift-and-stop-times.md), [ADR 0237](adr/0237-driver-readings-whole-at-shift-end.md)

## Справочники и обмен

- Домен: `справочники`
- Источник истины: [counterparties.ts](../packages/contracts/src/counterparties.ts), [objects.ts](../packages/contracts/src/objects.ts), [vehicles.ts](../packages/contracts/src/vehicles.ts), [persons.ts](../packages/contracts/src/persons.ts)
- Разделы портала: `directories`
- API-маршруты: [counterparties.ts](../apps/api/src/routes/counterparties.ts), [objects.ts](../apps/api/src/routes/objects.ts), [departments.ts](../apps/api/src/routes/departments.ts), [warehouses.ts](../apps/api/src/routes/warehouses.ts), [container-types.ts](../apps/api/src/routes/container-types.ts), [vehicles.ts](../apps/api/src/routes/vehicles.ts), [vehicle-models.ts](../apps/api/src/routes/vehicle-models.ts), [vehicle-types.ts](../apps/api/src/routes/vehicle-types.ts), [vehicle-kinds.ts](../apps/api/src/routes/vehicle-kinds.ts), [vehicle-categories.ts](../apps/api/src/routes/vehicle-categories.ts), [vehicle-classifications.ts](../apps/api/src/routes/vehicle-classifications.ts), [vehicle-specs.ts](../apps/api/src/routes/vehicle-specs.ts), [vehicle-trailers.ts](../apps/api/src/routes/vehicle-trailers.ts), [drivers.ts](../apps/api/src/routes/drivers.ts), [manuals.ts](../apps/api/src/routes/manuals.ts), [directory-transfer.ts](../apps/api/src/routes/directory-transfer.ts)
- Остальной API: [directory-purge.ts](../apps/api/src/services/directory-purge.ts), [directory-transfer](../apps/api/src/services/directory-transfer)
- Web: [directories](../apps/web/src/pages/directories) (композиция вкладок),
  [vehicle-classification-registry](../apps/web/src/widgets/vehicle-classification-registry),
  [vehicle-type-card](../apps/web/src/widgets/vehicle-type-card),
  [vehicle-spec-registry](../apps/web/src/widgets/vehicle-spec-registry),
  [vehicle-type-editor](../apps/web/src/features/vehicle-type-editor),
  [vehicle-spec-editor](../apps/web/src/features/vehicle-spec-editor),
  [vehicle-classification-lifecycle](../apps/web/src/features/vehicle-classification-lifecycle),
  [vehicle-type-spec-management](../apps/web/src/features/vehicle-type-spec-management),
  [vehicle-category-management](../apps/web/src/features/vehicle-category-management),
  [driver-registry](../apps/web/src/widgets/driver-registry),
  [driver-editor](../apps/web/src/features/driver-editor),
  [driver-documents](../apps/web/src/features/driver-documents),
  [driver-removal](../apps/web/src/features/driver-removal),
  [driver](../apps/web/src/entities/driver),
  [waste-tariff-registry](../apps/web/src/widgets/waste-tariff-registry),
  [waste-tariff-editor](../apps/web/src/features/waste-tariff-editor),
  [waste-tariff-lifecycle](../apps/web/src/features/waste-tariff-lifecycle),
  [waste-type-editor](../apps/web/src/features/waste-type-editor),
  [waste-tariff](../apps/web/src/entities/waste-tariff),
  [vehicle-registry](../apps/web/src/widgets/vehicle-registry),
  [vehicle-editor](../apps/web/src/features/vehicle-editor),
  [vehicle-lifecycle](../apps/web/src/features/vehicle-lifecycle),
  [fuel-norm-management](../apps/web/src/features/fuel-norm-management),
  [counterparty-registry](../apps/web/src/widgets/counterparty-registry),
  [counterparty-editor](../apps/web/src/features/counterparty-editor),
  [counterparty-lifecycle](../apps/web/src/features/counterparty-lifecycle)
- Тесты: `directory-*.db.test.ts`, `vehicles-*.db.test.ts`, `drivers-*.db.test.ts`,
  `vehicle-classifier-slices.test.tsx`, `vehicle-type-waybill-form.test.tsx`,
  `waste-tariffs-tab.test.tsx`, `counterparties-tab.test.tsx`, `maintenance-card.test.tsx`
- Решения: [ADR 0001](adr/0001-vehicle-classification.md), [ADR 0051](adr/0051-suppliers-and-warehouses.md), [ADR 0138](adr/0138-vehicle-trailers-registry.md)

## Автозапчасти

- Домен: `автозапчасти`
- Источник истины: [auto-part-receipts.ts](../packages/contracts/src/auto-part-receipts.ts)
- Разделы портала: —
- API-маршруты: [auto-part-receipts.ts](../apps/api/src/routes/auto-part-receipts.ts)
- Остальной API: [auto-part-receipts.ts](../apps/api/src/services/auto-part-receipts.ts), [auto-part-receipts-read.ts](../apps/api/src/services/auto-part-receipts-read.ts), [auto-part-applications-export.ts](../apps/api/src/services/auto-part-applications-export.ts)
- Web: [auto-part-receipt](../apps/web/src/entities/auto-part-receipt), [garage](../apps/web/src/pages/garage)
- Тесты: `auto-part-*.db.test.ts`
- Решения: [ADR 0134](adr/0134-auto-parts.md), [ADR 0154](adr/0154-auto-part-receipts.md), [ADR 0216](adr/0216-auto-part-receipt-warehouse.md)

## Доступ: права, полномочия, область

- Домен: `доступ`
- Текущее состояние: [access-model.md](../docs/access-model.md)
- Источник истины: [permissions.ts](../packages/contracts/src/permissions.ts), [permission-catalog.ts](../packages/contracts/src/permission-catalog.ts), [grants.ts](../packages/contracts/src/grants.ts), [grant-scope.ts](../packages/contracts/src/grant-scope.ts)
- Разделы портала: —
- API-маршруты: [auth.ts](../apps/api/src/routes/auth.ts), [grants.ts](../apps/api/src/routes/grants.ts), [user-grants.ts](../apps/api/src/routes/user-grants.ts)
- Остальной API: [auth](../apps/api/src/auth), [access.ts](../apps/api/src/lib/access.ts), [access-manifest.ts](../apps/api/src/lib/access-manifest.ts)
- Web: [session](../apps/web/src/entities/session), [routing](../apps/web/src/app/routing); вход через su10 — страницы [pages/auth](../apps/web/src/pages/auth) (`ssoLogin.ts`, `SsoLoginHead.tsx`, `NoAccessPage.tsx`, `AccessRequestedPage.tsx`, `SsoUnavailablePage.tsx`, лениво через `ssoLazy.ts`), [SsoUnavailableGate.tsx](../apps/web/src/app/SsoUnavailableGate.tsx) («Единый вход недоступен» не зацикливает загрузку)
- Тесты: `permissions.test.ts`, `access-conditions.test.ts`, `grants-*.test.ts`, `role-migration-*.test.ts`
- Решения: [ADR 0021](adr/0021-permissions-model.md), [ADR 0106](adr/0106-assignable-permission-grants.md), [ADR 0112](adr/0112-site-role-and-role-grants.md)

## Администрирование: учётки, аудит и служебные выгрузки

- Домен: `учётки-и-аудит`
- Источник истины: [users.ts](../packages/contracts/src/users.ts), [sso.ts](../packages/contracts/src/sso.ts) (единый вход su10: коды отказов, заявки на доступ, тормоз отзыва), [sso-session.ts](../packages/contracts/src/sso-session.ts) (вход как его видит браузер: путь входа, способ сессии, коды отказов сессии), [audit.ts](../packages/contracts/src/audit.ts), [registration-request.ts](../packages/contracts/src/registration-request.ts), [analytics.ts](../packages/contracts/src/analytics.ts) (общий язык сводной аналитики: разряды работы, счётчики, деньги вилкой)
- Разделы портала: `admin`
- API-маршруты: [users.ts](../apps/api/src/routes/users.ts), [identity-requests.ts](../apps/api/src/routes/identity-requests.ts) (заявки на доступ через единый вход и отвязка учётки), [audit.ts](../apps/api/src/routes/audit.ts), [analytics.ts](../apps/api/src/routes/analytics.ts)
- Остальной API: [audit.ts](../apps/api/src/lib/audit.ts), [sso](../apps/api/src/services/sso) (клиент Admin API Keycloak, сверка группы доступа, связи учёток с единым входом и отзыв доступа; вход — `oidc.ts`, `sign-in.ts`, `login-state.ts`, перепроверка сессии — `recheck.ts`), [oidc.ts](../apps/api/src/routes/oidc.ts) (вход и возврат из su10 вне `/api/v1`), [internal-network.ts](../apps/api/src/lib/internal-network.ts) (стена `/metrics`, `/health/*`, `/internal/*` по подсети), [user-audit-diff.ts](../apps/api/src/services/user-audit-diff.ts), [analytics](../apps/api/src/services/analytics) (слой атомов «модуль × заказчик × день × позиция»: загрузчики трёх модулей, группировки, нарезка периода — считает один раз и для книги, и для ручки `GET /analytics/summary`), [analytics-export.ts](../apps/api/src/services/analytics-export.ts) и [analytics-export-charts.ts](../apps/api/src/services/analytics-export-charts.ts) (семь листов книги и витрина графиков), [readings-admin-export.ts](../apps/api/src/services/readings-admin-export.ts) (книга показаний той же вкладки), [xlsx.ts](../apps/api/src/lib/xlsx.ts) (писатель книг: числа, стили, сводная, графики)
- Web: [UsersTab.tsx](../apps/web/src/pages/admin/UsersTab.tsx) (композиция),
  [user-account-registry](../apps/web/src/widgets/user-account-registry),
  [user-audit](../apps/web/src/widgets/user-audit),
  [user-account-editor](../apps/web/src/features/user-account-editor),
  [user-account-lifecycle](../apps/web/src/features/user-account-lifecycle),
  [user-account](../apps/web/src/entities/user-account), [analytics](../apps/web/src/entities/analytics);
  вкладка «Заявки на доступ» (единый вход su10) — [IdentityRequestsTab.tsx](../apps/web/src/pages/admin/IdentityRequestsTab.tsx) (композиция; бейдж — `IdentityRequestsTabLabel.tsx`),
  [identity-request-registry](../apps/web/src/widgets/identity-request-registry),
  [identity-request-actions](../apps/web/src/features/identity-request-actions) (создать, привязать, отклонить),
  [identity-unlink](../apps/web/src/features/identity-unlink) (отвязка учётки; окно — `IdentityUnlinkConfirm.tsx`),
  [identity-request](../apps/web/src/entities/identity-request), [user-identity](../apps/web/src/entities/user-identity) (связь учётки с единым входом в «Пользователях»);
  реестр выгрузок — [ExportsTab.tsx](../apps/web/src/pages/admin/ExportsTab.tsx), одна вкладка на все книги
- Тесты: `users-*.db.test.ts`, `sso-*.db.test.ts`, `kc-admin.test.ts`, `user-audit*.db.test.ts`, `audit-*.db.test.ts`, `analytics-*.test.ts`, `analytics-facts-*.db.test.ts`, `exports-tab.test.tsx`
- Решения: [ADR 0063](adr/0063-user-archive-lifecycle.md), [ADR 0088](adr/0088-user-audit-tab.md), [ADR 0109](adr/0109-user-audit-changes.md), [ADR 0266](adr/0266-su10-sign-in-next-to-the-portal-password.md), [ADR 0180](adr/0180-readings-admin-export.md), [ADR 0182](adr/0182-analytics-summary-export.md)

## Почта и рассылки

- Домен: `почта`
- Источник истины: [module-mail.ts](../packages/contracts/src/module-mail.ts), [mailings.ts](../packages/contracts/src/mailings.ts), [mail-accounts.ts](../packages/contracts/src/mail-accounts.ts)
- Разделы портала: —
- API-маршруты: [admin-mail.ts](../apps/api/src/routes/admin-mail.ts), [admin-mailings.ts](../apps/api/src/routes/admin-mailings.ts), [module-mail.ts](../apps/api/src/routes/module-mail.ts), [internal-mail.ts](../apps/api/src/routes/internal-mail.ts)
- Остальной API: [mail.ts](../apps/api/src/services/mail.ts), [mailings](../apps/api/src/services/mailings)
- Web: [module-mail](../apps/web/src/entities/module-mail)
- Тесты: `mail-*.db.test.ts`, `mailing-*.test.ts`, `*-mail.db.test.ts`
- Решения: [ADR 0075](adr/0075-mailing-schedules.md), [ADR 0093](adr/0093-mailing-window-and-digest-tables.md), [ADR 0111](adr/0111-mailing-permission-audience.md), [ADR 0227](adr/0227-service-request-requester-mail.md)

## Файлы, S3 и распознавание талонов

- Домен: `файлы-и-распознавание`
- Источник истины: [files.ts](../packages/contracts/src/files.ts), [waste-ticket-audit.ts](../packages/contracts/src/waste-ticket-audit.ts)
- Разделы портала: —
- API-маршруты: [files.ts](../apps/api/src/routes/files.ts), [ticket-audit.ts](../apps/api/src/routes/ticket-audit.ts)
- Остальной API: [s3.ts](../apps/api/src/lib/s3.ts), [request-files.ts](../apps/api/src/services/request-files.ts), [ticket-ocr](../apps/worker/src/ticket-ocr)
- Web: [ticket-audit](../apps/web/src/features/ticket-audit), [file](../apps/web/src/entities/file) (links and the preview window; `FilePreviewFrame` draws PDF pages with pdf.js only when a screen asks for it — today the mechanization lessor invoice, ADR 0248)
- Тесты: `*-file-access.db.test.ts`, `ticket-*.db.test.ts`
- Решения: [ADR 0114](adr/0114-waste-ticket-recognition.md), [ADR 0137](adr/0137-waste-ticket-audit-observations.md)

## Каркас портала: разделы, списки, окна

- Домен: `каркас-портала`
- Источник истины: [portal-sections.ts](../packages/contracts/src/portal-sections.ts), [links.ts](../packages/contracts/src/links.ts)
- Разделы портала: —
- API-маршруты: —
- Остальной API: —
- Web: [layout](../apps/web/src/app/layout), [ui](../apps/web/src/shared/ui), [App.tsx](../apps/web/src/App.tsx),
  [AsyncContent](../apps/web/src/shared/ui/AsyncContent.tsx), [useVersionCheck](../apps/web/src/shared/lib/useVersionCheck.ts),
  [app-update-banner](../apps/web/src/widgets/app-update-banner),
  query freshness and list loading: [query.ts](../apps/web/src/shared/config/query.ts),
  [query.tsx](../apps/web/src/app/providers/query.tsx),
  [listQueryOptions.ts](../apps/web/src/shared/api/listQueryOptions.ts),
  [useDeferredOptions.ts](../apps/web/src/shared/lib/useDeferredOptions.ts),
  request drafts and create retries: [localFormDraftStore.ts](../apps/web/src/shared/lib/localFormDraftStore.ts),
  [useLocalFormDraft.tsx](../apps/web/src/shared/lib/useLocalFormDraft.tsx),
  [LocalFormDraftNotice.tsx](../apps/web/src/shared/ui/LocalFormDraftNotice.tsx),
  [request-create-attempt.ts](../apps/api/src/services/request-create-attempt.ts)
- Тесты: `boundaries.test.ts`, `portal-sections.test.ts`, `chunk-recovery.test.tsx`, `app-update-banner.test.tsx`, `*-list.test.tsx`
- Решения: [ADR 0030](adr/0030-responsive-layout.md), [ADR 0121](adr/0121-portal-sections-registry.md), [ADR 0136](adr/0136-select-popup-width.md), [ADR 0222](adr/0222-frontend-query-freshness-and-render.md), [ADR 0228](adr/0228-frontend-architecture.md), [ADR 0230](adr/0230-request-local-drafts.md), [ADR 0231](adr/0231-request-create-receipts.md)

## Схема, миграции и выкат

- Домен: `схема-и-выкат`
- Текущее состояние: [database-schema.md](../docs/database-schema.md)
- Источник истины: [schema.ts](../apps/api/src/db/schema.ts), [drizzle](../apps/api/drizzle), [releases.ts](../packages/contracts/src/releases.ts)
- Разделы портала: —
- API-маршруты: [health.ts](../apps/api/src/routes/health.ts), [releases.ts](../apps/api/src/routes/releases.ts)
- Остальной API: [maintenance.ts](../apps/api/src/lib/maintenance.ts), [client-floor.ts](../apps/api/src/lib/client-floor.ts) (the client floor a release requires; asked by the API at startup and by `deploy-auto` before migrations), [bounded-pool.ts](../apps/api/src/db/bounded-pool.ts) and [readiness-watch.ts](../apps/api/src/lib/readiness-watch.ts) (pool deadlines and the exits that hand a stuck process to Docker; the worker's copy is [db-pool.ts](../apps/worker/src/db-pool.ts)), [scripts](../apps/api/scripts)
- Web: [release](../apps/web/src/entities/release)
- Тесты: `releases-*.db.test.ts`, `maintenance-*.db.test.ts`, `migrations-*.db.test.ts`
- Решения: [ADR 0077](adr/0077-release-notes.md), [ADR 0113](adr/0113-role-migration-prepare.md), [ADR 0157](adr/0157-maintenance-mode.md), [ADR 0226](adr/0226-client-floor-seven-and-deploy-preflight.md), [ADR 0233](adr/0233-database-pool-deadlines-and-self-restart.md)

## Ворота качества и проверки документации

- Домен: `качество`
- Источник истины: [check.mjs](../scripts/check.mjs), [check-docs.mjs](../scripts/check-docs.mjs), [quality.mjs](../apps/web/scripts/quality.mjs),
  [bundle-size.mjs](../apps/web/scripts/bundle-size.mjs), [bundle-budget.json](../apps/web/bundle-budget.json)
- Замер загрузки: entry + page + выбранная вкладка (для вложенной — также родитель); отчёт маршрута берёт максимальный реальный первый экран, не пустую оболочку.
- Разделы портала: —
- API-маршруты: —
- Остальной API: —
- Web: [scripts](../apps/web/scripts)
- Тесты: `pnpm check`, `pnpm check:db`, `pnpm check:docs`, `pnpm test:docs`, `bundle-size.test.ts`
- Решения: [ADR 0147](adr/0147-quality-gates.md), [ADR 0224](adr/0224-codebase-maintenance-framework.md), [ADR 0225](adr/0225-lint-policy.md), [ADR 0228](adr/0228-frontend-architecture.md)

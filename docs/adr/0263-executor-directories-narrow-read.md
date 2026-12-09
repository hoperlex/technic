# ADR 0263. External executors read the directories only as far as their work needs

- Статус: Реализовано (07.12.2026), release 0.1.150.0263; not deployed
- Домены: доступ, справочники
- Изменяет: [ADR 0038](0038-executor-permissions-by-counterparty-type.md) — decision 2 (the
  executor role keeps "the common part — reading the directories"): the role's base set
  (`directories.read`) is empty now, and every executor right, the narrow directory read included,
  comes from the counterparty type; [ADR 0248](0248-mechanization-lessor-receipt.md) — the
  consequence "the executor role's base `directories.read` opens the directories to the
  mechanization lessor as to every executor" (O16): the lessor reads them by the general rule of
  this decision; [ADR 0111](0111-mailing-permission-audience.md) — decision 10 ("a schedule may be
  addressed by every permission of the dictionary"): the narrow directory read is the first
  exception (decision 9 here); [ADR 0106](0106-assignable-permission-grants.md) — decision 1 (no
  subtraction of rights) and invariant 5 of decision 6 (the grant-scope matrix was a barrier at
  assignment only): for an external executor the matrix now also decides at runtime what its
  existing sets give (decision 8 here), the cell `directories × counterparty` is `forbidden`, and
  the narrow read joins `NON_GRANTABLE_PERMISSIONS`
- Развивает: [ADR 0021](0021-permissions-model.md) (the directories module is closed by reading; the
  narrow read is a second reading right of it)
- Связано: [ADR 0010](0010-counterparties.md) (counterparties, waste operators on a site),
  [ADR 0026](0026-waste-price-by-operator.md) (the price lookup by operator),
  [ADR 0102](0102-driver-cabinet.md) (the driver, the other role without `directories.read`),
  [ADR 0077](0077-release-notes.md) (the release entry)
- План: [mechanization-lessor-receipt-plan.md](../mechanization-lessor-receipt-plan.md), owner answer
  O16 (03.11.2026: narrow for all executors, a separate card); the scope answered by the owner's
  survey of 04.12.2026 (Q1–Q7) and the answers of 07.12.2026
- Миграции: none (no data migration, by owner decision); the release entry is the release migration
  of release 0.1.150.0263, shared with ADR 0262
- Область: contracts — [permissions.ts](../../packages/contracts/src/permissions.ts),
  [permission-catalog.ts](../../packages/contracts/src/permission-catalog.ts),
  [grant-scope.ts](../../packages/contracts/src/grant-scope.ts),
  [mailings.ts](../../packages/contracts/src/mailings.ts),
  [mailing-addressable.ts](../../packages/contracts/src/mailing-addressable.ts); api —
  [access-manifest.ts](../../apps/api/src/lib/access-manifest.ts),
  [access.ts](../../apps/api/src/lib/access.ts), routes `counterparties`, `objects`, `departments`,
  `container-types`, `vehicle-classifications`, `vehicles`, `waste-tariffs`; web — the account
  window ([userGrantsModel.ts](../../apps/web/src/features/user-account-editor/model/userGrantsModel.ts));
  operator step — [runbook.md](../runbook.md); tests —
  [executor-directories-scope.db.test.ts](../../apps/api/test/executor-directories-scope.db.test.ts)

## Context

The executor role (`operator`) carried one base right, `directories.read`. It opened every directory
door to every executor account — waste operator, vehicle lessor, mechanization lessor, service
company: all counterparties with INN, e-mail and internal comments, the waste price list of every
operator, the whole fleet with each rental's lessor, warehouses, every vehicle dictionary. The owner
accepted it for the mechanization lessor's release (O16, 03.11.2026) and ordered the narrowing for
all executors as a separate task; the survey of 04.12.2026 fixed its scope.

What the executors' screens actually read was traced before the change (web call sites in the test
file): sites and departments in every kind's filters, the names of its own type in two filters
(the service company's «Сервис», the lessor journal's lessor list), container types and the own
price lookup for the waste operator, the vehicle classification and the fleet for the vehicle
lessor. The mechanization lessor's page reads no directory at all.

## Decision

1. **The role grants nothing.** `ROLE_PERMISSIONS.operator` is empty; the narrow read comes from the
   counterparty type with the module rights (`COUNTERPARTY_TYPE_PERMISSIONS`).
2. **A narrow reading right, `directories.readLimited`**, in the set of every type with accounts.
   It opens three lists, each shaped in the handler for a reader without `directories.read`:
   - counterparties (Q1): only the executor's own type. The DTO keeps its shape: id, name, type,
     `isActive` and the timestamps (`createdAt`, `updatedAt`, `deletedAt`) stay — the timestamps are
     accepted as they are — while INN, e-mail, comment, synonyms and site links are emptied; search
     by name only, and a sort by a hidden field falls back to the name order;
   - sites (Q2): all, without the waste operators serving each;
   - departments (Q3, owner answer of 07.12.2026): all, by code and name only. The answer carries
     `heads: []` and `objects: []` and the handler does not load them: a head is a named employee,
     the sites are the company's own addresses, and no executor screen draws either (the filters
     take id, code and name; the site suggestions of the vehicle request form belong to requesters).
3. **Module dictionaries open by the module's own read**, as an alternative to `directories.read`:
   container types and the price lookup by `wasteRequests.read` — the lookup refused (403) unless
   it names the caller's own operator (Q5); the vehicle classification and the fleet by
   `vehicleRequests.read` — the fleet narrowed to the lessor's own vehicles (Q4). Nobody but an
   executor holds a module read without `directories.read`.
4. **Every other directory door answers an executor 403**: counterparty by id and name resolution,
   warehouses, waste types, the price list (Q5), vehicle kinds, types, specs, categories, models,
   trailers, mechanization models, fuel norms. No executor screen calls them.
5. **The mechanization lessor follows the same rule** (Q6): no separate closure.
6. **The narrowing is keyed on the absence of `directories.read`, not on the role**
   (`readsDirectoriesNarrowly`): whoever enters a narrowed door without the full right gets the
   shaped answer.
7. **No set gives the full read back**: the grant-scope cell `directories × counterparty` is
   `forbidden` (Q7), and the narrow read itself is not grantable — it comes from the type only
   (`NON_GRANTABLE_PERMISSIONS`, owner answer of 07.12.2026).
8. **For an external executor account, a set permission the grant-scope matrix forbids does not
   apply — in every module, not only the directories** (owner answers of 07.12.2026). The matrix
   was a barrier at assignment only; it now also decides what an executor's existing sets give.
   A `forbidden` cell on the counterparty axis means the module has no counterparty predicate, so
   a set permission there opens company-wide data to an outside organization — the leak this
   decision closes in the directories, in any module. Today the counterparty axis is `forbidden` in
   fourteen modules: directories, drivers, waybills, mechanization, office-equipment directory,
   garage, driver cabinet, vehicle readings, vehicle maintenance, archive and rollbacks, files,
   manuals, analytics, administration — 52 permissions, 45 of them grantable. It is `scoped` in the
   four request modules an executor works in (waste, vehicle orders, weekly orders, service
   requests), and set permissions there still apply.

   **What an executor relying on a pre-matrix set loses:** every permission that set gave him in
   those fourteen modules — the full directory read (counterparties with INN and e-mail, the price
   list, the fleet), driver cards, the waybill journal, the garage, readings, maintenance, archive,
   files, analytics, administrative rights. He keeps what his counterparty type gives (his request
   module and the narrow directory read) and what the set gives in the four request modules. The
   assignment rows stay in the registry; they simply give him nothing the matrix bars. Internal
   roles keep every set permission.

   One predicate in the contracts (`setPermissionApplies`) and one SQL condition built from it
   (`setPermissionAppliesSql`) in every query that computes set permissions: the principal, the
   account list, the recount after a set edit, the mailing audience, the role-migration check. Its
   TypeScript twin over a list (`appliedSetPermissions`) cuts the composition wherever a subject is
   rebuilt from a set instead of read from the database: the revoke and assignment previews, the
   barriers of an operation, the edited set's own contribution and the account form's "will be
   added" line. `can`, the session's permission list, the access fingerprint, the previews and
   mailing audiences therefore agree. (The role-migration check carries the condition for symmetry
   only: every migration target is an internal role, so it cannot drop anything there.)

9. **A mailing is not addressed by the narrow read** — the first exception to ADR 0111's rule that
   the form offers every permission of the dictionary (owner answer of 07.12.2026). Every external
   executor account holds `directories.readLimited`, so one address would reach every waste
   operator, lessor and service company at once; a digest is written for the company's own people.
   One predicate in the contracts (`isMailingAddressable`, list `MAILING_NON_ADDRESSABLE_PERMISSIONS`):
   the form's picker offers only addressable permissions, and the server refuses the rest in a
   schedule body (create and update) and in the candidates query. No stored schedule can hold it:
   the permission is new and was never addressable.

## Consequences

- **A set from before the ban that mixes the executor role with a forbidden permission cannot be
  edited until the administrator removes that role or that permission.** Barrier 3 of
  `checkComposition` runs on the stored composition when the body omits it, so even a rename of
  such a set answers 400 (`module_forbidden_for_axis`). Nothing is lost for the executor — the
  permission is dropped at runtime anyway, while the set's permissions in the four request modules
  (waste, vehicle orders, weekly orders, service requests) keep acting. The edit that removes the
  executor role or the forbidden permissions passes; a set needed by both sides is split instead (an
  executor copy carrying only the four modules' permissions, assigned before the role is removed
  from the original), because removing the role alone would take those four modules' rights from
  the executors holding it. The operator step is in `docs/runbook.md` («Старый набор
  исполнителя»); no data migration, by owner decision. The account window does not offer such a set
  to an executor for a new assignment (the same barrier-3 check, disabled with the server's
  reason) and its hint lists only what acts for the chosen role.
- An open tab of the previous bundle keeps working: every read an executor screen makes is still
  answered (the screen-read cases of the test), with less in it. The hidden lessor list of the
  vehicle journal (`VehicleRequestHistory.tsx`) now loads names of the lessor's own type only.
- The vehicle lessor's vehicle-change window lists its own vehicles only — the swap it may do is to
  another vehicle of its own.
- No prod probe and no data migration are needed before the release: whatever sets the database
  holds, decision 8 drops for an executor what the matrix forbids him, so a legacy set with
  `directories.read` cannot bring the full read back. The assignment rows stay, and the registry
  of assignments still shows them; they simply give the executor nothing the matrix bars.
- Executors drop out of mailings addressed by `directories.read` (owner answer of 07.12.2026: they
  do not need them); a role digest still reaches a vehicle lessor addressed by
  `vehicleRequests.read`. The form's recipient count and the scheduler use one function
  (`permissionAudienceWhere`), so the form shows the audience the mail will have. The form offers
  the whole dictionary except `directories.readLimited` (decision 9).
- The dictionary has 88 rights, 81 of them grantable and 87 addressable by a mailing; the executor
  role holds 0.

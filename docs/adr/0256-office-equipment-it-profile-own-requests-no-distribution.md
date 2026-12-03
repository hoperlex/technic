# ADR 0256. The IT profile of office equipment: only its own requests, no distribution («Профиль ИТ оргтехники: только назначенные заявки, без распределения»)

- Статус: Принято (02.12.2026) — owner decision of the survey on the customer remarks of 02.12.2026
  (row «Executor visibility»); implemented in the first wave of those remarks, stream 1Д. The release
  entry belongs to the wave's integration
- Домены: оргтехника, доступ, схема-и-выкат
- Изменяет: [ADR 0179](0179-service-request-free-estimate-and-executor-scope.md) — decision 3 (the
  third branch of the executor scope loses the removed-from term), decision 4 (the «two scopes» are
  equal for the executor profile, the action scope stays as a second guard), decision 5 (the trace
  is written but no longer read) and the consequence «the right to distribute stays with the IT set
  but works only on its own»: the right is gone;
  [ADR 0106](0106-assignable-permission-grants.md) — the composition of the system set
  `office_equipment_it_approver` loses one right;
  [ADR 0174](0174-service-request-internal-repair-without-estimate.md) — stage Э5 (the IT cancel):
  its findings that the IT service «takes another's request by assignment» and that the arc
  `in_work → new` comes to it through the right to assign no longer hold — the IT profile cannot
  assign and holds no such arc; the cancel right itself and the per-target question of
  `holdsServiceStatusRight` stay;
  [ADR 0161](0161-service-request-quick-status-change.md) — the addendum on the second divergence of
  the completeness guard: the sentence «у сисадмина остаётся «Изменить исполнителей»» is no longer
  true (the IT profile has no assignment item), while the rule it states — an item asks the right of
  its own door, not only the corridor arc — stays
- Связано: [ADR 0174](0174-service-request-internal-repair-without-estimate.md) (the IT cancel, which
  stays), [ADR 0162](0162-service-request-actions-single-entry.md) (one predicate for the menu and the
  door), [ADR 0257](0257-service-request-led-by-hand.md) (the work started by hand — «Ведение» only)
- Миграции: one — [0435_office_equipment_it_drop_assign.sql](../../apps/api/drizzle/0435_office_equipment_it_drop_assign.sql)
- Область: контракты —
  [permissions.ts](../../packages/contracts/src/permissions.ts) (the IT line of
  `ROLE_ADDON_PERMISSIONS`); сервер —
  [access.ts](../../apps/api/src/lib/access.ts) (`executorScopeVisibilityWhere`,
  `assertVisibleUnderExecutorScope`, `ServiceRequestExecutorFacts`),
  [service-requests.ts](../../apps/api/src/routes/service-requests.ts) (`executorFactsOf`); portal —
  only comments and the portal test fixtures: every assignment surface of the portal already asks
  `can('serviceRequests.assign')` or the contract predicates, so it follows the right; tests —
  [scope, db](../../apps/api/test/service-executor-scope.db.test.ts),
  [migration, db](../../apps/api/test/service-it-assign-drop.db.test.ts),
  [profiles, db](../../apps/api/test/office-equipment-profiles.db.test.ts),
  [corridors](../../apps/api/test/service-corridors.test.ts),
  [matrix](../../apps/api/test/access-matrix.test.ts),
  [permissions](../../apps/api/test/permissions.test.ts)

## Context

After the executor scope was switched on (migration `0370`, owner decision S-12 of 12.10.2026) the
system administrator of the office-equipment module — the holder of `office_equipment_it_approver`,
usually together with `office_equipment_executor` — saw three kinds of requests: assigned to them,
authored by them, and **the ones they had been taken off** (the removed-from trace of ADR 0179). They
could also assign and reassign executors, themselves included.

The customer's remarks of 02.12.2026 ask for the opposite: an executor sees only their own. The
owner's survey answer: **finish the IT narrowing — drop the removed-from trace, take
`serviceRequests.assign` off the IT set; the distribution is done only by «Ведение» and the
administrator.** The owner also checks, on prod, the accounts of the people who complained for an
extra «Ведение» grant or the administrator role — a person who both distributes and works is a
different account profile, not this one.

## Decision

**1. The third branch of the scope is "assigned ∨ authored".** `executorScopeVisibilityWhere` (the
list and every counter built on it) and `assertVisibleUnderExecutorScope` (the card, history,
discussion, files, every mutating entry) lose the third term, the removed-from trace. The branch
applies to everybody `actsAsServiceExecutorOnly` names — the holder of the IT set, of the executor
set or of both, who is neither «Ведение» nor the administrator — so the executor-only holder gets
the same narrowing. The refusal text names the rule: «Исполнитель работает со своими заявками:
назначенными ему и заведёнными им самим».

**2. The trace table stays and is still written.** `service_request_past_executors` keeps being
filled on all four removal paths; no scope reads it. Dropping the writes was rejected: a row per
removal is cheap, it keeps the record of who led a request (the audit stores names, not ids), and
it keeps the read term one line away — the backfill that would otherwise be needed to bring it back
is impossible, because old assignment rows are deleted physically. `wasNamedExecutor` left
`ServiceRequestExecutorFacts` with its only reader.

**3. `serviceRequests.assign` leaves the IT set.** In code it is the IT line of
`ROLE_ADDON_PERMISSIONS` (the declaration the catalog guard test compares the database with); in the
database it is migration `0435`. The right stays in the dictionary, in the administrator's matrix and
in «Ведение»; a set assembled by hand may hold it (ADR 0106) and is not touched.

**4. What goes with the right, deliberately, for the IT profile only.** Everything below asks
`serviceRequests.assign` and follows it without a code change; «Ведение» and the administrator keep
all of it, except the dispute row, which ADR 0257 removed from everybody:

| Surface                                                                    | Before                                                                                                                                                                                        | Now, IT profile                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUT /:id/executors` (assign, reassign, assign oneself)                    | allowed on its scope                                                                                                                                                                          | 403 at the route guard                                                                                                                                                                                                             |
| `GET /executor-candidates`                                                 | allowed                                                                                                                                                                                       | 403                                                                                                                                                                                                                                |
| bulk operation «assign»                                                    | allowed                                                                                                                                                                                       | 403; the bulk mode itself stays open through hold and cancel                                                                                                                                                                       |
| estimate-exemption disputes: open and resolve                              | allowed                                                                                                                                                                                       | gone for everyone, not for IT alone (ADR 0257: `canOpenServiceEstimateDispute` and `canResolveServiceEstimateDispute` answer «no» to every subject, the doors answer 422), so «Ведение» and the administrator do not keep this row |
| «Ждут меня», side `operator` (`isWaitingOn` falls back to `has('assign')`) | the queue of requests waiting for distribution                                                                                                                                                | empty; the executor sides come from the assignment join                                                                                                                                                                            |
| coordinator hints and notes (`canCoordinateServiceRequests`)               | shown                                                                                                                                                                                         | hidden, as for any executor                                                                                                                                                                                                        |
| corridor arc «В работе» → «Новая» (the `assign` arc)                       | listed by the corridor but already refused to the IT profile by the status door (`holdsServiceStatusRight` asks `serviceRequests.status` for every target but «Отменена»), so never reachable | no longer listed; nothing changes in effect. The executor's own refusal of an assignment is a different door, works only from «Новая» and stays                                                                                    |
| the assignment buttons and menu items of the portal                        | shown                                                                                                                                                                                         | gone, because they ask the same right                                                                                                                                                                                              |

**5. What stays for the IT profile.** The hold (`serviceRequests.hold`) and the cancel
(`serviceRequests.cancel`) of its own requests, the work as an executor on an assignment (the second
set), the money view, the move of a unit and the device mail queue, the creation of requests with and
without a unit. «Ведение» and the administrator are unchanged.

**6. The action scope stays as a second guard.** `assertServiceRequestActionable` and the contract
predicate `canActOnServiceRequest` (the portal's first factor for every mutation) keep their rule
"assigned ∨ author". For the executor profile reading and acting now coincide, so the guard answers
differently from the read scope only if a reading term is ever added back — which is exactly the case
it exists for (the trace was one; restoring from the archive is the door that asks it directly). The
portal keeps it for cards already open in a tab when the person is taken off.

## Compatibility and the order of the roll-out

- **Migration while the old release serves.** The database rows are only one of the sources of a
  principal's rights. The IT set is also a system add-on: the server derives the add-ons from the set
  codes (`systemAddonsOf` in `loadPrincipal`), and `can()` reads an add-on's rights from the contracts
  compiled into the running release (`ROLE_ADDON_PERMISSION_SETS`), where the released IT add-on still
  lists `assign`. So from the commit of `0435` until the restart the old server answers the assignment
  routes exactly as before (200 where it was 200); the migration widens nothing and breaks nothing.
  The refusal appears with the new code, whose add-on no longer lists the right: a 403 of the route
  guard, never an unhandled error. The old read scope (with the trace) stays in force until the
  restart as well.
- **Open tabs.** The `auth_version` bump (the technique of `0370`) covers only the database source of
  the right, and it is committed before the restart: the tab's next request gets 401, the silent
  refresh is answered by the OLD server, whose add-on source still lists `assign`, so the refreshed
  list still carries it. There is no second bump after the restart. A tab therefore keeps drawing the
  assignment menu item until its access token expires (`ACCESS_TOKEN_TTL_SECONDS`, 900 s by default)
  and the next refresh is answered by the new server; a click in that gap gets a 403. The lag is a
  menu that outlives the right by at most one token lifetime, not a hole in the door: nothing answers
  500 and nothing is widened. The bump is kept as what a catalog edit of a set's rights does
  everywhere else and is not to be read as "the tabs have the new list from the migration on". Only
  the holders of this set are raised, not every account (`POST /auth/refresh` is limited to 10 per
  minute per client address); a holder who also holds «Ведение» pays one refresh for nothing — a
  superset on purpose.
- **Idempotent and guarded.** A rerun changes nothing and logs nobody out. The guard is relative (a
  snapshot before, never a constant size) and stops the release before the restart if the removal did
  something other than it says, in particular if «Ведение» does not hold the right any more. The live
  server keeps committing under READ COMMITTED, so a grant or a revoke of a system set that lands
  between the snapshot and the check can make the guard abort the release; the abort rolls the
  transaction back, and the answer is to stop and rerun.
- **Code and database in the same release.** The catalog guard test
  (`grants-catalog.db.test.ts`) compares the database with `ROLE_ADDON_PERMISSIONS`; the two travel
  together.
- **Emergency off** of the scope key still returns today's wide read scope for everybody, the IT set
  included (the key is read first, the map second); it does not give the assignment right back.
  Rolling back this decision is the reverse `INSERT` of the row plus the contracts, as the migration
  states.

## Consequences

- An IT-only holder no longer sees a request after it is reassigned: the list, the card, the history,
  the discussion and the files close at once. The discussion's side `it` is held by the set code, but
  nobody reaches the discussion of a request they cannot read.
- A sysadmin who started work by mistake can no longer undo it alone. The executor's refusal
  (`PATCH /:id/decline`) works only from «Новая», the status door never gave the IT profile the way
  back to «Новая», and reassignment, which used to be the undo, left with the right: now it takes
  «Ведение» or the administrator.
- Nobody on the IT side can take a foreign request. A request that waits in «Новая» for distribution
  waits for «Ведение» or the administrator, and the owner's check of the complaining accounts is what
  makes sure such a person exists on each site.
- The catalog screen's description of the set is rewritten by the migration: it promised «Ведение»-like
  coordination ("sees the requests of all sites", "assigns executors, itself included").
- The portal's `canActOnServiceRequest` is unchanged and keeps working; its tests carry a hand-built
  `assign` grant so that they still prove the action scope and not the missing right.

## Not done

- **The company-wide `serviceRequests` scope of the IT grant** (`GRANT_MODULE_WIDE_SCOPE`,
  `ADDON_MODULE_WIDE_SCOPE`) is not dropped. With the key on the map is not read for requests, so the
  narrowing holds; with the key off, the emergency off, the IT set sees the company again — by design
  of the rollback lever of ADR 0179. Dropping the map is release B of that ADR: eight db test files
  pin the key off and expect the company-wide view (`pinExecutorScopeOff`), so it is a change of its
  own with a guard "the key is on", not a hardening line of this stream.
- **The writes of the trace table** and the table itself — see decision 2.
- **Prod accounts.** Which of the complaining people need an extra «Ведение» grant or the
  administrator role is the owner's check; the code does not infer it.

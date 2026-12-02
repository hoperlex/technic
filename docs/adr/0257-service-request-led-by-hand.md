# ADR 0257. Leading an office-equipment request by hand: «Решена» from open statuses, no estimates, no closing documents («Ведение заявки оргтехники вручную: «Решена» из открытых статусов, без смет и закрывающих документов»)

- Статус: Принято (02.12.2026). Section 1 (the corridor and «Решена») is implemented on branch
  `orgtech-1e1` of the first wave of customer remarks; sections 2 (the gates) and 3 (the portal) are
  added by the next two streams of the same chain and are marked below as not yet written. The
  release entry belongs to the wave's integration
- Домены: оргтехника, доступ
- Изменяет: [ADR 0145](0145-office-equipment-cycle-simplification.md) — decision 4, the executor's
  arc «Принять в работу»: «Ведение» now makes it too, for an assigned request (decision 6 below);
  [ADR 0174](0174-service-request-internal-repair-without-estimate.md) — decision Р3, the closing of
  an internal repair by the executor is no longer the only way into «Решена» (decision 2 below);
  [ADR 0232](0232-service-request-forced-completion-without-document.md) — the operator's explicit
  override of the closing-document gate loses its reason: the operator closes through «Решена»
  without any document, with a reason (decision 2; the override itself is removed by section 2 and
  section 3); [ADR 0161](0161-service-request-quick-status-change.md) — the action set the status
  tag is built from gains two items, «В работу» and «Решена», for the profile of «Ведение»
  (decisions 2 and 6; the portal half is section 3). The release **narrows** the customer's wording
  «from any status» to the three open ones — the owner's decision of 02.12.2026
- Связано: [ADR 0133](0133-service-request-unified-cycle.md) (the invariant «a working request has
  an executor» and the trigger that holds it), [ADR 0187](0187-service-assignment-keeps-status.md)
  (assignment keeps the status; «Назначена» is derived), [ADR 0252](0252-office-equipment-list-search-and-statuses.md)
  (the derived label «Назначена»), [ADR 0162](0162-service-request-actions-single-entry.md) (one
  predicate for the menu and the door), [ADR 0125](0125-service-request-cycle-changes.md)
- Миграции: one — [0436_service_request_done_without_executor.sql](../../apps/api/drizzle/0436_service_request_done_without_executor.sql),
  a relaxation of the executor-present function
- Область: контракты —
  [service-requests.ts](../../packages/contracts/src/service-requests.ts)
  (`canResolveServiceRequest`, `resolveServiceRequestSchema`, `SERVICE_OPERATOR_START_TRANSITIONS`,
  the operator branch of `canStartServiceWork`, `serviceRollbackFits`, `SERVICE_ADMIN_ROLLBACKS`); API —
  [service-requests.ts](../../apps/api/src/routes/service-requests.ts) (`PATCH /:id/resolve`, the
  rollback branch of `PATCH /:id/status`, `PATCH /:id/rework`, the backstop of `applyTransition`), [access-manifest.ts](../../apps/api/src/lib/access-manifest.ts),
  [service-access-manifest.ts](../../apps/api/src/lib/service-access-manifest.ts); tests —
  [resolve, db](../../apps/api/test/service-request-resolve.db.test.ts),
  [corridors](../../apps/api/test/service-corridors.test.ts),
  [flow, db](../../apps/api/test/service-request-flow.db.test.ts)

## Context

The customer's remarks of 02.12.2026 (items 5 and 8) describe the cycle the people actually live: the
service writes by email, nobody opens a card in the portal, and the operator moves the statuses for
them. The portal still demands the opposite — an estimate with lines, a closing document, a
completion window with a date, a discount and a document override — and each of those is a place
where a request that was in fact finished cannot be closed. The worst one is an unassigned request:
the work was done somewhere else, nobody was ever assigned, and the only move left was a 500 from the
deferred trigger `service_requests_executor_present` at `COMMIT`.

Three parts follow from that, and each is a section of this decision:

1. **The corridor and «Решена»** — the operator's door into «Решена» and into «В работу» (written).
2. **The gates** — estimates and closing documents leave the cycle (not yet written; stream 1Е-2).
3. **The portal** — the menu, the status tag and the windows follow (not yet written; stream 1Е-3).

## 1. The corridor and «Решена»

### 1. The request is led by hand

«Ведение» (the issued set `office_equipment_operator`) and the administrator move a request through
its statuses themselves. Everything below is the operator's side of that; the executor's own path
(`PATCH /:id/complete` by the assigned person) is untouched here and stays the normal way to close
works from `in_work`.

### 2. «Решена» is a door of its own: `PATCH /:id/resolve`

The body is `{ reason, version }` and nothing else (`resolveServiceRequestSchema`, strict). The
reason is the module's one reason rule (`reasonSchema`: trimmed, three characters at least, a
thousand at most — the same as for a cancel or a hold), and a body of the completion window — a date,
lines, a discount, `forceWithoutDocument` — is a 400, not a half-applied closing.

One predicate answers for the menu and the handler, `canResolveServiceRequest(subject, request)`
([ADR 0162](0162-service-request-actions-single-entry.md)):

- **Who:** `actsAsServiceOperator` — the administrator, or the holder of the code
  `office_equipment_operator`, and never the contractor. The profile is a code, not a sum of rights:
  a hand-built set with `serviceRequests.status` opens nothing here. The route guard is the right
  `serviceRequests.status`, which the contractor holds as well, so the handler asks the side
  **before** it reads the request: the contractor and a holder of the bare right get «это шаг
  ведущего заявку», not a 404 of someone else's request.
- **From where:** `new` — including the one the list calls «Назначена» (a derived label, the status
  is still `new`) — `in_work`, and `on_hold` **held from** `new` or `in_work`. A hold taken from
  «Решена» is a closed request: closing it again would restart the objection window of the
  auto-close (`done_at`) and overwrite the completion date. Closed and cancelled requests go back by
  the administrator's rollback first (`SERVICE_ADMIN_ROLLBACKS`), then are resolved. An archived
  request answers 404 like every changing door, and the predicate says the same.
- **Not an arc of the corridor.** `in_work → done` of the corridor is the executor's move with a
  date, lines and a document. Opening it to the operator would open `PATCH /:id/complete` and
  `PATCH /:id/status` with it. `/status` stays cancel and rollbacks only; the corridor test keeps
  asserting that the operator does not close works.

What the transition writes, in one transaction through `applyTransition`: the status and the
auto-close anchor `done_at` (a real entry into «Решена»); `completed_at` — the Moscow day of the
closing at midnight, the same form as the date an executor chooses (it is never in the future);
the history row `Решена: <причина>`, with the notes below appended; the version; the letter of the
event `service_request_status_changed`; the audit row `serviceRequest.resolve`. The pending wait for
a signature (`estimate_pending_revision` and its source) is cleared in the same patch — it would
hang on a closed request as a raw column; the approval snapshot is not touched, it explains on what
ground the work was done. Leaving a hold clears its three fields by the transition itself.

The answer is `{ request, mail }`, like the status door: the portal tells a closing whose letter did
not go from one whose letter did.

An open dispute about an exemption from the signature is closed by the same transaction, **after**
the transition (the version check is the transition's), with the outcome `keep` and a note in the
history. Cancel closes it with `cancel` because that is what it does; here the exemption stays as it
was and no signature is gathered, which is `keep`. The other outcome, `require_signature`, would
open a wait on a request that was just closed.

### 3. A consumables request from our own shelf closes without moving the shelf

The write-off is a consequence of the executor's completion (`/complete`), not of a closing by hand.
`/resolve` does not write the stock journal, and the history says so in words: «Расходники со склада
этим закрытием не списывались». What was issued earlier by the separate issue mark stays a fact. The
audit row carries `stockUntouched`.

### 4. A request closed without an executor goes back to «Новая», not to work

The invariant «a request in a working status has an executor» is relaxed for the closed statuses
(decision 5), so a request may now be `done` with nobody on it. Its return to `in_work` — the
acceptance rework (`/rework`) and the administrator's rollback (`/status`) — would raise the trigger
at `COMMIT` with a 500, after the history row and the letter were queued, and no door can assign an
executor in between (assignment takes `new` and `in_work` only). The owner's decision is that a
closed request goes back by the administrator's rollback first; for a request nobody was ever given
that rollback needs a target that does not demand an executor. It is `new`, the one open status that
may stand without one, and the **executors choose the target**, not the administrator:

- **Without executors** (no company, no named executors): `done → new`. The administrator gives a
  reason, as for the rework (`serviceStatusChangeRequiresReason`). The transition takes the closing
  back — `completion` of the reset matrix: the completion date, the final total, the performed marks
  of the lines and their warranties — and clears the auto-close anchor `done_at`, so the objection
  window does not run on an open request. The letter is the one of the target status (the service
  event «заявка ждёт разбора»), the same that `cancelled → new` sends: the mail plan is built for the
  status the request enters, not for the arc. The request is an ordinary unassigned «Новая» again —
  it can be assigned, taken into work or resolved a second time.
- **With executors**: `done → in_work`, as before. `done → new` is refused for such a request: it
  would be a second way to do what `in_work` does, and it would leave the assigned people on a
  request the list calls «Назначена». One way back per kind of request.

One predicate says which arc fits, `serviceRollbackFits(from, to, executors)` in the contracts
([ADR 0162](0162-service-request-actions-single-entry.md)); arcs other than the two returns from
`done` always fit. `SERVICE_ADMIN_ROLLBACKS.done` lists both targets (`['in_work', 'new']`), and the
predicate keeps each from the wrong request:

- `PATCH /:id/status` asks it after the right and before the reason, and answers 422 naming the other
  target («Откатите её в «Новую»» / «из «Решена» её возвращают в «В работе»»);
- `PATCH /:id/rework` asks it first and answers 422 «Администратор откатывает её в «Новую»» for a
  request without executors: the rework is a door of the executor's side, which does not roll back;
- `applyTransition` keeps it as a backstop under the row lock, so a door added later cannot reach the
  executor trigger.

`allowedServiceStatusTransitions` and `canTransitionServiceStatus` take the executors row as an
optional last argument and, when given, drop the arc that does not fit. The portal's menu does not
pass it yet — **a note for section 3 (stream 1Е-3):** the menu and `serviceStatusChoices` pass the
row they already build (`serviceActionRow`) so that «Вернуть на доработку» is drawn only for a
request with executors, and the administrator is offered «Откатить в «Новую»» (a reason is required)
for one without. Until then the menu draws the rework for any resolved request and the server answers
422 with the pointer.

### 5. The trigger is relaxed, not removed (the migration of this decision)

`service_request_executor_present` let through `new`, `it_approved` and `cancelled` (by the
effective status, `coalesce(held_from_status, status)`). It now lets through `done` and `accepted`
too. Everything else stays: the signature, the lock order, the two triggers that call it, and the
rule for `in_work` and a hold taken from it.

**Deploy window.** Migrations run while the previous release serves. This is a relaxation: whatever
the old code writes passed the stricter function, and the old code has no way to close a request
without an executor, so nothing newly allowed can appear before the new release is up. The route is
additive; a bundle of contract 8 in an open tab does not know it and does not draw its button.

### 6. «В работу» by hand

`canStartServiceWork` gains the operator's branch: «Ведение» takes an **assigned** `new` request into
work for the people who do not open the portal. The executors are still required — a request nobody
was given is closed by decision 2, not started — and the status is `new` only. The arc is a table of
its own, `SERVICE_OPERATOR_START_TRANSITIONS`, read by `allowedServiceStatusTransitions` through
`actsAsServiceOperator`, and not a line of `SERVICE_OPERATOR_TRANSITIONS`: that table is opened by
the right `serviceRequests.status`, held by the contractor's operator too, and the profile is the
narrower and the truer question. The bulk «Принять в работу» keeps asking for a named assignment
(`assertBulkStartAssignment`): fifty requests taken into work by someone who is the executor of none
is not what this decision asks for.

### 7. Rights plumbing

The route has a row in the permission manifest (`serviceRequests.status`) and in the side manifest
(`side: operator`, `state: canResolveServiceRequest`). `PATCH /:id/start` keeps its row and gains the
second side in words, as the estimate approval has. The tests of rights follow: the corridor test
(the operator takes a request into work and does not close works; three subjects with the right and
without the profile get nothing), the matrix (`/start` now passes the operators, `/resolve` passes
them and not the contractor), the condition run (a synthetic subject with the bare right meets the
handler's side refusal) and the probe of the executor-access suite.

## Consequences and limits

- A request resolved without an executor goes back by the administrator's rollback to «Новая»
  (decision 4); the rework is refused for it with a pointer to that rollback, because there is nobody
  to rework. The rollback is the administrator's (`requests.rollbackStatus`): «Ведение», who resolved
  a request by mistake, asks the administrator. Letting the operator undo his own closing is a right
  to hand out, not a code path, and nothing here does it.
- **Acceptance and the auto-close are not ready for a request resolved with an unsigned estimate
  revision, and this section must not ship without section 2.** `/resolve` clears the pending wait
  for the signature (decision 2), and the estimate routes that could gather it are retired by the same
  wave, so on a contractor repair resolved with an unsigned revision the signature is unreachable.
  Both consumers of the signature still ask for it — `acceptStep` (the approved revision must equal
  the presented one, otherwise 409) and the auto-close condition `ESTIMATE_SIGNED` in
  `internal-service-requests.ts` — so such a request could be neither accepted nor auto-closed. Stream
  1Е-2 of the same release retires the `acceptStep` signature check and the `ESTIMATE_SIGNED`
  condition, together with the contractor's closing-document requirement; that is section 2.
- `permissions.ts` is not touched: the profile code is already in it.

## Not in this section

The estimates and the closing-document requirement (section 2); the portal — the menu item and its
reason field, the status tag, the completion window without the operator's override (section 3).

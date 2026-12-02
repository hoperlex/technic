# ADR 0257. Leading an office-equipment request by hand: «Решена» from open statuses, no estimates, no closing documents («Ведение заявки оргтехники вручную: «Решена» из открытых статусов, без смет и закрывающих документов»)

- Статус: Принято (02.12.2026). Sections 1 (the corridor and «Решена») and 2 (the gates) are
  implemented on branches `orgtech-1e1` and `orgtech-1e2` of the first wave of customer remarks;
  section 3 (the portal) is added by the next stream of the same chain and is marked below as not
  yet written. The release entry belongs to the wave's integration
- Домены: оргтехника, доступ
- Изменяет: [ADR 0145](0145-office-equipment-cycle-simplification.md) — decision 4, the executor's
  arc «Принять в работу»: «Ведение» now makes it too, for an assigned request (decision 6 below);
  [ADR 0174](0174-service-request-internal-repair-without-estimate.md) — decision Р3, the closing of
  an internal repair by the executor is no longer the only way into «Решена» (decision 2 below);
  and decisions Р1, Р4 and Р7: the question «does the request need an estimate» is answered «no» for
  every request, so the switch, the effective wait and the refusal of the estimate doors now stand
  on one false (section 2, decision 1);
  [ADR 0232](0232-service-request-forced-completion-without-document.md) — the operator's explicit
  override of the closing-document gate loses its reason: the operator closes through «Решена»
  without any document, with a reason (decision 2). The server keeps recognising the flag for open
  tabs of contract 8 as a compatibility door (section 2, decision 2); the portal stops drawing it
  (section 3); [ADR 0161](0161-service-request-quick-status-change.md) — the action set the status
  tag is built from gains two items, «В работу» and «Решена», for the profile of «Ведение»
  (decisions 2 and 6; the portal half is section 3). The release **narrows** the customer's wording
  «from any status» to the three open ones — the owner's decision of 02.12.2026;
  [ADR 0179](0179-service-request-free-estimate-and-executor-scope.md) — decisions
  1 and 2: the free estimate input and the «Ведение» breakdown door are closed with the rest of the
  estimate circle; [ADR 0208](0208-service-work-completed-document-flow.md) — decisions 1–6: the
  contractor's «Работы выполнены» and the closing act upload leave the portal;
  [ADR 0183](0183-service-estimate-exemption-and-document-submit.md) — the exemption declaration
  and the signature after a dispute: no declaration, no signature to wait for;
  [ADR 0133](0133-service-request-unified-cycle.md) — the closing-document bar of the transition to
  «Решена» and the signature lock of the acceptance (section 2, decisions 3 and 4)
- Связано: [ADR 0133](0133-service-request-unified-cycle.md) (the invariant «a working request has
  an executor» and the trigger that holds it), [ADR 0187](0187-service-assignment-keeps-status.md)
  (assignment keeps the status; «Назначена» is derived), [ADR 0252](0252-office-equipment-list-search-and-statuses.md)
  (the derived label «Назначена»), [ADR 0162](0162-service-request-actions-single-entry.md) (one
  predicate for the menu and the door), [ADR 0125](0125-service-request-cycle-changes.md)
- Миграции: one — [0436_service_request_done_without_executor.sql](../../apps/api/drizzle/0436_service_request_done_without_executor.sql):
  a relaxation of the executor-present function (section 1) and, as its last statement, the
  release-day stamp of the auto-close threshold (section 2, decision 4)
- Область: контракты —
  [service-requests.ts](../../packages/contracts/src/service-requests.ts)
  (`canResolveServiceRequest`, `resolveServiceRequestSchema`, `SERVICE_OPERATOR_START_TRANSITIONS`,
  the operator branch of `canStartServiceWork`, `serviceRollbackFits`, `SERVICE_ADMIN_ROLLBACKS`); API —
  [service-requests.ts](../../apps/api/src/routes/service-requests.ts) (`PATCH /:id/resolve`, the
  rollback branch of `PATCH /:id/status`, `PATCH /:id/rework`, the backstop of `applyTransition`), [access-manifest.ts](../../apps/api/src/lib/access-manifest.ts),
  [service-access-manifest.ts](../../apps/api/src/lib/service-access-manifest.ts); tests —
  [resolve, db](../../apps/api/test/service-request-resolve.db.test.ts),
  [corridors](../../apps/api/test/service-corridors.test.ts),
  [flow, db](../../apps/api/test/service-request-flow.db.test.ts); section 2 — contracts
  (`serviceRequestNeedsEstimate`, `serviceRequestNeedsClosingDocument`, `ServiceWaitingRequest`,
  the contractor line of [permissions.ts](../../packages/contracts/src/permissions.ts)); API —
  `PATCH /:id/complete`, `acceptStep` and the file doors of
  [service-requests.ts](../../apps/api/src/routes/service-requests.ts), the selection of
  [internal-service-requests.ts](../../apps/api/src/routes/internal-service-requests.ts); the
  portal's [waiting.ts](../../apps/web/src/entities/service-request/model/waiting.ts); tests —
  [gates, db](../../apps/api/test/service-request-gates.db.test.ts),
  [auto-close, db](../../apps/api/test/service-request-auto-close.db.test.ts)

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
2. **The gates** — estimates and closing documents leave the cycle (written).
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
- Section 1 touched no permission: the profile code is already in `permissions.ts`. Section 2 edits
  one line of it (decision 6).

## 2. The gates

### 1. The estimate is one switch: `serviceRequestNeedsEstimate` is always false

The question «does this request need an estimate» used to be answered «yes» for a repair with a
contractor on it, and every part of the estimate circle asked it first. It now answers «no» for every
request, and the whole circle follows from that one line (`packages/contracts/src/service-requests.ts`):

- the predicates of the circle (`canSubmitServiceEstimate`, `canDeclareExemption`,
  `canApproveServiceEstimate`, `canReopenServiceEstimate`, `canOpenServiceEstimateDispute`,
  `canResolveServiceEstimateDispute`) are false for everyone, and so is the estimate kind of the file
  policy (`canAttachServiceFile`). The portal draws no button; nobody can reach a door from a stale
  tab either;
- `serviceRequestHasEffectivePendingEstimate` is false, so the queues stop seeing a wait, and
  `canAssignServiceExecutors` lost its lock «the estimate is pending» (the line is deleted, not only
  satisfied: the predicate is `status` and `serviceRequests.assign` now);
- the doors of the estimate answer **one 422** through `assertEstimateApplies`: «Объём работ в
  портале больше не составляют…», before the side check, for the estimate itself (`PUT /:id/estimate`,
  the breakdown, the submission, the approval, the return to editing) and for the dispute doors. 422
  and not 403 — the right is held, the subject is gone;
- the estimate columns and rows **stay**. The history of what was agreed is not rewritten, the card
  keeps showing it, and a request reassigned to another executor still has its estimate reset by the
  existing rule (`handedOver`), which now also quenches the pending wait of a request that was waiting
  for a signature at the release.

**Requests that were waiting for a signature at the release unblock without a data migration.** They
are unblocked by what stopped reading the column: the waiting side (decision 5), the reassignment lock,
the acceptance (decision 4) and the auto-close (decision 4). Reaching a closing is by acceptance,
auto-acceptance, the executor's plain completion or «Решена» by hand — all four work on such a request.

**An open dispute about an exemption at the release** is the one state left behind a closed door:
its two doors are shut with the circle, and the request is frozen (`on_hold`, kind
`estimate_exemption_dispute`). «Ведение» ends it with «Решена» (the dispute closes with the outcome
`keep`, section 1), with the resume «Возобновить» (the same: outcome `keep`, the request returns to
the status it was held from, and the history and the audit row say that a dispute was closed), or
with a cancel (outcome `cancel`); the auto-close keeps skipping a request with an open dispute
(`NO_OPEN_DISPUTE`), so nothing closes it silently.

The resume used to REFUSE such a request («the decision on the dispute releases it»). That door is
retired with the circle, so the refusal would have left the hold with two exits (the manual closing
and the cancel) and no way back to work. Both closings with `keep` go through one function
(`closeDisputeAsKept`), so the outcome, the author and the time are written alike, and the bulk
resume reaches it through the same step as the single door. The refusal texts that named the retired
exits (the acceptance's «разрешите спор», the estimate file's «верните его в правку») name the exits
that remain. The owner-side check before the
push is `SELECT count(*) FROM service_request_estimate_disputes WHERE state = 'open'`.

**Warranties are no longer derived from estimate rows.** The completion never wrote them for an
internal repair, and now it writes none for a contractor's either: a warranty lived on an estimate
row (`service_request_items.warranty_until`), and a completion has no rows to put a date on. Warranty
dates already written stay, the register of warranties keeps reading them, and a return to work still
clears a request's warranties as before. A request completed after the release enters no register. The
loss is named here instead of being found in a report; keeping warranties without estimate rows
needs a model of its own (the same conclusion as ADR 0174's «внутренняя гарантия — отдельная модель»),
and none is written.

### 2. Completion is a date and a word: `PATCH /:id/complete`

A repair is completed by the plain path, whoever carries it (a contractor or an own employee — the
difference existed only for the money). The handler writes the status, the completion date, quenches
the pending wait with its origin (a request that was waiting for a signature at the release closes like
any other) and leaves the approval snapshot as it was. It writes no total, no discount, no
warranty and no stock movement for a repair.

**Old bodies are accepted.** Bundles of contract 8 stay open in tabs and send what their completion
window of the old pattern assembled: estimate rows, a discount with its reason, consumables,
`forceWithoutDocument`. Refusing them would lose the closing, not a draft. The obsolete content is
**ignored, and the audit row says so** (`ignoredLegacy`: the number of rows, the number of
consumables of a repair, the discount amount, the flag). The discount reason without an amount (Q7 of
the customer's list: the old window left it behind after the checkbox was cleared) is dropped by the
server, not refused, and does not appear in the audit — nothing of it was applied.

**The flag is a compatibility door, not a gate.** `forceWithoutDocument` overrode the closing-document
bar, which no longer exists. The old operator's tab still draws the button, so the door recognises the
same one subject on the same pair (`canForceCompleteServiceWithoutDocument`: holder of
`serviceRequests.status` outside the contractor, a repair with a contractor on it), still asks for the
reason, and writes the history text «Закрыто ведущим заявку. Причина: …». New clients never send it:
the operator closes through `PATCH /:id/resolve`. Remove the door with the client floor of 8.

**A consumables request keeps its warehouse step.** The write-off of the shelf is not an estimate but
the fact of an issue, and it stays in the same transaction as the status (Р5); a request with a
contractor still moves no shelf (Р8). Rows and a discount in its body are ignored like a repair's.

### 3. Closing documents are off

`serviceRequestNeedsClosingDocument` is always false. The completion does not ask for an act or an
invoice; the acceptance never did (Н8); the portal's queue «Ожидаются документы» and the waiting
label «Ждёт документов» have nothing to ask. The server keeps **accepting** `awaitingDocuments=true`
from old tabs and answers it with an **empty** list — the SQL twin of the predicate that is always
«no» (ignoring it would show an old tab every request as «waiting for documents»). A requester still
gets the parameter ignored silently, as before (ADR 0160, decision 9). The bar «the last closing
document of an accepted request is not removed» is gone with the documents it protected. The files
themselves are stored, shown and downloaded exactly as before; only the obligation to have one is
removed.

### 4. Auto-acceptance: the anchor is `done_at`, the signature conditions are gone

The selection of the auto-close (`internal-service-requests.ts`) is now: the request is in «Решена»,
not deleted, has a completion date, has no open dispute, and **`done_at` (the entry into «Решена»)
plus twenty-four hours has passed**. Three terms left it with the gates: «a closing document exists
where it is required» (`NEEDS_DOCUMENT` / `HAS_DOCUMENT`), the window counted from the first
document (`FIRST_DOCUMENT_AT`), and the two signature conditions (`ESTIMATE_SIGNED`,
`NO_DISPUTE_SIGNATURE_PENDING`). The human acceptance lost the same check in the same change
(`acceptStep` no longer asks «approved revision = current revision»), and the two answer alike by
construction: a contractor repair that «Ведение» resolved from `in_work` with an unsigned current
revision can be accepted by the requester or the operator (200) and closes by the timer. Before this
change that request dead-ended: the acceptance answered 409 for the unsigned revision, the signature
could no longer be given, and the auto-close skipped it through `ESTIMATE_SIGNED`. The db case
«a contractor repair with a pending revision, resolved by hand» pins the whole line.

**Requests already in «Решена» at the release get a fresh window from the release day.** Contractor
repairs that reached «Решена» without a document never matured under the old selection; with the bar
gone their `done_at` is long past, and the first run after the deploy would have closed all of them at
once, with no day for the requester to object (the owner's decision of 02.12.2026). The window is
counted from `GREATEST(done_at, auto_close_not_before)`, where the migration of the release has
stamped `auto_close_not_before` with the release day on every request that is in «Решена».

**How the code knows the release day: the migration writes it down.** The last statement of
[0436_service_request_done_without_executor.sql](../../apps/api/drizzle/0436_service_request_done_without_executor.sql)
is `UPDATE service_requests SET auto_close_not_before = now() WHERE status = 'done' AND deleted_at IS
NULL AND (auto_close_not_before IS NULL OR auto_close_not_before < now())`. The release day is the
moment the migration runs — the moment the release reached the database — and it needs no manual
step at the push, which a constant in code would. The column is the one the selection already reads
(`GREATEST(done_at, auto_close_not_before)`), so the selection gained nothing and lost nothing.

An earlier edition of this decision read `_migrations.applied_at` of the same file in the selection
itself (a «release floor»). It was dropped: the API's runtime user is DML-only in production and may
have no right to read the journal (`migration-check.ts` already tolerates exactly that), and a
selection that failed on every run would have stopped the auto-close altogether. A write at
migration time needs no such right and survives a missing grant.

Which rows get the stamp: «Решена», not archived (the selection skips archived ones), with an empty
or already-past threshold; a threshold in the future (a dispute resolved by the old code a minute
before the migration) is later than the release day and stays. A request that enters «Решена» after
the release has an anchor later than the stamp, so the stamp changes nothing for it. A request held
from «Решена» is not touched: it re-enters the status by a real transition on its return and writes
a fresh `done_at`. `version` and `updated_at` are left alone — nothing changes for a person, and an
open card must not meet a conflict of versions.

**Safe for the old release.** The migration runs while the previous server still serves. The old
code reads the same column in the same `GREATEST`, so for it a request simply waits up to a day
longer; it writes the column only through a dispute resolution or a signature, and both overwrite
the stamp with their own later moment. No constraint, trigger or index depends on the column. An
old request that would have matured earlier is delayed by at most a day — the price of one uniform
rule. An archived request that is restored later is not stamped: it matures by its own anchor, as
it did before this release.

The selection and the human acceptance no longer ask the closing-document question, so the SQL/TS
equivalence matrix of that rule lives apart, in
[service-closing-document-matrix.db.test.ts](../../apps/api/test/service-closing-document-matrix.db.test.ts)
(nothing in the server calls the SQL pair now; the matrix keeps the two phrasings from drifting for
whoever needs a document count in a query again). That the acceptance and the auto-close still answer
alike is held by the case «resolved by hand with an unsigned revision» in the gates suite, and the
timing of the selection by
[service-request-auto-close.db.test.ts](../../apps/api/test/service-request-auto-close.db.test.ts),
rewritten for the new terms.

### 5. The waiting side: a contractor-assigned request waits for the operator

The contractor does not work in the portal, so the next step of his request is not his. The second
axis of the queue is no longer «the estimate is pending» (`estimatePending`) but «a contractor is on
the request» (`byContractor`, `service_counterparty_id IS NOT NULL`, mixed assignments included):

| status | own executor | contractor |
| --- | --- | --- |
| `new`, assigned | waits for the executor («Ждёт исполнителя») | waits for the operator, whose step reads «принять в работу» |
| `in_work` | waits for the executor | waits for the operator |

The side `approval` is no longer returned for a live status (it answers only the dead
`estimate_review`, on history rows), and the step label «Вам: решить заявку» is what the operator reads
on a contractor's `in_work`. The label of `new` follows the executors fact, not the side alone:
`serviceStepLabelFor(status, waiting, hasExecutors)` answers «принять в работу» for an assigned `new`
request whoever is waited for, and «назначить исполнителей» only where nobody is assigned — the
operator is the side in both, and the pair «status + side» cannot tell them apart. «Ждёт документов» is removed from the status line of the portal
(`entities/service-request/model/waiting.ts`). The SQL twin (`WAITING_AXES` in the route) is derived
from the same function over all four combinations; the combination «no executors, a contractor» is
unreachable and stays a row only so that the derivation is total.

### 6. The contractor no longer uploads: `serviceRequests.files` leaves the contractor line

The line of the service counterparty in `COUNTERPARTY_TYPE_PERMISSIONS`
(`packages/contracts/src/permissions.ts`) no longer holds `serviceRequests.files`. That right is the
route guard of **both** `POST /:id/files` and `DELETE /:id/files/:fileId`, so upload and removal of
his own files are refused with one change (403); the operator («Ведение») keeps attaching documents,
which is how a mailed act or an invoice reaches the card until the chat attachments (ADR 0254) carry
it. The line is code, not a database grant: a grant-only change would do nothing (the permission table
of the contractor is code), so there is no migration. The matrix `docs/access-model.md`, the matrix
test (`SERVICE_REQUEST_FILE_KEEPERS`) and the profile tests follow. Stream 1Д edits the IT line of the
same file; the hunks do not meet.

## Consequences and limits of section 2

- A request that has an open dispute at the release stays frozen until «Ведение» resolves, resumes or
  cancels it (decision 1); the count is the owner's pre-push check.
- A completion after the release enters no warranty register and writes no total (decisions 1 and 2).
  A report that sums `final_total_amount` sees the old requests only.
- The release-day stamp delays an old request's auto-acceptance by up to a day (decision 4).
- The estimate columns are history. Dropping them is a schema change for a later wave, not this one.
- Deploy window. The only data statement of section 2 is the last one of the migration of section 1
  (decision 4); it writes a column the old server already reads and only makes it wait longer. The
  new server accepts every old body and every old query parameter (decisions 2 and 3); an old
  server never meets the new behaviour. A bundle of contract 8 draws the estimate tabs and the
  document buttons and gets the 422 above, which explains itself; the next reload brings the portal
  of section 3.

## Verification of section 2

The db suite [service-request-gates.db.test.ts](../../apps/api/test/service-request-gates.db.test.ts)
(own database) pins: the contractor's completion without an estimate and a document; the old body and
its audit note; the one 422 of the seven estimate doors; the reassignment of a request that waited for
a signature; the line «resolved by hand with an unsigned revision → accepted (200) → auto-closed after
the window»; the release-day stamp (the real last statement of the migration run on seeded rows: which rows it
stamps and which it leaves, the window it opens, a request that entered «Решена» after it); the
open dispute that still holds the auto-close and the signature wait that no longer does; the waiting
side by the card and by the queue; the empty `awaitingDocuments`; the contractor's 403 on upload and
removal. The suites that drove the retired doors were removed with them (the estimate revisions, the
document submission and completion, the breakdown door, the dispute doors — about 4600 lines);
the closing-document SQL/TS equivalence matrix survives in
[service-closing-document-matrix.db.test.ts](../../apps/api/test/service-closing-document-matrix.db.test.ts),
and the suites that read states the old doors left behind (the basis locks, the warranties in
transitions, the end-to-end flow, the auto-close) write those states by SQL.

## Not in this section

The portal — the menu, the status tag, the completion window without rows and without the operator's
override, the «Расходники» tab read-only, `ServiceAcceptModal` and `ServiceRequestDocuments` without
the contractor's upload (section 3).

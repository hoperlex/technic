# ADR 0259. Highlight of requests on one unit within 30 days — a symmetric rule, on by default

- Статус: Реализовано (02.12.2026), выпуск вместе с блоком второй волны; не выкачено
- Домены: оргтехника
- Изменяет: [ADR 0170](0170-service-request-repeat.md) — decisions 1 (the rule), 3 (the date of the
  window), 6 and 7 (the zero default and the wait for a measurement), 9 (repair only), 10 (the
  index), 11 (the link and the words); decisions 2, 4, 5 and 8 stand
- Связано: [ADR 0139](0139-list-filters-persist.md) (the remembered filter that keeps answering an
  empty list under the switch), [ADR 0160](0160-service-request-audiences.md) (the audience map keeps
  `repeat` visible to all), [ADR 0236](0236-office-equipment-several-open-requests.md) (several open
  requests on a unit are normal — the reason the owner wants them lit),
  [ADR 0077](0077-release-notes.md) (the release entry)
- Миграции: `apps/api/drizzle/0439_service_requests_repeat_idx_neighbours.sql` (the index is
  rebuilt); the release entry is the wave-2 release migration, not this one
- Область: contracts — [service-requests.ts](../../packages/contracts/src/service-requests.ts);
  server — [service-request-repeat.ts](../../apps/api/src/services/service-request-repeat.ts),
  [service-requests.ts](../../apps/api/src/routes/service-requests.ts),
  [config.ts](../../apps/api/src/config.ts), [schema.ts](../../apps/api/src/db/schema.ts),
  [.env.example](../../.env.example); portal —
  [repeat.ts](../../apps/web/src/entities/service-request/model/repeat.ts),
  [RepeatTag.tsx](../../apps/web/src/entities/service-request/ui/RepeatTag.tsx),
  [serviceRequestRepeat.tsx](../../apps/web/src/pages/service/serviceRequestRepeat.tsx), the opt-in
  highlight of [DataTable.tsx](../../apps/web/src/shared/ui/DataTable.tsx) and
  [ListCard.tsx](../../apps/web/src/shared/ui/ListCard.tsx); tests —
  [service-request-repeat.db.test.ts](../../apps/api/test/service-request-repeat.db.test.ts),
  [service-request-repeat.test.tsx](../../apps/web/test/service-request-repeat.test.tsx)

## Context

ADR 0170 built a mark for "this unit was repaired two weeks ago, and here it is again": a request
`R` is a repeat when a CLOSED or cancelled REPAIR of the same unit closed within the window BEHIND it.
It shipped switched off (window zero) until the pilot data gave a threshold.

The customer's remarks of 02.12.2026 (item 7) ask for something else: **highlight requests on one
unit within a month; never block creation**. Since ADR 0236 several open requests on a unit are
allowed, and the office wants to SEE the cluster — two requests filed a week apart for one printer,
whichever is still open and whichever came first. The first version could not show it: it looked
only backwards, only at closed repairs, only from the later request, so the earlier request of a pair
carried nothing, and an open neighbour counted for nothing. The owner chose the following by survey
(the table «Duplicates» of the 02.12.2026 handoff): **both requests of a pair and every request of a
cluster are marked; N is the number of neighbours; the window is 30 days before or after**.

## Decision

1. **The rule is symmetric and kind-blind.** Request `R` has neighbours `P`: another request on the
   SAME unit, of ANY kind, not archived, not cancelled, visible to the reader, whose `created_at`
   lies within `W` days of `R.created_at` — before or after, both borders included. `N` is their
   number. `R` itself is marked only while it is neither cancelled nor archived. The date is
   `created_at` on both sides: the one date every request has and nobody rewrites (the first version
   used `status_changed_at`, which moves with every transition). Filed at 0, 25 and 50 days a cluster
   of three gives 1, 2 and 1: the ends are not neighbours, the middle one has both.
   _Changes ADR 0170 decisions 1, 3 and 9._
2. **The lateral join, the ids-only `VALUES`, `subjectColumn` and the reader's scope stay.** They
   are the reason the mark, the filter and the link cannot part (K3 of ADR 0170): all three consumers
   read the filing date as a database column, and the neighbours are counted in the viewer's own
   scope. The number still equals the length of the list behind the link.
3. **The window is thirty days in the code, zero is still the switch, and the variable has a NEW
   name.** `SERVICE_REQUEST_NEIGHBOUR_WINDOW_DAYS` defaults to
   `SERVICE_REQUEST_REPEAT_WINDOW_DEFAULT_DAYS = 30` (contracts); `0` keeps meaning "the mark is off
   wholly": no field in the answer, an empty filter, no query. The old name
   `SERVICE_REQUEST_REPEAT_WINDOW_DAYS` is retired and **not read**: the old `.env.example` declared
   `=0`, a `prod.env` may be a copy of it, and nobody can check prod from the repository, so reading
   the old name could keep the mark off silently after a release promising no manual step. The
   release therefore needs **no `prod.env` step at all**; a leftover old line is harmless.
   _Changes ADR 0170 decisions 6 and 7: the owner chose the number, so the code no longer waits for
   a variable on every circuit._
4. **The index is rebuilt for the new rule.** The partial index `service_requests_repeat_idx`
   becomes `(office_equipment_id, created_at) WHERE deleted_at IS NULL AND status <> 'cancelled'`:
   equality on the unit, a range on the filing date, and the partial condition is the two kinds of
   row that never count as a neighbour. The query spells the status as a literal, not a bind
   parameter, so the planner can prove that the query implies the predicate even in a generic plan.
   The excluded status is a contracts constant (`SERVICE_REQUEST_REPEAT_EXCLUDED_STATUS`); a change
   there owes a migration. _Changes ADR 0170 decision 10._
5. **The words stop promising what the rule does not know.** No «Повтор», «закрытые» or «предыдущие»
   anywhere on the screen or in the DTO documentation: the mark never compared what broke. The tag is
   «+N по аппарату»; its hint «По этому аппарату есть другие заявки в пределах 30 дней» (the window
   comes from the mark, so the number is never hard-coded); the list filter «Есть другие за 30 дней»
   (the window is read from the page, falling back on the contracts default); the card line «Другие
   заявки по аппарату»; the neighbours mode banner «Заявки по одному аппарату». The identifiers
   `repeat`, `repeatFor` and the query parameter `repeat=true` stay: old bundles send them.
   _Changes ADR 0170 decision 11._
6. **The link goes both ways.** `repeatFor=<id>` lists the neighbours of `<id>` — those filed before
   AND after it. The subject lookup of the route filters `deleted_at IS NULL` under the common
   visibility predicate, so an ARCHIVED `<id>` answers `404`, exactly as an unknown or invisible
   one does (the link must not become an oracle). A CANCELLED `<id>` is a live, visible request to
   which the mark does not apply, so the answer is an empty list, not an error.
7. **The highlight is an opt-in of two shared components.** `DataTable` takes `rowClassName` and
   `CardConfig` takes `tone`; both default off, so no other list changes. The office-equipment
   requests list lights a row or a card exactly when the tag stands (`count > 0`). A marker on the
   first cell keeps the highlight visible where antd paints its own hover or fixed cells.
8. **What does NOT change.** The mark is computed, never stored (ADR 0170 decision 2): cancelling or
   archiving a neighbour changes the mark of a request nobody touched, and a month without edits
   changes nothing (decision 3's "the window does not slide"). It stays an observation that starts
   nothing — no urgency, no mail, no escalation (decision 8), and it **never blocks creation** (the
   owner's remark; the open-request ban was lifted by ADR 0236). `repeat` stays visible to every
   audience, counted in the reader's own scope (decisions 4 and 5).

## Rollout and compatibility

- **Migrations run while the OLD release serves.** The new index is built first under a temporary
  name; then the old one is dropped and the new one renamed to the old name, all in the runner's
  one transaction. The order is about locks, which are held to the commit: `CREATE INDEX` takes a
  SHARE lock (writers wait, readers go on) for a build of a fraction of a second on a table of
  thousands of rows — it cannot be concurrent inside a transaction — and ACCESS EXCLUSIVE covers
  only the drop, the rename and the commit, milliseconds. Dropping first would have stopped reads
  for the whole build. `lock_timeout` of 10 s fails a deployment that would queue behind a long
  transaction: the file rolls back whole, `deploy-auto` stops before the restart and the deploy is
  rerun. The old code never names an index; its mark is off by default, and a host that pins a
  non-zero window still gets correct answers from `service_requests_equipment_idx`, only slower for
  the minutes before the restart.
- **Client floor 8.** The DTO keeps the names `count`, `windowDays` and `lastAt` (additive
  compatibility). `lastAt` now carries the filing date of the newest neighbour instead of the last
  closing date. A tab opened with the previous bundle keeps working until it reloads: it shows the
  OLD words («Повтор ×N», the hint «N закрытые заявки по аппарату за 30 дней», the filter «Только
  повторные», the link «Показать предыдущие») next to the NEW numbers, so a pair of open requests
  reads as a «repeat» with «closed» predecessors. Its filter `repeat=true` and its link `repeatFor`
  are still accepted and answer the new rule. The update banner (`AppUpdateBanner`) offers the
  reload once the new build is deployed, which limits the window of the old words to the tabs whose
  owners postpone it. Words, not behaviour — the client floor is not raised.
- **Prod pin.** None can matter: the window moved to the new variable
  `SERVICE_REQUEST_NEIGHBOUR_WINDOW_DAYS` (decision 3) and the old `SERVICE_REQUEST_REPEAT_WINDOW_DAYS`
  is no longer read, so a `=0` left in `prod.env` from the old `.env.example` does not switch the
  mark off. The db suite pins the retired name to 0 and still expects the mark on.
- **Switching it off** is `SERVICE_REQUEST_NEIGHBOUR_WINDOW_DAYS=0` and a restart, with no schema step.

## Consequences

- The mark now stands beside every pair on a unit, on by default. ADR 0170's worry (K1) — a mark on
  half of the requests is no mark — is accepted by the owner's choice and is the reason the switch
  stays; the first live month tells whether 30 days is too wide.
- One extra query per list page, now always on (ADR 0170: one per page, none when switched off).
- The numbers differ between readers, as before, and the hint names the period so that it can be
  argued with.
- The highlight is the first user of the two opt-in props; any other list may adopt them without
  touching the shared components again.
- The release entry (ADR 0077) is required — a person sees tags and lit rows after this release — and
  belongs to the wave-2 release migration of the integrator.

## Rejected variants

**Keep the repair-only, closed-predecessor rule and add the other direction.** It would still skip
open neighbours and consumables, which are exactly what the office wants lit (ADR 0236).

**A stored flag per request.** Rejected for the same three reasons as in ADR 0170 decision 2: a
neighbour's cancel or archive changes ours, and the number depends on the reader.

**A window from `status_changed_at`.** It moves with every transition, so a request being worked
would drift out of its own cluster; the filing date is stable.

**Hard-coding "30 дней" in the portal labels.** The server can run with another window; the labels
read it from the mark and fall back on the contracts default.

**Renaming the wire names `repeat` and `repeatFor`.** It buys nothing for the user and would break the
bundles of the previous contract that stay open under client floor 8.

# ADR 0252. Office-equipment request list: free-text search, several statuses, a derived «Назначена»

- Статус: Принято (02.12.2026). Implemented on branch `orgtech-1a` of the first wave of customer
  remarks; the release entry belongs to the wave's integration
- Домены: оргтехника
- Изменяет: [ADR 0145](0145-office-equipment-cycle-simplification.md) — the display of `assigned`:
  the word «Назначена» is no longer only the history's word for a dead stored status, it is also what
  the list calls a `new` request that has executors (decision 1). The stored value stays dead;
  [ADR 0160](0160-service-request-audiences.md) — decision 9, the portal half only: the
  «Ожидаются документы» queue, its toggle and its saved key leave the portal (decision 6); the
  server keeps accepting the parameter and keeps ignoring it without `serviceRequests.finance`
- Связано: [ADR 0139](0139-list-filters-persist.md) (saved filters — the stored form is still a map
  of plain strings, so no snapshot version is raised), [ADR 0161](0161-service-request-quick-status-change.md)
  (the status tag stays the entry to the request's moves; only its word changes),
  [ADR 0030](0030-responsive-layout.md) (the phone sheet; decision 7 adds an opt-in mode),
  [ADR 0141](0141-service-request-chat.md) (`POST /messages/read-all` reads the same filter),
  [ADR 0085](0085-office-equipment-module.md)
- Миграции: none
- Область: contracts — [service-requests.ts](../../packages/contracts/src/service-requests.ts); API —
  [service-requests.ts](../../apps/api/src/routes/service-requests.ts); portal —
  [RequestsTab.tsx](../../apps/web/src/pages/service/RequestsTab.tsx),
  [serviceRequestFilters.tsx](../../apps/web/src/pages/service/serviceRequestFilters.tsx),
  [serviceStatusFilter.ts](../../apps/web/src/pages/service/serviceStatusFilter.ts),
  [ServiceFilterBar.tsx](../../apps/web/src/pages/service/ServiceFilterBar.tsx),
  [serviceRequestQueues.ts](../../apps/web/src/pages/service/serviceRequestQueues.ts),
  [ServiceStatusTag.tsx](../../apps/web/src/entities/service-request/ui/ServiceStatusTag.tsx),
  [FilterSheet.tsx](../../apps/web/src/shared/ui/FilterSheet.tsx),
  [listControls.ts](../../apps/web/src/shared/ui/listControls.ts),
  [AppLayout.tsx](../../apps/web/src/app/layout/AppLayout.tsx); tests —
  [list search, db](../../apps/api/test/service-request-list-search.db.test.ts),
  [contracts](../../apps/api/test/service-requests-contracts.test.ts),
  [list filters, portal](../../apps/web/test/service-list-filters.test.tsx)

## Context

The customer (02.12.2026, remarks 1, 2 and 6 of the list of eight) found the request list hard to
use on both screens:

1. The only search lived in the «Техника» column header and looked at the unit and the request number.
   People look for a request by the person (requester, author, executor), the service company or the
   object just as often. A purely numeric inventory number — the usual kind — could not be found at
   all: bare digits were read as a request number and nothing else was searched.
2. The status filter took one value and offered ten, three of them dead («Согласована ИТ»,
   «Диагностика», «Смета на согласовании»: no request has been in them since ADR 0145). «Назначена»
   was dead as a stored value too, yet people think of «Новая» with an executor as a separate state.
3. The list opened with the longest-waiting request on top. The customer wants the newest request
   first.
4. The phone showed the same queues and filters as the desktop. The customer wants one list there,
   short filters, and checkboxes instead of switches.

The owner decided (survey of 02.12.2026) that «Назначена» is **derived**, not stored: the dead-status
`CHECK` of ADR 0145 stays untouched.

## Decisions

### 1. «Назначена» is a word computed from the row, in one place

`serviceRequestDisplayStatus` in contracts returns `assigned` for a `new` request that has executors
(`serviceHasExecutors`: named rows **or** an assigned contractor company) and the stored status for
anything else. The portal asks it (tag, aria label of the status trigger, archive tab, equipment
history rows, the refusal text of bulk commands); the server's SQL twin lives in `statusFilterWhere`
and is built from the same `hasExecutorsHere` the work queues use. A copy on either side would
diverge silently: the filter would offer «Назначена» for requests the tag calls «Новая».

Only `new` is promoted. From `in_work` on the stored status says more than the executors do.

The history keeps its stored words: a past «Новая → Назначена» row of 20.08 stays true.

**Sorting by status keeps the database's enum order**, i.e. the stored status. Assigned and
unassigned `new` requests sort as one group. Sorting by the derived word would put the executor
lookup into the `ORDER BY` of every page for a gain nobody asked for.

### 2. The status filter is a set, comma-joined

`status` of the list query (and of the JSON body of `POST /messages/read-all`, which reads the same
filter so that the button clears exactly what the person sees) takes `new,in_work,…` — the device of
the candidate queue and the purchase list: a repeated parameter is parsed differently depending on
how the client builds the query, a comma-joined string is one string for every client.

- A single value is a set of one: old links, old bundles (client floor 8) and filters saved under
  ADR 0139 keep working. All ten stored values stay accepted; the retired ones answer with an empty
  page, as before.
- `assigned` → `new` with executors; `new` → `new` without. Asking for both is plain `new`. **For an
  old client that sent `status=new` this narrows the page to the unassigned requests** — accepted by
  the owner: the word «Новая» now means exactly that.
- An empty set does not exist (it is a form error, not a filter); duplicates collapse.
- The portal offers the live statuses plus «Назначена» (`SERVICE_REQUEST_FILTER_STATUSES`, built from
  the enum minus `SERVICE_REQUEST_RETIRED_STATUSES`), in the order a request travels. The saved set is
  pruned **per member** (`useStatusSetPrune`): a retired word saved while it was still a choice is
  cut, the valid ones next to it stay. The stored form is still a plain string, so the snapshot
  version of ADR 0139 is not raised.

### 3. One search box over everything a request is recognised by

`search` now means: the request number (`СО-14`, `14`) **or** a text match (`ILIKE %term%`) over the
unit's model and both numbers, the requester (`responsibleName`), the author, the named executors,
the service company, and the object (code and name). Bare digits are both a number and a substring,
so a numeric inventory number is finally found (and the request with that number comes with it).

Every source outside `service_requests` is its own correlated `EXISTS` in the `WHERE`. The page query
joins authors, objects and companies, but the count query of the same page and `markAllChatRead`
(the «Отметить все прочитанными» button) join only the equipment card, and all three share
`listWhere`; a condition leaning on a join the others lack would fail them or make `total` disagree
with the rows. The correlation sits in `WHERE`, which is the safe place with the driver
(`office-equipment-sql-correlation.test.ts`).

No new oracle: every searched field is shown to every reader of the list (the audience maps of
`ServiceRequestDto` give them all `'all'`; the maps guard money, not names). Like the other lists, the
term is not escaped for `%` and `_`.

On the desktop the box «Что ищем?» stands in the toolbar and the «Техника» column loses its own
loupe (`searchKeys: []`, `searchable: false`): two doors into one parameter would erase each other on
every sort click. The box stays beside the «предыдущие» banner, as the loupe did: typing in it drops
that mode silently (`serviceRepeatQuery`). The phone keeps its search field with a new hint.

### 4. The default order is the request number, descending

The previous default was the age of the current wait, ascending (rule Р1 of the cleanup plan
`docs/office-equipment-card-and-list-cleanup-plan.md`): it answered «what has stood longest», which
is an operator's question with a queue. The list is opened more often with «what came in». The queue
work is not lost: the presets «Требуют решения» and «Срочные» remain, the age is in the status tag and
has its own sortable column. A sort the person chose wins over the default, as before. The reason is
written at the top of `RequestsTab.tsx`; restoring the old default silently re-orders every list of
everyone who never chose a sort.

### 5. Object choices without the code, searchable by it

Customer remark 2 asks to hide object codes. In this list's filter only: the options are mapped
locally from the raw records (`objectRecordsQuery`) with the name as the label and the code as
`searchText`; the shared `objectOptionsQuery` keeps «code — name» for the vehicle, waste and
mechanization forms. The filter selects search by `['label', 'searchText']`
(`FILTER_OPTION_SEARCH_PROPS`): an absent field matches nothing, so no select that does not set it
changes. Two sites with the same name look alike here; typing the code tells them apart.

### 6. «Ожидаются документы» leaves the portal

The queue, the desktop toggle and the saved key (`awaitingDocuments` in `SERVICE_FILTER_FIELDS`) are
removed: the closing document stopped being a gate of acceptance, and a queue of «what is missing»
answers a question nobody asks. The server parameter stays accepted (old tabs) and keeps being
ignored without `serviceRequests.finance`. The stream that retires the closing-document gate removes
the server half.

### 7. The phone: one list, short filters, checkboxes

- No queue switch. «Все заявки» is the only entry.
- The sheet drops «Ждут меня», «Тип техники», «Ожидаются документы» and «Предмет заявки». The saved
  filter set is **shared** by the desktop and the phone (ADR 0139: the key has no mode), so hiding a
  field is not enough: a value set at the desk would ride along in the phone's query invisibly. The
  phone query is stripped of `waitingOnMe`, `equipmentTypeId` and `candidateStatus`
  (`withoutPhoneHiddenParams`) before the «предыдущие» mode is evaluated — the stripped value is
  left in the store, not erased, so it is still there at the desk. No type list is fetched for a
  filter the phone does not show.
- Statuses are a column of checkboxes and the toggles are checkboxes, through a new **opt-in** prop
  `MobileListControls.checkboxControls` → `ListToolbar` → `FilterSheet`. Default off: every other
  list keeps its sheet, and the existing sheet tests of other modules pass unchanged. The mode is for
  short sets only — a long option list as checkboxes would push the other filters off the sheet.
- The gold badge in the menu opens the whole list on the phone (`/office-equipment?tab=requests`):
  a link naming a queue the screen cannot show would land on a list narrowed by an invisible filter.

## Consequences

- A `new` request with executors reads «Назначена» in the list, its card, the archive, the unit's
  history and the Excel export of that history; its status trigger names the same word. The status
  change menu, the corridors and every predicate still read the stored status.
- Old clients: `status=new` returns unassigned requests only (decision 2); all other values behave as
  before.
- `search` finds more rows than before for the same text (people, company, object). A request that
  matched only by the old rule still matches.
- The user guides and release notes that describe the «Ожидаются документы» queue or the search in
  the «Техника» column need the wave's release text; nothing in the code refers to them.

## Not done

- No stored `assigned`; no change to `service_requests_dead_status_check`.
- No sort by the derived word (decision 1).
- The «Статус:» lines of the request mails (`service-request-mail.ts`,
  `service-request-requester-mail.ts`) keep the stored word: they print `serviceRequestStatusLabels`
  of the stored status, so a letter about a `new` request that has just been given an executor reads
  «Новая» while the list already says «Назначена».
- No escaping of `%`/`_` in the term, and no multi-word AND search: the term is matched as one
  substring per source, as everywhere in the portal.
- The server's `awaitingDocuments` branch and the closing-document rules are another stream's work.

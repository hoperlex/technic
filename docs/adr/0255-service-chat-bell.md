# ADR 0255. The bell of the discussions («Колокольчик обсуждений»)

- Статус: Принято (02.12.2026). Implemented on branch `orgtech-1g` of the first wave of customer
  remarks, on top of the accepted streams 1А and 1В; the release entry belongs to the wave's
  integration
- Домены: оргтехника
- Изменяет: [ADR 0141](0141-service-request-chat.md) — the refresh of the unread counter (decision 5
  and the «Цена и границы» item on the counter): the number was refreshed only by a mount, a return
  to the tab after a minute and the person's own mutations; in a visible tab it is now also polled
  every 45 seconds (decision 4 below). The unread rule itself, the scope and the cursor are not
  touched
- Связано: [ADR 0222](0222-frontend-query-freshness-and-render.md) (the `SIGNAL` profile: this ADR
  is a named exception to it: decision 1 there asks every freshness exception for a local reason, and
  the budget of timers names this one),
  [ADR 0252](0252-office-equipment-list-search-and-statuses.md) (the shell the gold badge lives in,
  and the list's own «Отметить все прочитанными» button), [ADR 0254](0254-service-request-chat-attachments.md)
  (a message may carry files; the bell row shows none), [ADR 0030](0030-responsive-layout.md) (the
  phone's top bar), [ADR 0077](0077-release-notes.md) and [ADR 0191](0191-version-numbering.md) (the
  release entry is written by the integrator)
- Миграции: none
- Область: contracts — [service-requests.ts](../../packages/contracts/src/service-requests.ts); API —
  [service-request-chat.ts](../../apps/api/src/services/service-request-chat.ts),
  [service-requests.ts](../../apps/api/src/routes/service-requests.ts),
  [access-manifest.ts](../../apps/api/src/lib/access-manifest.ts),
  [service-access-manifest.ts](../../apps/api/src/lib/service-access-manifest.ts); portal —
  [service-chat-bell](../../apps/web/src/features/service-chat-bell),
  [AppLayout.tsx](../../apps/web/src/app/layout/AppLayout.tsx),
  [SiderBrand.tsx](../../apps/web/src/app/layout/SiderBrand.tsx),
  [MobileAppBar.tsx](../../apps/web/src/app/layout/MobileAppBar.tsx),
  [useServiceChatUnreadCount.ts](../../apps/web/src/features/service-chat/model/useServiceChatUnreadCount.ts),
  [quality-budget.json](../../apps/web/quality-budget.json); tests —
  [service-request-chat.db.test.ts](../../apps/api/test/service-request-chat.db.test.ts) (section 19
  and the cost of section 16), [service-chat-bell.test.tsx](../../apps/web/test/service-chat-bell.test.tsx)

## Context

The customer's remark of 02.12.2026: messages in the discussion of a request «get lost». They do
not: the server keeps every one and lights the blue badge on the section's menu item. But that badge
is the only sign, it stands on an item of the menu of one section, and it was refreshed only when a
screen mounted, when the person returned to the tab after more than a minute, or after their own
action. A person who works in another section, or leaves the portal open in a tab, learns that
someone wrote to them hours later — and then finds the request by the number in the badge, which
leads to a list and not to the request.

Two things were missing: a sign that does not depend on which section is open and does not wait for
a tab return, and a way from the sign to the request that was written to.

## Decisions

### 1. A bell beside the logo, with the same number as the menu badge

The bell stands in the sider's logo row (expanded and collapsed) and in the phone's top bar; there is
no new header. It carries the count of requests with unread messages addressed to the reader — the
number of the existing `GET /service-requests/unread-count`, which the shell asks once and hands to
both the menu badge and the bell. There is no second count and no second unread rule: a bell that
said «3» above a badge that said «2» would make the customer's complaint true.

The bell is shown to those who can read requests (`serviceRequests.read`), the same people the
counter is asked of. Collapsed, the 64 px column has no room beside the logo (the collapse button
covers its right edge), so the bell goes under it. The bell's badge is blue on purpose: blue is
«where they wrote to me» in the menu, and gold («Требуют решения») is a different question that this
ADR does not touch.

### 2. The list is the counter's predicate read as rows, asked for on open

`GET /service-requests/unread-list` (beside `/unread-count`, same guard, same `visibility` scope,
manifest rows copied from the counter's) returns up to 20 requests: number, a short subject (the
unit's name, or the start of the description when the request has no unit), the time of the latest
unread message addressed to the reader and how many such messages the request holds. Newest
conversation first.

The SQL reuses `addressedToMeSql` and `unreadSql` — the only statement of «addressed to me» and
«unread for me». A list that spelled its own condition would drift from the badge on the first change
of the sides model. The db test (section 19) holds the agreement as an invariant over every access
profile of the fixture: the list has exactly `min(count, 20)` rows. The row counts MESSAGES, the
badge counts REQUESTS — two true answers to two questions.

The list is not kept warm. It is read when the dropdown opens (the panel mounts, the query is created
by the mount) and under the `LIVE` profile, so it is at most ten seconds old, below the granularity
of the poll. When the badge is larger than the rows, the panel says «Показаны последние N из M»; the
rest are in the list of requests.

A row opens the card with the discussion expanded: `?open=<id>&chat=1`, the address ADR 0141 §3.7
created for the letters. The request is fetched by id, so a saved filter of the list cannot hide it.

### 3. «Прочитать всё» clears what the bell counts

It calls the existing `POST /service-requests/messages/read-all` with the body
`{ "addressedToMe": true }`. The flag is an additive optional field of that route's body alone
(`serviceRequestMarkAllReadSchema` is the list's filter schema plus this one field). It is NOT a list
filter: it is not in `SERVICE_FILTER_FIELDS` and the saved filters of ADR 0139 never learn it. With the
flag the route adds, to the filter set it already applies, the condition «the request carries an unread
message addressed to the reader» — built from `addressedToMeSql` and `unreadSql`
(`hasUnreadAddressedToMeSql`), the two helpers the counter and the list use, so there is still one
statement of the rule. An old body (`{}`, or a filter set as the list's own button sends it) behaves
exactly as before: client contract 8 bundles keep working.

Why not the empty body the first edition sent. [ADR 0141](0141-service-request-chat.md) §3.4 holds
that the button must clear exactly what the person sees, and the bell sees only the requests its
number counts. An empty body clears the whole visible scope: it also moves the cursor over every
request whose only unread messages are addressed to other sides (the faded dots), and for a
module-wide account that is hundreds of requests under a bell that said «3». With the flag the answer
of the call is the bell's number before it (one moved cursor per counted request, as every counted
request has a message above its cursor). The cursor is per request, so a counted request is cleared
whole: messages in it that are addressed to other sides go under the cursor with the rest. That is
inherent to the cursor and is why the bell clears by request, not by message.

### 4. The counter polls every 45 seconds in a visible tab — an exception to `SIGNAL`

`useServiceChatUnreadCount` sets `refetchInterval: 45_000` with `refetchIntervalInBackground: false`.
A hidden tab asks nothing; the return to it refetches by the `SIGNAL` profile's focus rule, so
nothing is lost by the silence. The interval is the middle of the 30–60 seconds the owner accepted:
a reply is seen within the minute, and the poll costs about what the discussion window already
spends (it polls its feed every 20 seconds while open).

It is a named exception to ADR 0222 (decision 1, «freshness exceptions require an explicit local
reason»): the freshness options carry a `query-freshness: exception`
marker with the reason, and one entry is added to `timers` of
[quality-budget.json](../../apps/web/quality-budget.json) — the only change to the budget. Only the
counter polls; the list and the waiting counter (the gold badge) keep their profiles.

### 5. The number in the tab title

`(N) АВТО` while the number is above zero, the title put back at zero. The title is read when the
number appears, not assumed, so a screen that names its tab later is not overwritten by a remembered
string; the cost is the opposite case (a title changed while a number shows is overwritten on the next
change of the number), accepted because nothing in the portal sets the title today.

## Cost, measured

PostgreSQL 17 (container `technic-orgtech-pg17`), the volume ADR 0141 named — 1 000 and 5 000 requests
of 10 messages, all addressed to the IT side, nothing read. The seeded requests are `cancelled`, not
open: only one open request per unit is allowed, so a volume on one unit has to be closed ones. The
reader is the IT service with the module-wide scope, and that holds only because the
test pins the executor-scope switch (ADR 0179) off, as the other files of this family do. In
production, after stream 1Д of this wave, the IT service reads only the requests assigned to it or
created by it, so for IT the figures below are an upper bound, not the expected cost; they stay the
real figure for a reader whose scope narrows nothing, such as «Ведение», which sees every request of
the module. Best of five executions, `EXPLAIN (ANALYZE, BUFFERS)` of the SQL the route itself runs
(the test intercepts it):

| Requests | Counter (`/unread-count`) | List (`/unread-list`) |
| -------: | ------------------------- | --------------------- |
|    1 000 | 7,5 ms, 8 433 pages       | 9,8 ms, 300 pages     |
|    5 000 | 47,4 ms, 56 333 pages     | 65,2 ms, 1 413 pages  |

Growth for five times the data: counter 6,3× in time and 6,7× in pages, list 6,6× and 4,7× — near
linear, no repeated full pass in either plan. The list reads fewer pages yet is not faster, so pages
are not a measure of its time. The db test keeps both within six to seven times the measured values.

What the poll adds: a tab with the module-wide scope spends 47 ms of database time per 45 seconds at
5 000 requests with unread messages — about 0,1% of one core; ten such tabs, about 1%. An ordinary reader's scope
narrows the counter to their own site or department and the cost falls with it. The list is asked
only when a person opens the dropdown.

## Consequences

- The shell asks the counter every 45 seconds from every visible tab of every reader of requests,
  where it asked once a minute at most. The request is the same one; only its frequency changes.
- The bell and the badge are fed by one query. A test that looks the blue number up by its bare text
  now finds two (the bell's and the menu's); `service-chat.test.tsx` finds the badge by its title.
- «Прочитать всё» in the bell clears a counted request whole, including its messages to other sides
  (decision 3); requests that carry only such messages keep their faded dot.
- `AppLayout` stays under the 400-line budget by moving the sider's logo row into `SiderBrand`.

## Not done

- No push channel (a socket or server events): ADR 0141 declined a permanent connection for one
  module, and 45 seconds is what the owner accepted instead.
- The bell does not list faded (not addressed) unread conversations and does not show files of the
  messages.
- The row's address was checked on the desktop only (`service-chat.test.tsx`, «адрес карточки с
  обсуждением»); the phone's sheet opens the same card through the same parameter, but no phone test
  covers `chat=1`.

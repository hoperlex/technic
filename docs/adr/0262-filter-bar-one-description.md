# ADR 0262. One description of a list's filters draws both the desktop strip and the phone sheet

- Статус: Принято (07.12.2026); the code is on the branch small-c3-filterbar, not pushed
- Домены: каркас-портала
- Изменяет: [ADR 0030](0030-responsive-layout.md) — decision 4, the clause that allows extracting the
  filter descriptors only while the desktop render keeps its DOM and props: for the filter strip it
  is lifted, and the visible differences the owner chose one by one are listed in the decision below
- Связано: [ADR 0139](0139-list-filters-persist.md) («Сбросить» does the same on the desktop and in
  the sheet; decision 12 here applies it to the waste journal),
  [ADR 0079](0079-list-filters-panel.md) (the filter panel the strips came from),
  [ADR 0039](0039-user-multiple-objects.md) (an account with one site opens a list with it chosen),
  [ADR 0136](0136-select-popup-width.md) (the open list is wider than its field, so a strip field can
  stay narrow), [ADR 0228](0228-frontend-architecture.md) (the slice rules the new `features/filter-bar`
  follows), [ADR 0252](0252-office-equipment-list-search-and-statuses.md) (the office equipment
  request list, the first list drawn by the shared strip)
- План: [frontend-fsd-plan.md](../frontend-fsd-plan.md), §3.3 «Единое описание фильтров» and its
  19.10.2026 outcome
- Область: the strip — [FilterBar.tsx](../../apps/web/src/features/filter-bar/ui/FilterBar.tsx),
  [index.ts](../../apps/web/src/features/filter-bar/index.ts); the descriptors and the sheet —
  [listControls.ts](../../apps/web/src/shared/ui/listControls.ts),
  [FilterSheet.tsx](../../apps/web/src/shared/ui/FilterSheet.tsx),
  [ListToolbar.tsx](../../apps/web/src/shared/ui/ListToolbar.tsx),
  [DeferredSearchInput.tsx](../../apps/web/src/shared/ui/DeferredSearchInput.tsx); the two lists
  whose slots differ most — [feedFilters.tsx](../../apps/web/src/widgets/waste-request-feed/ui/feedFilters.tsx),
  [WasteHistoryTab.tsx](../../apps/web/src/pages/waste/WasteHistoryTab.tsx); tests —
  [filter-bar.test.tsx](../../apps/web/test/filter-bar.test.tsx),
  [filterStrip.ts](../../apps/web/test/filterStrip.ts),
  [filter-bar-waste-history.test.tsx](../../apps/web/test/filter-bar-waste-history.test.tsx)

## Context

A list's filters were described twice. The desktop strip above the table was markup written by hand
in each list; the phone sheet (ADR 0030) read `FilterDefinition[]`. Two copies of one set drift at
the first edit, and they had: a placeholder on one side only, a different order, a field that could be
cleared on the phone but not on the desktop, a stand-in value «Все …» that the sheet's badge counted
as an active filter, a search that applied while typing on one side and on Enter on the other.
Three local strip renderers (for the office equipment requests, the mechanization lists and the
garage receipt feed) had already been written to cut the markup, and they differed from one another
in search props, widths and handled kinds.

ADR 0030 decision 4 allowed pulling filter descriptors out of a screen only if the desktop render
kept the same DOM and props. A strip drawn from the sheet's descriptors cannot keep both: the hand-made
strips and the sheet disagreed, so drawing one from the other changes something visible somewhere. The
19.10.2026 outcome of the FSD plan (§3.3) therefore narrowed the task to «one desktop renderer of
`FilterDefinition` in `shared/ui` instead of three local copies, and one declaration for lists with
plain controls; lists whose filters depend on each other or live in column headers keep two
declarations». Before a list moved, every place where its two halves disagreed was listed and put to
the owner; the answers are decisions 2–16 below. The 19.10 placement in `shared/ui` was overridden on
07.12.2026 for the bundle (decision 1).

## Decision

1. **One strip renderer, `FilterBar`, in its own slice `features/filter-bar`.** It draws the desktop
   strip from the same `FilterDefinition[]` the phone sheet reads, in a fixed order of slots:
   `leading`, the descriptors, `search`, `reset`, `extra`. The descriptor types stay in
   `shared/ui/listControls.ts` next to the sheet. The slice is not a member of `shared/ui` because
   everything `shared/ui` re-exports is reachable from the entry chunk: the renderer shipped in the first
   screen of every route while only list screens draw it. A lazy wrapper inside `shared/ui` was measured
   and rejected: its dynamic import from the entry made the bundler split the antd code the entry
   already holds, +4.3 KB on every route. Twenty lists are drawn this way:
   the office equipment requests and warranties, the mechanization requests, rentals, history and
   lessor rentals, the garage receipts feed, and thirteen lists moved one per commit — waste tariffs,
   trailers, counterparties, vehicle classifications, vehicle specs, garage drivers, garage vehicles,
   the office equipment directory, the waste journal, access grants, the users audit, the waybill
   journal and the waste request feed.

   The decisions below are what the move changed on the desktop, stated one by one; nothing else in a
   strip differs from what it was, and no URL key or server query changed in any list.

2. **A strip select may take no typing.** A descriptor flag `searchable: false` (select and
   multi-select) keeps the strip's field free of a search box where it had none: statuses, kinds,
   activity, warranty, correction, forms. `FilterBar` searches by default; the sheet always searches.

3. **Each field keeps its width.** The descriptor's `width` (pixels) carries the width the hand-made
   field had; without it the kind's own width applies (select 200, multi-select 260, text 180). The
   sheet ignores it: every field takes the sheet's width. Fields shift nowhere on screen.

4. **A search may lead the strip.** `FilterBar` has a `leading` slot before the descriptors. The search
   stays first where it was first (vehicle classifications, vehicle specs, access grants, the users
   audit, the waybill journal). Where it was not first it goes to the `search` slot after the
   descriptors: trailers (it stood third, now after the archive checkbox) and the waste journal's
   request number.

5. **Search applies on Enter in five lists, and only there.** `DeferredSearchInput` and the phone panel
   search (`MobileSearchControl`) take `applyOn: 'enter'`: the typed text reaches the list on Enter or on
   the search button, which the field then shows, and emptying the field applies at once. It is set for
   trailers, vehicle classifications, vehicle specs, the users audit and the waybill journal, on the
   desktop and on the phone, because their queries are a whole plate, code, name or sheet number and a
   pause in typing fetched a useless page. For classifications and specs this changes the desktop (it
   applied while typing before); on the phone the five panels gain the submit button. Every other list
   keeps the default, applying after a 300 ms pause.

6. **An «all» stand-in stays a chosen option on the desktop.** Four fields hold a stand-in value for
   «all», shown as a chosen option and not as an empty field: the counterparty type (`''`), the access
   grants class (`'all'`), the users audit archive (`'include'`) and the waste feed site (`''`). The
   descriptor sets `clearable: false` (the strip's field has no clear cross) and `isActive` to «the
   value differs from the stand-in», so the phone «Фильтры» badge no longer counts it as a filter. Counterparties and
   the feed pass the «Все …» option through `allOption`, an option only the strip offers; the sheet
   does not list it and clears with its cross, as before. For access grants and the audit the stand-in is
   already among the shared `options`, so the sheet lists it as before. Nothing else about these fields
   changed; the stand-in is the same value in the URL and the request.

7. **The desktop hint may differ from the sheet's.** A descriptor takes `desktopPlaceholder` where the
   strip has no caption and its hint names the field while the sheet captions it and its hint names the
   empty choice: vehicle classifications («Вид», «Активность» on the strip; «Любой вид», «Все» in the
   sheet), vehicle specs («Активность»), the office equipment directory («Любая гарантия»), garage
   vehicles («Показания: любые») and the waste feed («Контейнер / машина»; the number's «Поиск по №
   заявки»). Both wordings stay on purpose.

8. **«Показать архив» on both sides** (trailers, counterparties): the sheet's «Показывать архив» is
   gone.

9. **Column-header filters stay double.** Where a filter lives in a table's column header on the desktop
   (counterparties: activity and the name/INN search; the office equipment directory: activity and the
   name search; garage drivers and vehicles: the name or plate search; the waste feed: the comment
   search) only the strip part moved. The sheet or the panel asks the same question as before, and a
   comment next to each names this decision. This is the 19.10.2026 rule, kept.

10. **Standard spacing.** The strip uses the standard `Space` spacing; garage drivers, garage vehicles and
    the waste feed drop their `[12, 8]` gaps.

11. **«Сбросить» is added to trailers and the waste journal.** Their filters live one session and they
    had no button on the desktop; the strip's `reset` slot now carries it, and it does what the sheet's
    «Сбросить» does (ADR 0139). Trailers keep their search when filters are reset, as the sheet does.

12. **The waste journal's two resets send one request.** Desktop «Сбросить» and the sheet's «Сбросить»
    both empty every filter, the typed request number included, and the site field too. An account with
    one site opens the journal with that site chosen (ADR 0039). The visible effect: after a reset the
    site field is empty for such an account, on the desktop as on the phone. The rows are the same,
    because the server returns only the account's own requests either way. For the same reason the
    chosen default is not counted as a filter: the desktop button is hidden on opening and stays hidden
    after a clear on the phone. A test compares the two resets' request parameters for an account with
    one site.

13. **The waste journal's request number shows what was typed.** Both sides show the typed text
    («М-128») and the request carries the parsed number (`128`); one hint, «Например, М-128», on both
    (the strip said «№ заявки»). The sheet used to echo the parsed «128».

14. **Where the sides ordered fields differently, the desktop order wins:** the users audit has its
    period second (the sheet had it first); the waybill journal has the date range before the
    correction filter; the waste feed has «Требуют разбора» before the request number.

15. **Fields that need more than a descriptor.**

    - The waste feed's «Требуют разбора» stays a button with its tooltip on the desktop (a checkbox would
      lose the tooltip) and is a switch in the sheet; the number search stands after it, both in the
      strip's `extra` slot, not its `search` slot, so the button can come first. The number applies after
      a pause (the strip's own text field would fetch a page on every key), and in the sheet it is a text
      filter with the sheet's hint. This is the one field of the feed described twice, and a comment says
      so. `extra` is not only for actions over the slice, as its name suggests; this list also uses it for
      the order.
    - The access grants' «Класс набора» caption is gone from the strip (its hint names the field), and the
      «Полномочий» summary (found / shown) stands above the strip in the page's own header block, outside
      `FilterBar`: the tab bar slot is out of reach there (the administration tabs are plain antd `Tabs`)
      and the toolbar row is below the strip. Visually it is above the strip.
    - The waybill form multi-select («Бланк») has no search on the desktop: a multi-select searches by
      default, and there is nothing to look for among three forms. The flag is explicit now in the shared
      form filter, so it holds in garage drivers and vehicles, and it holds in the vehicle on-site
      requests tab's hand-drawn field too (`pages/vehicle/onSiteFilters.tsx`), which the earlier comment
      («no search on purpose») described but did not do.

16. **Fixes made on the way, with no request change.** The uncontrolled search boxes (trailers, the users
    audit) are controlled, so a restored or reset search is shown. Counterparties' local copy of the type
    is gone: the field reads the list's own parameter, so a reset or a step back never leaves it behind.
    Descriptor keys follow their parameters: garage vehicles' `classification` is `classifications`; the
    waste feed's subject field is keyed `subject` because one field drives two parameters (a container
    kind or one container type), so it is named after the field and not after either parameter. The
    waste tariffs' type select shows its loading spinner on the desktop too, since it falls out of one
    description.

## Consequences

- (+) A field added to a list appears on both sides, in the same order, with the same hint and the same
  badge rule. The disagreements that had accumulated cannot come back silently: the strip tests read the
  rendered DOM (kinds, widths, hints, order, whether a field takes typing) and the sheet tests read its
  rows and its option lists, for each moved list.
- (+) A stand-in value is counted by its descriptor, not by whichever side rendered it.
- (−) Bundle (measured on the branch against its base; the exact figures live in the budget file):
  the entry chunk grows by about 112 B gzip, the `features/filter-bar` chunk is about 810 B, and list
  routes grow by 669 to 978 B each, because the chunk and the descriptors of the moved lists load with
  them. The owner accepted this on 07.12.2026.
- (−) Some lists are still described twice, on purpose: the column-header filters (decision 9), the waste
  feed's review button and number search (decision 15), and lists whose filters depend on each other.
  Their halves are tied by a comment, not by construction.
- (−) The search text is trimmed before it is sent in all modes, so a leading or trailing space typed on
  its own never reaches a request.
- Old tabs: the portal still runs old bundles until they are replaced. No request, URL key or body changed,
  so an old tab keeps working against the new server and a new tab against the old one.

## Rejected alternatives

- Keep the hand-made strips and only add a test that the two halves agree. The test would have to know
  every divergence the owner chose to keep, and it would pin the duplication rather than remove it.
- Put the renderer in `shared/ui` (the 19.10 placement). Rejected for the bundle, decision 1.
- Drop the stand-in value and make those four fields clearable (the first option offered for decision 6).
  The server already treats an absent value as «all», but it changes URLs, saved filters and requests of
  four lists; the owner chose to keep the stand-in.
- Search in the strip's selects everywhere, widths by the kind's default, search always last. Each was
  offered and each visibly moves fields people have learned; decisions 2, 3 and 4 keep what was there.

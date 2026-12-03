# ADR 0253. Office-equipment request form: one kind, the requester, objects without the code

- Статус: Принято (02.12.2026). Implemented on branch `orgtech-1b` of the first wave of customer
  remarks; the release entry belongs to the wave's integration
- Домены: оргтехника
- Изменяет: [ADR 0133](0133-service-request-unified-cycle.md) — the choice of the request kind in the
  form: «Чем помочь» (repair or consumables) leaves the form, a new request is always a repair
  (decision 1). The kind itself, the consumable cycle and old consumable requests stay
- Изменяет: [ADR 0177](0177-office-equipment-request-subject.md) — the field «Для кого заявка» and
  the way the author's site and department reach the request: the customer department is derived
  from the author, the object-axis author names his own site in the field that the department axis
  already used (decision 2). The server side of ADR 0177 (scope by the final site, the hint order of
  `resolveCustomerDepartment`) is untouched
- Изменяет: [ADR 0123](0123-request-customer-selection.md) — its office-equipment half: the
  «Объект/отдел» customer picker of the request form (the header note on ADR 0085 §8 and decision 9,
  the composition of the field) leaves the form, the customer being derived from the author
  (decision 2). The shared picker of vehicle and mechanization requests, and the server rules of
  decisions 10 and 11 (`null` versus an absent field, restrictions checked on a real change), stay
- Изменяет: [ADR 0215](0215-service-request-current-place.md) — the wording of a unit's place
  (`officeEquipmentPlaceWords`): the site goes by its name, without the code (decision 5)
- Связано: [ADR 0230](0230-request-local-drafts.md) (decision 1 touches what a restored draft
  carries), [ADR 0236](0236-office-equipment-several-open-requests.md) (the open-on-unit hint no
  longer filters by kind), [ADR 0252](0252-office-equipment-list-search-and-statuses.md) (the list's
  site filter already shows the name and searches the code — the same device, extended here),
  [ADR 0094](0094-form-blockers.md) (a refusal lands under its field)
- Миграции: none
- Область: contracts — [office-equipment.ts](../../packages/contracts/src/office-equipment.ts)
  (`officeEquipmentPlaceWords`); API —
  [service-request-mail.ts](../../apps/api/src/services/service-request-mail.ts),
  [office-equipment-candidate-mail.ts](../../apps/api/src/services/office-equipment-candidate-mail.ts);
  portal — [ServiceRequestForm.tsx](../../apps/web/src/pages/service/ServiceRequestForm.tsx),
  [ServiceRequestSubject.tsx](../../apps/web/src/pages/service/ServiceRequestSubject.tsx),
  [ServiceRequestEquipmentField.tsx](../../apps/web/src/pages/service/ServiceRequestEquipmentField.tsx),
  [ServiceRequestRequesterPlace.tsx](../../apps/web/src/pages/service/ServiceRequestRequesterPlace.tsx),
  [serviceRequestSubmit.ts](../../apps/web/src/pages/service/serviceRequestSubmit.ts),
  [serviceRequestFailure.ts](../../apps/web/src/pages/service/serviceRequestFailure.ts),
  [useServiceRequestDraft.tsx](../../apps/web/src/pages/service/useServiceRequestDraft.tsx),
  [ServiceRequestOpenOnUnit.tsx](../../apps/web/src/pages/service/ServiceRequestOpenOnUnit.tsx),
  [serviceRequestCard.tsx](../../apps/web/src/pages/service/serviceRequestCard.tsx),
  [serviceRequestViewFields.tsx](../../apps/web/src/pages/service/serviceRequestViewFields.tsx),
  [subject.ts](../../apps/web/src/entities/service-request/model/subject.ts),
  [requester.ts](../../apps/web/src/entities/service-request/model/requester.ts),
  [objectChoices.ts](../../apps/web/src/entities/office-equipment/model/objectChoices.ts); tests —
  [form without the retired fields](../../apps/web/test/service-request-customer.test.tsx),
  [without a unit](../../apps/web/test/service-without-equipment.test.tsx),
  [requester line](../../apps/web/test/service-request-requester-line.test.tsx),
  [edit keeps customer and comment, db](../../apps/api/test/service-request-customer.db.test.ts)

## Context

The customer (02.12.2026, remark 3 of the list of eight, and the card part of remark 2) found the
request form asking questions nobody could answer or wanted to:

1. **«Чем помочь»** — repair or consumables. People filed a cartridge as a repair and a fault as a
   consumable; the executors read both the same way.
2. **«Для кого заявка»** — a mixed list of sites and departments. A person asking for his own printer
   is not choosing a customer: the object is enough, and the list was a question with one honest
   answer.
3. **«Что ещё важно знать»** — a second free-text box beside «Описание»; nobody could say which of
   the two to write in.
4. The labels spoke of «Какой аппарат» and «Кто обращается»; the customer's words are «Наименование
   аппарата» and «Заявитель».
5. The phone card and the card's status row said «Ждёт: сегодня» — a measure of the wait, not an
   answer to "whose request is this". The customer wanted the requester's name and the day it was
   filed.
6. Object names carried their working code in front («ОБ-1 — ЖК Северный») on every office-equipment
   screen and in every letter. People of this module know sites by name.

Removing a question from the form is not removing it from the server: the create schema, the scope
rules and the old requests are unchanged, so the work is to say the same things without asking.

## Decisions

### 1. One kind, and a draft cannot bring the old one back

The kind switch leaves the form. A new request is sent with an explicit `kind: 'repair'` (not left to
the schema default: a receipt replay and an older server both read the body as sent). Editing never
sent the kind. A request filed as `consumable` before stays what it is: its tab, its cycle and its
placeholder in the edit form.

A local draft (ADR 0230) saved before this release carries `kind`, `customer` and `comment`.
`useServiceRequestDraft` drops them when restoring: a restored `consumable` would file a repair as a
stock request, and a restored customer key would name a department or site the form cannot show or
change. The rest of the draft is restored as before.

The open-on-unit hint (ADR 0236) no longer filters by kind: the form creates one kind, and an old
consumables request still open on the unit is one the person should know about.

### 2. The customer is derived from the author; the form sends it only where it knows better

The create body used to carry the customer explicitly: a department id, or `null` for "from a site",
plus the site for a request without a unit. Without the field, the portal sends:

| Case                                                       | Body                                                                                                                          |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Unit or reported device, author has one department or none | no `customerDepartmentId` — the server hint applies (owner department, then the author's sole one)                            |
| Unit or reported device, author has several departments    | `customerDepartmentId` = the department named in «Откуда обращаетесь» (the server refuses to choose between several)          |
| No unit, department-axis author                            | `customerDepartmentId` = the sole department, or the one named in «Откуда обращаетесь»; no `objectId` (the server refuses it) |
| No unit, anyone else (object axis, module-wide scope)      | `objectId` = the field «Объект»; **no** department (the schema allows exactly one customer)                                   |

The key point is that the department is **absent**, never `null`: `null` means "from a site, do not
apply the hint" and would make a department role fail the server's own check. «Откуда обращаетесь»
stays the one place the portal asks for a department.

A unit that stands outside the author's sites (`objectInOwnScope: false`) used to be answered by the
customer picker for an object-axis author, who chose his own site there, and by a separate field for a
department-axis author. Both now use the separate field «На какой вашей площадке он стоит» (the old
`askOwnSite`), over the author's own sites: those of his departments for a department role, his own
objects for an object role. It is required, auto-filled when there is a single choice, and sends the
override pair.

`objectId` therefore means two things in one form field (the site the unit really stands on / the
customer site of a request without a unit), told apart by whether a unit is chosen. A site picked for
one meaning must not be read as the other, so the person's own change of the unit clears the pair
(`ServiceRequestEquipmentField`); the block that owns the first meaning keeps its own reset for
programmatic changes.

The refusal alias `customerDepartmentId → customer` is retired: nothing in the form is named
`customer`. A refusal about the department lands under «Откуда обращаетесь» when that field is on
screen, otherwise it stays a toast — there is nothing the person can fix. A refusal about `objectId`
needs no alias: both of its meanings have a field of that name.

`useServiceRequestCustomer` and `ServiceRequestCustomerField` are deleted: their only consumer was
this form. The shared `useRequestCustomerOptions` is untouched (vehicle and mechanization requests use
it).

### 3. An edit sends neither the customer nor the comment

The server reads an absent `customerDepartmentId` and an absent `comment` as "unchanged" and a present
one as a change to validate. The form used to send both on every edit (`comment: values.comment ?? ''`
wiped the saved comment on the first edit of a phone number; the customer was re-sent so that a
cross-scope approver was not locked out). With the fields gone the portal says nothing about them.
Pinned by a database test of the PATCH contract and by the portal test of the request body.

«Что ещё важно знать» is removed from the form. The card shows the comment, under «Комментарий», only
when it is not empty: old requests keep it readable, new ones do not carry a dash in a field nobody can
fill any more.

### 4. Labels

«Наименование аппарата» (form field, card, action-window header); «Заявитель» (form, card, the grid
column «Контакт», the letter line «Контакт:» → «Заявитель:», error labels). The row «Откуда обращаются»
keeps its name: it is the author's department or site, a different fact from the person to call.

«Что ещё важно знать» is still the label of the **device-report dialog**
([ReportEquipmentModal.tsx](../../apps/web/src/features/missing-equipment/ui/ReportEquipmentModal.tsx)),
on purpose: there it is the device's own comment («стоит у бухгалтерии, наклейки нет»), written to the
report about the device, not the removed second free-text box of the request form (decision 3). A
search for the phrase finds it in that dialog only, and that is correct.

### 5. The card says who asked and when

The phone card line «Ждёт: …» and the detail card's status row «ждёт …» become
`serviceRequestRequesterLine`: «<Заявитель> · <дата создания>» (`responsibleName` and the creation
day). The wait is not gone: the desktop status tag keeps its age suffix and the «Ждёт» column stays.
One function serves both places, so the phone and the card cannot tell different stories.

### 6. Sites without the code, searchable by it

Across the office-equipment screens a site is named by its name only:

- the place wording `officeEquipmentPlaceWords` (no more `objectCode`): the card header, the unit's
  history, the move window, and **the letters**, which print the same function — a contractor and an
  executor read one wording;
- the letter lines «Где стоит», «В заявке указано» and the candidate letter's «Где стоит»;
- the request's site label (`serviceRequestObjectLabel`), the selector option label, the candidate
  views, the unit card's phone line and the history header;
- the unit list's «Объект» column (the name alone; the server already sorts it by name), the unit's
  movement rows and full history, the history export, and the move entries of the request card's
  history (they still decide «moved or not» by the site ids: two sites can share a name);
- every site select of the module: the override and customer-site fields, «Откуда обращаетесь» on the
  object axis, the move window, the report-a-device window and its review, the unit form, and the
  filters of the unit list, the warranty registry and the directory.

The code stays **searchable**: the options come from the raw site records
(`officeEquipmentObjectChoices`: `label` = name, `searchText` = code) and the selects search by
`FILTER_OPTION_SEARCH_PROPS` (ADR 0252). The shared `objectOptionsQuery` keeps «code — name» for the
vehicle, waste and mechanization forms. Two sites with one name look alike in a list; the customer
asked for it knowingly, and the code typed into the search tells them apart.

Not changed on purpose: the department labels keep their codes (the remark is about objects). Two
server texts still print «code · name», because they exist to tell apart sites that share a name: the
refusal of a move whose «from» side no longer matches the card (`routes/office-equipment.ts`), and
the change log of the candidate review (`office-equipment-candidate-diff.ts`).

## Consequences

- A request filed by a department-axis author without a unit is filed under his department; by an
  object-axis author, on the chosen site. A request with a unit by an author with one department no
  longer names a department in the body — the server's hint decides: the unit's owner department
  when the author belongs to it, otherwise his sole department (the picker used to send the sole
  department explicitly).
- An object-axis author with a unit on another site now answers «На какой вашей площадке он стоит»
  where he used to answer «Для кого заявка»; the stored request is the same.
- Old tabs (client floor 8) keep sending the customer and the comment; the server accepts both.
- The letters read «Заявитель:» instead of «Контакт:» and no longer print object codes; anything
  that parsed them would break — nothing in the repository does.
- The user guides that show the old form need the wave's release text.

## Not done

- The server did not change beyond the site wording of the history export and of the request card's
  move entries: no new route, no migration, no schema change. The create schema still accepts
  `kind: 'consumable'` and a comment.
- No automatic mapping of a restored draft's old customer key to the new «Объект» field: the person
  picks the site again.

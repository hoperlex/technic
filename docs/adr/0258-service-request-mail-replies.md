# ADR 0258. Replies by mail to office equipment request letters

- Статус: Реализовано (03.12.2026), release 0.1.149.0259; not deployed
- Домены: оргтехника, почта
- Изменяет: [ADR 0227](0227-service-request-requester-mail.md) — D4 and E5 (a requester letter is
  answered at the `repair` address, no longer at the portal's general one) and the footer wording
  of E4; [ADR 0159](0159-service-request-mail-events.md) — decision 8 (its closing statement that
  a reply "will not reach the discussion" is changed: it stays true while the intake is switched
  off, and once it is on a reply reaches the discussion — the intake section; the footers of the
  first section never promise either); [ADR 0141](0141-service-request-chat.md) — «a message is
  written in the portal»: a message may also arrive by mail (origin `mail`, with the sender's
  address and, for a company's shared mailbox, no author); [ADR 0160](0160-service-request-audiences.md)
  — the audience of a message's files (already cut by the attachments decision named in «Связано»)
  is joined by the sender's address, which every reader of the discussion sees, the requester
  included
- Связано: [ADR 0153](0153-service-request-contractor-mail.md) (the `repair` channel, the company's
  shared mailbox and the service letters), [ADR 0254](0254-service-request-chat-attachments.md)
  (the insert function and the audience of a message's files, which the intake uses),
  [ADR 0233](0233-database-pool-deadlines-and-self-restart.md) (the worker survives the drops of
  the mailbox's connection), [ADR 0197](0197-device-mail-telemetry.md) (the mailbox transports and
  the shape of the cursor the intake reuses), [ADR 0191](0191-version-numbering.md) (the release
  record)
- Миграции: [the intake tables, the origin `mail`](../../apps/api/drizzle/0438_service_request_mail_intake.sql)
- Область: [service-request-mail.ts](../../apps/api/src/services/service-request-mail.ts) (the
  author's footer; the audit row of a plan whose actor is no account),
  [service-request-mail-audience.ts](../../apps/api/src/services/service-request-mail-audience.ts)
  (the Reply-To of named own executors),
  [service-request-requester-mail.ts](../../apps/api/src/services/service-request-requester-mail.ts)
  (the Reply-To of the author's letters),
  [service-request-bulk.ts](../../apps/api/src/services/service-request-bulk.ts) (the author's
  digest), [admin-mail.ts](../../apps/api/src/routes/admin-mail.ts) (the debug sample),
  [mail-transport.ts](../../apps/worker/src/mail-transport.ts) (headers of every letter),
  [module-mail.ts](../../packages/contracts/src/module-mail.ts) (the enable warning and the event
  hints), the intake — schema [schema.ts](../../apps/api/src/db/schema.ts), contracts
  [service-reply-mail.ts](../../packages/contracts/src/service-reply-mail.ts) and
  [service-requests.ts](../../packages/contracts/src/service-requests.ts), API
  [service-reply-mail](../../apps/api/src/services/service-reply-mail),
  [internal-service-reply-mail.ts](../../apps/api/src/routes/internal-service-reply-mail.ts),
  [service-request-chat.ts](../../apps/api/src/services/service-request-chat.ts), worker
  [service-reply-mail](../../apps/worker/src/service-reply-mail), portal
  [ServiceChatFeed.tsx](../../apps/web/src/features/service-chat/ui/ServiceChatFeed.tsx), runbook
  [runbook.md](../runbook.md) («Оргтехника: включение приёма ответов по почте»), tests —
  [service-mail-subject.test.ts](../../apps/api/test/service-mail-subject.test.ts),
  [service-request-requester-mail.db.test.ts](../../apps/api/test/service-request-requester-mail.db.test.ts),
  [service-request-mail.db.test.ts](../../apps/api/test/service-request-mail.db.test.ts),
  [mail-auto-headers.test.ts](../../apps/worker/test/mail-auto-headers.test.ts),
  [service-reply-mail-intake.db.test.ts](../../apps/api/test/service-reply-mail-intake.db.test.ts),
  [service-reply-mail-quotes.test.ts](../../apps/api/test/service-reply-mail-quotes.test.ts),
  [service-reply-mail-parse.test.ts](../../apps/api/test/service-reply-mail-parse.test.ts),
  [service-reply-mail-contracts.test.ts](../../apps/api/test/service-reply-mail-contracts.test.ts),
  [service-reply-mail.test.ts](../../apps/worker/test/service-reply-mail.test.ts) — and the list of
  unmatched letters: [letters.ts](../../apps/api/src/services/service-reply-mail/letters.ts),
  [service-reply-mail-letters.ts](../../apps/api/src/routes/service-reply-mail-letters.ts) (routes),
  the rows of [access-manifest.ts](../../apps/api/src/lib/access-manifest.ts), the door in
  [access-model.md](../access-model.md) (9.6), the portal's tab
  [UnmatchedMailLetters.tsx](../../apps/web/src/pages/service/UnmatchedMailLetters.tsx) with
  [service-reply-mail-review](../../apps/web/src/features/service-reply-mail-review), tests
  [service-reply-mail-letters.db.test.ts](../../apps/api/test/service-reply-mail-letters.db.test.ts),
  [service-reply-mail-letters.test.tsx](../../apps/web/test/service-reply-mail-letters.test.tsx)

**Sections.** The first section (outgoing letters, stream 2А-2), the second (the intake of incoming
letters, stream 2А-1) and the third (the list of unmatched letters, stream 2А-3) are all implemented.
The intake ships switched OFF (no mailbox access at the customer yet) and is enabled by the owner
later; the list's tab does not exist until the intake has left a trace (L2).

## Context

Owner survey of 02.12.2026 (customer remarks, wave 2): people answer letters about a request by
mail, and the answer should not be lost. The decisions that frame this ADR:

- **Replies keep going to `repair@`.** The office-equipment service works in that mailbox; the
  customer's mail server will copy the replies into a folder the portal's worker reads (the intake
  section). The Reply-To of the requester letters moves from the portal's general address, which
  nobody reads, to `repair@`.
- **Minimal matching**: the request number in the subject plus a known sender; an unmatched letter
  goes to a list for the administrator.
- **The customer has not granted IMAP access yet.** The intake ships switched off and is enabled by
  the owner later. Everything written into an outgoing letter must therefore be true both before
  and after that switch: a reply reaches the service mailbox in both worlds, and appears in the
  portal discussion only in one of them.

Before this decision the letters said the opposite. The author's footer (ADR 0227, D4, E4) told him
that nobody reads a reply — correct for the portal's general address, wrong for the service people
who would in fact receive it once the Reply-To moves. The service letters' footers already named the
service mailbox (ADR 0159, decision 8, which also warned that a reply does not reach the
discussion). The worker marked no letter as machine-generated, so an out-of-office answer to a
portal letter was indistinguishable from a person's reply. The subject carried the request number,
but nothing pinned its shape, and the intake will read it.

## Decision

### Outgoing letters (stream 2А-2)

**O1. The Reply-To of every letter to the author is the `repair` channel address**, set explicitly,
as it already is on the service letters (`ctx.channelEmail`). It covers the author's status and
message letters, the activity summary of the hourly cap and the bulk-operation digest, and the
debug-send sample, which must show what the author gets. _In code:_ `requesterMailConfig()` no
longer reads `MAIL_REPLY_TO` and `MAIL_FROM` of the default channel and returns `channelEmail` only;
its `channel_missing` outcome now means exactly "the `repair` channel is not configured" — that
channel was already the sender (ADR 0227, D7), so a portal that sent the letters before still sends
them. `MAIL_REPLY_TO` keeps serving the letters of the default channel (accounts, registration,
mailings). The address is set on the letter instead of being left empty for the worker to fill in:
the worker takes the channel's own Reply-To (`MAIL_ACCOUNT_REPAIR_REPLY_TO`) for an empty value,
which an operator may point elsewhere, and the footer below promises a place.

**O2. The footers say where a reply goes and promise nothing more.** The author's footer
(`requesterLetterFooter`, shared by the single letters, the summary and the digest) is now «Ответ
на это письмо уйдёт в службу оргтехники. Написать по заявке можно и в её обсуждении в портале.»
while the request is open. The second sentence is dropped from what is about a closed or cancelled
request — the letters of the closing itself, the summary of such a request and the digest of a
cancel or accept batch — because the discussion of a closed request is frozen and the invitation
would be false.
The service footers (copy, assignment, withdrawal, contractor, internal) already said «Ответ на это
письмо уйдёт в службу оргтехники» and keep their text. The rule for every footer, now and for
the texts the next sections add:

- a reply «goes to the service» — true before and after the intake is switched on;
- a reply never «appears in the portal», «is added to the discussion» or «is read by the
  requester's colleagues» — that depends on the intake being on and on the letter matching, and a
  contractor or an author who counted on it would wait for an answer nobody saw;
- the two established letters of the service side (`waiting_it`, `cancelled`) keep their Reply-To,
  the author's own address, and their footer «уйдёт заявителю»: the service's questions there are
  for the author, and a reply to the author's mailbox does not pass the portal. The rule holds for
  EVERY internal addressee of those two events: the service mailbox and the named own executors
  take `internalReplyTo` (`namedRecipientOf`), so the header of an executor's letter agrees with
  the footer of its body — before this fix the executor's header was the `repair` address while the
  footer promised the requester. For every other event `internalReplyTo` is the `repair` address
  and nothing else changes.

**O3. Every letter carries `Auto-Submitted: auto-generated` and `X-Auto-Response-Suppress: OOF,
AutoReply`.** The two headers are set in the one place that calls the SMTP library
(`createMailTransport`), so no kind of letter, present or future, can leave without them. They are
the sender's half of the auto-reply guard: an automatic answer (out-of-office, a mailbox rule) to a
portal letter lands in the `repair` mailbox and must not be taken for a person's reply, and two
automatic mailboxes must not answer each other in a loop. The Exchange value names the answers to
suppress and is deliberately not `All`: `All` also suppresses delivery and non-delivery reports,
and a bounce for a mistyped contractor address is the portal's only sign that a letter went
nowhere. The intake's own guard on the receiving side (`Auto-Submitted`, `X-Autoreply`,
`Precedence`, its own `From`) is the next section's.

**O4. The subject keeps the request number in a shape the intake parses, and a test pins it.**
The shapes are: service letters `[СРОЧНО · ]СО-<n> · <event label>`; the author's letters
`СО-<n> · <headline>`; the activity summary `СО-<n> — по заявке идёт работа`. The number is the
portal's own form (`formatServiceRequestNumber`). The bulk-operation digest has no number by
design — it speaks of several requests — and a reply to it matches nothing. The pinning test
(`service-mail-subject.test.ts`) builds every service event × audience and every requester status
letter and parses the number back out; the db test of the requester letters checks the summary.
Rewording a subject without the number fails there, not in production as silently unmatched replies.

**O5. What this section does not change.** The addressees of a chat message (the rule of ADR 0141
and 0227 stays), the files in letters (names and a link only, never the files — stream 1В), the
Reply-To of the copies and of the contractor letters (already `repair@`), and the default channel's
letters.

### Incoming letters: the intake (stream 2А-1)

The intake is a mailbox the worker reads and an internal route that decides. It ships **switched
off**: no mailbox access at the customer yet, so the whole of it is built and tested on the
directory transport (`.eml` files in a folder) and starts only when its environment is complete.
What a letter becomes is decided by the API, never by the worker.

**I1. The letters reach the worker by COPY.** Replies keep going to `repair@`, where people work. A
rule on the customer's mail server copies them into a folder, and the worker reads that folder. The
rule is the customer's to set (runbook, «Оргтехника: включение приёма ответов по почте»); a rule that
moves instead of copying takes the replies away from the people they are for.

**I2. Dormant unless configured; its own variables; one cursor in the API.** The worker reads
`SERVICE_REPLY_MAIL_*` (a switch, the transport, the host, the account, the password, the folder, the
period, the batch, the size cap) and nothing of `DEVICE_MAIL_*`: two mailboxes behind one set of
variables are one typo from reading the devices' folder as replies. Without the switch, or with a
setting missing, the worker starts as before and prints ONE line saying which of the two it is —
«switched on and silent» must not look like «switched off». The folder has no default, as in the
device mailbox: the intake takes every letter of the folder it is given, and a forgotten `INBOX` on a
shared mailbox would carry people's correspondence into the storage and the list. The mailbox
transports are the device mailbox's (`createImapMailbox`, `createDirMailbox`, with the IMAP fixes of
27.10.2026 — an `error` listener before `connect()`, a socket timeout — and the worker's loop
watchdog around every visit); the poller itself is a copy of that one's protocol, not a bending of
it, because that one is built around a reset barrier a human reply does not need. The cursor
(`service_reply_mail_mailboxes`) lives in the API and moves in the same transaction that writes the
letter: the worker marks a letter processed only after the API answered, so a lost answer repeats
the letter and is answered `existed`. A different epoch (`UIDVALIDITY`) resets the cursor and the
mailbox is read again; the letters come back and are dropped by their Message-ID. A letter over the
size cap (default 20 MB, above the device mailbox's 5, and with a matching body limit on the route
computed with the base64 overhead) is not downloaded: it goes as an envelope and becomes an
unmatched row `too_large`.

**I3. Every letter leaves a row, and the row says why.** `service_reply_mail_letters` holds one row
per letter, `matched`, `unmatched` or `ignored`, with a reason from a closed vocabulary — one
`CHECK` holds the pairs «status — reason», the contracts hold the same table
(`SERVICE_REPLY_MAIL_REASONS`), and a database test compares the two. The Message-ID is `UNIQUE`,
and so is the position in the mailbox. The table already has what the list of unmatched letters
needs (the full text, the attachments as the intake saw them, the raw letter's key and expiry, the
columns for «who handled it, when, with what note»), so stream 2А-3 needs no migration. The raw
letter (`message/rfc822`) is stored for matched and unmatched letters and not for ignored ones, and
is deleted after `SERVICE_REPLY_MAIL_RAW_TTL_DAYS` (30) by the same delayed job the device mailbox
uses; the row and the text stay.

**I4. Matching is minimal, as decided.** The request number in the subject plus a known sender;
anything else is an unmatched row.

- The number is `СО-<n>` in any case and in the Cyrillic or Latin spelling (`СО`, `со`, `CO`, and a
  layout switched halfway through), after any hyphen or dash a typographer substitutes, behind
  `Re:`, `Fwd:`, «СРОЧНО · ». It must not follow a letter or a digit (`ПСО-12` is another word), and
  the hyphen is mandatory (`со 5 апреля` is a sentence). Two different numbers: `ambiguous_number`;
  the intake never picks. The parser is in the contracts beside `formatServiceRequestNumber`, and
  the first section pins every subject the portal writes (O4).
- The sender is an **active account** that is a party of THAT request, or **the shared mailbox of the
  company the request is assigned to at this moment**. For an account the intake asks what the
  portal's send route asks: the module's read right, the request's visibility
  (`serviceRequestVisibilityWhere`) and `canWriteChat`, whose «not a party» and «closed» answers are
  told apart (`sender_not_allowed`, `request_closed`). For a company's mailbox the question is one
  contracts predicate (`isAssignedServiceMailbox`, `canServiceMailboxWriteChat`): the address of the
  card's «Email для заявок» equals the sender and the request is open. A company taken off the
  request, or never assigned, writes to nothing. An account that may not write does not close the
  second door: the company's mailbox may also be an address of an account of the same company.
- A closed request (accepted, cancelled) takes no reply: the discussion is read-only there
  (`request_closed`). «Решена» is not closed, and a reply there is a message.
- **The thread, when it is there.** A letter whose `In-Reply-To` / `References` name letters the
  portal sent (`mail_messages.provider_id`) about ANOTHER request than the subject names is
  `thread_mismatch`: a typo, or an attempt to speak into another discussion; either way it is not
  guessed. A letter with no thread, or whose thread the portal does not know, is matched by the
  subject alone. The lookup is a scan of the queue, asked once per letter that has a thread; an
  index would be a migration on a hot table for a question this small.

**I5. Machine letters are not replies.** `Auto-Submitted` other than `no`, `X-Autoreply` and kin,
`Precedence: bulk|junk|auto_reply`, `multipart/report`, a `mailer-daemon` sender, the null return
path, and — as a second signal — the wording of the subject (`Автоответ`, `Out of Office`,
`Undeliverable`) are `ignored` (`auto_reply`, `bounce`). **A letter whose `From` is one of the
portal's own sending addresses is `ignored` (`own_channel`), and that includes staff who answer
FROM the shared `repair@` mailbox itself:** their answers do not reach the discussion. The address
says nothing about WHO of them wrote, and the same `From` is what anybody who forged it would
carry; speaking as the service is the most valuable forgery and this closes it. A person answering
for the service writes in the portal, or from their own address when they have an account that takes
part in the request. The runbook says so in its own words, for the people who will otherwise
wonder where their answer went.

**I6. The text is the new part of the reply.** `mailparser` reads the letter (charsets, HTML-only
letters, nested multiparts). A small stripper of our own cuts the quoted letter and the signature:
the banners and header blocks no reply continues after (`-----Original Message-----`, Outlook's
From/Sent/To/Subject block in both languages, a forwarded-message banner) end the text; an
attribution line («On <date> … wrote:», «<name> <addr> пишет:», «… <addr>:») ends it too, **unless
`>` lines follow**, which is the plain-text client that lets one answer inside the quote — then only
the attribution and the quoted lines go and the answers between them stay. An attribution needs a
digit (a date or a time) or an `@` on the line besides its ending word, as every client's form has
one: «Как я уже писал:» is a sentence of the reply, and a bare «Иван пишет:» is kept as prose. `--`
cuts a signature wherever it stands. A formal sign-off («С уважением», «Best regards») cuts only
when what follows it is a short signature (at most four non-empty lines) and something was said
before it; a phone's or a mail application's footer cuts only by its known wording («Отправлено с
iPhone», «Отправлено из мобильной Почты Mail.ru», «Sent from my iPhone», «Get Outlook for Android»,
…) and only as the last line of the letter or the last two — «Отправлено с курьером вчера» is a
sentence. It errs on the side of keeping text, because matched letters are never reviewed and a
false cut is silent: the raw letter is kept for the retention period either way. A text over 2000 characters (the column's limit) is cut to
1999 plus «…» in the message, and **all of it stays on the log row**. A letter with nothing left and
no file is `empty_body`.

**I7. Files of a reply are the service's.** Each attachment is stored (`service-reply-mail/files/`)
and becomes a row of `files` with no uploader, then a file of the message through 1В's single insert
function with the audience `service` — hidden from the requester in the feed (he sees «вложение
доступно службе»), in the history and at the download link, open to «Ведение», IT and the executors.
A letter never carries files (ADR 0254 stands). Skipped, and written down on the row with the
reason: an image the HTML embeds (inside `multipart/related`, or a `cid:` the HTML uses — an image
attached beside the text is a photo and is kept, Apple Mail's Content-ID notwithstanding),
`winmail.dat`, a file over the portal's size limit, the eleventh and the rest. The objects are
written BEFORE the transaction and deleted if it fails; a process that dies in between leaves
strays under the prefix, which is better than a row pointing at nothing. A refusal of the storage
is a pause, not a verdict (I9).

**I8. The message is addressed to the operator side and mailed by the one rule.** Origin `mail`,
addressee «Оргтехнике (ведение)». It is mailed by `queueChatMessageMails` — the same function the
send route calls, extracted so that «who is mailed about a message» lives in one place — with the
sender excluded as for any actor (an account by its address and its company, a company's mailbox by
its company). The planner's audit row has no actor for a sender that is no account; the log row
keeps the address. The message is a `mail` message, which is the one place it differs from a
portal one: its author is the sender's account when the address is one and EMPTY for a company's
mailbox, and the sender's address is on the message (`service_request_messages.mail_from`) for both,
because messages are immutable and cited in disputes, and the log is a working table. The portal
prints «получено по почте от <адрес>» (`mailFrom` in the feed's DTO), the history says «сообщение по
почте» and names the address when there is no account.

**I9. Idempotence, and what failure does.**

- The same letter twice (a lost answer; a copy that arrived by two routes) is one message: the
  position and the Message-ID are `UNIQUE`, a letter without an id is keyed by a hash of its bytes,
  and the second arrival answers `existed` and moves the cursor all the same.
- The decision is made before anything is written and **checked again under the request's lock**: the
  request's status and assigned company are compared with what the decision stood on, and a mismatch
  decides the letter again (once).
- A refusal of the storage answers 503 with its own code (`service_reply_mail_paused`): the worker
  leaves the letter in the mailbox and the cursor stands; the stuck counter does not count it.
- The stuck counter is the device mailbox's idea in small: the route's error hook counts a failure
  that distinguishes the letter (not a pause, a closed door or a rate limit); after ten attempts on
  the same letter (epoch and UID together) the next attempt writes it as `ignored /
processing_failed` and the mailbox moves on. One poison letter must not stop the intake for good.
- A parse failure is `unmatched / parse_failed` with the raw letter stored: the only copy of what was
  sent. The portal does not show it (L3: the raw letter never reaches a browser) and the list refuses
  to attach it (L7); an administrator takes it out of the storage by its key (runbook, «The list of
  unmatched letters in the portal») and reads it in a mail client.

### The list of unmatched letters (stream 2А-3)

A letter the intake could not place — no number in the subject, an unknown sender, a closed request,
a letter over the size cap — is a row of `service_reply_mail_letters` with the status `unmatched` and
a reason (I3). This section is what a person does with that row. It needed no migration: the table
already holds the text, the attachments as the intake saw them, the raw letter's key and expiry, and
the three columns for «who handled it, when, with what note» (`handled_by`, `handled_at`,
`handled_note`) with their check.

**L1. Who: the administrator and the holder of «Ведение», by one contracts predicate.**
`canHandleUnmatchedServiceMail` is `actsAsServiceOperator` — the `admin` role or the code of the set
`office_equipment_operator`, and never a contractor, even one who was handed the set by hand. The
routes ask it in the handler, FIRST, before any read, and the portal asks the same function to decide
whether the tab exists, so the two cannot disagree. The route guard is only the module's read right
(`serviceRequests.read`): the closest permission, `serviceRequests.status`, is the contractor's too,
and a set's code is not a permission, so the real door cannot be written as a right in the manifest.
The manifest rows say `serviceRequests.read`. What proves the door: `access-conditions.test.ts` (the
guard asks `serviceRequests.read`, and a subject with the right but no code of «Ведение» gets the
handler's own refusal, «Нераспознанные письма разбирает ведущий заявки», 403, before any read) and
`service-reply-mail-letters.db.test.ts` (the administrator and «Ведение» in; a requester, a
contractor and a reader of another site get 403 on every route; nobody signed in gets 401), plus the
contracts test of the predicate; `route-authorization.test.ts` only checks that a guard is declared
on every route and `access-manifest.test.ts` that the rows match the routes — neither proves who is
admitted. Everybody else gets 403 and no tab; the door is described in
[access-model.md](../access-model.md), 9.6.

**The right is the gate, and the area of the role still applies.** «Ведение» is a set on top of a
role and keeps the role's area (a site, a department: `docs/access-model.md`, «Надстройка не меняет
область»); a letter that names a request outside it would show that request's number, its sender and
its whole text to a person who may not open the request. So every read of a letter goes through one
SQL condition, `visibleLetterWhere` in `letters.ts`, over a join with `service_requests`: **a letter
is visible when it names no request (`request_id IS NULL` — no number, two numbers, a number that
names nothing: it has no area to check, and every holder of the right sees it) or when the request
it names is visible to the reader by the module's own visibility (`serviceRequestVisibilityWhere`,
the predicate of the list of requests)**. The administrator's visibility is unrestricted, so he sees
every letter. The condition is applied by the badge (it counts only what the list will show), the
list and its total, the one-letter view, the discard and the attach; outside the area the last
three answer 404 — the letter does not exist for that reader, the same answer as for an id that
does not — before any other refusal. `intakeSeen` stays global: it says nothing about any letter's
content. The condition is a join and never a correlated subquery, because the visibility predicate
is written in columns of `service_requests` and a correlation inside a one-table select loses its
qualifications silently. No new permission was made: it would be a migration of
every set that holds it, for a rule the code of «Ведение» already states.

**L2. The tab exists only after the intake has left a trace.** The intake ships switched off, and a
tab «Нераспознанные письма» sitting empty in prod for weeks would make people ask whether the mail
works. `GET …/summary` answers `{ count, intakeSeen }` with one query (the count by the partial
index of `unmatched` letters, and whether any letter or any cursor row of the mailbox exists), and the
portal shows the tab only when `intakeSeen` is true: a letter of ANY status (an ignored auto-reply
proves the mailbox was read) or a cursor row (the worker visited, even if the mailbox was empty or
unreadable). The count is the badge: «Нераспознанные письма (3)», with no number at zero. The cursor
row is never deleted, so once the worker has visited the tab stays, also if the intake is switched
off again — the letters it took are still there to decide. The copy never says the intake is on.

**L3. The list is short, newest first, and shows the letter's text, never its bytes.** Only
`unmatched` letters, in pages (`page`, `pageSize` up to 100, 50 by default) ordered by `received_at`
descending — the order the partial index is built for, and the question of a person opening the tab
is «what came in», not «whose turn» as in the device mailbox's queue. A row carries the sender, the
subject, the reason in the contracts' words, a preview of 240 characters, the number of attachments
and `rawAvailable`. One letter adds the whole text the intake extracted (up to 50 000 characters,
quotes and signature cut), the names, sizes and states of the attachments, and the request the
subject named — only when the reader may see that request. **The raw letter is never handed to the
browser**: it is an unscreened file from a stranger, kept for retention and for the attach. A letter
that is not `unmatched` (taken by the intake, or already decided) is not on the list: the routes
answer 409 `service_reply_mail_handled`, an id that does not exist 404.

**L4. Attaching is the intake's own write, not a copy of it.** The part of `intake.ts` that writes a
message that came by mail — the rows of `files` with no uploader, the `mail` message with its
sender's address, the addressee «Оргтехнике (ведение)», the files with the audience `service`, the
letters by `queueChatMessageMails` — is one exported function (`postMailMessage`), and the intake and
the attach both end in it. A copy would let the second silently show a mail-born file to the
requester or skip the office's letter. The attach reads the raw letter back from the storage,
parses it with the intake's parser, plans the attachments with the intake's plan, and writes. What
differs is what only a person decides:

- **The text is the one on the row** — what the operator read on the screen, not a second parse.
- **The message has no author, whoever the sender is.** The intake gives a message the sender's
  account as its author because it matched the address to a party of THAT request; an operator
  attaching a letter vouches for where it belongs and nothing about who wrote it, and printing the
  account's name would repeat the unverified `From` with the operator's signature under it. The
  sender is named by the address on the message («получено по почте от <адрес>»), as a company's
  shared mailbox is.
- **Files follow the consumables rule by its request half.** The sender of a letter attached by hand
  is not vouched for as an account, so `serviceConsumablesHiddenFromContractors(request)` is the
  whole question, as it is for a company's mailbox in the intake: on a consumables request the text
  is taken, the files are not, and the row lists them as `skipped / contractor_consumables`. A letter
  with no text whose only files are refused has nothing to post and is refused (422
  `service_reply_mail_empty`).
- **The operator is recorded in three places.** On the letter row (`matched / attached`, `handled_by`,
  `handled_at`, `handled_note`, the request and the message); in the request's history, where the
  line of the message gets «· привязано вручную: <ФИО оператора>» (a join by `chat_message_id` in the
  history of the discussion — the line keeps its kind `chatMessage`, so there is no new kind for old
  bundles to stumble on, and a person who was deleted since reads «оператор»); and in the audit
  (`serviceReplyMail.attach`, with the request, the message and the reason it was unmatched).
- **The office is mailed by the normal rule**, the sender excluded by his address, as for any message
  of origin `mail`.

**L5. The request is named by its number, and the refusals are the neighbours' codes.** The operator
types the number as people say it (`12` for СО-12); the screen suggests the request the subject named
unless it is closed. The order of the refusals is the order of what the operator can still fix: the
letter first (decided already — 409 `service_reply_mail_handled`; its raw gone — 409
`service_reply_mail_raw_gone`; unreadable — 409 `service_reply_mail_unreadable`), then the request
(no such number or archived — 404; outside the operator's scope, `serviceRequestVisibilityWhere` —
403; closed — 409 `chat_frozen`, the send route's own code), then the content (422). Everything that
costs something — the raw letter read back, the files written to the storage — comes after the cheap
refusals, and the objects are taken back if the transaction fails (statement 3 of the intake). **The
locks: the request row first, the letter row second**, the order of every writer of a message; two
operators attaching the same letter meet at the letter's lock and the second finds it `matched`
(409), its files taken back with its failed transaction. The request is read again under its lock:
it may have been closed while the raw letter was parsed. A refusal of the storage is a 503 with the
intake's pause code, and the letter stays on the list.

**The attach writes into a request's discussion from outside the request module's own doors.** The
routes of the module (`/api/v1/service-requests/…`) are described by a second manifest of area and
side (`service-access-manifest.ts`), and this route is not among them: its prefix is the letters', a
letter having no request yet. That is acceptable because the gate is stricter than the module's own
send route, not looser: the operator predicate of L1 (the discussion is written by the operator side
only here), the area rule of L1 on the letter, the visibility of the TARGET request
(`serviceRequestVisibilityWhere`, 403 outside it), and the closed corridor (409 `chat_frozen`) —
asked under the request's lock. What it does not ask is `canWriteChat`: the operator vouches for
where the letter belongs, and the message has no author a rule could be asked about.

**L6. Discarding is final.** `ignored / discarded`, the operator, the moment and an optional note
(up to 500 characters, trimmed) on the row, an audit line (`serviceReplyMail.discard`). The letter
stays in the log — the answer to «why was my reply not in the portal» a month later — and only the
list forgets it. Nothing brings it back: no list of discarded letters and no reverse route, and the
screen's confirmation says so. The raw letter is not deleted early; its retention job is the one
mechanism that deletes it.

**L7. Retention: the existing delayed job, and what the portal does when it has run.** The raw letter
is deleted `SERVICE_REPLY_MAIL_RAW_TTL_DAYS` (30) after the portal took it by the `delete_s3_object`
job that the intake's transaction queued with the key (I3), at the very date it wrote on the row —
a test compares the two. This stream adds no second job and no sweep: the worker's handler is the
common one, and two sweepers could disagree. The row keeps the key and the date after the object is
gone, so the portal decides by the date (`rawAvailable` = a key and a date in the future) and, for
a letter read a moment before the job's turn, by the object itself (a missing object answers the same
409). A letter whose raw is gone — past its date, deleted, or never stored (`too_large`, which was
never downloaded) — **can only be discarded**: the screen says so in words and keeps the attach dark,
and the API answers 409 `service_reply_mail_raw_gone`. A `parse_failed` letter has a raw but no text
and no way to read it: 409 `service_reply_mail_unreadable`, discard only. The row, the text and the
reason stay after the raw is gone, and the list does not age letters out: an unmatched letter waits
for a person.

**L8. Additive for old bundles.** Five new routes and a new tab; nothing changes a body or a query
param that an old bundle sends. An old bundle never shows the tab (it does not know it) and shows the
messages attached by hand as it shows the intake's own (I8, the old-bundle consequence). The
contracts gain a predicate, types and constants and **no schema call**: the module is re-exported
by the index that the portal's bundle imports, and a top-level call there is a cost on every
screen; the request bodies are validated by schemas in the route file.

### The `From` exposure, and its limits

The `From` address is a claim the portal acts on. Nothing here verifies it: no SPF, DKIM or DMARC
result is read, and the customer's mail server may or may not have checked it. This is the owner's
choice with the matching he asked for, and it is named here so that nobody finds it later.

What a forger needs: a request number (they are small consecutive integers) and an address the portal
knows (an account's, or a company's shared mailbox; staff addresses are easy to learn). What he gets:
a message in that discussion in the name of that sender, labelled «получено по почте от <адрес>» (so
every reader can see it did not come through the portal's sign-in), addressed to the operator side;
and files in front of the office staff, which they will open. What he does not get: any change of a
request (a reply never moves a status, assigns anybody or edits a field), anything read, and the
voice of the service itself — the portal's own `From` is refused (I5).

**The reach of a forged address is the reach of the account.** An administrator may write to every
open request, and a «Ведение» holder to every open request of his scope, so a forged `From` of one of
them lets the forger put a message into any of those discussions — one letter per request, the number
being all he needs. And the one impersonated is the LAST to learn of it: the intake excludes the
actor's own address from the letters about the message (the same rule as for a message he wrote in
the portal), and the message is stored with his account as the author, so it counts as his own and is
never unread for him. The label «получено по почте от <адрес>» is the only visible mark, and it is
shown to the readers of the discussion, not pushed to the person it is written in the name of.

Limits that stay: the thread check stops a forged reply that names a letter about another request but
not one that names nothing; a forged reply to a closed request lands on the list, not in the
discussion, and from there it enters one only by an operator's decision (L4) — who reads the address
on the screen before attaching it, and whose name the history then carries; the requester never sees
the files. The next steps, if the exposure matters in practice,
are in order of cost: show the mail server's authentication verdict (`Authentication-Results`, which
the customer's server writes) and refuse a failed one; require a thread for an account's reply;
a signed token in the `Reply-To` of the portal's letters. None is built, because none was asked and
the customer's server is not the portal's to configure.

## Consequences

- **A requester's reply reaches the service mailbox from the first day**, with or without the
  intake. Before the intake it is an ordinary letter that service staff read and answer by hand;
  the footer does not claim more.
- **A requester who replies to a letter now writes to people**, not to a mailbox nobody opens. The
  volume of mail in `repair@` grows with the number of letters the portal sends to authors.
- **`MAIL_REPLY_TO` no longer matters for requester letters**; the guide
  (`docs/guide-office-equipment-mail.md`) says so. The runbook section on the intake and the
  mailbox is «Оргтехника: включение приёма ответов по почте».
- **Automatic answers to every portal letter are suppressed by the sender's headers** — the old
  queue is affected only for letters not yet sent. Providers that ignore both headers are covered by
  the intake's own guard.
- **Two Reply-To rules remain for the internal side** — `waiting_it` and `cancelled` answer to the
  author's address for every internal addressee, the service mailbox and the named own executors
  alike; all other events answer to `repair@`. A reply to the first two never passes the portal's
  mailbox, so the intake never sees it. Changing that would be a separate decision.

Of the intake (stream 2А-1):

- **Switched off at the release, and the portal does not depend on it.** Until the owner enables it
  the answers are read in `repair@` as before, and a document that came by mail is filed by
  «Ведение» into «Документы» (ADR 0257, decision 6); it is never posted to the chat, where the
  requester would see it. The footers of the first section are true in both worlds.
- **Staff's answers from the shared mailbox do not enter the discussion** (I5). It is said in the
  runbook, and it is the price of closing the forgery of the service's own voice.
- **An unfiltered rule fills the list.** Every letter that reaches `repair@` and is copied is a row,
  spam included; the runbook asks the customer for a condition on the subject (`СО-`). The rows
  of ignored letters are cheap and carry no raw letter; the table is not purged (a decision for when
  it matters), and its text stays.
- **A company's mailbox writes under no name.** Its messages have an empty author and an address.
  An old portal bundle open in a tab takes `authorId === null` for a moved note: it shows such a
  message with no name and with «· дата приблизительная» beside an exact time (the «перенесено из
  примечания исполнителя» tag keys off the origin and does not appear), and a message of an account
  without «получено по почте от …» — until the tab reloads. The text and the time are right. The
  release record may say so.
- **A mail-born message makes the operator side's counter light**, like any message addressed to it,
  and mails the office (the `repair` mailbox) by the normal rule — a second copy of what the people
  there already read as the reply itself, with the link to the portal. The hourly cap per request
  and address bounds it; two automatic mailboxes cannot sustain a loop (I5, O3).
- **A contractor's files on a consumables request are NOT attached; the text is taken.** The portal
  refuses them in the send route («К сообщениям в этой заявке файлы не прикладываются», ADR 0254,
  Р7): the contractor would not see his own file. The intake follows the same rule, by the same
  predicate (the reader built by `chatAttachmentReaderFor` for an account, and
  `serviceConsumablesHiddenFromContractors` for the company's mailbox, which has no account): the
  message carries the text, the files are not stored, and the letter row lists them as `skipped` with
  the reason `contractor_consumables` — the raw letter still holds them for a person who attaches it
  by hand. A letter of such files alone has nothing to post and is `empty_body`. The requester's and
  the office's files on the same request are kept as usual.
- **Four files outside the intake's own set were touched**, each by one reason: the access manifest
  and its two guard tests (two new internal routes), `config.ts` (three variables the API reads),
  the device mailbox's envelope (two optional fields and a UTF-8 read of the header block, which the
  reply mailbox shows for a letter it never downloads), and the discussion's feed and history (the
  new origin).

Of the list of unmatched letters (stream 2А-3):

- **Nothing is visible while the intake is dormant.** Until the worker has visited the mailbox once
  there is no tab, no badge and no mention of letters in the portal; after it the tab stays.
- **A letter left on the list for thirty days loses its files.** The text, the sender and the reason
  stay, the raw letter and with it the attachments do not, and the letter can then only be discarded.
  The runbook says how often the list should be read.
- **A hand-attached message has no author.** The feed shows the address and no name, as for a
  company's mailbox; an old bundle shows it without «получено по почте от …» and with the
  approximate date until the tab reloads (the same effect as I8's). The history names the operator.
- **An operator may attach any letter to any open request he sees**, whoever the letter says it is
  from. The exposure is his judgement, not the `From` claim, and it is on the record: the letter row,
  the history line and the audit all carry his name.
- **Offset paging under a list that grows at its top.** A letter that arrives while a person reads
  page 1 shifts the rows, and one may repeat on page 2. The list is short and the repeat is harmless;
  a cursor would be the answer if it ever mattered.
- **On a request of the legacy kind `consumable`, a hand-attached letter drops ALL its files, not
  only a contractor's.** The sender of a letter attached by hand is not vouched for as an account, so
  the request half of the consumables rule (`serviceConsumablesHiddenFromContractors`) is the whole
  question, as for a company's mailbox in the intake: the text is taken, every file is recorded as
  `skipped / contractor_consumables` and stays in the raw letter until its date. Files of the
  customer's own staff on such a request cannot be brought in by hand either; they are attached in
  the portal's own chat or documents.

## Rejected alternatives (the intake)

- **Reuse the origin `import` for a mail message.** `import` means «moved note, no author,
  approximate time, a hash that makes it idempotent»; a mail message has an exact time and a sender.
  Two meanings behind one word is the defect the vocabulary's `CHECK` exists to prevent.
- **Put the sender into a table of senders and join.** The message is immutable and cited in
  disputes; the log is a working table. The address on the message survives whatever happens to the
  log.
- **Keep the cursor in the worker.** In the process' memory it does not survive a restart, and the
  worker has no table of its own and does not read the database.
- **Parse in the worker.** Whether a letter is a reply depends on rights, requests and dictionaries
  that live in the API; a second copy in the worker diverges silently.
- **Save the attachments of an unmatched letter at once.** With no request there is no message to
  link the files to, and an unlinked file is deleted by the orphan sweep after a day. They stay in
  the raw letter and are taken when a person attaches it (the next section).
- **A database switch (a feature flag) to pause the intake.** The environment switch and a restart
  of the worker are enough for an operation that is off at the release and on once; the pause code
  of the route already covers «the portal cannot take letters now». A flag is cheap to add if the
  owner wants a button.
- **Refuse the letter (an error status) when it is not a reply.** The worker would stop the batch at
  it. Every letter the API took, whatever it made of it, is a success; only «the portal could not
  take it» is a refusal.
- **Bend the device mailbox's poller to read both mailboxes.** Its protocol is built around the reset
  barrier of a recreated device mailbox; a human reply needs none, and the two intakes would share
  one wrong turn.

## Rejected alternatives (the list)

- **A permission of its own, or a field in a set.** It would be a migration of every set that holds
  it for a rule the code of «Ведение» already states, and a second answer to «who handles the
  mailbox» next to `actsAsServiceOperator`.
- **The sender's account as the author of a hand-attached message.** It would print the intake's
  unverified claim with a person's signature under it, and the impersonated account would be the last
  to learn of the message (the exposure section).
- **A new kind of history event, or a history line read from the audit.** The line of the message is
  already there; a join adds the operator to it with no new vocabulary for old bundles.
- **Attaching the text of a letter whose raw is gone.** The operator would post half a letter without
  knowing which files were lost; the decision is: past the date, discard.
- **Downloading the raw letter for the operator.** An unscreened file from a stranger, served to a
  browser, for no work the list does.
- **A second retention job, or deleting the raw when a letter is attached or discarded.** One
  mechanism that deletes objects, so that two cannot disagree about when.
- **Hiding the tab by role only.** A portal where the intake never ran would show administrators an
  empty tab for weeks.

## Tests

- `apps/api/test/service-mail-subject.test.ts` — the subject shape, service and requester
  letters, every event and audience (no database).
- `apps/api/test/service-request-requester-mail.db.test.ts` — Reply-To of the single letter, the
  summary and the digest is the `repair` address and not the portal's; the footer wording; the
  summary subject; `requesterMailConfig()` ignores `MAIL_REPLY_TO` and `MAIL_FROM` and answers
  `channel_missing` only without the channel.
- `apps/api/test/service-request-mail.db.test.ts` — a named own executor of a cancelled request
  gets the author as Reply-To, agreeing with the «уйдёт заявителю» footer of its body.
- `apps/worker/test/mail-auto-headers.test.ts` — both headers reach the SMTP library on every send,
  the Exchange value does not suppress delivery reports, and the shared constant survives a send.
- `apps/api/test/service-reply-mail-intake.db.test.ts` — the intake on a database: a reply of the
  requester and of the company's mailbox become `mail` messages (author, address, addressee, the
  quote cut, the raw key and the deletion job); the sender is excluded from the office's letter;
  files are `service`-audience (hidden in the feed, the history and at the link, open to the
  office); every unmatched reason (`unknown_sender`, `sender_not_allowed`, `request_closed`,
  `no_number`, `ambiguous_number`, `request_not_found`, `thread_mismatch`, `empty_body`,
  `too_large`); ignored letters (`auto_reply`, `bounce`, `own_channel`); duplicates by position, by
  Message-ID and by bytes; a new epoch; the storage's refusal as a pause; the stuck letter closed
  after the limit; the secret on both routes; the cursor route; the schema's pair «origin — address»
  and its vocabularies equal to the contracts'.
- `apps/api/test/service-reply-mail-quotes.test.ts`, `service-reply-mail-parse.test.ts`,
  `service-reply-mail-contracts.test.ts` — the stripper (one case per client shape, and the cases
  that must not cut), the parser and the guards on real MIME (charsets, HTML-only, embedded images,
  `winmail.dat`, hostile file names, machine headers), the number in a subject, the company-mailbox
  predicate and the vocabulary (no database).
- `apps/worker/test/service-reply-mail.test.ts` — dormant without the settings and why, no default
  folder, the account's default for an empty value; the poller on the directory transport (the
  cursor, the cap without a download, the mark after the answer, the border of the batch, a vanished
  letter, the mailbox's refusal named to the API next time, an IMAP server that refuses the
  connection); the API client's pause, 413 and secret.
- `apps/api/test/service-reply-mail-letters.db.test.ts` — the list on a database of its own (the
  «intake never seen» cases need an empty one): the summary before and after the worker's first
  visit; the door (the administrator and «Ведение» in; a requester, a contractor and a reader of
  another site get 403 on every route; nobody signed in gets 401); the list (only `unmatched`,
  newest first, paged, previews, `rawAvailable`); one letter whole, with the request hint hidden from
  a reader who may not see it; the attach (a `mail` message with no author and the sender's address,
  the operator side, the letter row, the audit, the history line with the operator's name, the office
  mailed, the count down, the raw letter and its one job untouched); the files (`service`-audience,
  hidden from the requester, open to the office); the consumables rule and the empty letter; the
  refusals (missing, archived, closed, out of scope — the letter and the storage unchanged); the
  race of two operators (one message, one set of files, a 409); the storage's refusal on write and on
  read; a raw past its date, deleted, never stored or unreadable (discard only); the retention job's
  date equal to the row's; the discard (the note, final, 409 on a second one, on an attach after it
  and on a letter the intake took); the area of the role (a «Ведение» of one site neither counts,
  lists, opens, discards nor attaches a letter about another site's request — 404 — while a letter
  with no request, one with two numbers and one with a number that names nothing are everyone's, and
  the administrator sees all; the badge and the total count what the list shows); `attachable` apart
  from `rawAvailable` (an unreadable letter has a raw and cannot be attached); the storage's refusal
  in the list's own words.
- `apps/api/test/service-reply-mail-contracts.test.ts` — the predicate of the list.
- `apps/api/test/access-conditions.test.ts` (the guard of the five routes and the handler's refusal),
  `access-manifest.test.ts` (the rows match the routes) and `route-authorization.test.ts` (a guard is
  declared on each) — they prove the guard, not who is admitted; that is the db suite above.
- `apps/web/test/service-reply-mail-letters.test.tsx` — the tab (for «Ведение» after a trace, with the
  count; without a number at zero; absent while the intake was never seen; absent for a requester and
  a contractor, who do not even ask for the count; a link to it falls back; the list is read again
  when the tab is returned to) and the screen (the
  reasons in the contracts' words, the raw-gone letter, attach by number with the suggestion from the
  subject and the outcome in words, the chat's own set of queries made stale by an attach, no guess
  from a closed request, an unreadable letter told apart from a raw that is gone, a server refusal
  in words, discard asks first).

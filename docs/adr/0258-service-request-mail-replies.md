# ADR 0258. Replies by mail to office equipment request letters

- Статус: Принято (02.12.2026). The first section (outgoing letters, stream 2А-2) is implemented;
  the sections for the mail intake (stream 2А-1) and the list of unmatched letters (stream 2А-3)
  are added to this file by those streams; not deployed
- Домены: оргтехника, почта
- Изменяет: [ADR 0227](0227-service-request-requester-mail.md) — D4 and E5 (a requester letter is
  answered at the `repair` address, no longer at the portal's general one) and the footer wording
  of E4; [ADR 0159](0159-service-request-mail-events.md) — decision 8 (its closing statement that
  a reply "will not reach the discussion" is announced as changed: it stays true until the intake
  of the next sections is switched on, and this section only makes sure no letter says otherwise)
- Связано: [ADR 0153](0153-service-request-contractor-mail.md) (the `repair` channel and the
  service letters), [ADR 0141](0141-service-request-chat.md) (the discussion a reply is meant to
  reach), [ADR 0160](0160-service-request-audiences.md) (the requester audience the author's body
  follows), [ADR 0191](0191-version-numbering.md) (the release record)
- Область: [service-request-mail.ts](../../apps/api/src/services/service-request-mail.ts) (the
  author's footer), [service-request-mail-audience.ts](../../apps/api/src/services/service-request-mail-audience.ts)
  (the Reply-To of named own executors),
  [service-request-requester-mail.ts](../../apps/api/src/services/service-request-requester-mail.ts)
  (the Reply-To of the author's letters),
  [service-request-bulk.ts](../../apps/api/src/services/service-request-bulk.ts) (the author's
  digest), [admin-mail.ts](../../apps/api/src/routes/admin-mail.ts) (the debug sample),
  [mail-transport.ts](../../apps/worker/src/mail-transport.ts) (headers of every letter),
  [module-mail.ts](../../packages/contracts/src/module-mail.ts) (the enable warning and the event
  hints), tests —
  [service-mail-subject.test.ts](../../apps/api/test/service-mail-subject.test.ts),
  [service-request-requester-mail.db.test.ts](../../apps/api/test/service-request-requester-mail.db.test.ts),
  [service-request-mail.db.test.ts](../../apps/api/test/service-request-mail.db.test.ts),
  [mail-auto-headers.test.ts](../../apps/worker/test/mail-auto-headers.test.ts)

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
(`REQUESTER_LETTER_FOOTER`, shared by the single letters, the summary and the digest) is now «Ответ
на это письмо уйдёт в службу оргтехники. Написать по заявке можно и в её обсуждении в портале.»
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

## Consequences

- **A requester's reply reaches the service mailbox from the first day**, with or without the
  intake. Before the intake it is an ordinary letter that service staff read and answer by hand;
  the footer does not claim more.
- **A requester who replies to a letter now writes to people**, not to a mailbox nobody opens. The
  volume of mail in `repair@` grows with the number of letters the portal sends to authors.
- **`MAIL_REPLY_TO` no longer matters for requester letters**; the guide
  (`docs/guide-office-equipment-mail.md`) says so. The runbook section on the intake and the
  mailbox comes with stream 2А-1.
- **Automatic answers to every portal letter are suppressed by the sender's headers** — the old
  queue is affected only for letters not yet sent. Providers that ignore both headers are covered by
  the intake's own guard.
- **Two Reply-To rules remain for the internal side** — `waiting_it` and `cancelled` answer to the
  author's address for every internal addressee, the service mailbox and the named own executors
  alike; all other events answer to `repair@`. A reply to the first two never passes the portal's
  mailbox, so the intake never sees it. Changing that would be a separate decision.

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

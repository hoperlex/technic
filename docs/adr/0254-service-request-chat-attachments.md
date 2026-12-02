# ADR 0254. Attachments in the discussion of an office-equipment request («Вложения в обсуждении заявки оргтехники»)

- Статус: Принято (02.12.2026). Implemented in branch `orgtech-1v` (from commit `f5e132ee`), not
  yet in `origin/main`; ships in the first release of the customer-remarks block
- Домены: оргтехника, файлы-и-распознавание
- Изменяет: [ADR 0141](0141-service-request-chat.md) — the border «вложений в реплике нет» (the
  section «Не входит» and «Цена и границы»): a message may now carry files, and this ADR is where
  the rule for them lives; [ADR 0160](0160-service-request-audiences.md) — the requester audience
  is no longer defined by the document kinds alone: a file in the discussion has its own audience
  (decision 3), and the requester's view of the discussion is cut by it
- Связано: [ADR 0159](0159-service-request-mail-events.md) (letters about messages; a letter never
  carries a file, decision 6), [ADR 0227](0227-service-request-requester-mail.md) (the author's
  letter, which follows the same rule), [ADR 0085](0085-office-equipment-module.md) (the request's own documents,
  `service_request_files` — a different door, untouched), [ADR 0077](0077-release-notes.md) and [ADR 0191](0191-version-numbering.md)
  (the release entry is written by the integrator)
- Миграции: [the link table](../../apps/api/drizzle/0434_service_request_message_files.sql)
- Область: schema — [schema.ts](../../apps/api/src/db/schema.ts); contracts —
  [service-requests.ts](../../packages/contracts/src/service-requests.ts); API —
  [service-request-chat.ts](../../apps/api/src/services/service-request-chat.ts),
  [request-files.ts](../../apps/api/src/services/request-files.ts),
  [files.ts](../../apps/api/src/routes/files.ts),
  [service-requests.ts](../../apps/api/src/routes/service-requests.ts),
  [service-request-history.ts](../../apps/api/src/services/service-request-history.ts),
  [service-request-mail.ts](../../apps/api/src/services/service-request-mail.ts),
  [service-request-requester-mail.ts](../../apps/api/src/services/service-request-requester-mail.ts);
  portal — [service-chat](../../apps/web/src/features/service-chat); tests —
  [service-request-chat-files.db.test.ts](../../apps/api/test/service-request-chat-files.db.test.ts),
  [file-linkage.db.test.ts](../../apps/api/test/file-linkage.db.test.ts),
  [service-chat-contracts.test.ts](../../apps/api/test/service-chat-contracts.test.ts),
  [service-chat-letter-files.test.ts](../../apps/api/test/service-chat-letter-files.test.ts),
  [service-chat.test.tsx](../../apps/web/test/service-chat.test.tsx)

## Context

The customer's remarks of 02.12.2026 move documents out of the card: the service no longer uploads
them to the request, they arrive by email and are shown in the discussion as attachments, and until
the mailbox is connected «Ведение» attaches a mailed document to a message by hand. ADR 0141 closed
that door on purpose («the file is attached to the request, where it is a document with a place in
the cycle»), and its reason no longer holds: the cycle no longer needs the service's documents on
the card, and the discussion is where a file meets the request.

Two things make a file in a message different from a document of the request, and both shaped the
design. First, it must **live by the request's rules** — whoever sees the request sees the file —
yet the owner decided that a file that came **by mail from the service is not the requester's**:
the requester sees the text and a line «вложение доступно службе». Second, the discussion is
**immutable** (ADR 0141 decision 6) and cited in disputes, so a file under a message must be as
unchangeable as the text.

## Decisions

### 1. A message carries up to ten files, attached by id

The send route accepts `fileIds` (uploaded the usual way: session, storage, `complete`). Each id is
checked again under the request lock by the shared file service (`assertFilesAttachable`, with
`requireActive`): uploaded by the sender, `active`, not quarantined, linked nowhere else in the
portal. The body is still **required by the schema of the column**; the route schema relaxes it to
«text or at least one file», and a file-only message is stored with a neutral line **«Файлы: N»**.

The line carries the **number** of files and never their names. The body is shown to every reader
of the discussion, and a name belongs only to the readers who may open the file; a name in the body
would put into the requester's feed exactly what decision 3 hides. (The plan wrote «Файлы: …»; the
count is the reading that leaks nothing, and an old bundle that cannot draw attachments still tells
its reader that a file exists.)

### 2. The link is a table with the addressees' guards, and `file_is_linked` knows it

`service_request_message_files` (message, file, order, audience). The schema, not the route, keeps
it: no update, no stand-alone delete (only the cascade from deleting the request for good), a file
joins a message only in the transaction that created the message (the same `xmin` check as the
addressees — so the message must be inserted at the top level of the transaction), at most ten per
message. The file row is held by `RESTRICT`: a file a message holds is not deleted from underneath
it. The same migration adds the **twelfth branch of `file_is_linked`**, keeping the eleven earlier
ones verbatim: without it the orphan sweep would take a chat file out of storage after a day. A
mistaken upload cannot be taken back by the user after sending — as a mistaken sentence cannot; an
incident goes through the existing quarantine.

### 3. The audience of a file is a property of the message

`audience` is `all` or `service`, fixed when the message is written. A portal upload is always
`all` — every reader of the discussion. `service` is for a file that came by mail (written by the
mail intake of the next wave through the function of decision 7). One pure rule, in the contracts,
decides everything — `isChatAttachmentVisible(fileAudience, reader)`:

- the **contractor's side on a consumables request** sees no file of the discussion at all, and is
  not told that one exists (Р7: the nomenclature is the company's own business; the discussion is
  the same document by another door);
- the **requester audience** (`serviceRequestAudienceOf`) sees `all` and never `service`, and
  learns only how many files are hidden — «вложение доступно службе»;
- the **finance audience** (the `finance` right — «Ведение» and IT —, an assigned contractor, a
  named executor) sees both.

The same rule, through `splitChatAttachments`, cuts the feed, the history line and the letters, and
its SQL twin (`serviceChatAudienceWhere`) cuts the download. A database test runs the contract
function against the real download for every reader and both audiences: a file hidden in the feed
that still downloads is the failure this ADR exists to prevent.

### 4. The right to attach is the right to write

Attaching needs `canWriteChat` (a side of the cycle or the author, the request not closed) and
nothing else — not `serviceRequests.files`, which belongs to the request's documents. A contractor
on a consumables request is refused (403): a file he could not open is not a message to send.
The document-kind policy of the request (`SERVICE_FILE_KIND_POLICY`) is neither consulted nor
changed; a file of the discussion is not a kind.

### 5. The download has a branch of its own

`canAccessFile` gets `visibleChat`, a branch beside the request's documents: the request is visible
by the very call the list uses (`serviceRequestVisibilityWhere`), the archive opens to `archive.read`
exactly as it does for documents, the consumables cut and the audience of the message are in the
same query («is there a VISIBLE link», not «is the first found link visible»). A refusal is the one
`404 «Файл не найден»`, as everywhere (ADR 0160 decision 6).

### 6. History and letters name files; they never carry them

The history line of a message ends with the names the reader may open and, for the requester, a
count of the files «доступных службе». A letter lists the names by the same rule — «см. в портале»
for the readers with the portal, «запросите ответом на письмо» for a contractor without an account,
a count for the requester, nothing for a contractor on a consumables request — and keeps its link to
the request. A letter is mail: a file that mail delivered must not go back out by mail to a reader
who may not open it.

### 7. One function writes a message

`insertServiceChatMessage(tx, input)` is the only place a message is written: the send route and
the mail intake both call it. It takes the request lock itself, numbers the message, checks the
addressees against the named executors, checks and links the files, and writes the message, its
addressees and its file links in that order. It does **not** check the right to write (the caller's
decision: `canWriteChat` for a portal user, sender matching for the intake) and does **not** queue
letters (who is mailed depends on the origin). `tx` must be the caller's top-level transaction —
the schema's `xmin` guards refuse the links of a message written inside a savepoint.

The signature is a contract with the intake, and what it promises is exactly what it can express:

- **`authorId: string | null`.** A message from a sender with no portal account has no author. The
  schema still ties the two (`origin <> 'chat' OR author_id IS NOT NULL`), so an author-less
  `chat` message is refused by the database and the refusal surfaces from the function as an
  error; the intake adds its own origin and widens that check in its own migration.
- **`origin` is required**, typed as `ServiceChatInsertOrigin` (the contract vocabulary without
  `import`, which the one-off transfer writes itself). Today it holds only `chat`, and the portal
  route passes it; the intake widens the vocabulary, the check and this union together, and
  nothing else in the signature changes.
- **`fileAudience` is required whenever files are attached, with no default.** A default would fail
  open for exactly the caller that matters: an intake that forgot `service` would show the service's
  documents to the requester. The input type is a union (files and audience come together), and the
  runtime throws for a caller that gets past the types. The route passes `all`.
- **`uploaderId` names whose uploads the files must be.** Omitted, it is the author's (the portal's
  case; it is an error to omit it for a message with no author). A user id means that account's.
  `null` means **nobody's, and stored by this very transaction**: the file rows have
  `uploaded_by IS NULL` and their own `xmin` equals `pg_current_xact_id()` — the idiom of the
  schema guards. The second half is not decoration: without it "no uploader" would match any older
  orphan of another path, and an author-less message could claim a stranger's file by its id. The
  intake therefore stores the attachments and the message in one transaction, at its top level.

## Cost and borders

- **The requester learns that a hidden file exists** (a count, no name) — the owner's decision, and
  the portal says it in words. A requester who must not even know would need decision 3 to return a
  zero, as it already does for the contractor on consumables.
- **A file-only message tells the contractor on a consumables request that files exist.** The
  neutral body «Файлы: N» (decision 1) is one text for every reader, so the contractor who sees no
  file and no «вложения доступны службе» line (decision 3) still reads the number a message carried.
  Kept on purpose: the count is the reading that leaks nothing to the requester, and a body that
  differs per reader would break the feed's rule that a message is one text for everyone. What
  leaks is a number, to a reader who already reads that very message; a name, a type and a size
  never travel with it. Closing even that would need a per-reader body.
- **A file of the discussion is not a document of the request**: no kind, no place in the cycle, no
  `warranty_card` for a contractor to file here. A document that must stay for the cycle goes
  through «Документы».
- **A sent file cannot be taken back** by its author (decision 2).
- **The mail intake, its size cap and the unmatched-letters list are not here.** This ADR gives the
  intake the function and the `service` audience; the mailbox ships dormant (the owner connects it
  by the runbook).
- **The unread count and the bell** read the same messages and are not touched.
- **Roll-out.** The migration runs while the old release serves; the old code never reads the table
  and the function only gained a branch. An old bundle shows a file-only message as «Файлы: N»
  without a link — a window of one release, which the count-only line makes honest.
- **The opposite window: a new bundle against the old API.** Between the moment the portal
  serves the new bundle and the moment the API restarts, a freshly loaded bundle talks to the old
  server. The old send schema is a plain `z.object` that strips unknown keys, so `fileIds` is dropped
  silently: a message with text is posted **without** its files (the sender sees it in the feed
  with no attachment), and the uploaded files stay `active` and linked nowhere until the orphan
  sweep takes them after seven days. A file-only message has no body for the old schema and is
  refused with 400 «Напишите текст сообщения». Nothing is lost that was ever in a message, and
  nothing is exposed; the cost is a file the sender must attach again. No code answers the window:
  the portal cannot tell the two servers apart without a version probe that one release of
  overlap does not justify.

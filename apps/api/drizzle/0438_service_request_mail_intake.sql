-- Replies by email become messages of an office-equipment request's discussion (ADR 0258, the
-- intake section; it changes ADR 0141 «a message is written in the portal» and ADR 0159 decision 8
-- «a reply does not reach the discussion»).
--
-- WHAT THIS FILE ADDS.
--   1. A fourth origin of a message, `mail`, and the column that names its sender.
--   2. The log of incoming letters: every letter the intake takes, matched or not, with the reason.
--   3. The cursor of the mailbox the worker reads (its own, not the device mailbox's).
--
-- SAFE FOR THE OLD RELEASE. Migrations run while the previous release still serves. Old code writes
-- only `chat` and `import` messages, never names `mail_from` (so it stays NULL, which the new
-- constraint accepts for those origins) and never touches the two new tables. Nothing here changes
-- a row that exists. The one visible effect is on READERS: the old portal bundle open in a tab
-- shows a `mail` message without «получено по почте от …», and takes the empty author of one from a
-- company's shared mailbox for a moved note (`authorId === null`): no name, and «· дата
-- приблизительная» beside an exact time; the text and the time are right. The mailbox that fills
-- these tables is dormant until the owner switches it on, so this window is empty in practice.

-- LOCKS. `ALTER TABLE service_request_messages` takes ACCESS EXCLUSIVE (the new column, and the
-- check dropped and added again with a validating scan), and the foreign keys of the new log table
-- take SHARE ROW EXCLUSIVE on `users`, `service_requests` and `counterparties`. Migrations run while
-- the previous release serves (`docs/runbook.md`), so a long transaction on one of those tables
-- makes this request wait, and every later query that conflicts with it queues behind the waiting
-- request: the portal hangs with no error. With the timeout the wait ends after 10 s with SQLSTATE
-- 55P03 "canceling statement due to lock timeout": the file rolls back whole, `deploy-auto` stops
-- before the restart, the old release keeps serving, and the same deploy is rerun (runbook, "A
-- migration fails with canceling statement due to lock timeout"; owner decision S-27). `SET LOCAL`
-- ends with this file only because the runner wraps each file in its own transaction
-- (`applyMigrations`, `apps/api/src/db/migration-journal.ts`); outside a transaction it would do
-- nothing.
SET LOCAL lock_timeout = '10s';

-- ── 1. The origin `mail` and its sender ──
--
-- The address is a COLUMN of the message and not a join to the letter log, because messages are
-- immutable and cited in disputes while the log is a working table: «who wrote this» must survive
-- whatever happens to the log. It is set for an account's reply as well as for a company mailbox's:
-- the address is the claim the intake acted on, and the author column alone would hide which
-- address that was (an account may have written from a different one than the one on its card).
ALTER TABLE service_request_messages ADD COLUMN mail_from text;

ALTER TABLE service_request_messages DROP CONSTRAINT service_request_messages_origin_check;
ALTER TABLE service_request_messages ADD CONSTRAINT service_request_messages_origin_check
  CHECK (origin IN ('chat', 'import', 'mail'));

-- «A mail message names its sender, and only a mail message does»: an address on a portal message
-- would claim a mail that never came, and a mail message without one could not be answered.
ALTER TABLE service_request_messages ADD CONSTRAINT service_request_messages_mail_from_check
  CHECK (
    (origin = 'mail') = (mail_from IS NOT NULL)
    AND (mail_from IS NULL OR (btrim(mail_from) <> '' AND length(mail_from) <= 320))
  );

-- `service_request_messages_author_check` (`origin <> 'chat' OR author_id IS NOT NULL`) stays as it
-- is, and that is the whole decision about the author of a mail message: an account's reply has an
-- author, a company mailbox's has none and is named by `mail_from` instead. The check already lets
-- every non-`chat` origin through, and the pair above makes sure a message without an author is
-- never nameless.

-- ── 2. The cursor of the mailbox ──
--
-- A row per mailbox the worker is configured to read (`SERVICE_REPLY_MAIL_ACCOUNT`). The worker has
-- no tables of its own and does not read the database, so the cursor lives here and travels over the
-- internal route (the device mailbox does the same, `device_mail_accounts`). Created by the intake
-- on first contact and not by this file: the name comes from the environment, which a migration
-- cannot know, and the letter log below references it.
--
-- The epoch (`uid_validity`) is the mailbox's own: when it changes the mailbox was recreated, the
-- old UIDs mean nothing and the worker reads from the start. The letters of the previous epoch come
-- again and are dropped by their Message-ID, which is why this cursor needs no «reset barrier» like
-- the device mailbox's: a human reply read twice is a duplicate, not a second message.
CREATE TABLE service_reply_mail_mailboxes (
  account text PRIMARY KEY,
  uid_validity bigint NOT NULL DEFAULT 0,
  last_uid bigint NOT NULL DEFAULT 0,
  -- The letter the intake keeps failing on, as a pair «epoch + UID» (a UID alone could point at
  -- another letter after the epoch changes), and how many times. After the limit the next attempt
  -- closes it as `ignored / processing_failed` instead of stopping the mailbox for good.
  stuck_uid_validity bigint,
  stuck_uid bigint,
  stuck_attempts integer NOT NULL DEFAULT 0,
  -- Why the worker could not read the mailbox at its last visit (a wrong password, a missing folder):
  -- the worker has no row of its own, and this is the one door through which that reaches the
  -- portal. Empty — the last visit read it.
  last_error text NOT NULL DEFAULT '',
  last_poll_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT service_reply_mail_mailboxes_counters_check
    CHECK (uid_validity >= 0 AND last_uid >= 0 AND stuck_attempts >= 0)
);

-- ── 3. The log of incoming letters ──
--
-- ONE ROW PER LETTER THE INTAKE TAKES, whatever became of it. A letter that was matched is the
-- evidence of where its message came from; one that was not is the working list of the
-- administrator (stream 2А-3 reads `status = 'unmatched'`); one that was ignored is the answer to
-- «why was my reply not in the portal» a month later. The table is created whole for all three so
-- that the list needs no migration of its own.
CREATE TABLE service_reply_mail_letters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- `RESTRICT`: a log row without its mailbox could not tell which cursor it advanced.
  account text NOT NULL REFERENCES service_reply_mail_mailboxes (account) ON DELETE RESTRICT,
  -- Where the letter sat in the mailbox. Not the identity of the letter (that is the Message-ID),
  -- but the idempotency of a lost response: the worker sends the same position again.
  uid_validity bigint NOT NULL,
  uid bigint NOT NULL,
  -- The Message-ID header, trimmed of its angle brackets and lowercased; for a letter that has none,
  -- a synthetic key made by the intake (a hash of the letter, or its position when the body was
  -- never downloaded). UNIQUE: the same letter reaches the folder twice when the rule on the mail
  -- server copies it and a person also forwards it, and the second copy must not be a second
  -- message.
  message_id_header text NOT NULL,
  from_address text NOT NULL DEFAULT '',
  from_name text NOT NULL DEFAULT '',
  subject text NOT NULL DEFAULT '',
  -- The `Date` header (the sender's clock), and the moment the portal took the letter.
  sent_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  size_bytes bigint NOT NULL DEFAULT 0,
  status text NOT NULL,
  reason text NOT NULL,
  -- `SET NULL`, not `CASCADE`: the log outlives a request deleted for good; the letter stays as the
  -- record of what the portal received, without a request to point at.
  request_id uuid REFERENCES service_requests (id) ON DELETE SET NULL,
  -- The message the letter became (`matched`). The message does not point back: it is immutable
  -- and the log is not.
  chat_message_id uuid REFERENCES service_request_messages (id) ON DELETE SET NULL,
  -- Who the portal took the sender for. Both empty when it took nobody; at most one is set.
  sender_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  sender_counterparty_id uuid REFERENCES counterparties (id) ON DELETE SET NULL,
  -- The text of the letter after the quotes and the signature are cut, FULL: the message body is
  -- cut at 2000 characters (the column of the message has that check), and what was cut is kept
  -- here. Capped by the intake far below the check, which only stops garbage.
  body_text text NOT NULL DEFAULT '',
  -- The attachments as the intake saw them: [{ name, size, contentType, state, reason?, fileId? }],
  -- `state` one of `saved` (a file of the message), `held` (only in the raw letter: there is no
  -- request to attach it to yet) and `skipped` (with a `reason`: an inline picture, over the size
  -- or the count limit). A document, not rows: the list is shown, never filtered.
  attachments jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- The raw letter in the object storage (`message/rfc822`) and when it is deleted (a delayed
  -- `delete_s3_object` job queued by the same transaction). Kept for matched and unmatched letters
  -- — the one source to re-read a letter and to take its files when a person attaches it — and not
  -- for ignored ones, which nobody will read.
  raw_object_key text,
  raw_expires_at timestamptz,
  -- A person's decision about an unmatched letter (stream 2А-3): who, when, and an optional note.
  handled_by uuid REFERENCES users (id) ON DELETE SET NULL,
  handled_at timestamptz,
  handled_note text NOT NULL DEFAULT '',
  -- The vocabulary of `SERVICE_REPLY_MAIL_REASONS` in the contracts, as PAIRS: a reason belongs to
  -- one status, and a pair outside the table is a bug that fails at the first such letter. A test
  -- compares this constraint with the contract.
  CONSTRAINT service_reply_mail_letters_status_reason_check CHECK (
    (status = 'matched'   AND reason IN ('ok', 'attached'))
    OR (status = 'unmatched' AND reason IN (
      'no_number', 'ambiguous_number', 'thread_mismatch', 'request_not_found', 'unknown_sender',
      'sender_not_allowed', 'request_closed', 'empty_body', 'too_large', 'parse_failed'))
    OR (status = 'ignored'   AND reason IN (
      'auto_reply', 'bounce', 'own_channel', 'discarded', 'processing_failed'))
  ),
  -- A letter a person handled carries the moment; one nobody handled does not. The person himself
  -- is not constrained: the account may be deleted later (`SET NULL`), and the moment stays.
  CONSTRAINT service_reply_mail_letters_handled_check
    CHECK ((reason IN ('attached', 'discarded')) = (handled_at IS NOT NULL)),
  CONSTRAINT service_reply_mail_letters_raw_check
    CHECK ((raw_object_key IS NULL) = (raw_expires_at IS NULL)),
  CONSTRAINT service_reply_mail_letters_counters_check
    CHECK (uid_validity >= 0 AND uid >= 0 AND size_bytes >= 0),
  CONSTRAINT service_reply_mail_letters_text_check CHECK (length(body_text) <= 100000),
  -- An account, a company, or nobody: never both. A letter cannot be from a person and from a
  -- company at once, and a row claiming it would make the sender of a message unexplainable.
  CONSTRAINT service_reply_mail_letters_sender_check
    CHECK (sender_user_id IS NULL OR sender_counterparty_id IS NULL)
);

-- Idempotency by identity and by position. Either one answers «this letter is already here».
CREATE UNIQUE INDEX service_reply_mail_letters_message_id_unique
  ON service_reply_mail_letters (message_id_header);
CREATE UNIQUE INDEX service_reply_mail_letters_position_unique
  ON service_reply_mail_letters (account, uid_validity, uid);
-- The list of the administrator and its badge: only the letters nobody has decided on, newest first.
CREATE INDEX service_reply_mail_letters_unmatched_idx
  ON service_reply_mail_letters (received_at DESC, id) WHERE status = 'unmatched';
-- «Which letters became messages of this request» and the two foreign keys that `SET NULL`.
CREATE INDEX service_reply_mail_letters_request_idx
  ON service_reply_mail_letters (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX service_reply_mail_letters_message_idx
  ON service_reply_mail_letters (chat_message_id) WHERE chat_message_id IS NOT NULL;

COMMENT ON TABLE service_reply_mail_letters IS
  'Every incoming reply letter the intake took (ADR 0258): matched into a discussion, unmatched '
  '(the administrator''s list) or ignored, with the reason. Not a mail queue: the outgoing letters '
  'are mail_messages.';
COMMENT ON TABLE service_reply_mail_mailboxes IS
  'The cursor of the mailbox the worker reads for replies (ADR 0258): epoch, last UID, the letter '
  'the intake keeps failing on, and why the last visit failed.';

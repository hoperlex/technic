-- Attachments of discussion messages of an office-equipment service request (ADR 0254, which
-- changes ADR 0141 "no files in a message" and ADR 0160 "who sees what").
--
-- WHY. Documents arrive by email now and the service no longer uploads them to the card: the
-- discussion is where a file meets the request. A message therefore needs files of its own, and a
-- file attached to a message must live by the request's rules (visible to whoever sees the
-- request) AND by the message's own audience: a file that came by mail from the service is shown
-- to the service side only, the requester sees that "an attachment exists" and nothing else.
--
-- WHAT THIS FILE ADDS: one link table (message ↔ file) with an `audience` column, five guards in
-- the schema, and the twelfth branch of `file_is_linked(uuid)`.
--
-- SAFE FOR THE OLD RELEASE. Migrations run while the previous release still serves. Old code never
-- reads or writes this table, so nothing can break while it is empty. The one thing it does touch
-- is `file_is_linked`, and that change only ADDS a branch: a file the old code treats as
-- unlinked stays unlinked until a message links it, and only new code writes links.
--
-- WHY THE LINK GOES THROUGH `file_is_linked`. A module unknown to that function hands its files to
-- their uploader FOREVER (`decideFileAccess` treats such a file as nobody's), and the worker's
-- orphan sweep removes them from storage after a day. A chat file that the sweep deleted would
-- leave a message pointing at nothing, and a conversation is the evidence people cite in a dispute.

-- ── 1. The link table ──
CREATE TABLE service_request_message_files (
  -- `CASCADE`, like the addressees: the files are part of the message, and the only lawful way a
  -- message disappears is the cascade from deleting the request for good. The guard below lets
  -- exactly that deletion through.
  message_id uuid NOT NULL REFERENCES service_request_messages (id) ON DELETE CASCADE,
  -- `RESTRICT`, not `CASCADE`: a row of `files` that a message holds must not be deleted from
  -- underneath it. `CASCADE` would end in the same refusal one step later, from the guard below,
  -- with a message about the link instead of one about the file. Deleting the request for good
  -- removes the link first (cascade from the message), and only then can the file go.
  file_id uuid NOT NULL REFERENCES files (id) ON DELETE RESTRICT,
  -- Display order inside the message: the order the sender attached them. `created_at` cannot
  -- carry it: every row of one message is written by one statement batch, and two timestamps of
  -- one transaction are equal.
  ordinal integer NOT NULL,
  -- Who may open the file, as the MESSAGE'S property and fixed at write time:
  --   `all`     a portal upload; every reader of the discussion;
  --   `service` a file that came by mail (and any later source of the same kind); readers of the
  --             finance audience only — «Ведение», IT, the executors — never the requester.
  -- The closed vocabulary lives in the schema, not in an agreement between the route and the
  -- portal: a third value must start with a migration that says why.
  audience text NOT NULL DEFAULT 'all',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, file_id),
  CONSTRAINT service_request_message_files_audience_check CHECK (audience IN ('all', 'service')),
  -- Numbering starts at one for the same reason `seq` of a message does: a zero would be a
  -- default someone forgot to set.
  CONSTRAINT service_request_message_files_ordinal_check CHECK (ordinal > 0)
);

-- A file belongs to at most one message. Cross-module uniqueness (a file is attached to ONE thing
-- in the whole portal) is held by the shared file service and `file_is_linked`; this index is the
-- local half, and the lookup behind the download decision ("is this file a chat attachment").
CREATE UNIQUE INDEX service_request_message_files_file_unique
  ON service_request_message_files (file_id);
-- The order of the files of one message is a property of the message.
CREATE UNIQUE INDEX service_request_message_files_ordinal_unique
  ON service_request_message_files (message_id, ordinal);

-- ── 2. Guards ──
--
-- The same three doors the addressees close (the immutability of the feed, ADR 0141 decision 6),
-- for the same reason: a message is cited in a dispute with a contractor, and a file that can be
-- swapped, removed or added afterwards makes the message say something it did not say. A fourth
-- guard bounds the number of files, so a script cannot turn one message into a file dump.
--
--   edit ........ `BEFORE UPDATE`, unconditional refusal: neither the file nor its audience is
--                 changed afterwards; a mistake is corrected by the next message;
--   delete ...... `BEFORE DELETE`, conditional: passes only when the parent message is already
--                 gone, i.e. inside the cascade from deleting the request;
--   add ......... `BEFORE INSERT`: a file joins a message only in the transaction that created
--                 the message, otherwise a file could be slipped under an old message;
--   count ....... `BEFORE INSERT`: at most ten files per message.
--
-- WHAT IS GUARANTEED. Against the portal, service scripts and plain SQL of an ordinary account.
-- Not against a database superuser, who can disable a trigger, and `TRUNCATE` fires no row
-- triggers at all: privileges protect from it. Promising more would be dishonest.

CREATE FUNCTION service_request_message_files_immutable() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION
    'The attachment of a discussion message cannot be changed: a mistake is corrected by the next message'
    USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER service_request_message_files_immutable
  BEFORE UPDATE ON service_request_message_files
  FOR EACH ROW EXECUTE FUNCTION service_request_message_files_immutable();
-- `ENABLE ALWAYS` is a separate command (`CREATE TRIGGER` has no such word); without it the guard
-- does not fire on a replica.
ALTER TABLE service_request_message_files
  ENABLE ALWAYS TRIGGER service_request_message_files_immutable;

COMMENT ON FUNCTION service_request_message_files_immutable() IS
  'Unconditional refusal: the files of a discussion message only grow with the message. There is no lawful path that edits a link or its audience.';

-- Deletion tells the cascade from a hand-written DELETE by the one reliable sign: is the parent
-- alive. The cascade from deleting the request runs AFTER the message row is gone, so the
-- `NOT EXISTS` below is true; a direct DELETE sees the message alive and is refused. A trigger
-- function has no "I am inside a cascade" flag (`TG_OP` is the same in both cases).
CREATE FUNCTION service_request_message_files_delete_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM service_request_messages WHERE id = OLD.message_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION
    'The attachment of a discussion message cannot be deleted apart from the message (message %)', OLD.message_id
    USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER service_request_message_files_delete_guard
  BEFORE DELETE ON service_request_message_files
  FOR EACH ROW EXECUTE FUNCTION service_request_message_files_delete_guard();
ALTER TABLE service_request_message_files
  ENABLE ALWAYS TRIGGER service_request_message_files_delete_guard;

COMMENT ON FUNCTION service_request_message_files_delete_guard() IS
  'Conditional refusal on DELETE: passes only when the parent message is already gone (the cascade from deleting the request). A stand-alone delete of a link is refused.';

-- A file can be added only by the transaction that created the message. The sign "this
-- transaction wrote the row" is the row's own `xmin`: for a row inserted just now it equals the
-- current transaction id, for an older one it is a smaller foreign id. The comparison is in type
-- `xid` (`pg_current_xact_id()::xid`), not through `bigint`.
--
-- THE LIMIT OF THE METHOD, which server code must respect (and which the addressees' guard
-- shares): the message must be inserted at the TOP level of the transaction, with no savepoint
-- around it. `pg_current_xact_id()` returns the id of the top transaction, while a row inserted
-- inside a subtransaction carries the id of that subtransaction. For the driver this means
-- `db.transaction` is fine and a nested `tx.transaction` (which becomes a savepoint) is not; a
-- PL/pgSQL block with `EXCEPTION` around the insert is not either. Hence the insert function of
-- the portal takes the transaction as an argument and never opens its own.
CREATE FUNCTION service_request_message_files_same_xact() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  v_same boolean;
BEGIN
  SELECT m.xmin = pg_current_xact_id()::xid INTO v_same
  FROM service_request_messages m
  WHERE m.id = NEW.message_id;

  -- No such message: the foreign key says it more exactly, but it is checked later, and without an
  -- explicit refusal a NULL would get here and `IF NOT v_same` would let it pass silently.
  IF v_same IS NULL THEN
    RAISE EXCEPTION
      'The attachment refers to a message that does not exist: %', NEW.message_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF NOT v_same THEN
    RAISE EXCEPTION
      'A file can be attached only together with the message itself: adding it afterwards is forbidden (message %)',
      NEW.message_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER service_request_message_files_same_xact
  BEFORE INSERT ON service_request_message_files
  FOR EACH ROW EXECUTE FUNCTION service_request_message_files_same_xact();
ALTER TABLE service_request_message_files
  ENABLE ALWAYS TRIGGER service_request_message_files_same_xact;

COMMENT ON FUNCTION service_request_message_files_same_xact() IS
  'BEFORE INSERT: allows a link only in the transaction that created the message (xmin of the row against pg_current_xact_id()). Closes adding a file under an old message.';

-- At most ten files in one message. The number is the portal's constant
-- (`SERVICE_CHAT_MAX_FILES` in the contracts); the schema keeps its own copy because the route is
-- not the only path to the table, and the two are pinned equal by a database test. The check reads
-- the rows of the message before the new one is added, which is race-free: links are written only
-- in the transaction that created the message (the guard above), so nobody else is counting.
CREATE FUNCTION service_request_message_files_limit() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF (SELECT count(*) FROM service_request_message_files WHERE message_id = NEW.message_id) >= 10 THEN
    RAISE EXCEPTION
      'A discussion message carries at most 10 files (message %)', NEW.message_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER service_request_message_files_limit
  BEFORE INSERT ON service_request_message_files
  FOR EACH ROW EXECUTE FUNCTION service_request_message_files_limit();
ALTER TABLE service_request_message_files
  ENABLE ALWAYS TRIGGER service_request_message_files_limit;

COMMENT ON FUNCTION service_request_message_files_limit() IS
  'BEFORE INSERT: at most ten files per message. The number equals SERVICE_CHAT_MAX_FILES of the contracts.';

-- ── 3. The twelfth branch of `file_is_linked(uuid)` ──
--
-- `CREATE OR REPLACE` repeats the full list of the previous definition — the latest one is the
-- migration that added the lessor receipts (checked by
-- `grep -l 'FUNCTION file_is_linked' apps/api/drizzle/*.sql`; later files only mention it) — plus
-- the new branch. The body is replaced WHOLE: a branch left out would silently drop the protection
-- of another module, and it would show up as a foreign file opened by a stranger, not as an error.
CREATE OR REPLACE FUNCTION file_is_linked(p_file_id uuid) RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT
    -- Attachments and tickets of waste removal requests (ADR 0024).
    EXISTS (SELECT 1 FROM request_files WHERE file_id = p_file_id)
    -- Attachments and documents of vehicle requests.
    OR EXISTS (SELECT 1 FROM vehicle_request_files WHERE file_id = p_file_id)
    -- Scans filed to a waybill (migration 0087).
    OR EXISTS (SELECT 1 FROM waybill_files WHERE file_id = p_file_id)
    -- Documents of office equipment service requests (ADR 0084, migration 0105).
    OR EXISTS (SELECT 1 FROM service_request_files WHERE file_id = p_file_id)
    -- Photos of vehicle readings (migration 0132).
    OR EXISTS (SELECT 1 FROM vehicle_reading_files WHERE file_id = p_file_id)
    -- Scans of a worker's documents (migration 0019).
    OR EXISTS (SELECT 1 FROM person_credential_files WHERE file_id = p_file_id)
    -- Scans of maintenance acts (migration 0147).
    OR EXISTS (SELECT 1 FROM vehicle_maintenance_files WHERE file_id = p_file_id)
    -- The source scan of a recognition quality observation (ADR 0137, migration 0210).
    OR EXISTS (SELECT 1 FROM waste_ticket_field_events WHERE file_id = p_file_id)
    -- Attachments of mechanization rental requests (migration 0238).
    OR EXISTS (SELECT 1 FROM mech_request_files WHERE file_id = p_file_id)
    -- Scans of auto part receipts (migration 0243).
    OR EXISTS (SELECT 1 FROM auto_part_receipt_files WHERE file_id = p_file_id)
    -- Versions of the lessor's receipt of a mechanization rental, retired ones included (migration
    -- 0420; O8: every version stays openable while the request lives).
    OR EXISTS (SELECT 1 FROM mech_request_lessor_receipts WHERE file_id = p_file_id)
    -- Attachments of discussion messages of office equipment service requests (this migration).
    OR EXISTS (SELECT 1 FROM service_request_message_files WHERE file_id = p_file_id)
$$;

COMMENT ON FUNCTION file_is_linked(uuid) IS
  'The file is linked to at least one portal entity or recognition audit event. The single source '
  'of truth for attachability, access, explicit deletion and the orphan sweep. An observation scan '
  'is released explicitly only when its request is deleted for good. Twelve branches; the last is '
  'an attachment of a discussion message of a service request.';

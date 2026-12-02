-- «Решена» and «Принята» may stand without an executor (ADR 0257, which changes ADR 0145, 0174
-- and 0232 for the office-equipment request cycle).
--
-- WHY. The operator («Ведение») and the administrator now close a request by hand
-- (`PATCH /:id/resolve`) from `new`, `in_work` and `on_hold`, and a request in `new` or one held
-- from `new` has no executor yet: nobody was assigned and nobody will be, the work was done
-- elsewhere or the request lost its point. The invariant of `0178` ("a request in a working status
-- has an executor") was written for a request that is still being worked on. A closed request is
-- not worked on: its executor is a fact of its history, and demanding one at `COMMIT` turned the
-- manual closing of an unassigned request into a 500 from the deferred trigger.
--
-- WHAT CHANGES. One line of one function: the statuses the function lets through without looking at
-- the executors grow from `new`, `it_approved`, `cancelled` to also `done` and `accepted`. The
-- check still runs on the EFFECTIVE status, `coalesce(held_from_status, status)` (`0162`): a
-- request held from «Решена» is as closed as the status it was held from, and a request held from
-- `in_work` still needs its executor.
--
-- WHAT DOES NOT CHANGE. The signature, the lock order (the request row first, then the executors),
-- the two triggers that call it, and the rule for every working status (`in_work` and a hold taken
-- from it). A request that is returned to work from «Решена» (`done → in_work`, an acceptance
-- rework or the administrator's rollback) is checked again by the function exactly as before, so
-- the route refuses that return for a request without an executor (422) instead of leaving it to
-- the trigger at `COMMIT` (500).
--
-- SAFE FOR THE OLD RELEASE. Migrations run while the previous release still serves. This is a
-- RELAXATION: everything the old code writes passes the new function, because it passes the old
-- one, which is the stricter. The function reads and changes no row, and nothing in the old code can
-- write a state this function newly allows — the old code has no way to close a request without an
-- executor, it only meets the new states after the new release is up. The one statement at the end
-- of the file writes a threshold column the old code already reads; see its own comment.
--
-- `CREATE OR REPLACE` keeps the dependent triggers (`service_requests_executor_present`,
-- `service_request_executors_present`) in place: they call the function by name.

CREATE OR REPLACE FUNCTION service_request_executor_present(p_request_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  r record;
  n integer;
BEGIN
  -- The function takes an id and re-reads the state by it: no snapshot of a row takes part, and
  -- that is a condition of correctness, not a style. Several steps in one transaction are lawful
  -- ("took the executor off, returned the status to «Новая», assigned another"), the deferred
  -- triggers all fire at `COMMIT`, and a trigger that compared its own snapshot would refuse on a
  -- level place. The re-read state is the same for all of them, and it is the right one.
  --
  -- `FOR UPDATE` is the FIXED LOCK ORDER, not caution: the request row first, the executor rows
  -- after, never the other way round (the route takes them in this order too).
  SELECT s.status, s.held_from_status, s.service_counterparty_id INTO r
    FROM service_requests s
   WHERE s.id = p_request_id
   FOR UPDATE;

  -- The request was deleted in this very transaction (its assignments went by `CASCADE`): nothing
  -- to check, and a silent NULL status would let the check pass past its meaning.
  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Statuses with no executor required, by the EFFECTIVE status (see the header).
  --
  -- `it_approved` is listed on purpose although the cycle no longer enters it: in the rollout
  -- window the previous code still moves requests there, and it implies no executor.
  --
  -- `done` and `accepted`: the request is closed. «Ведение» closes an unassigned request by hand
  -- (ADR 0257), and an assigned one keeps its executors anyway, so the relaxation removes a
  -- demand, not a fact. Returning such a request to work is the one door this leaves guarded by
  -- the working-status rule below.
  IF coalesce(r.held_from_status, r.status)
       IN ('new', 'it_approved', 'cancelled', 'done', 'accepted') THEN
    RETURN;
  END IF;

  -- A service company is an executor by itself: it is assigned as a whole and has no named rows.
  IF r.service_counterparty_id IS NOT NULL THEN
    RETURN;
  END IF;

  SELECT count(*) INTO n FROM service_request_executors WHERE request_id = p_request_id;
  IF n = 0 THEN
    -- `check_violation`, not a bare `raise_exception` (the precedent of `0035` and `0172`): the
    -- violation of a schema invariant must read as one by its code, and the route tells "the data
    -- do not add up" from an outage by it.
    RAISE EXCEPTION 'Заявка % в рабочем статусе осталась без исполнителя', p_request_id
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;

-- THE RELEASE DAY OF ADR 0257, section 2: a fresh objection window for the requests that are already
-- in «Решена».
--
-- WHY. The same release retires the closing document and the estimate. Contractor repairs that
-- reached «Решена» without a document never matured under the old selection and have been standing
-- there for weeks; with the demand gone their anchor (`done_at`) is long past, and the first
-- auto-close run after the restart would close every one of them in a single batch, with no day for
-- the requester to object. The owner asked for the opposite (decision of 02.12.2026): a request that
-- is in «Решена» on the release day gets the same twenty-four hours as one that enters it today,
-- counted from the release.
--
-- WHY A COLUMN AND NOT A COMPARISON WITH THE JOURNAL OF MIGRATIONS. The selection reads
-- `auto_close_not_before` already (`GREATEST(done_at, auto_close_not_before)`), so the day of the
-- release is written down once, here, at the moment this migration runs — which is the day the
-- release reached the database. The alternative, a subquery on `_migrations.applied_at` in the
-- selection, needs read rights on the journal for the runtime user of the API, who is DML-only on
-- production and may have none: the selection would fail on every run and the auto-close would stop.
--
-- WHICH ROWS. Only «Решена» that is not archived (the selection skips archived ones), and only where
-- the threshold is empty or already behind us: a threshold in the future (a dispute resolved by the
-- old code a minute ago) is later than the release day and stays. A request that enters «Решена»
-- AFTER this moment has `done_at` later than the threshold, so the threshold changes nothing for it.
-- A request held from «Решена» (`on_hold`) is not touched: it re-enters the status by a real
-- transition on its return and writes a fresh `done_at` by itself.
--
-- SAFE FOR THE OLD RELEASE. The old code reads the same column in the same `GREATEST`, so for it a
-- request simply waits up to a day longer before the portal closes it; it writes the column only
-- through a dispute resolution or a signature, both of which overwrite the value. No constraint,
-- trigger or index depends on the column, and `version` and `updated_at` stay as they are: nothing
-- of the request changes for a person, and an open card must not get a conflict of versions.
UPDATE service_requests
   SET auto_close_not_before = now()
 WHERE status = 'done'
   AND deleted_at IS NULL
   AND (auto_close_not_before IS NULL OR auto_close_not_before < now());

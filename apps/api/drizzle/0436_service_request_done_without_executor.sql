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
-- one, which is the stricter. No row is read or changed here, and nothing in the old code can write
-- a state this function newly allows — the old code has no way to close a request without an
-- executor, it only meets the new states after the new release is up.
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

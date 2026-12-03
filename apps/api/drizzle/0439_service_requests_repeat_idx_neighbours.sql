-- The index behind "other requests on the same unit within the window" is rebuilt for the
-- symmetric rule (ADR 0259, which changes ADR 0170; the declaration is `repeatIdx` in
-- `apps/api/src/db/schema.ts`).
--
-- WHY THE OLD INDEX CANNOT STAY. It was `(office_equipment_id, kind, status_changed_at DESC)
-- WHERE deleted_at IS NULL AND status IN ('accepted','cancelled')`, written for a rule that looked
-- only at closed repairs in a window BEHIND the request. The new rule looks at every live,
-- not cancelled request of the unit, of any kind, and at its FILING date in both directions:
-- `office_equipment_id = R.office_equipment_id AND created_at BETWEEN R.created_at - W AND
-- R.created_at + W`. The old predicate excludes new, in-work, on-hold and done requests, so a
-- query of the new shape could not use the old index at all, and its second key (`kind`) and its
-- third (`status_changed_at`) are not what the new condition reads.
--
-- THE NEW INDEX is `(office_equipment_id, created_at) WHERE deleted_at IS NULL AND status <>
-- 'cancelled'`: equality on the unit, then a range on the filing date, and the partial condition is
-- word for word the two "this row never counts" conditions of the rule (an archived or a
-- cancelled request is never a neighbour). The query spells `status <> 'cancelled'` as a literal,
-- not as a bind parameter, so the planner can prove the query implies the predicate. The
-- constant is `SERVICE_REQUEST_REPEAT_EXCLUDED_STATUS` in contracts: a change there owes a new
-- migration here, or the index stops covering the query silently, by speed and not by error.
--
-- THE FINAL NAME IS THE OLD ONE, but the build comes FIRST, under a temporary name, and the old
-- index is dropped and the new one renamed afterwards. The order is about locks, not taste. The
-- runner wraps a file in one transaction (`applyMigrations`, `migration-journal.ts`), and a lock
-- is held to its commit:
--   1. `CREATE INDEX` takes a SHARE lock on `service_requests`: writers wait for the build,
--      readers go on. The build is a fraction of a second on a table of thousands of rows (the
--      figure ADR 0170 relied on); it cannot be concurrent, because `CREATE INDEX CONCURRENTLY` is
--      forbidden inside a transaction.
--   2. `DROP INDEX` then takes ACCESS EXCLUSIVE on the table, and so does the rename that follows;
--      both are catalogue operations of milliseconds. The ACCESS EXCLUSIVE window therefore covers
--      the drop, the rename and the commit — NOT the build. Drop-then-create (the order of the
--      first draft of this file) would have held ACCESS EXCLUSIVE, that is, stopped reads as well,
--      through the whole build.
-- Keeping the old name means no query and no `schema.ts` declaration changes: no query names an
-- index, and `drizzle-kit generate` keeps its one declaration.
--
-- `lock_timeout` makes a blocked deployment fail fast: with a long transaction on the table, either
-- lock request would otherwise queue behind it and, through the queue, stop every later query on
-- the table while the old API keeps serving. After 10 s the statement fails with 55P03, the file
-- rolls back whole (nothing is half-built), `deploy-auto` stops before the restart, and the same
-- deploy is rerun — the pattern of `0381_service_estimate_pending_source_strict.sql`, which
-- explains it at length. Going from SHARE to ACCESS EXCLUSIVE within one transaction waits for
-- every reader that started before it; the same timeout bounds that wait.
--
-- SAFE FOR THE OLD RELEASE THAT SERVES DURING THE MIGRATION. Migrations run before the restart.
-- The old code never names this index. Its mark is off by default (window 0), and a host that
-- pins a non-zero window still gets correct answers: the old query falls back on
-- `service_requests_equipment_idx` on `office_equipment_id` and only reads more rows for the
-- minute between this file and the restart. The new code is deployed after this file, so it
-- never runs without its index.
--
-- REVERSIBLE: drop this index and create the old one again with the definition above. The data is
-- untouched and the mark stays correct under either index, only slower without one.
SET LOCAL lock_timeout = '10s';

CREATE INDEX service_requests_repeat_idx_new
  ON service_requests (office_equipment_id, created_at)
  WHERE deleted_at IS NULL AND status <> 'cancelled';

DROP INDEX service_requests_repeat_idx;

ALTER INDEX service_requests_repeat_idx_new RENAME TO service_requests_repeat_idx;

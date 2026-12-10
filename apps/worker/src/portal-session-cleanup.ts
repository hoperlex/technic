import type { RetentionClient } from './retention';

/**
 * Retention of dead `portal_sessions` rows (ADR 0261, «Consequences»; owner decision of 09.12.2026).
 *
 * Nothing else deletes them: a revoked or expired session stays in the table for good, and a row
 * carries an address and a user agent, which is a reason to keep the table short as well as small.
 * `refresh_sessions` is NOT cleaned here: stage 1d drops that table whole.
 *
 * **What counts as dead.** A row for which, more than {@link PORTAL_SESSION_RETENTION_DAYS} days
 * ago, one of three things already held: it was revoked, its idle deadline passed, or its absolute
 * deadline passed. All three are one-way. Nothing un-revokes a session, and the slide of the idle
 * deadline is a conditional UPDATE that matches only a row that is neither revoked nor expired
 * (`touchPortalSession`), so a row past a deadline cannot come back to life under the job's feet.
 * A live session never matches: it slides its idle deadline forward on every request.
 *
 * **Why 30 days.** Nothing reads a dead row to answer a request: a 401 is decided on the row being
 * revoked or expired, and that needs it for the moment of the request, not for weeks. What a dead
 * row is kept for is people: for a month someone can still look at who signed in and from where
 * (`ip`, `user_agent`, `created_at`, `revoked_at`) when a sign-in is questioned. Past that it is
 * only personal data nobody uses and a table that grows with every login. 30 days also fits the
 * later drop of `refresh_sessions` (1d): after the exchange is gone the two tables are not read
 * together, so the drop needs no longer window. Change the constant here and nowhere else.
 *
 * **Why no lock on `users`, and no way to join a deadlock with the API.** The API's lock order is
 * `users` → `refresh_sessions` → `portal_sessions` (ADR 0261, decision 1), and every path that
 * takes `users` does so to serialize with a scope change before it touches the session tables.
 * This job takes none of that. A DELETE of a row that REFERENCES `users` fires no check on `users`
 * (the foreign key is verified on insert and update of the child, not on its deletion), so the
 * statement locks only the `portal_sessions` rows it deletes.
 *
 * **The argument against a deadlock is one fact: the job never waits.** Each batch is ONE
 * autocommit statement, and it picks its rows by `FOR UPDATE SKIP LOCKED`, so a row somebody else
 * holds (a revoke in the middle of a directory import, say) is skipped and left for the next pass;
 * the statement never queues behind a lock, and it holds the locks it did get only until its own
 * commit. A transaction that holds and never waits cannot be a link in a cycle, whatever the API
 * holds. It does NOT rest on the job and the revoke-all helpers touching different rows: they can
 * overlap, because the helpers update every row that is not yet revoked, including one dead by its
 * idle deadline, and such a row is also a candidate here once it has been dead long enough. Whoever
 * reaches the row first keeps it; the job skips it, and a helper waits at most for a statement that
 * waits for nobody.
 *
 * **Batches, no long transaction.** Each statement deletes at most {@link PORTAL_SESSION_CLEANUP_BATCH}
 * rows and commits by itself (the pool, no explicit transaction); the loop repeats until a statement
 * deletes less than a full batch. One pass is capped at {@link PORTAL_SESSION_CLEANUP_MAX_BATCHES}
 * statements, so a backlog of years is eaten over several passes, an hour apart, and never holds
 * the worker's loop for long.
 *
 * **The scan has no index and needs none yet.** There is none on `revoked_at` or the deadlines, and
 * the 1b deploy may carry no migration, so each pass reads the table sequentially. The table holds
 * one row per sign-in that is not yet 30 days dead, a few hundred bytes each, and the pass runs once
 * an hour: a sequential read of tens of thousands of rows is a matter of milliseconds. If the table
 * ever grows to where that shows, the index belongs to the release that makes it big (su10 sessions,
 * stage 3), not here.
 *
 * It lives in a module of its own, like `retention.ts`, because the predicate of selection is the
 * whole decision and the only way to check it is on a live schema.
 */

/** How long a dead session row is kept before it is deleted; see the header for the reason. */
export const PORTAL_SESSION_RETENTION_DAYS = 30;

/** Rows per DELETE statement: bounded so that one statement never holds many row locks for long. */
export const PORTAL_SESSION_CLEANUP_BATCH = 1000;

/** Statements per pass: the cap that keeps one pass short whatever the backlog. */
export const PORTAL_SESSION_CLEANUP_MAX_BATCHES = 100;

export interface PortalSessionCleanupOptions {
  /** For tests; production uses {@link PORTAL_SESSION_RETENTION_DAYS}. */
  retentionDays?: number;
  /** For tests; production uses {@link PORTAL_SESSION_CLEANUP_BATCH}. */
  batch?: number;
  /** For tests; production uses {@link PORTAL_SESSION_CLEANUP_MAX_BATCHES}. */
  maxBatches?: number;
}

/**
 * Deletes the dead rows of `portal_sessions` and returns how many went. `client` is the pool, not a
 * checked-out connection inside a transaction: every statement must commit on its own.
 */
export async function cleanupPortalSessions(
  client: RetentionClient,
  opts: PortalSessionCleanupOptions = {},
): Promise<number> {
  const retentionDays = opts.retentionDays ?? PORTAL_SESSION_RETENTION_DAYS;
  const batch = opts.batch ?? PORTAL_SESSION_CLEANUP_BATCH;
  const maxBatches = opts.maxBatches ?? PORTAL_SESSION_CLEANUP_MAX_BATCHES;
  if (!Number.isInteger(retentionDays) || retentionDays <= 0) return 0;
  if (!Number.isInteger(batch) || batch <= 0) return 0;

  let removed = 0;
  for (let round = 0; round < maxBatches; round += 1) {
    /*
     * The batch is picked ONCE, in a MATERIALIZED CTE, and the DELETE joins to the stored ids. The
     * obvious `DELETE … WHERE id IN (SELECT … LIMIT n FOR UPDATE SKIP LOCKED)` is a trap: the planner
     * may run the sub-select again (a semi-join over a re-scanned sub-select), and each run picks its
     * rows afresh. Rows this very statement has already deleted no longer qualify, so every re-run
     * hands over the NEXT n rows, and one statement deletes far more than `n`. That breaks
     * the bound this module exists for (a statement never holds many row locks, a pass is capped by
     * statements) and does it only under some plans, so it shows up as a flake that depends on the
     * table's statistics. MATERIALIZED makes the CTE run exactly once whatever the plan; `ORDER BY
     * id` makes the picked set stable, so two workers do not go after the same rows in opposite
     * orders.
     */
    const res = await client.query<{ id: string }>(
      `WITH picked AS MATERIALIZED (
         SELECT id FROM portal_sessions
          WHERE revoked_at < now() - make_interval(days => $1::int)
             OR idle_expires_at < now() - make_interval(days => $1::int)
             OR absolute_expires_at < now() - make_interval(days => $1::int)
          ORDER BY id
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       DELETE FROM portal_sessions p
        USING picked
        WHERE p.id = picked.id
        RETURNING p.id`,
      [retentionDays, batch],
    );
    removed += res.rows.length;
    // A short batch is the end: either nothing is left, or what is left is locked by somebody else.
    if (res.rows.length < batch) break;
  }
  return removed;
}

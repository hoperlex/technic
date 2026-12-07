-- The table of portal sessions: the server half of the cookie session that replaces the access token
-- in the tab (stage 1 of `docs/sso-integration-plan.md`; ADR 0261, which changes ADR 0229 decision 3).
--
-- WHAT THIS FILE ADDS. One new table and its three indexes, and nothing else: no existing table, no
-- function, no permission and no data changes.
--
-- WHY IT SHIPS ALONE, AHEAD OF THE CODE (stage 1s; the code that reads and writes it is stage 1a, in
-- the same deploy by the owner's decision of 07.12.2026). A migration is the one thing a code-only
-- `--previous` cannot undo: the old image refuses to START on a schema newer than itself
-- (`assertMigrationsApplied`, runbook «Limit of code-only `--previous`»). Landing the table first
-- keeps the later stages of the cookie session free of migrations OF THEIR OWN. A code-only
-- `--previous` boots after them only for a deploy that brings no migration at all, and other streams
-- merge migrations into main, so the 1b and 1c deploys check that `apps/api/drizzle` is unchanged
-- between the deployed commit and the candidate.
--
-- ROLLBACK OF THIS FILE (the combined 1s+1a deploy; ADR 0261 decision 11 has the same text).
-- `--restore-db` cannot be used once the file is applied (`restore_gate` check 3 refuses a
-- pre-migration dump), and there is deliberately NO file in `apps/api/teardown/`: `deploy-auto`
-- takes a teardown in the image for an irreversible migration and would demand the cutover protocol
-- for an ordinary additive table. The exits are a manual teardown followed by `deploy-auto
-- --previous`, or PITR.
--
-- PRECONDITION OF THE TEARDOWN, checked twice: before the push, and again right before
-- `deploy-auto` (the `buildId` of `https://auto.su10.ru/version.json` against the tip of origin/main,
-- since other streams may push migrations after ours and before the deploy). `git diff --name-only
-- <deployed>..<candidate> -- apps/api/drizzle` must list exactly this file; `deploy-auto --status`
-- also shows the deployed commit. `--previous` returns to the image deployed before, so any other
-- migration brought by the same deploy would stay in `_migrations` and the old image would still
-- refuse to start. `deploy-auto` deploys only the tip of origin/main, so «deploy the other stream
-- first» is not possible once ours is pushed. If the check fails at deploy time, the teardown is
-- gone: deploy anyway and accept that the rollback is PITR alone, or hold the deploy.
--
-- THE TEARDOWN. First stop the services that use the table (the form the runbook uses for the
-- worker; `--previous` starts them again on the old image):
--   docker compose -p technic stop technic-api technic-worker
-- Then, through `db-tools` with the migration URL (the owner of the table), as the runbook does:
--   docker compose -f deploy/docker-compose.yml -p technic run --rm db-tools sh -c \
--     'psql "${DATABASE_MIGRATION_URL:-$DATABASE_URL}"'
-- and run this transaction. `lock_timeout` is there because DROP TABLE removes the foreign key's
-- triggers on `users` and takes ACCESS EXCLUSIVE on it; the DO block raises unless exactly one
-- journal row was deleted, which leaves the transaction aborted so that COMMIT rolls it back:
--   BEGIN;
--   SET LOCAL lock_timeout = '10s';
--   DROP TABLE portal_sessions;
--   DO $$
--   DECLARE deleted integer;
--   BEGIN
--     DELETE FROM _migrations WHERE name = '0441_portal_sessions.sql';
--     GET DIAGNOSTICS deleted = ROW_COUNT;
--     IF deleted <> 1 THEN
--       RAISE EXCEPTION 'expected one journal row, deleted %', deleted;
--     END IF;
--   END
--   $$;
--   COMMIT;
-- (The name in the DELETE follows a renumbering of this file.) Then `deploy-auto --previous`.
--
-- SAFE FOR THE OLD RELEASE. Migrations run while the previous release still serves
-- (`docs/runbook.md`). Old code never names `portal_sessions`, and nothing here changes a row that
-- exists, so the window needs no care beyond the lock below. The table stays empty until the new
-- code writes its first session.
--
-- WHAT IS DELIBERATELY NOT HERE.
--   · No columns for the sign-in through the single sign-on (`kc_*`, the encrypted tokens): stage 3
--     adds them as nullable columns, and `method` is a text with a CHECK rather than an enum so that
--     it needs no type change then.
--   · No partial index for live rows. `refresh_sessions` has none, and the revoke-all-for-user scan
--     goes through `user_id`, a handful of rows per account.
--   · No cleanup of expired rows: a retention rule belongs to the code that decides what «expired»
--     means for each method.

-- LOCKS. The foreign key takes SHARE ROW EXCLUSIVE on `users` while the previous release serves, so
-- a long transaction on `users` makes this file wait and every later write to `users` queue behind
-- it. With the timeout the wait ends after 10 s (SQLSTATE 55P03): the file rolls back whole,
-- `deploy-auto` stops before the restart and the same deploy is rerun (runbook, «A migration fails
-- with canceling statement due to lock timeout»). `SET LOCAL` ends with this file because the
-- runner wraps each file in its own transaction (`applyMigrations`,
-- `apps/api/src/db/migration-journal.ts`).
SET LOCAL lock_timeout = '10s';

CREATE TABLE portal_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- `CASCADE`, like `refresh_sessions`: a session has no life without its account. Archiving an
  -- account (ADR 0063) does not delete it, so revoking its sessions stays the code's job.
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- SHA-256, hex, of a 32-byte random opaque token; the token itself lives only in the browser's
  -- cookie. A leaked dump therefore gives no sign-in. UNIQUE below: the lookup key of every request.
  token_hash text NOT NULL,
  -- How the person signed in. `sso` arrives with stage 3 and is accepted from the start so that the
  -- CHECK is not rewritten then.
  method text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  -- The sliding deadline: the session ends when nobody uses it until then.
  idle_expires_at timestamptz NOT NULL,
  -- The hard cap, NULL for a password session: today's refresh token slides without an end, and the
  -- cookie session keeps that lifetime (ADR 0261).
  absolute_expires_at timestamptz,
  revoked_at timestamptz,
  -- The refresh family the session was born with (login and the exchange of a refresh cookie), so
  -- that reuse detection and the revocation of a family reach the cookie session too. NULL for a
  -- session born without one: from stage 1b on, and the su10 sessions of stage 3. No foreign key:
  -- `family_id` is not a key of `refresh_sessions` (a family is many rows), and stage 1d drops that
  -- table independently of this one.
  refresh_family_id uuid,
  -- The `users.auth_version` the tab was last told about. A response whose principal has a newer
  -- version carries the rights-changed header, and `/auth/me` stores the version it reported.
  reported_auth_version integer NOT NULL,
  ip text,
  user_agent text,
  CONSTRAINT portal_sessions_method_check CHECK (method IN ('password', 'sso'))
);

CREATE UNIQUE INDEX portal_sessions_token_hash_unique ON portal_sessions (token_hash);
-- Revoke-all-for-user (a scope change, a password change, «Выйти везде») and the foreign key's own
-- check on deleting an account.
CREATE INDEX portal_sessions_user_idx ON portal_sessions (user_id);
-- Revoking a refresh family (reuse detection, a logout of an old tab) finds the sessions it owns.
CREATE INDEX portal_sessions_refresh_family_idx ON portal_sessions (refresh_family_id);

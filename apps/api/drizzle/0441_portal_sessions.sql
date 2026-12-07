-- The table of portal sessions: the server half of the cookie session that replaces the access token
-- in the tab (stage 1 of `docs/sso-integration-plan.md`; ADR 0261, which changes ADR 0229 decision 3).
--
-- WHAT THIS FILE ADDS. One new table and its two indexes, and nothing else: no existing table, no
-- function, no permission and no data changes.
--
-- WHY IT SHIPS ALONE, AHEAD OF THE CODE (stage 1s; the code that reads and writes it is stage 1a, in
-- the same deploy by the owner's decision of 07.12.2026). A migration is the one thing a code-only
-- `--previous` cannot undo: the old image refuses to START on a schema newer than itself
-- (`assertMigrationsApplied`, runbook «Limit of code-only `--previous`»). Landing the table first
-- keeps every LATER stage of the cookie session free of migrations, so from stage 1b on a rollback
-- of the image alone boots.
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

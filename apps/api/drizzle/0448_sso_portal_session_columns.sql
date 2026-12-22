-- The su10 sign-in session: nullable columns on `portal_sessions` that only an `sso` session fills
-- (stage 3 of `docs/sso-integration-plan.md`, section 6; ADR 0266, «Stage 3»).
--
-- WHAT THIS FILE ADDS. Seven nullable columns and nothing else. `method` already accepts `sso`
-- (migration 0441), so no constraint changes.
--
--   · `kc_subject`         — the `sub` of the su10 account the session was opened for. The recheck
--                            compares the `sub` of every refreshed token with it; a mismatch ends the
--                            session.
--   · `kc_sid`             — the Keycloak session id (`sid` claim), kept for the audit trail and for
--                            matching a log line with the SSO administrator's side.
--   · `kc_refresh_token_enc`, `kc_id_token_enc` — the two tokens the portal keeps, AES-256-GCM with
--                            the session id as additional authenticated data (`SSO_ENCRYPTION_KEY`),
--                            so a copied value cannot be moved to another session row. The access
--                            token is verified and forgotten; it is never stored.
--   · `kc_checked_at`      — the last successful recheck (or the sign-in itself).
--   · `kc_attempt_at`      — the last recheck attempt of any outcome: the 30 s pacing of retries.
--   · `kc_lease_until`     — the lease of the one refresh grant a session may have in flight; taken
--                            by one atomic UPDATE so that no request waits for another's HTTP call.
--
-- SAFE FOR THE OLD RELEASE. Migrations run while the previous release serves (`docs/runbook.md`,
-- «Migrations run while the portal is up»). The old code selects `portal_sessions` through its own
-- column list and never writes these columns, and an `sso` row cannot exist before the new code
-- runs. New code reads and writes them only for `method = 'sso'`; for a password session every one
-- is NULL.
--
-- ROLLBACK. Additive: a code rollback needs nothing from this file. A hard rollback of the schema is
-- `ALTER TABLE portal_sessions DROP COLUMN …` for the seven names plus deleting this file's row from
-- `_migrations`; no file lives in `apps/api/teardown/` on purpose (`deploy-auto` would read it as an
-- irreversible migration), exactly as for 0446.
--
-- LOCKS. Adding nullable columns without a default takes a brief ACCESS EXCLUSIVE lock on a table
-- every request reads. A long transaction on `portal_sessions` would make this file wait and every
-- later read queue behind it, so the wait ends after 10 s (SQLSTATE 55P03): the file rolls back
-- whole and the same deploy is rerun (runbook, «A migration fails with canceling statement due to
-- lock timeout»).
SET LOCAL lock_timeout = '10s';

ALTER TABLE portal_sessions
  ADD COLUMN kc_subject uuid,
  ADD COLUMN kc_sid text,
  ADD COLUMN kc_refresh_token_enc text,
  ADD COLUMN kc_id_token_enc text,
  ADD COLUMN kc_checked_at timestamptz,
  ADD COLUMN kc_attempt_at timestamptz,
  ADD COLUMN kc_lease_until timestamptz;

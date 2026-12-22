-- Links between portal accounts and su10 single sign-on identities, the access requests of people
-- su10 let in, the held set of the revocation brake, and the expiry of a temporary password (stage 2
-- of `docs/sso-integration-plan.md`, section 5; ADR 0266).
--
-- WHAT THIS FILE ADDS. Three new tables and one nullable column, nothing else: no existing row, no
-- default and no constraint of an existing table changes.
--
--   · `identity_links`      — one row per linked pair (issuer, `sub`) <-> portal account. Besides the
--                             link itself it keeps the su10 view of the person that the account card
--                             shows (`kc_*`, owner decision D5) and the revocation mark of owner
--                             decision D7 (`access_revoked_at`).
--   · `identity_requests`   — what the tab «Заявки на доступ» lists: a person su10 let in (or who
--                             signed in) that no account is tied to yet.
--   · `identity_revocation_holds` — the links a pass of the group sync refused to revoke on its own
--                             (the brake of D7); the administrator applies or dismisses them.
--   · `users.temp_password_expires_at` — set only for an account created from an access request.
--
-- SAFE FOR THE OLD RELEASE. Migrations run while the previous release still serves
-- (`docs/runbook.md`, «Migrations run while the portal is up»). The old code never names these
-- tables, and its `users` queries list columns explicitly, so a new nullable column is invisible to
-- it. The column is written by new code only, and a NULL means «no expiry», which is what every
-- existing and every old-code-created account has. Nothing here is read until the new code runs.
--
-- ROLLBACK. Additive, so a code rollback needs nothing from this file. A hard rollback of the
-- schema is a plain teardown — `DROP TABLE identity_revocation_holds, identity_requests,
-- identity_links; ALTER TABLE users DROP COLUMN temp_password_expires_at;` plus deleting this file's
-- row from `_migrations` — and no file lives in `apps/api/teardown/` on purpose: `deploy-auto` would
-- read it as an irreversible migration and demand the cutover protocol for an ordinary additive
-- one. The enum value of the letter is in the next file and, like every enum value, stays.
--
-- LOCKS. Two foreign keys here point at `users` (`identity_links.user_id`, `.linked_by`, and
-- `identity_requests.linked_user_id`, `identity_revocation_holds.decided_by`) and the column adds
-- one more brief ACCESS EXCLUSIVE lock on `users`, all while the previous release serves. A long
-- transaction on `users` would make this file wait and every later write to `users` queue behind
-- it, so the wait ends after 10 s (SQLSTATE 55P03): the file rolls back whole, `deploy-auto` stops
-- before the restart and the same deploy is rerun (runbook, «A migration fails with canceling
-- statement due to lock timeout»). `SET LOCAL` ends with this file because the runner wraps every
-- file in its own transaction (`applyMigrations`, `apps/api/src/db/migration-journal.ts`).
SET LOCAL lock_timeout = '10s';

CREATE TABLE identity_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The `iss` of the realm, as configured (`OIDC_ISSUER`): a key part so that a realm change can
  -- never make an old `sub` collide with a new one.
  issuer text NOT NULL,
  -- The `sub` claim: the immutable UUID of the su10 account, the key of the link.
  subject uuid NOT NULL,
  -- `CASCADE`: a link has no life without its account. Archiving (ADR 0063) does not delete the
  -- account, so removing the link on archive is the code's job (`releaseIdentityOfUserTx`).
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- Who or what tied the pair: the e-mail auto-link of the sync (`email`), «Создать пользователя»
  -- from a request (`request`), «Привязать» by an administrator (`admin`). The standard's
  -- `link_file` does not exist here — there is no link file.
  source text NOT NULL,
  -- The administrator who linked; NULL for the automatic e-mail link.
  linked_by uuid REFERENCES users (id) ON DELETE SET NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  -- Last sign-in through su10 (stage 3 writes it); NULL until then.
  last_login_at timestamptz,
  -- Owner decision D7: set while the person is outside the su10 access group (or disabled there).
  -- Password sign-in of a linked account refuses while it is set, and only while the group sync is
  -- configured. Lifted when the `sub` is back among the enabled members.
  access_revoked_at timestamptz,
  -- The su10 view of the person (owner decision D5: the portal's own e-mail and name are never
  -- overwritten, the card shows these when they differ). Refreshed by every sync and callback.
  kc_email text,
  kc_full_name text,
  kc_enabled boolean,
  kc_seen_at timestamptz,
  CONSTRAINT identity_links_source_check CHECK (source IN ('email', 'request', 'admin'))
);

CREATE UNIQUE INDEX identity_links_issuer_subject_unique ON identity_links (issuer, subject);
-- One su10 identity per account, and the lookup of «the link of this account» on every password
-- sign-in and every card read.
CREATE UNIQUE INDEX identity_links_issuer_user_unique ON identity_links (issuer, user_id);
-- The foreign key's own check on deleting an account goes through `user_id` alone.
CREATE INDEX identity_links_user_idx ON identity_links (user_id);

CREATE TABLE identity_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer text NOT NULL,
  subject uuid NOT NULL,
  email text NOT NULL DEFAULT '',
  full_name text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending',
  -- `kc_sync`: found in the access group before the first sign-in; `login`: the person signed in
  -- (stage 3) with no account to land on.
  origin text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- NULL until the person first signs in through su10: «ещё не входил(а)» and the guard of the
  -- withdraw cleanup (a request somebody signed in with is never deleted by the sync).
  first_seen_at timestamptz,
  last_seen_at timestamptz,
  -- `auto:email` for the automatic link, otherwise the id of the deciding administrator as text
  -- (text, because of the first form). NULL while nobody decided. Kept by «Открыть заново»: a
  -- reopened request stays an administrator's matter, so the sync neither links nor deletes it.
  decided_by text,
  decided_at timestamptz,
  -- The account the request ended up linked to. `SET NULL` rather than `CASCADE`: the request
  -- outlives a purged account (the code returns it to `pending` before the delete).
  linked_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  -- Set by an administrator's unlink, so that the e-mail auto-link does not undo it; also the guard
  -- of the withdraw cleanup (deleting such a request would let the next sync link by e-mail again).
  auto_link_blocked_at timestamptz,
  -- Refreshed by every COMPLETE sync: whether the `sub` is among the enabled members of the access
  -- group. A blocked request of a person outside the group stays out of the tab's badge and returns
  -- when the `sub` is back.
  in_group boolean NOT NULL DEFAULT true,
  CONSTRAINT identity_requests_status_check CHECK (status IN ('pending', 'linked', 'rejected')),
  CONSTRAINT identity_requests_origin_check CHECK (origin IN ('login', 'kc_sync'))
);

CREATE UNIQUE INDEX identity_requests_issuer_subject_unique ON identity_requests (issuer, subject);
-- The tab lists by status, and the badge counts `pending AND in_group`.
CREATE INDEX identity_requests_status_idx ON identity_requests (status, in_group);
CREATE INDEX identity_requests_linked_user_idx ON identity_requests (linked_user_id);

-- The brake of D7 (plan section 5, «D7 has a brake»). A pass that would revoke an implausible number
-- of links at once — a re-created or emptied group — records the links it refused to touch here
-- instead of revoking them. Later passes skip the recorded links and still act on everybody else.
CREATE TABLE identity_revocation_holds (
  -- One hold per link; gone with the link (unlink, archive, purge).
  link_id uuid PRIMARY KEY REFERENCES identity_links (id) ON DELETE CASCADE,
  -- `mass`: more than five links and more than 20 % of the live ones; `empty_group`: the group was
  -- read empty while links exist.
  reason text NOT NULL,
  -- `held` waits for the administrator («Применить отзыв» / «Отклонить»); `dismissed` keeps the
  -- link unrevoked until its membership changes again, which deletes the row.
  state text NOT NULL DEFAULT 'held',
  held_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES users (id) ON DELETE SET NULL,
  decided_at timestamptz,
  CONSTRAINT identity_revocation_holds_reason_check CHECK (reason IN ('mass', 'empty_group')),
  CONSTRAINT identity_revocation_holds_state_check CHECK (state IN ('held', 'dismissed'))
);

-- Owner decision D10 and plan section 5: an account created from an access request gets a temporary
-- password that the person may never change (they sign in through su10), so only this one expires.
-- NULL means «no expiry» — every account that exists today, and the administrator's «Сбросить
-- пароль» (which keeps its present behaviour). Any later password change clears it.
ALTER TABLE users ADD COLUMN temp_password_expires_at timestamptz;

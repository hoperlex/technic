# ADR 0266. su10 single sign-on next to the portal password: links, access requests and the group sync

- Статус: Реализовано (21.12.2026), release 0.1.151.0266; not deployed — owner decisions D1–D13 of
  the survey of 07.12.2026 ([plan](../sso-integration-plan.md)); stage 2 (links, access requests, the
  group sync) and stage 3 (the sign-in itself, the su10 session and its recheck, the network change)
  are built
- Домены: доступ, учётки-и-аудит, почта, схема-и-выкат
- Связано: [ADR 0261](0261-portal-session-cookie-and-csrf.md) (the cookie session this builds on:
  the lock order `users` → `refresh_sessions` → `portal_sessions`, the revoke helpers, the `sso`
  session method that stage 3 fills in), [ADR 0063](0063-user-archive-lifecycle.md) (archive and
  restore: an archived account holds no link), [ADR 0157](0157-maintenance-mode.md) (decision 2: the
  gate covers `/api/v1` only, so the sync respects maintenance mode itself), [ADR
  0077](0077-release-notes.md) (the release entry that stages 2 and 3 share)
- Миграции: `apps/api/drizzle/0446_sso_identity_links_and_requests.sql` (tables and the column),
  `apps/api/drizzle/0447_sso_access_granted_mail_kind.sql` (the enum value, alone),
  `apps/api/drizzle/0448_sso_portal_session_columns.sql` (stage 3: the su10 columns of a session),
  `apps/api/drizzle/0449_releases_sso_su10_sign_in.sql` (the release entry both stages share)
- План: [sso-integration-plan.md](../sso-integration-plan.md), §0 (D1–D13), §1 (A1–A14), §5
- Область: the schema — [schema.ts](../../apps/api/src/db/schema.ts); the services —
  [kc-admin.ts](../../apps/api/src/services/sso/kc-admin.ts),
  [access-sync.ts](../../apps/api/src/services/sso/access-sync.ts),
  [sync-runner.ts](../../apps/api/src/services/sso/sync-runner.ts),
  [identity-links.ts](../../apps/api/src/services/sso/identity-links.ts),
  [access-mail.ts](../../apps/api/src/services/sso/access-mail.ts); stage 3 —
  [oidc.ts](../../apps/api/src/services/sso/oidc.ts),
  [sign-in.ts](../../apps/api/src/services/sso/sign-in.ts),
  [recheck.ts](../../apps/api/src/services/sso/recheck.ts),
  [login-state.ts](../../apps/api/src/services/sso/login-state.ts),
  [crypto.ts](../../apps/api/src/services/sso/crypto.ts),
  [return-url.ts](../../apps/api/src/services/sso/return-url.ts),
  [oidc.ts routes](../../apps/api/src/routes/oidc.ts),
  [sso-env.ts](../../apps/api/src/lib/sso-env.ts),
  [internal-network.ts](../../apps/api/src/lib/internal-network.ts),
  [logger.ts](../../apps/api/src/logger.ts),
  [sso-session.ts](../../packages/contracts/src/sso-session.ts); the routes —
  [identity-requests.ts](../../apps/api/src/routes/identity-requests.ts),
  [users.ts](../../apps/api/src/routes/users.ts), [auth.ts](../../apps/api/src/routes/auth.ts); the
  sign-in gate — [sessions.ts](../../apps/api/src/auth/sessions.ts); the configuration —
  [config.ts](../../apps/api/src/config.ts), [server.ts](../../apps/api/src/server.ts); the shared
  vocabulary — [sso.ts](../../packages/contracts/src/sso.ts),
  [audit.ts](../../packages/contracts/src/audit.ts),
  [mail-log.ts](../../packages/contracts/src/mail-log.ts); the runbook section
  «su10 group sync (ADR 0266)» in [runbook.md](../runbook.md); tests —
  [identity-schema.db.test.ts](../../apps/api/test/identity-schema.db.test.ts),
  [sso-access-sync.db.test.ts](../../apps/api/test/sso-access-sync.db.test.ts),
  [sso-identity-requests.db.test.ts](../../apps/api/test/sso-identity-requests.db.test.ts),
  [kc-admin.test.ts](../../apps/api/test/kc-admin.test.ts),
  [sso-config.test.ts](../../apps/api/test/sso-config.test.ts)

## Context

The su10 single sign-on (Keycloak) connects portals by a standard prompt, and the standard assumes
a portal that stores no passwords. The owner chose otherwise (D1): the password stays for everyone,
and su10 becomes a second way in. Two things in the standard are mandatory all the same. A person
whom the SSO administrator lets into «АВТО» must appear in the portal's tab «Заявки на доступ»
before their first sign-in, within five minutes (acceptance criterion 1); and a revoked access must
reach the portal. Keycloak has no backchannel logout, so both go through the Admin API: the portal
reads the members of one access group.

Stage 2 is everything that does not need the sign-in itself: the link between an su10 identity and
a portal account, the requests of people no account is tied to, the group sync that fills them, the
administrator's actions on them, and what a revocation does to the password (D7). It works with
only the `KC_*` variables set. Stage 3 (the OIDC flow, the su10 session, the login screen) builds on
the tables and the vocabulary decided here and changes none of them.

## Decision

1. **The link is its own table, keyed by the realm.** `identity_links` ties `(issuer, subject)` — the
   `sub` claim, the immutable id of the su10 account — to `users.id`, with two unique indexes, one
   per side: an identity belongs to one account and an account has one identity per realm. The issuer
   is part of both keys so that a realm change cannot make an old `sub` collide with a new one. The
   link carries `source` (`email` for the sync's auto-link, `request` for «Создать пользователя»,
   `admin` for «Привязать»), the su10 view of the person (`kc_email`, `kc_full_name`, `kc_enabled`,
   `kc_seen_at`, owner decision D5: the portal's own e-mail and name are never overwritten and the
   card shows su10's when they differ) and the revocation mark `access_revoked_at` (decision 6). The
   primary key of the account does not change. Vocabularies are texts with a CHECK, not enums, like
   `portal_sessions.method`.

2. **A request is what the administrator works through.** `identity_requests` holds a person su10 let
   in that no account is tied to: `status` `pending | linked | rejected`, `origin` `kc_sync | login`,
   `first_seen_at` and `last_seen_at` that stay NULL until the first sign-in, `decided_by` (`auto:email`
   or an administrator's id), `linked_user_id`, and two columns the standard has no room for:
   `auto_link_blocked_at` (set by an unlink, so the auto-link does not undo it) and `in_group` (whether
   the `sub` is among the enabled members, refreshed by every complete read).
   - **The decision fields mean «an administrator decided».** The sync auto-links and
     withdraws only a request with `decided_by` and `auto_link_blocked_at` both empty; it refreshes
     the e-mail and the name of EVERY pending request, decided or not. «Открыть заново»
     therefore keeps them: a reopened request is still an administrator's matter, so a pass neither
     links it behind their back nor deletes it when the person leaves. An unlink and an archive return
     the request to `pending` and clear `decided_by`, because the decision was about a link that no
     longer exists; only the unlink sets the block.
   - **The tab's filters** (`pending` — what the badge counts: pending and `in_group`; `linked`;
     `rejected`; `auto`; `withdrawn-from-group` — pending and not `in_group`) are defined once, in the
     route, and the badge is the same condition as the first filter.

3. **The Admin API client is read-only and quiet.** `kc-admin.ts` reads the discovery document of
   `OIDC_ISSUER` (and refuses one whose `issuer` differs, because the secret is about to be sent to
   the address it names), takes a `client_credentials` token with HTTP Basic, form-encodes the id and
   the secret (RFC 6749 §2.3.1), caches the token until `exp − 30 s`, retries once on a 401 with a
   fresh token, and times every request out at 10 s. The group is found by `search=<name>&exact=true`
   and then by `name ===` (the search also returns partial matches); members are read by 100 until a
   short page. Only `id`, `username`, `email`, `firstName`, `lastName` and `enabled` are kept, and
   only a literal `enabled: true` counts. **Errors carry the step and the HTTP status or the error
   class of a network failure, nothing else:** a response body holds the personal data of the whole
   realm, and a token or the secret must not reach a log by any path. `fetch` is looked up at call
   time, so the tests replace it.

4. **The sync reads everything first and applies under one lock.** The whole group is read holding no
   database client (the pool has ten, and an HTTP wait must never hold one); only a COMPLETE read is
   applied, so any Admin API failure — group not found, 403, a malformed answer, a timeout — changes
   nothing and answers 503 `kc_sync_failed`. The apply phase runs under a session-level advisory lock
   on one dedicated client; a busy lock means another instance is applying and the pass is skipped.
   - **The lock key is `(266, hashtext(issuer))`.** Everything a pass reads and writes is scoped by
     the issuer, so passes for two realms have nothing to wait for. A single key for the whole
     database would also make two test files sharing a database skip each other.
   - **Short transactions, one per account, in ascending `user_id`,** in the lock order of ADR 0261:
     the account row first (`FOR SHARE` to link, `FOR UPDATE` to revoke or unlink), then the identity
     tables, then `refresh_sessions` and `portal_sessions` through the existing revoke helpers.
   - **Idempotent.** A repeated pass over the same group counts zeros and writes nothing: every write
     is guarded by the state it checks, an insert conflict is not an error, and the view of a person
     is rewritten only when it differs.
   - **A failure on one account or in one phase is a log line, not the end of the pass.** Every
     account and every phase is guarded on its own and logs its phase, the ids and the database's code
     and constraint (never its message — it may carry a row), then goes on — and COUNTS it: the result
     carries `failed` and `failedPhases`, a pass with a failure is never stored as a successful run
     (the 15 s throttle would hide it), the loop logs it as failed, and «Проверить доступы» answers 503
     `kc_sync_failed` naming the phases; the rest of the pass was applied. Before this, the first
     unforeseen constraint aborted the whole pass and D7 with it, every five minutes. The phases run
     in the order of consequence: the su10 view of the links, then the revocations, then the requests
     and links of new members, the cleanup of requests, `in_group`, the sweep. A pass whose revocation
     phase failed does not clean up either.
   - **A person is acted on only when absent from two reads.** Keycloak pages by offset, so a member
     removed from the group while its pages are read shifts a neighbour out of every page. When the
     first read would revoke a link or withdraw a request, the runner reads the group again — before
     the lock, holding no client — and the revocation, the withdrawal and `in_group` all use the union
     of the two reads; «Применить отзыв» does the same when it would revoke a held link. A quiet group
     costs one read. The question «would this read do harm» is a database query asked outside the
     Keycloak `try`: a database error is not reported as a Keycloak failure.
   - **Loose ends are closed.** A request that says `linked` for a person with no link goes back to
     `pending`, and a link that still points at an ARCHIVED account (one archived by a path that did
     not release it — the worker's retention did not until the same change) is released like an
     archive would have (`sso.unlink`, `via` `heal`): the sync skips requests that are not pending,
     no route acts on one, and the stray row would hold the `sub` against every new link. The
     retention now releases the link in the SQL of the archive itself.
   - **Results go to the application log, state changes to the audit** (plan A9): a line of counts
     `{ created, linked, updated, withdrawn, revoked, restored, conflicts, held }` per pass, and an
     audit row for every link, request created, request withdrawn, decision, unlink, revocation and
     restoration (`sso.*` in `packages/contracts/src/audit.ts`). These audit rows are written strictly
     (`writeAuditTx`, in the transaction of the change): a link grants access, the reason the
     account's own access events are strict.

5. **Auto-link (plan A6).** A member gets an account without anyone's decision only when there is no
   request for the `sub`, or a pending request nobody decided and nothing blocked, and exactly one
   ACTIVE non-archived account has the same `lower(trim(email))`. An inactive account (a pending
   password registration) is a hint for the administrator, never a link. An account that is active but
   already linked to another `sub` is a conflict: no link, the request is written as pending, and
   `sso.link_conflict` is audited — once, when the request is created, because the conflict is
   re-evaluated every pass and a row every five minutes would drown the audit.

   **One guard beyond the standard: an account that holds `users.manage` is never linked by address**
   whatever it says — the match is a hint, and «Привязать» by hand still works (owner's decision
   21.12.2026). The rule lives in ONE function, `findAutoLinkTarget` in `identity-links.ts`, which the
   sync and the stage 3 callback both call; `linkAccountTx` re-checks the guard under the account lock.

   **su10's `email_verified` is not asked — changed 22.12.2026, before the release was deployed.** The
   release was built with a second guard (owner's decision 21.12.2026): an address su10 had not
   verified (`emailVerified` of the Admin API member, the `email_verified` claim in stage 3) gave a
   pending request instead of a link, on the reasoning that an unverified address is a string somebody
   typed. The su10 auth team then answered (A1): in su10 only an administrator sets or changes an
   address and the login, there is no self-registration, an address is unique in the realm, and
   `email_verified=false` only means that su10, having no SMTP, never sent a confirmation letter. The
   guard protected against nothing and sent almost every person to «Заявки на доступ», so the owner
   lifted it on 22.12.2026; this is what the standard prescribes as well («`email_verified` не
   проверять»). The address is trusted as far as su10's administrators are, which is why the
   `users.manage` guard stays. The flag is no longer read at all — not from the Admin API, not from the
   tokens — so that nothing comes to depend on it again by accident.
   The tab's hints («похожий пользователь») are unlinked non-archived accounts with the same
   address, the same full name, or the same e-mail local part of at least four characters — a
   shorter one («ivn», «a.b») matches half the company.

6. **Revocation (D7), race-free.** A link whose `sub` is not among the ENABLED members — absent or
   disabled in su10 (A10) — is revoked: in one transaction the account row is taken `FOR UPDATE`, the
   link gets `access_revoked_at`, `auth_version` is bumped and every session of the account is
   revoked. A person back among the enabled members has the mark lifted by the next pass.
   - **Password sign-in takes the same row `FOR SHARE`** (`issuePortalSession` runs a `beforeIssue`
     callback right after the shared lock), reads the mark and inserts its session in one
     transaction. A sign-in racing a revocation either commits first and has its session revoked, or
     waits and is refused with 403 `sso_access_revoked`; the tests hold a sign-in open and watch the
     revocation wait for it.
   - **A sweep** ends sessions that slipped through (created by a path that does not lock the
     account, the old exception in `auth/sessions.ts`): only links that are revoked AND still have a
     live session are locked, so a quiet pass locks nobody.
   - **D7 holds only while the sync group is configured.** With it off, the marks are stale — nothing
     lifts them — so password sign-in ignores them and the card does not show them. Accounts with no
     link (drivers, contractors) are never touched.
   - **The unlink is «Снять блокировку единого входа» (D13):** `DELETE /users/:id/identity` removes
     the link, ends the sessions and sets the block; the account is password-only from then on and the
     next pass cannot revoke it again. Its audit row records whether the link was revoked, which is
     what the SSO administrator is told about.

7. **The brake.** An empty or re-created group is also a complete successful read, and applying it
   would cut every linked employee off, password included, in one pass. So a pass that would newly
   revoke more than five links AND more than 20 % of the live links, or that reads a group with no
   enabled member while live links exist, writes the links of that pass to `identity_revocation_holds`
   (state `held`) and revokes nothing. «Live» means not yet revoked. «Empty» is counted over ENABLED
   members: a group of disabled people is as empty as one of nobody.
   - **The cleanup is held with them, for as long as the hold lasts:** the withdrawal of requests is
     suspended not only on the pass that held, but on every pass while ANY link of the issuer is
     `held` (a `dismissed` one does not suspend it), because the requests it would delete are the ones
     nobody has looked at yet and the group is not to be trusted until the administrator decides.
   - **Later passes act on everybody outside the held set,** so one held event freezes nobody else.
   - **«Применить отзыв»** reads the whole group afresh first (the banner may be minutes old, and the
     group may have been put right since) and applies the hold against that read, under the same
     advisory lock as a pass, so the two never walk the set together: a held link whose person is
     still absent is revoked, one whose person is back is released — its hold row goes, nothing is
     revoked. The answer says how many of each. A failed read applies nothing and answers 503
     `kc_sync_failed`, no sync group answers 409 `kc_sync_unavailable`, and a pass running at that
     moment answers 409 `kc_sync_busy`. **«Отклонить»** marks them
     `dismissed`: they stay unrevoked until their membership changes, which deletes the row (the pass
     that sees the person back), and a later disappearance is judged afresh. Dismissal writes
     `sso.hold_dismiss` per link — an addition to the plan's list of actions, because deciding not to
     revoke is as much an administrator's decision as deciding to.

8. **The temporary password of a request-created account expires (D10).** «Создать пользователя» runs
   the same path as «Добавить пользователя» (`createUserAccount` in `routes/users.ts`, extracted from
   the handler and given hooks instead of copied) with a temporary password, `must_change_password`
   and `users.temp_password_expires_at = now() + 14 days`. The person signs in through su10 and may
   never change it, so this one — and only this one — expires: password sign-in then answers 403
   `temporary_password_expired`. Any later password change by the owner (`/auth/change-password`) or
   by a letter (`/auth/password-reset/confirm`) clears the column; the administrator's «Сбросить
   пароль» also clears it and sets no expiry, so its behaviour is today's. The check runs after the
   password check, so a wrong password still reads as one. Today's «Добавить пользователя» does not
   set `must_change_password`; only the request path does, as D10 says.

9. **The account lifecycle removes the link.** Archive, the rejection of a registration and purge
   remove the account's link in the transaction of the change and return its request to `pending`
   (audit `sso.unlink`, `via` `archive | reject_registration | purge`); a link to an archived account
   counts as absent everywhere. Restore does not link by itself. A new account with the same address
   is linked by the next pass, because an archive is not an unlink and sets no block. The worker's
   retention (`apps/worker/src/retention.ts`) is such a path too: the archive of an unverified
   registrant and the purge of an expired one release the link in the same SQL statement or
   transaction, and write the same `sso.unlink`.

10. **The letter «Доступ открыт» (D11).** A mail kind of its own (`sso_access_granted`, migration
    0447), queued in the transaction of «Создать пользователя» or «Привязать» — never by the
    auto-link or a rejection — and only for an active account, with the mail on, and with the su10
    sign-in group (`OIDC_*`) configured. The answer's `notified` tells the administrator which
    happened: `queued`, `mail_disabled` (the person must be told another way), or `not_requested`
    (also when su10 sign-in itself is off, where there is no button for a letter to point at). Its link
    is `<PUBLIC_ORIGIN>/api/auth/oidc/login?returnUrl=/`, so the person lands in su10 and not on the
    password form. The letter is short — access to «АВТО» is open, sign in through su10 at the link —
    and calls the portal «АВТО», the name of its su10 tile and of its title (owner, 21.12.2026), not
    «Техник» like the older letters. A request-created account gets this letter instead of «Для вас
    заведена учётная запись», which promises a password from the administrator.

11. **Configuration: two groups, no mode switch (A2).** The sync group is `OIDC_ISSUER` + `KC_ADMIN_API`
    - `KC_ADMIN_CLIENT_ID` + `KC_ADMIN_CLIENT_SECRET` + `KC_ACCESS_GROUP`, all or nothing. The test for
      «partial» starts from the four `KC_*` names, because `OIDC_ISSUER` also belongs to the sign-in
      group: with none of them set the sync is off whatever else is, so a portal with su10 sign-in and
      no sync starts; with any set, all five are required and the error names what is missing, like the
      SMTP group. The sign-in variables are declared as optional strings with their defaults and are
      validated by stage 3. Addresses must be absolute, `https` in production; the three secrets are
      refused as `CHANGE_ME` placeholders in production. One trailing slash of `OIDC_ISSUER` is
      stripped: the discovery document names the issuer without it, the `iss` of every token is
      compared with this string, and it is also the key of every link and request.

12. **Running.** The loop starts after `listen` (a first pass at once, then every
    `KC_ACCESS_SYNC_INTERVAL_SEC`, floor 10 s), unref'd and guarded against a second start. It never
    throws — a failed read is a warning with the step and status — and it skips while maintenance mode
    is on (A14). `POST /api/v1/identity-requests/sync` shares the in-flight run in this process, and
    answers a call within 15 s of the last run — or the last failure — from that run, so a double
    call is one round to Keycloak; it answers 409 `kc_sync_unavailable` without the sync group.

13. **Safe in the migration window.** The migrations add three tables, one nullable column and an enum
    value, and no code of the previous release names them: the old image keeps working on the new
    schema. The column is written by new code only and NULL means «no expiry». There is no file in
    `apps/api/teardown/`; a hard rollback is the plain drop written in the header of `0446`.

## Stage 3

Stage 3 is the sign-in itself, built on the tables and the vocabulary above without changing any of
them. The plan's section 6 is the specification; what follows is what was decided building it, and
where it differs.

14. **jose and `fetch`, not `openid-client`** (plan A12 left it open). The portal is a confidential
    client of one realm and makes three calls: the code grant, the refresh grant, the key set.
    What it needs beyond them is exactly what a library hides: which failures feed the circuit
    breaker (network, the 5 s timeout, 5xx — never `invalid_grant` and never a missing role), which
    end a session and which only delay the recheck, and no network wait while a database client is
    held. `openid-client` would still have left the access token's signature, `azp` and role to the
    portal, and it validates an id_token's claims without verifying its signature; here both tokens
    go through one JWKS verification. One dependency fewer on the path every request of a su10
    session crosses. `fetch` is looked up at call time, so tests replace it.

15. **The entry is two routes outside `/api/v1`, registered at all times.** `GET /api/auth/oidc/login`
    and `/callback` (A3): the SSO console builds the redirect URI from that path, and both gates
    (maintenance, client contract) cover `/api/v1` only, which is right for browser navigations that
    carry no client headers and arrive from su10 as `Sec-Fetch-Site: same-site` (so no session guard
    is asked). With the group unset, discovery not reached, or the breaker open both answer
    `302 /login?sso_error=unavailable`, never a raw 404 — a browser with the marker of an earlier su10
    sign-in meets the form with a message after the rollback. Maintenance mode answers
    `maintenance` first and touches neither the database nor Keycloak (A14); in the cutover window,
    when the API container is stopped, nginx does the same (decision 23). Every failure is a redirect
    to a page that explains it and **never echoes or logs a request parameter**: Keycloak's `error`
    maps to `access_denied` or `failed`, the rest of the query is dropped. The limit is 120 a minute
    per address (these are navigations, and a garage signs in behind one address at shift start), and
    past it the plugin answers `302 /login?sso_error=unavailable`, not the limiter's JSON: a browser
    that navigated here must not be shown an error object.

16. **One encrypted state cookie per `state`.** `technic_oidc_<first 16 hex of sha256(state)>`,
    `__Host-` in production, `HttpOnly`, `SameSite=Lax` (the callback is a top-level navigation,
    which Lax lets through), `Path=/`, `Max-Age` 600, at most five at once — the oldest dropped and
    cookies that no longer open cleared. The value is AES-256-GCM (`SSO_ENCRYPTION_KEY`) with the
    cookie's own name as the additional authenticated data, so it carries the PKCE verifier and the
    nonce without handing them to script, and cannot be replayed under another state's name. Each
    tab that opened the sign-in comes back with its own state; a state cookie is spent by its
    callback whatever the outcome, so a replayed callback is a state error. **The cookies are
    capped by weight as well as count:** the browser sends every one of them with every request, five
    cookies with a 2000-character `returnUrl` would be ~17 KB and past the header limits of nginx
    (8 KB) and Node, so `returnUrl` is kept only up to 512 characters (a longer one becomes `/`) and
    all state cookies together stay under 4 KB, the oldest dropped first. **Deviation from plan
    §6/the prompt:** «no own state cookie and a live session → the returnUrl» is not possible — the
    `returnUrl` lived in the missing cookie — so the live session goes to `/` (the plan's own
    sentence says the same; the task text said `returnUrl`).

17. **What the callback verifies.** `returnUrl` is a path of this portal or `/` (starts with `/`, not
    `//`, not `/\`, no control characters, at most 512 characters — the plan's 2000 does not fit in a
    cookie, see decision 16). The `iss` response parameter
    (RFC 9207) must equal the issuer, and must be present when discovery advertises
    `authorization_response_iss_parameter_supported`. Both tokens are verified by the realm's keys:
    RS256, `iss`, `exp` and the presence of `exp`, `iat` and `sub` (10 s of clock tolerance), plus for
    the access token `azp` equal to the client, a UUID `sub` and `aud` containing the client, for the
    id_token `aud` containing the client and the login's `nonce`, and the two `sub`s must be the same
    person. **The access token's `aud` is judged after its role**, because Keycloak's audience resolve
    puts a client into `aud` only for a user who holds one of its roles: a person without `auto:access`
    has a token whose `aud` lacks the portal, and that is «no access» (`/no-access`, recheck 403), not a
    broken token. Signature, issuer, expiry and `azp` are checked first, so such a token is still the
    realm's, for this client; a token that carries the role but whose `aud` lacks the client contradicts
    itself and stays `invalid_token`. The key set is read at first use and again for an unknown
    `kid`, **but not more often than every 10 s**: a stream of forged key ids must not become a
    stream of requests to Keycloak. **One trailing slash of `OIDC_ISSUER` is stripped in the
    configuration** — and so in the link key `(issuer, sub)` — and `iss` is accepted with or without
    it wherever it is compared (tokens, the discovery document, the response parameter).

18. **Linking is the sync's rule.** The callback calls the same functions the sync calls and adds
    no rule of its own: `findAutoLinkTarget` (decision 5 — exactly one ACTIVE non-archived account
    with the same `lower(trim(email))`, never an account holding `users.manage`, no administrator
    decision, no unlink block; the token's `email_verified` is not read) and `linkAccountTx` with
    `via: login`. The rule lives in one function, so the sync and the sign-in cannot disagree about
    whom an address points at (owner's decisions 21.12 and 22.12.2026). No link and no match: a `login` request, written with `ON CONFLICT DO NOTHING`
    and re-read (a parallel sync or a second tab is not an error), audit `sso.request.create`, and
    `sso.link_conflict` when the address belongs to an account linked to another `sub`. Outcomes: no
    role → `/no-access` with no session and no request; a rejected request → `/no-access`; a request →
    `/access-requested`; an inactive account → `/no-access`; a dismissed driver →
    `/login?sso_error=driver_closed` (ADR 0102). **Every refusal page is one that does not bounce
    back to su10**: the person's su10 session is alive and a redirect to the entry would loop.
    These portal checks run INSIDE the sign-in transaction after the account row is held `FOR SHARE`
    (the pre-read that chose the path may be stale), in the lock order of ADR 0261: `users`, then the
    request, then the link, then the session. A valid role token lifts the revocation mark of D7
    itself (audit `sso.restore`, `via: login`) in that same transaction, so a revocation racing the
    sign-in either waits for it and ends the session it inserted, or came first and is read.

19. **The session.** `method = 'sso'`, born without a refresh family, idle ≤ 48 h and absolute ≤ 30
    days (the standard's rules of the contour; the idle deadline never passes the absolute one). The
    refresh token and the id_token are stored AES-256-GCM encrypted with **the session id as AAD**
    (migration 0448: `kc_subject`, `kc_sid`, `kc_refresh_token_enc`, `kc_id_token_enc`,
    `kc_checked_at`, `kc_attempt_at`, `kc_lease_until`); the access token is verified and forgotten.
    The row id is chosen before the insert because it is the AAD. Any session the browser held is
    revoked (fixation) — in the transaction when it is this account's own, after the commit when it is
    another's, by the same function password sign-in uses — and a pre-1b refresh cookie is cleared.
    `AuthUser` carries `sessionMethod`; **the forced password change does not apply to a su10
    session** (A7): the builder reports `mustChangePassword: false` for it, so the portal's redirect
    never fires, and nothing on the server enforces the change for such a session either.

20. **The recheck** runs in `authenticate` for `method = 'sso'`, after every check that needs no
    network (`Sec-Fetch-Site`, `Origin`, the row, the expected user, CSRF) and before the principal,
    so a cross-site request never costs Keycloak a call.
    - **Idle.** A background request (`X-Background: 1`) after `OIDC_ACTIVITY_WINDOW_SEC` without a
      real action answers 401 `idle` and revokes nothing; only a request that is not background
      writes the activity and slides the idle deadline. `GET /auth/me` is the exception: it is the
      session check itself, so it is never answered `idle` — and it is still not an action.
    - **Due** when `kc_checked_at` is older than `OIDC_RECHECK_SEC`. The grant is bracketed by two
      single statements and **holds no database client during the HTTP call**: the LEASE is one
      `UPDATE … RETURNING` (`kc_lease_until` 10 s ahead, `kc_attempt_at` now) that matches only when no
      lease is live and the last attempt is over 30 s old; then the refresh grant; then one `UPDATE`
      of the result. A request that does not win the lease does not wait: while the winner is in
      flight it is served on the current state, and a failed attempt inside the 30 s pacing falls
      under the offline deadline.
    - **Outcomes.** `invalid_grant`, a `sub` that differs, a token that fails verification, and an
      undecryptable stored token revoke the session and answer 401 `session_expired` (audit
      `sso.recheck_denied` with the reason); no access role revokes and answers 403 `no_access`;
      Keycloak unreachable (network, 5xx, the 5 s timeout), discovery not reached, or any other
      answer the client cannot use serve the session until `kc_checked_at + OIDC_MAX_OFFLINE_SEC` and
      then answer 503 `sso_unavailable` — never `db_unavailable`, which the portal treats as a blip.
      Nothing is revoked by an outage.
    - **The breaker** is process-wide: five consecutive failures (network, timeouts, 5xx — and
      discovery and key set reads, which are the same failures) stop every call for a minute; an
      answer of any kind, `invalid_grant` included, clears the run.
    - **Unset configuration** answers 401 `session_expired` for every su10 session and leaves the rows
      alone, so turning su10 back on finds them subject to the recheck. **A restart in an outage**
      (discovery not reached) is the outage path, not an unset configuration: the API starts, serves
      su10 sessions until the offline deadline and retries discovery in the background (A8).

21. **Logout.** `POST /auth/logout` answers `LogoutResultDto`; for a su10 session it carries
    `endSessionUrl` (`id_token_hint` from the stored token, `client_id`,
    `post_logout_redirect_uri`) — also for a row a recheck already ended, because the person on the
    «Нет доступа» page still has a su10 session to leave — and the address falls back to Keycloak's
    standard path when discovery has not been reached, so leaving works in an outage. A logout with
    **no session row at all** and su10 configured returns the address too, without a hint: that is
    «Выйти» on `/no-access` and `/access-requested`, where the person holds no portal session and a
    live su10 one. A password session gets none. The new
    `POST /auth/logout-all` (cookie request with CSRF, self-service) revokes every session of the
    account in both tables and answers the same address for a su10 session.

22. **`GET /auth/sso` and readiness.** The public settings the login screen reads: `enabled` (the group
    is configured AND discovery has been reached), the entry path, `entryOrigins` (A13) and the
    account page (`<issuer>/account`). Readiness gains `sso: "ok" | "unavailable"` — informational
    only, absent when su10 is not configured, never changing a status code or `noteReadiness` (A8).

23. **Network (A4).** `technic-api` joins `edge`, and in the same change the `internal` network gets a
    pinned subnet (`INTERNAL_SUBNET`, default `10.77.0.0/24`, recreated once in a window), the API an
    alias that exists only on `internal` (`technic-api-int`) used by nginx and the worker, and
    `TRUST_PROXY` becomes that subnet. `/metrics`, `/health/*` and `/internal/*` answer only loopback
    and the subnet: the check reads the TCP peer, not `req.ip` (a direct caller can write any
    `X-Forwarded-For`), judges the path the ROUTER reads (percent-escapes decoded: `/%6Detrics` is
    `/metrics` to find-my-way — the maintenance and client-contract gates read paths the same way)
    and the matched route as well, and is off when `TRUST_PROXY` is a hop count (development, the
    stand). Because `up` never re-addresses an existing network, `deploy-auto` refuses the deploy
    before the dump unless `internal` is absent or already on the pinned subnet, and after `up` it
    probes `/internal/*` from the worker container through the alias (warning on failure); the
    rollback case of an old web image is in the runbook.
    `spa.conf` gets `location ^~ /api/auth/oidc/` with `error_page 502 503 504 @oidc_down`, a named
    location that returns `302 /login?sso_error=maintenance` with `absolute_redirect off` — verified on
    a running nginx; a local URI in `error_page` would be an internal redirect with no `Location`.

24. **Logs.** The request serializer drops the query string of `/api/auth/*` (the callback's query is the
    single-use code and the state), and redaction gains `session_state`, `code_verifier`, the token
    names, `client_secret` and the `query.code` / `query.state` paths. **Bare `code` and `state` are not
    redacted:** they would mask `err.code` (`ECONNREFUSED`, SQLSTATEs, our own codes) in every line. The code logs a step and a status, never a parameter. A test reads what the real request path logs and looks for every secret of the flow.

    **The two nginx in front of the API are outside this decision.** The shared `infra-nginx` gets
    a query-free log format from the su10 auth team (their answer A6; applied by the owner on the
    host — runbook «su10 sign-in: deploy of stages 2 and 3»). The web container's own nginx
    (`technic-web`, `spa.conf`) keeps the image's `main` format, whose `$request` carries the
    callback's `code`, `state` and `session_state` into `docker logs`; its `error_log` would too on
    a 502. **An accepted debt (owner's decision 22.12.2026)**: the code is single-use and worthless
    without the client secret and the PKCE verifier in the encrypted state cookie, and the log stays
    on the host. Recorded with the other logging findings in the
    [security report](../reports/security-boundaries-2026-12-21.md).

25. **Configuration and the preflight.** The shape of both groups is judged by one pure module
    (`lib/sso-env.ts`), used by `config.ts` at start and by `check:sso-config`, which `deploy-auto`
    asks of the candidate image next to the client-floor preflight; the preflight prints variable
    names, never values. The sign-in group is all-or-nothing like the sync group: a partial one stops
    the start and names the missing; the redirect URI must be on `PUBLIC_ORIGIN`; the key must be 32
    bytes of strict base64; the tuning numbers (positive integers) and the scopes (`openid` required —
    without it Keycloak returns no id_token) are parsed by one schema that `config.ts` and the
    preflight share.

26. **Audit.** Two actions join the account registry: `sso.login` and `sso.recheck_denied`. «Выйти
    везде» writes `auth.logout_all` like `auth.login` is written today (outside the strict list).

27. **Safe in the migration window.** `0448` adds seven nullable columns; the old image never names
    them and an `sso` row cannot exist before the new code runs. No file in `apps/api/teardown/`.

**Known limits.** A person who changes their portal password (D1) while signed in through su10 gets a
password session in place of the su10 one, as every password change replaces the session; the su10
session at Keycloak is left alone. The key set and the discovery document live in process memory
only (A8 allows keeping them in the database; a restart in an outage serves sessions without them and
re-reads both when Keycloak is back).

## Alternatives

- **Create the account on the first su10 sign-in (JIT).** Rejected by the standard and by the owner:
  people who already have an account under another address would get duplicates. The request and the
  exact-address auto-link are the compromise.
- **Run the sync in the worker.** The worker imports no API code, and the on-demand endpoint lives in
  the API anyway; two implementations would diverge. The API holds the loop, the lock and the endpoint.
- **One advisory lock key for the whole database.** Simpler, and wrong when two realms share one
  database (a realm change; two test files): their passes would skip each other for nothing. The hash
  of the issuer costs nothing.
- **Store the revocation on `users`.** It would put an su10 fact into the account table and make the
  unlink a column reset plus a delete; the link is the natural owner of «this identity lost access»,
  and it disappears with the link on archive without any extra rule.
- **`openid-client`.** Decision 14: it hides the failure classes the recheck and the breaker are built
  on, and leaves token verification to the portal anyway.
- **Hold a database client across the refresh grant** (a transaction with `FOR UPDATE` on the session
  row, the obvious way to make «one refresh per session»). Rejected: with ten pool clients and a 5 s
  wait per request, ten slow sessions starve every other request into `db_unavailable` and the ADR
  0233 self-restart. The lease is the same guarantee without the client.
- **Revoke a su10 session on a failed recheck.** An outage would sign everyone out of a portal whose
  password sign-in works; the offline deadline and the password fallback page are the compromise.
- **Revoke on every pass without a brake.** What the standard describes, and what a re-created group
  would turn into an outage of every linked employee's password. The brake costs one table and two
  buttons.
- **Delete a request the person left instead of keeping it.** Done only for requests nobody looked at;
  deleting one with a decision or a block would let the next pass auto-link by e-mail and undo the
  administrator.
- **Let the unlink also be a «reject».** Rejected means «no access» (a `/no-access` page in stage 3);
  an unlink means «a person of the portal, no su10 identity», and the request returns to the list.

## Consequences

- The tab «Заявки на доступ» works without Keycloak; only «Проверить доступы» and the loop need it,
  and their failure is quiet.
- A revocation closes the password of a LINKED account within five minutes and ends its sessions at
  once; an unlinked account is untouched. Rolling su10 back is unsetting the `KC_*` (and `OIDC_*`)
  variables: the marks stop counting and everybody signs in by password again — people created from a
  request need a password reset first if their temporary password expired.
- The sync adds a periodic read of one group and a handful of short transactions; the connection of
  the lock is one of the pool's ten while a pass applies.
- The audit gains nine actions (`sso.link`, `sso.link_conflict`, `sso.request.create`,
  `sso.request.withdraw`, `sso.request.decide`, `sso.unlink`, `sso.revoke`, `sso.restore`,
  `sso.hold_dismiss`), registered with the account actions: six of them name an account as their
  target, and the question the subtab answers is «what happened to this person».
- Stage 3 was written against that finished server side: the callback links by the same
  `linkAccountTx`, lifts the mark by the same rule, and uses the su10 session method that
  `portal_sessions` already allowed.
- The recheck adds one Keycloak round trip (at most 5 s) to one request per su10 session every five
  minutes, with no database client held; a Keycloak outage degrades su10 sessions after an hour and
  never touches password sign-in.
- `technic-api` is visible to the whole `edge` network; the pinned subnet, the alias and the wall on the
  service paths are what make that acceptable, and they ship in the same change, never after it.

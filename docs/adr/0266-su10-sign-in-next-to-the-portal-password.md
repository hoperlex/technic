# ADR 0266. su10 single sign-on next to the portal password: links, access requests and the group sync

- Статус: Принято (21.12.2026) — owner decisions D1–D13 of the survey of 07.12.2026
  ([plan](../sso-integration-plan.md)); stage 2 (links, access requests, the group sync) is built,
  stage 3 (the sign-in itself) is not
- Домены: доступ, учётки-и-аудит, почта, схема-и-выкат
- Связано: [ADR 0261](0261-portal-session-cookie-and-csrf.md) (the cookie session this builds on:
  the lock order `users` → `refresh_sessions` → `portal_sessions`, the revoke helpers, the `sso`
  session method that stage 3 fills in), [ADR 0063](0063-user-archive-lifecycle.md) (archive and
  restore: an archived account holds no link), [ADR 0157](0157-maintenance-mode.md) (decision 2: the
  gate covers `/api/v1` only, so the sync respects maintenance mode itself), [ADR
  0077](0077-release-notes.md) (the release entry that stages 2 and 3 share)
- Миграции: `apps/api/drizzle/0446_sso_identity_links_and_requests.sql` (tables and the column),
  `apps/api/drizzle/0447_sso_access_granted_mail_kind.sql` (the enum value, alone)
- План: [sso-integration-plan.md](../sso-integration-plan.md), §0 (D1–D13), §1 (A1–A14), §5
- Область: the schema — [schema.ts](../../apps/api/src/db/schema.ts); the services —
  [kc-admin.ts](../../apps/api/src/services/sso/kc-admin.ts),
  [access-sync.ts](../../apps/api/src/services/sso/access-sync.ts),
  [sync-runner.ts](../../apps/api/src/services/sso/sync-runner.ts),
  [identity-links.ts](../../apps/api/src/services/sso/identity-links.ts),
  [access-mail.ts](../../apps/api/src/services/sso/access-mail.ts); the routes —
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
   request for the `sub`, or a pending request nobody decided and nothing blocked, the address is
   VERIFIED in su10, and exactly one ACTIVE non-archived account has the same `lower(trim(email))`. An inactive account (a pending
   password registration) is a hint for the administrator, never a link. An account that is active but
   already linked to another `sub` is a conflict: no link, the request is written as pending, and
   `sso.link_conflict` is audited — once, when the request is created, because the conflict is
   re-evaluated every pass and a row every five minutes would drown the audit.

   **Two guards, a deliberate deviation from the standard (owner's decision 21.12.2026: keep both).** (a) An address su10 has not verified
   (`emailVerified` of the Admin API member, and the `email_verified` claim in stage 3) does not link:
   it is a string somebody typed, and linking by it would give the account of whoever owns that address
   in the portal to whoever can make an su10 account with it. The standard says not to REFUSE a
   sign-in because of `email_verified`; nothing is refused here — the person gets a pending request
   and the administrator decides. (b) An account that holds `users.manage` is never linked by address
   whatever it says: the match is a hint and «Привязать» by hand still works. Both live in ONE
   function, `findAutoLinkTarget` in `identity-links.ts`, which the sync calls and the stage 3 callback
   must call with its token's claim; `linkAccountTx` re-checks the second under the account lock.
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

(Filled by the stage 3 session: the OIDC routes, the su10 session and its recheck, logout, the login
screen and the network change, decided on top of the tables and the vocabulary above.)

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
- Stage 3 can be written against a finished server side: the callback links by the same
  `linkAccountTx`, lifts the mark by the same rule, and the su10 session method already exists in
  `portal_sessions`.

# ADR 0261. Portal session in an httpOnly cookie with CSRF instead of an access token in the tab

- Статус: Принято (07.12.2026) — owner decision D4 of the survey of 07.12.2026
  ([plan](../sso-integration-plan.md)); stages 1s (the table) and 1a (the server and the portal)
  are built and deployed (08.12.2026); stage 1b (the old path retired, decision 10) is built, not
  deployed
- Домены: доступ, каркас-портала, схема-и-выкат
- Изменяет: [ADR 0229](0229-server-sent-events-for-portal-updates.md) — **decision 3** (the stream is
  authenticated by the session cookie like every request, not by `Authorization: Bearer`);
  decisions 1, 2 and 4–7 stand
- Связано: [ADR 0157](0157-maintenance-mode.md) (decision 5: the epoch revokes no cookie session;
  the 503 `maintenance_mode` stays distinct from a 401),
  [ADR 0233](0233-database-pool-deadlines-and-self-restart.md) (the outcomes 502/503/504 do not end
  the session, kept), [ADR 0226](0226-client-floor-seven-and-deploy-preflight.md) (the client floor
  that stage 1b raises), [ADR 0106](0106-assignable-permission-grants.md) (rights recomputed on
  `auth_version`, the source of the rights-changed signal)
- Миграции: `apps/api/drizzle/0441_portal_sessions.sql` (stage 1s: the table only)
- Область: the plan [sso-integration-plan.md](../sso-integration-plan.md) (§4); server —
  [schema.ts](../../apps/api/src/db/schema.ts),
  [sessions.ts](../../apps/api/src/auth/sessions.ts),
  [plugin.ts](../../apps/api/src/auth/plugin.ts), [tokens.ts](../../apps/api/src/auth/tokens.ts),
  [portal-sessions.ts](../../apps/api/src/auth/portal-sessions.ts),
  [cookies.ts](../../apps/api/src/lib/cookies.ts), [auth.ts](../../apps/api/src/routes/auth.ts),
  [config.ts](../../apps/api/src/config.ts),
  [portal-session-cleanup.ts](../../apps/worker/src/portal-session-cleanup.ts),
  [portal-session.ts](../../packages/contracts/src/portal-session.ts); portal —
  [session.ts](../../apps/web/src/shared/api/session.ts),
  [http.ts](../../apps/web/src/shared/api/http.ts),
  [transport.ts](../../apps/web/src/shared/api/transport.ts),
  [sessionCheck.ts](../../apps/web/src/shared/api/sessionCheck.ts),
  [sessionWatch.ts](../../apps/web/src/shared/api/sessionWatch.ts),
  [clientContract.ts](../../apps/web/src/shared/api/clientContract.ts),
  [authContext.tsx](../../apps/web/src/entities/session/model/authContext.tsx); deploy —
  [deploy-auto.sh](../../deploy/deploy-auto.sh), [runbook.md](../runbook.md); tests —
  [portal-sessions-schema.db.test.ts](../../apps/api/test/portal-sessions-schema.db.test.ts),
  [portal-sessions-teardown.db.test.ts](../../apps/api/test/portal-sessions-teardown.db.test.ts),
  [portal-session.db.test.ts](../../apps/api/test/portal-session.db.test.ts),
  [portal-session-exchange.db.test.ts](../../apps/api/test/portal-session-exchange.db.test.ts),
  [portal-session-locking.db.test.ts](../../apps/api/test/portal-session-locking.db.test.ts),
  [get-routes-that-write.test.ts](../../apps/api/test/get-routes-that-write.test.ts),
  [portal-session-cleanup.db.test.ts](../../apps/worker/test/portal-session-cleanup.db.test.ts)

## Context

The portal authenticates a request by an EdDSA access token that lives in tab memory and goes as
`Authorization: Bearer`, renewed by a refresh token in an httpOnly cookie on `/api/v1/auth` (ADR
0233 describes its outcomes). A tab therefore holds a credential that script can read, every
request checks the token and reloads the principal, and a rights change reaches the tab by a 401
and a refresh.

The owner decided on 07.12.2026 (D4 of the plan) that the whole portal moves to a server cookie
session with CSRF protection, for both sign-in methods — the portal password and the single
sign-on (stage 3) — and that the access token leaves the tab. One guard that reads a session row
on every request is also what the single sign-on needs: its periodic recheck, its idle answer and
its end on a missing configuration all live on that row, and a Bearer guard that never reads it
would skip them (the hole described in decision 6).

The table of sessions is the one schema change of the whole stage. It ships one migration ahead of
the code (stage 1s) so that the code stages need none of their own: an old image refuses to start
on a schema newer than itself (runbook, «Limit of code-only `--previous`»), and a code-only
`--previous` can undo only a deploy that brings no migration at all. Other streams merge migrations
into main, so a later deploy qualifies only if the diff of `apps/api/drizzle` between the deployed
commit and the candidate is empty (`git diff --name-only`); the stage 1b and 1c deploys check it
first.

## Decision

1. **A session is a row, and the cookie holds an opaque token for it.** The table
   `portal_sessions` has `id`, `user_id` (`ON DELETE CASCADE`), `token_hash`, `method`,
   `created_at`, `last_activity_at`, `idle_expires_at`, `absolute_expires_at`, `revoked_at`,
   `refresh_family_id`, `reported_auth_version`, `ip` and `user_agent`. The token is 32 random
   bytes; only its SHA-256 (hex) is stored and is UNIQUE, the technique of
   `refresh_sessions.token_hash`, so a leaked dump gives no sign-in. `method` is a text with a CHECK (`password`, `sso`), not an enum: `sso`
   arrives at stage 3 and must need no type change. `user_id` has its own index because
   revoke-all-for-user scans by it.
   - **The refresh family.** `refresh_family_id` is the refresh family the session was born with
     (login and the exchange, in 1a), so that reuse detection and the revocation of a family reach
     the cookie session (decision 6). It is NULL for a session born without one: from stage 1b on
     (login, change-password and the exchange issue no refresh token and carry no family, decision
     10), and su10 sessions. It has no foreign key, because `family_id` is not a key of `refresh_sessions`
     (a family is many rows) and stage 1d drops that table on its own; it has an index of its own
     because a family revocation scans by it.
   - **Lifetime.** A password session keeps today's: idle deadline = `REFRESH_TOKEN_TTL_SECONDS`
     (14 days), no absolute cap (`absolute_expires_at` is NULL; today's rotation slides without an
     end). Any request extends it, but the extension is written at most once a minute per session:
     a write per request would load the pool, and one minute of slack on a 14-day deadline costs
     nothing. The su10 session of stage 3 adds its own limits (idle ≤ 48 h, absolute ≤ 30 days).
   - **Lock order.** The order `users` → `refresh_sessions` → `portal_sessions` holds for every
     TRANSACTIONAL path: login, the exchange, the issuance of change-password, `revokeAllForUsersTx`,
     reuse detection and logout. Creation takes `FOR SHARE` on `users` before it inserts, and every
     path that touches both session tables updates `refresh_sessions` before `portal_sessions` — the
     invariant of [sessions.ts](../../apps/api/src/auth/sessions.ts), extended to the new table.
     `revokeAllForUser` and `revokeAllForUsersTx` revoke both tables. The opposite order would
     deadlock with a scope change and reach the person as a random 500.

     **One exception, old and unchanged.** `revokeAllForUser` runs after the commit and does not
     lock `users` (its own comment in `sessions.ts`). A sign-in whose password check ran before an
     administrator's password reset or e-mail change can commit its session after that revoke. The
     cookie session inherits the race as it is; it is accepted as pre-existing, and moving those
     callers into the bumping transaction is separate work (R6 of the
     [department plan](../department-objects-set-plan.md)).

   - **Who creates and who revokes.** Login and the exchange create a session. Change-password
     revokes all of the user's sessions in both tables, then creates a new portal session (`users`
     `FOR SHARE` first) and sets both cookies; in 1a it still returned the access token and the
     refresh cookie for old tabs, and the new session was bound to the NEW refresh family issued in
     the same transaction, like a login's (so a logout of an old tab reached it). **From 1b** it
     creates the session alone: no access token in the answer, no refresh row, no family, and it
     clears the refresh cookie the browser holds (decision 10, «As built in 1b»). Password-reset
     confirm only revokes. A login also revokes the session its own request's cookie still names (the
     browser's previous session): the new cookies overwrite it, and its row would otherwise live on as
     an orphan. A previous session of the SAME account is revoked in the sign-in's transaction, after
     the inserts. A previous session of ANOTHER account is revoked after the commit, as a separate
     one-row update that the answer does not wait for. The reason is the lock order: the sign-in
     holds its own account's `users` row, and an update of another account's portal row from inside
     would wait for it while a directory import (one transaction over many departments: members'
     `users` rows first, then their sessions in both tables) holds that row and waits for ours; the
     cycle ends in a rollback of one side and a 500 on sign-in. A process that dies between the
     commit and that update leaves an orphan that idles out after its 14 days.

2. **Cookie.** Named `technic_session` and, for the CSRF cookie of decision 3, `technic_csrf`
   (constants `PORTAL_SESSION_COOKIE`, `PORTAL_CSRF_COOKIE` in
   [portal-session.ts](../../packages/contracts/src/portal-session.ts), which the server and the
   portal both import). httpOnly, `SameSite=Lax`, `Path=/`; `Secure` and the `__Host-` name prefix
   (`__Host-technic_session`, `__Host-technic_csrf`) in
   production only, following `config.isProd` as the refresh cookie does: the stand serves plain
   HTTP on 8080, where a `Secure` cookie would never come back. The token is opaque, so the cookie
   is not signed (a signature broke the refresh cookie once). Both cookies — this one and the CSRF
   cookie of decision 3 — are set with `Expires = idle_expires_at`, and set again whenever the slide
   of decision 1 is written and on `/auth/me`, so the browser keeps them as long as the row lives
   and not only until the first day's deadline.

3. **CSRF on every unsafe method (POST, PUT, PATCH, DELETE) of a cookie-authenticated request.**
   «Unsafe» is defined by exclusion in the code: everything but GET, HEAD and OPTIONS, so a
   method nobody thought of is protected too (`isUnsafeMethod` in
   [cookies.ts](../../apps/api/src/lib/cookies.ts)). Two checks, both required:
   - the exact `Origin` check, which today guards `/auth/refresh` and `/auth/logout`
     (`assertCookieOrigin`), extended to all such requests. The helper keeps its behaviour of
     checking in production only;
   - a double-submit token. A second cookie, readable by script (not httpOnly) and with the other
     attributes of decision 2, holds the value `base64url(HMAC-SHA256(CSRF_SECRET, session id))`,
     where the session id is `portal_sessions.id`. The tab echoes it in `X-CSRF-Token`; the server
     recomputes it from the id of the session row it loaded from the cookie and compares in
     constant time.

   Why `CSRF_SECRET` and the session id. The API already requires `CSRF_SECRET` and no code reads
   it yet, so the binding needs no new environment variable at deploy. The id is not secret by
   itself, the key is: a cookie tossed by a sibling subdomain (every `*.su10.ru` page is same-site)
   cannot forge a value for a session it does not hold. The value is bound to one session. Rotating
   `CSRF_SECRET` invalidates every CSRF cookie and no session; the tab gets a fresh value from
   `/auth/me` (below and decision 9). The internal service routes (`/internal/*`, their own
   tokens) are untouched.

   **Two refusals, two codes.** A refused `Origin` answers 403 `origin_mismatch`, and a missing or
   wrong `X-CSRF-Token` answers 403 `csrf_failed`. They differ on purpose: a `PUBLIC_ORIGIN` that
   drifted from the address people open (a server move) refuses EVERY unsafe request while
   everything else works, and that must be recognizable at once, not read as a lost CSRF cookie.
   `/auth/me` re-issues the CSRF cookie, which is how a tab recovers from `csrf_failed` (decision
   9).

4. **GET is not safe here either.** Some GET routes write (the subsection below), and with a cookie
   a cross-site navigation — or any `*.su10.ru` page, which `SameSite=Lax` counts as same-site —
   could trigger them. So every cookie-authenticated request, whatever the method, is refused with
   403 `cross_site_refused` when `Sec-Fetch-Site` is present and is not `same-origin` or `none`.
   The check needs no
   `PUBLIC_ORIGIN`, so unlike the `Origin` check it holds in every environment. `/api/auth/oidc/*`
   (stage 3) will be exempt: the callback arrives from su10 by design.

   **GET routes that write.** The inventory; the same refusal covers all of them. Stage 1a scanned
   the source of every `r.get(` handler under `apps/api/src/routes` for a direct audit write,
   `queueMail` or a drizzle `insert`, `update` or `delete`, and found no route beyond this list;
   [get-routes-that-write.test.ts](../../apps/api/test/get-routes-that-write.test.ts) keeps it
   checked: a new GET handler that writes fails it until it is added here and to the test. The scan
   sees direct writes only. A handler that writes through a helper is invisible to it, which is why
   the denied-access hook is on the list by hand, and so is every cookie request's slide of the
   session (decision 1), which is a write too and needs no list:
   - `GET /api/v1/waybills/:id/print` — audit `waybill.print`, which sets the «напечатан» mark,
     and a render of up to 165 s;
   - `GET /api/v1/waybills/:id/export` — audit `waybill.export`;
   - `GET /api/v1/waste-requests/ticket-audit/events.csv` — audit
     `waste_request.ticket_audit_export` (the registration prefix is `/waste-requests`);
   - `GET /api/v1/files/:id/download` — audit `file.quarantine_access` for a quarantined file, and
     `waste_request.ticket_audit_view` for a scan opened by the audit right;
   - `GET /api/v1/office-equipment/:id/history.xlsx` — audit `officeEquipment.historyExport`;
   - `GET /api/v1/directories/:key/export` — audit `directory.export`;
   - the denied-access audit hook `registerServiceAccessDenialAudit`
     ([service-access-audit.ts](../../apps/api/src/lib/service-access-audit.ts)), an `onError` hook
     of the service-request routes: a request refused by scope or side, a GET among them, writes
     `serviceRequest.access_denied`;
   - `GET /api/v1/auth/me` — not an audit row but a write to the session: it stores
     `reported_auth_version` (decision 7) and re-sets the cookies (decision 2).

   **Accepted gap.** A browser that sends no `Sec-Fetch-Site` (Safari before 16.4) is not covered
   by this decision. On such a browser a cross-site page can set the «напечатан» mark of a waybill,
   start print renders and write `serviceRequest.access_denied` audit rows for a victim: a
   cross-site top-level GET carries the Lax cookie to a writing GET. It is accepted, because the
   share of such browsers is negligible and the effect is a visible mark and audit noise, not a
   change of business data. The owner is told in the release report.

5. **`authenticate`, in this order.**
   1. A request with `Authorization: Bearer` is authenticated by the token alone, as today (the
      epoch of ADR 0157, the principal, the `av` match); a session cookie sent with it is
      ignored, and CSRF does not apply — a Bearer header is not ambient. **Until 1b: from 1b on
      such a request is refused with 401 and never falls back to the cookie** (decision 10); the
      code of this branch goes with the token in 1c.
   2. Otherwise the session cookie, in this order:
      - the checks that need no row — `Sec-Fetch-Site` for every method and `Origin` for unsafe
        methods (decisions 3 and 4) — before any lookup;
      - token hash → row → expiry and revocation;
      - `X-Expected-User`, when the request carries it: the id of the account the tab shows,
        compared with the user of the row. A difference answers 403 `account_mismatch`, before the
        CSRF check, the principal and the slide, and the log names both ids at info level. An absent
        header is no claim and is not checked (old clients; the identity discovery of `/auth/me`);
        the Bearer path ignores it. **Why the server has to ask.** The session and CSRF cookies are
        shared by every tab of a browser. A sign-in as account B in one tab turns every other open
        tab still showing account A into B without a word: its writes go as B, it passes the CSRF
        check with the shared cookie, and none of the other detectors fires — no 401, no
        `csrf_failed`, no `X-Auth-Changed` (B's version is B's own). What a tab believes about its
        account cannot be inferred from anything the request carries, so the tab says it and the
        server, which knows the session's user, checks;
      - for an unsafe method, the `X-CSRF-Token` comparison. It needs the session id, so it runs
        right after the lookup and before anything is written;
      - the principal. The cookie path has no token `av` to match: when the principal's
        `auth_version` is newer than `reported_auth_version`, the response carries
        `X-Auth-Changed: 1` (decision 7) and is never refused for it;
      - the slide of decision 1.

      A refused request writes no slide.

   3. Otherwise 401.

   Every request on the cookie path extends a password session (decision 1). For the su10 session
   of stage 3, last activity is written only by requests not marked as background (decision 9).

6. **No logout at deploy: the five coexistence rules of stage 1a.** Tabs opened before the deploy
   run the old client until 1b and send cookies on every request too (`credentials: 'include'`).
   A new tab in the same browser — any link from a portal letter opens one — must not log them
   out. So in 1a:
   1. a Bearer request is authenticated by the token alone; the session cookie is ignored for it,
      and CSRF does not apply (decision 5.1);
   2. a tab with a valid refresh cookie and no live session cookie exchanges it by
      `POST /api/v1/auth/session`. A session cookie that does not resolve to a live row counts as
      absent and does not block the exchange; one that resolves to a live row of another user does
      not block it either, and the exchange replaces it: that row is revoked after the exchange's
      commit, as a separate update (decision 1 says why not inside the transaction), since the new
      cookies overwrite it. One that resolves to a live row of the
      same user makes the exchange a no-op: it answers 204, rotates nothing and creates no
      session, because a parallel tab has already done the work. Otherwise the exchange **rotates** the presented token within
      its family exactly like `/auth/refresh` — a successor T1 in the same family and a new refresh
      cookie on the same path `/api/v1/auth`, so the old tabs of the same browser pick T1 from the
      cookie jar at their next refresh — and creates the portal session bound to that family.
      Rotating is what keeps reuse detection whole. Were T0 only read, an attacker who exchanged
      a stolen T0 before the victim's next rotation would hold a session bound to a family that no
      reuse event ever reaches, because the victim rotates T0 to T1 normally. With the rotation,
      the victim's later use of T0 is reuse and revokes the family and its sessions, the
      attacker's included. **That protection reaches a victim on an old client only.** A victim
      on the NEW client never presents the refresh cookie again, because the new client lives on
      the session cookie, so a stolen refresh cookie can be exchanged for a sliding session that
      no reuse event reaches: only the victim's own logout (it revokes the family and its portal
      sessions) or a password change ends it. That is no worse than a stolen session cookie, which
      is a sliding session just the same. The exchange does **not** revoke the family's earlier live sessions:
      a tab still holding the cookie it superseded would get a 401. Orphans left by parallel
      bootstraps are bounded by the family binding below: they die with their family or idle out.
      The exchange creates `method = password` only and carries no CSRF token, because the
      session does not exist yet: it is guarded as `/auth/refresh` is, by the exact `Origin` check
      and by decision 4;
   3. `/auth/refresh` mints an access token from a live session cookie only as a fallback. With both
      cookies present it uses the refresh cookie first, which is today's rotation; it mints from
      the session only when there is no refresh cookie or the token is unknown or expired — never
      after reuse detection. A token replaced less than 30 s ago (the rule below) is not reuse
      here either: if the request carries a live portal session cookie bound to the same family,
      the access token is minted from it; otherwise the answer is 503 with the code
      `refresh_in_flight`, and nothing is revoked. 503 and not 401, because the old client keeps
      its session on 502, 503 and 504 (`isServerUnreachableStatus` in
      [session.ts](../../apps/web/src/shared/api/session.ts)) and its next refresh carries the
      successor from the cookie jar, while a 401 would sign the old tab out. A token replaced
      longer ago stays reuse: the family and its portal sessions are revoked;
   4. `/auth/login` returns the access token, the refresh cookie and the session cookie (an old
      login page needs the first two); the session records the family of the refresh session that
      login just created;
   5. `/auth/logout` passes on the `Origin` check alone (an old tab sends no CSRF header),
      revokes the refresh family, every portal session of that family and the session of the
      cookie it carries, and clears all three cookies: the session, the CSRF and the refresh one.

   **The 30 s rule, in one place.** (Stage 1a text; from 1b the rule lives in
   `exchangeRefreshForPortalSession` alone and measures from the consumed token's `revoked_at`,
   decision 10.) It lived in `rotateInTx` in
   [sessions.ts](../../apps/api/src/auth/sessions.ts), the rotation inside a transaction, which both
   `rotateRefreshSession` (for `/auth/refresh`) and `exchangeRefreshForPortalSession` (the exchange)
   run, and not in the two routes, so that they cannot disagree. A revoked token is reuse: the
   family and its portal sessions are revoked and the answer is 401. The exception is a token
   **replaced** less than 30 s ago: another tab rotated it in parallel, and this browser has not
   stored the successor yet. Such a token answers with the code `refresh_in_flight`, revokes
   nothing and issues nothing: 401 from the exchange, which the new client handles, and 503 from
   `/auth/refresh`, which an old client survives (rule 3, which may also mint from a bound
   session). The age is the
   `created_at` of the successor row that `replaced_by` names, which is the time of the rotation.
   A token replaced longer ago, or revoked without a successor (a logout, a scope change), stays
   reuse. **The price:** a replay of a stolen token within 30 s of a rotation is refused but not
   detected.

   **The refresh family binding.** In 1a, a session created by login or by the exchange records the
   refresh family. Reuse detection and every revocation of a family — an old tab's logout included — also
   revoke the portal sessions of that family in the same transaction, in the lock order of
   decision 1. Without it a stolen refresh token, caught as reused, would end the refresh path and
   leave alive a cookie session that was exchanged from the same family.

   **As built in 1b, the five rules end** (decision 10): 1. a Bearer request is a 401 whatever the
   cookie says; 2. the exchange no longer rotates, it consumes the token; 3. `/auth/refresh` mints
   nothing and rotates nothing — it answers 401 for every request, after the `Origin` check; 4.
   `/auth/login` answers with the user only and sets the two session cookies; 5. `/auth/logout`
   needs the CSRF header when a live session comes with it. The 30 s rule survives for the exchange
   alone, measured from the consumed token's `revoked_at`.

   **These rules are a hole once su10 exists.** The Bearer guard checks only the epoch and `av`
   and never reads the session row, so a client that re-mints a token from a session cookie every
   15 minutes would skip the su10 recheck, the `idle` answer and the end of su10 sessions when the
   configuration is unset. Therefore **the mint never serves a `method = sso` session**, and **all
   five rules end at 1b**, before stage 3 can ship.

7. **The rights-changed signal.** The session stores the `auth_version` the tab was last told about
   (`reported_auth_version`, set from the principal at creation). A response whose principal has a
   newer version carries `X-Auth-Changed: 1`, which makes the tab re-read `/auth/me`; `/auth/me`
   stores the version it reported. With a session read on every request the rights are always
   fresh on the server; the header only lets the tab learn it without waiting for a 401.

   Every path that raises `users.auth_version` today also revokes the user's sessions: password
   reset and change, the administrator's edit of an account when rights change, the
   administrator's password reset, e-mail change, rejection, archiving, edits of a permission set
   and assigning or removing it, department scope and heads — all of them except restoring from
   the archive (`POST /users/:id/restore`), whose sessions were already revoked at archiving. So
   the cookie session keeps today's behaviour, a rights change ends the session at the next
   request — except for the race of decision 1, which it inherits — and the header is a safety net
   for a bump that does not revoke — today only the restore, which is harmless.

8. **The epoch of ADR 0157 (decision 5) revokes no cookie session.** It kills access tokens only,
   while the refresh token survives the window by design (decision 4 of that ADR: after the
   window the tab works on without a password). A cookie session read on every request has no
   token to kill. For an su10 session the epoch at most resets its recheck time, forcing a recheck
   on the next request (stage 3).

9. **Web.**
   - No token in script. `session.ts` and `http.ts` drop it, use same-origin credentials and add
     the CSRF header on unsafe methods. A 401 ends the session after the re-check below, with no
     refresh dance; 502, 503 and 504 do not (ADR 0233).
   - **The re-check is the bootstrap sequence.** Before the transport ends the session on ANY 401,
     it runs the bootstrap sequence once with the browser's current cookies: `/auth/me`; on a
     non-maintenance 401 one exchange; then `/auth/me` again. If it ends in a 200 with the same
     user id while the session generation is unchanged, the request left with a cookie that
     another tab has replaced since (change-password in another tab, an exchange): the original
     request is retried once. A 401 is refused before the handler (decision 5), so the retry never
     repeats a write. Only a 401 from the sequence ends the session. An exchange 404 (before 1c)
     inside the sequence is the «server older than the client» signal below and triggers its one
     reload; making the re-check a plain `/auth/me` would throw every loaded tab to the form after
     the rollback of decision 11, because the old API answers that `/auth/me` with a 401 before
     that rule could fire. The `/auth/me` calls of the sequence are not re-checked again.
   - **Bootstrap:** `/auth/me`; on a 401 that is not `maintenance_mode`, one
     `POST /auth/session` (the exchange) and `/auth/me` again — without it every reload after the
     1a deploy would land on the form. Until 1c; afterwards a 404 from the exchange means «signed
     out». An unreachable server keeps the retry of ADR 0233, except 503 `sso_unavailable`
     (stage 3), which is special-cased like `maintenance_mode`, or the bootstrap would retry it
     forever. On 401 `refresh_in_flight` from the exchange the bootstrap does not give up: it
     retries with backoff (1 s, 2 s, 4 s, 8 s, 15 s) until 30 s have passed since the first such
     answer, which is the whole window of the rule in decision 6. Before EACH retry it re-reads
     `/auth/me` and stops on a 200, because a parallel tab may have stored a session meanwhile, and
     an exchange retried with the spent token would turn into reuse after 30 s and, in 1a, revoke
     the winner's session (from 1b the winner's session has no family and reuse does not reach it,
     decision 10; the rule stays, because the retry would still end the browser's cookie). After any 401 from the exchange it re-reads `/auth/me` once more before
     ending the session.
   - **A server older than the client** (a stage 1 rollback while tabs run the new client): the
     old server reads only Bearer, so every request is a 401, a sign-in returns a token the new
     client discards, and the exchange answers 404. So before 1c a 404 from the exchange, or a 401
     right after a successful `/auth/login`, means «the server is older than this client» and
     triggers one hard reload, guarded by a `sessionStorage` flag; the reload fetches the old
     client. The reload waits a random 0–10 s (decision 11: tabs of one browser must not reach the
     old server's `/auth/refresh` with one token at once); meanwhile the tab shows a full-screen
     «Портал обновляется…», no session check ends the session, and the reload returns to the
     address the person was on, so the old client continues on its refresh cookie. Stage 1a adds the same line to the runbook's rollback, and a web test
     (`flow-session-server-older`, written with 1a) pins the path: an exchange 404 during a
     re-check leads to exactly one reload.
   - **Whose tab is it.** Because the cookies are shared (decision 5), every request of a tab sends
     `X-Expected-User` with the id of the account the tab shows, EXCEPT the requests that discover
     or change the identity: `/auth/me` in the bootstrap and in the re-check, login, the exchange
     and logout. A 403 `account_mismatch` is never retried: the tab treats it as an account switch
     and reloads, as for a different user in the re-check above, and nothing was written. Two more
     signals shorten the window in which a tab shows the wrong account: a `BroadcastChannel` named
     `technic-session` announces the account on login, logout and change-password, and a tab that
     hears another account than its own reloads (a hidden tab reloads when it becomes visible, so
     an unsaved draft is not thrown away behind the person's back); and a tab that becomes visible
     again re-reads `/auth/me` and does the same on a different user id. They are a convenience;
     the header is what makes the answer safe. There is no `storage`-event fallback: where
     `BroadcastChannel` is missing (Safari before 15.4) a tab announces nothing and hears nothing,
     and the header and the visibility look still cover it — the owner dropped the fallback on
     08.12.2026 to keep the entry chunk inside its budget.
   - **A lost CSRF cookie.** On 403 `csrf_failed` the transport reads `/auth/me` once, which
     re-issues the CSRF cookie. That is `/auth/me` alone, not the bootstrap sequence of the re-check
     above: the session is live, so there is no exchange and no rotation. It retries the request
     once only when the answer is 200 with the same user id and the session generation is
     unchanged. A different user means
     another account signed in in this browser: no retry, the tab treats it as an account switch
     and reloads. The retry is safe because the refusal is decided before the handler runs
     (decision 5), so nothing was written; a second refusal is an error. `origin_mismatch` is not
     retried.
   - **Logout** clears the session, the CSRF and the refresh cookie on the server, and the tab
     clears its own state; a session cookie that no longer resolves to a live row is simply absent.
   - Background requests — polling of chat unread counts, OCR batches, ticket health, and the
     server-sent stream of ADR 0229 when it lands — carry `X-Background: 1`. Stage 3 uses it so
     that an abandoned tab does not keep an su10 session alive.
   - The session generation number stays: it protects against a login/logout race, which still
     exists. `dadata.ts` keeps its own DaData key.

10. **Retirement, in three more releases.**
    - **1a** raises the web `CLIENT_CONTRACT` from 8 to 9
      ([clientContract.ts](../../apps/web/src/shared/api/clientContract.ts)).
    - **1b** raises `MIN_CLIENT_CONTRACT` in `prod.env` to 9 (ADR 0226 procedure), so stale tabs
      reload into the cookie client. From then on the server refuses Bearer, `/auth/refresh`
      answers 401, logout requires CSRF, and refresh tokens are no longer issued or rotated. Only
      the exchange stays: a browser that did not visit during 1a still holds a refresh cookie. The
      exchange no longer rotates; it **consumes** the token: it marks it revoked with `replaced_by`
      set to the id of the new portal session, and it clears the refresh cookie. The new session
      has `refresh_family_id` NULL, so decision 1's «NULL from 1b on» holds. This needs no
      migration: `replaced_by` is a bare uuid with no foreign key, and the family column exists
      since 1s. The 30 s rule of decision 6 then measures from the token's `revoked_at`, because the
      successor is a portal session and not a refresh row, and it still answers `refresh_in_flight`
      for a token consumed a moment ago. **The price:** with no family on the session, a later reuse
      of the consumed token revokes no portal session. It is accepted because only tokens issued
      before 1b can still be consumed, they expire within 14 days, and 1c removes the exchange.

      **As built in 1b** (the closed text above stands; this is what the code does with it):
      - **Bearer.** `authenticate` answers 401 `bearer_refused` (a code of its own, decision 12) to
        any `Authorization: Bearer` header and does not look at the cookie. Another scheme in that header is ignored. `tokens.ts`, the
        signing keys and the epoch configuration stay until 1c, unread by any route.
      - **Login and change-password** create the portal session only (`method = password`,
        `refresh_family_id` NULL) and set the session and CSRF cookies. The answer is `{ user }`:
        `accessToken` and `expiresIn` are out of `LoginResult` in `packages/contracts`. **Neither route
        issues a refresh token, and both CLEAR the refresh cookie** (`Path=/api/v1/auth`, whatever the
        request carried: a browser may hold what the server cannot see). Without it a stage 1a
        browser would keep the refresh token of the person who signed in before: A signs in during
        1a, B signs in over it, and when B's session later ends without a logout the web's re-check
        exchanges the cookie that is still in the jar and lands in A's account with no password.
        Login also CONSUMES a live refresh token of the account that signs in, in its transaction in
        the lock order (`users`, then that row, then the insert), `replaced_by` the new session;
        a token of ANOTHER account is only unlinked from the browser — its row is not locked while
        this account's `users` row is held, and it expires on its own. Change-password still
        revokes every session of the account in both tables first, so a refresh token of this
        account left from before 1b dies with the password.
      - **`/auth/refresh`** keeps the route and its exact `Origin` check first (a foreign `Origin`
        stays 403 `origin_mismatch`, which the deploy smoke and `deploy-auto` rely on), then
        answers 401 to everything and clears the refresh cookie. It reads no credential and asks the
        database nothing, so a database outage cannot turn it into a 503.
      - **The exchange** consumes in the lock order of decision 1: the token's row is read under
        `users FOR SHARE` and `refresh_sessions FOR UPDATE`, the portal session is inserted, and
        the row is marked revoked with `revoked_at = now()` of the database and `replaced_by` the new
        session, in one transaction. A 204 sets the two session cookies and clears the refresh cookie.
        **The case decision 6 calls «same user, live session → 204 no-op» consumes too**: the token
        is revoked with `replaced_by` the live session, nothing else is written, and the refresh
        cookie is cleared. A refresh token left alive after 1b is only theft surface, and a parallel
        tab having exchanged first is exactly when its browser still holds one. A token that is
        already revoked or expired is left as it is there: the live session of the same account is
        the proof of who holds the browser, so no reuse verdict is passed on it.
      - **The 30 s rule** is `revoked_at > now() - 30 s` of the database, for a row that has a
        `replaced_by` (a token consumed by 1b, or rotated by a 1a client, which the same measure
        reads correctly because its revocation is its replacement). A match answers 401
        `refresh_in_flight`, revokes nothing and leaves the cookie as it is: the winner's answer
        clears it. Anything else revoked is reuse: the family's refresh rows are revoked, and so
        are the portal sessions born WITH that family (stage 1a sessions), then 401 and the cookie is
        cleared. The session the exchange itself created has no family and is not reached: the
        price above.
      - **Logout.** The exact `Origin` check runs first, then, for a request that carries a session
        cookie, `Sec-Fetch-Site` — before any lookup, as the guard does, so a request from another
        site is refused (403 `cross_site_refused`) even when its cookie turns out to be dead. A
        request with a LIVE session cookie is a cookie request like any other unsafe one and needs
        the CSRF header (missing or wrong is 403 `csrf_failed`, nothing is revoked and no cookie is
        cleared). Then that session is revoked and, when it was born with a refresh family (1a), in
        the same transaction, in the lock order: the family's refresh rows, every portal session of
        the family, **and every portal session that was exchanged FROM a token of that family**,
        found as `portal_sessions.id IN (SELECT replaced_by FROM refresh_sessions WHERE family_id
= …)`. The last part keeps decision 6's «the victim's own logout ends it»: a thief who
        exchanged a stolen pre-1b token holds a session with no family, and the consumed row's
        `replaced_by` is the only link left to it. Rows rotated by a 1a client name refresh rows
        there and match no portal session. **Reuse detection does not follow that link** — it would
        end the legitimate owner's session whenever the stolen token is replayed, and decision 10
        accepts that price instead. With no live session — no cookie, a dead or unknown one — logout
        revokes nothing and succeeds, because a person who asked to leave must be able to clear the
        cookies of a browser whose session ended. It clears all three cookies either way. The
        refresh cookie of the request is not read.
      - **The client floor** is `REQUIRED_CLIENT_FLOOR = 9`. The deploy order, the smoke and the
        rollback are in the runbook («Portal cookie session»), in the owner's order of 10.12.2026:
        `deploy-auto --client-floor=9` on the running 1a FIRST; then the diff of `apps/api/drizzle`
        against the production build, which must be empty (otherwise the release that brings those
        migrations is deployed first and the diff is repeated); then the push; then the 1b deploy
        right after it, in one window, with the diff once more as its first action; then the smoke.
        **What guards the «no migrations» precondition.** The refusal text of the floor preflight
        (`REQUIRED_CLIENT_FLOOR_REASON`) names it next to the floor command, but that clause is
        only a fallback for an environment whose floor is still below 9: once `prod.env` holds
        `MIN_CLIENT_CONTRACT=9`, the preflight of every later deploy passes in silence and the text
        reaches nobody. The guard is procedural: the order of the runbook and a hold in the task
        journal that forbids any deploy of origin/main between the push of 1b and the 1b deploy
        (any deploy of the tip IS the 1b deploy and would skip its first action). The next release
        drops the clause from the text, so that a later floor raise does not describe 1b.

    - **1c**, no earlier than 14 days after the 1b deploy (rotation slid the expiry until then),
      removes the exchange, the Bearer guard, the access token and their configuration, **and every
      reader and writer of `refresh_sessions`**: 1d drops the table while 1c serves, so 1c must no
      longer touch it. As built in 1b, the queries on the table are all in
      [sessions.ts](../../apps/api/src/auth/sessions.ts) (`db/schema.ts` only declares it), and what
      reaches them is:
      - the exchange: `exchangeRefreshForPortalSession`, `consumeRefreshToken`,
        `findRefreshTokenOwner` and the route `POST /auth/session` that calls them, with the
        helpers `lockRefreshRow`, `lockOwnRefreshRow`, `revokedRecently` and `consume`;
      - the **login consume** inside `issuePortalSession` (`lockOwnRefreshRow` and `consume` of the
        signing account's own live token) and the `refreshToken` argument that the login route
        passes in;
      - **logout**, `revokeSessionOnLogout`: the revoke of the family's refresh rows and the
        `replaced_by` follow to the portal sessions that were exchanged from that family;
      - `revokeSessionsOfUsersTx`, the one function behind `revokeAllForUser` and
        `revokeAllForUsersTx` that updates `refresh_sessions`. Their callers stay (password reset
        and change in `routes/auth.ts`, `routes/users.ts`, `routes/grants.ts`,
        `routes/user-grants.ts`, `services/user-scopes.ts` in two places, and through it the
        directory import in `services/directory-transfer/defs/org.ts`), but after 1c the function
        revokes the portal sessions alone, and the comments in `user-scopes.ts`, `org.ts`,
        `portal-sessions.ts` and the worker's `portal-session-cleanup.ts` that name the second
        table and the lock order `users` → `refresh_sessions` → `portal_sessions` are rewritten
        with it;
      - the issuance `createRefreshSession`, which no route calls since 1b but which the db tests
        use to plant refresh rows (they go with the table).

      Before the 1d migration, `refreshSessions` and `refresh_sessions` must not be found by grep in
      `apps/api/src` and `apps/worker/src` outside comments that say the table is gone.

      **The price to know.** The `replaced_by` follow of logout (it keeps decision 6's «the
      victim's own logout ends the thief's session» during the 1b window) lasts only until 1c.
      After 1c, a session that a thief exchanged from a stolen pre-1b token during the 1b window is
      ended only by a password change or an admin revocation; the victim's logout no longer
      reaches it.

    - **1d**, a later release, drops the refresh table. Its migration runs while 1c serves, and 1c
      no longer touches the table (runbook: a `DROP` goes only when the serving release no longer
      reads or writes it).

    About 170 API test files sign in through `POST /auth/login` and send `Bearer`. They keep
    working through 1a, because the Bearer path stays, and move to a cookie-and-CSRF helper
    together with 1b, when Bearer is refused.

11. **Rollback.** The owner decided on 07.12.2026 to push 1s and 1a together, so they reach
    production in one deploy, and that deploy brings a migration. Neither code-only
    `--previous` (the image before 1s refuses to start on the newer schema, runbook «Limit of
    code-only `--previous`») nor `--previous --restore-db` works: `restore_gate` check 3 refuses
    the pre-migration dump once the migration is applied. There are two exits.

    **The precondition of exit (a), checked twice.** `--previous` returns to the image deployed
    before, so a second migration brought by the same deploy would stay in `_migrations` and the
    old image would still refuse to start. The command
    `git diff --name-only <deployed>..<candidate> -- apps/api/drizzle` must list exactly
    `apps/api/drizzle/0441_portal_sessions.sql`. The deployed commit is the `buildId` of
    `https://auto.su10.ru/version.json`, or what `deploy-auto --status` shows. It is checked
    **before the push** and again **right before `deploy-auto`**, comparing that `buildId` with the
    tip of origin/main, because other streams may push migrations after ours and before the
    deploy. `deploy-auto` deploys only the tip of origin/main, so «deploy the other stream first»
    is not possible once ours is pushed. If the check fails at deploy time, exit (a) is gone: the
    choice is to deploy anyway, accepting that the rollback is PITR alone, or to hold the deploy
    and let the owner decide. On 07.12.2026 production serves `31244dff`, which is origin/main, so
    the precondition holds today.

    **What else the deploy carries.** Unless it was deployed earlier, the same deploy brings
    `49a7c461`, the web image on nginx 1.30.8
    ([ADR 0260](0260-web-container-nginx-1-30-8.md)). A rollback by exit (a) rolls the web image
    back too, which is harmless. A fault right after the deploy has to be told apart between the
    two: nginx shows as static files, headers or the maintenance stub, and 1a as 401 or 403 on API
    calls.

    - **(a) A manual teardown of the one migration, then `deploy-auto --previous`.**
      1. Stop the services that use the table, in the form the runbook uses for the worker.
         `--previous` starts them again on the old image.
      2. Run the transaction below through `db-tools` with the migration URL, the owner of the
         table, as the runbook does. `SET LOCAL lock_timeout` is there because `DROP TABLE`
         removes the foreign key's triggers on `users` and takes ACCESS EXCLUSIVE on it; with the
         timeout a stuck transaction ends the attempt after 10 s instead of hanging. The `DO`
         block raises unless exactly one journal row was deleted, and an error leaves the
         transaction aborted, so `COMMIT` rolls everything back.
      3. `deploy-auto --previous`.

      ```bash
      docker compose -p technic stop technic-api technic-worker
      docker compose -f deploy/docker-compose.yml -p technic run --rm db-tools sh -c \
        'psql "${DATABASE_MIGRATION_URL:-$DATABASE_URL}"'
      ```

      ```sql
      BEGIN;
      SET LOCAL lock_timeout = '10s';
      DROP TABLE portal_sessions;
      DO $$
      DECLARE deleted integer;
      BEGIN
        DELETE FROM _migrations WHERE name = '0441_portal_sessions.sql';
        GET DIAGNOSTICS deleted = ROW_COUNT;
        IF deleted <> 1 THEN
          RAISE EXCEPTION 'expected one journal row, deleted %', deleted;
        END IF;
      END
      $$;
      COMMIT;
      ```

      The transaction is rehearsed by `portal-sessions-teardown.db.test.ts` on a database built
      from nothing: it cuts the SQL out of the migration header, this ADR and the runbook, requires
      the three to agree, runs it, and applies the migration again. A change to one of the three
      copies has to change the others, or that test fails.

      It loses only the cookie sessions. Tabs on the new client meet an older server and reload
      into the old client (decision 9), which continues on its refresh cookie — unless the last
      login or exchange is older than `REFRESH_TOKEN_TTL_SECONDS` (14 days), because the 1a client
      never rotates the refresh cookie.

      **A race on that reload, and what remains of it.** The old client starts with
      `POST /auth/refresh`, and the old server has no 30 s rule (decision 6): a token rotated once
      is revoked, and presenting it again is reuse, which revokes the whole family. Several tabs of
      ONE browser that reload at the same moment all present the same refresh token. The first
      rotates it, the others are reuse, and the answer to them is a 401 and a revoked family, so that
      person signs in again. The web spreads the reloads over a random 0–10 s, so that the tabs
      reach the old server one after another and each finds the successor of the previous in the
      cookie jar. That makes the race rare, not impossible: tabs whose delays land close together
      still collide, and the more tabs a person had open, the likelier it is. The risk that is left
      is one extra sign-in for a person who had several portal tabs open in one browser at the
      moment of the rollback, and nothing worse — no data is lost and nobody else is affected.

    - **(b) PITR to before the migrations.** It loses every write made since the deploy.

    **Why no file in `apps/api/teardown/`.** `deploy-auto` takes a teardown in the image for an
    irreversible migration and refuses the ordinary path until the cutover protocol is followed
    (`deploy-auto.sh`, the check «среди неприменённых есть необратимые»). That is the wrong
    treatment for an ordinary additive table, so the reverse steps live here and in the header of
    the migration instead.

    From 1b on, a code-only `--previous` works **only for a deploy that brings no migration at
    all**. Other streams merge migrations into main, so the 1b and 1c deploys need the
    precondition that the diff of `apps/api/drizzle` between the deployed commit and the candidate
    is empty. Under it, 1b → 1a signs nobody out, because 1a reads sessions; past 1a after 1b,
    everyone who signed in since 1b has no refresh token and signs in again — avoid.

12. **Names, codes and what the server does with them — one place.** The constants live in
    [portal-session.ts](../../packages/contracts/src/portal-session.ts) of `packages/contracts`;
    the server and the portal import them, and neither may spell them again.

    | What                            | Name                                                               |
    | ------------------------------- | ------------------------------------------------------------------ |
    | session cookie                  | `technic_session`, production `__Host-technic_session` (httpOnly)  |
    | CSRF cookie                     | `technic_csrf`, production `__Host-technic_csrf` (script-readable) |
    | CSRF header, request            | `X-CSRF-Token`                                                     |
    | account header, request         | `X-Expected-User` (id of the account the tab shows)                |
    | rights-changed header, response | `X-Auth-Changed: 1`                                                |
    | background mark, request        | `X-Background: 1` (the server does not read it before stage 3)     |

    | Code                 | Status                                                    | Where it comes from                                                                           |
    | -------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
    | `origin_mismatch`    | 403                                                       | the exact `Origin` check, production only; also `/auth/refresh`, `/auth/logout`, the exchange |
    | `csrf_failed`        | 403                                                       | missing or wrong `X-CSRF-Token` of a cookie-authenticated unsafe request                      |
    | `cross_site_refused` | 403                                                       | `Sec-Fetch-Site` neither `same-origin` nor `none`; any method                                 |
    | `account_mismatch`   | 403                                                       | `X-Expected-User` names another account than the session's; another account signed in here    |
    | `refresh_in_flight`  | 401 from the exchange (503 from `/auth/refresh` until 1b) | a token consumed (until 1b: replaced) less than 30 s ago                                      |
    | `no_session`         | 401                                                       | the exchange has no usable refresh cookie (absent, unknown, expired)                          |
    | `bearer_refused`     | 401                                                       | the request carries `Authorization: Bearer` (from 1b; until 1c); the portal never sends it    |

    `bearer_refused` is exported as its own constant (`BEARER_REFUSED_ERROR_CODE`) next to the
    registry object and not inside it: the portal imports that object whole and never reads this
    code, so a key in it would only grow the web bundle. The portal has no branch for it; a 401 of
    any code is the same «look at the session» to the portal.

    A session that is unknown, revoked, idle, past its absolute deadline or not `password` is a
    plain 401 `unauthorized`; a refresh token that is reused is a plain 401 too. **No 401 of the
    guard clears a cookie**: it may come from a race, with another tab having replaced the cookie
    (decision 9), and clearing would delete the new one.

    **The exchange, as built (stage 1a).** `POST /api/v1/auth/session` answers 204 with no body.
    - It runs the `Origin` and `Sec-Fetch-Site` checks first, then looks the refresh token up
      without a lock to learn whose it is. An absent cookie answers 401 `no_session`; an unknown
      one answers the same and is cleared.
    - A session cookie that resolves to a live `password` row of the SAME user makes it a no-op:
      204, no cookies, nothing written. A dead or unknown one is ignored; a live row of ANOTHER
      account is revoked by the exchange, in its transaction after the inserts (decision 6, rule 2).
    - The account then passes the checks of `/auth/refresh` (`loadPrincipal`: not archived, active,
      a living driver card) BEFORE anything is rotated, so a dead account costs no state change;
      otherwise 401 and the refresh cookie is cleared.
    - Then one transaction in the lock order: the rotation of decision 6 and the insert of the
      portal session bound to the family. 204 carries the new refresh cookie (`Path=/api/v1/auth`)
      and both session cookies. The outcomes of the rotation are the 30 s rule's: 401
      `refresh_in_flight` keeps the cookie, 401 `unauthorized` for reuse and 401 `no_session` for
      an unknown or expired token clear it.
    - It is not exempt from the maintenance gate, and the client-contract gate applies to it.

    **The exchange, as it is from 1b.** Same guards and same order of checks; what changes is what
    it does with the token (decision 10, «As built in 1b»). The no-op consumes the token and clears
    the refresh cookie (204 with that one cookie change and no session cookies); the real exchange
    inserts a session with no family, consumes the token in the same transaction and answers 204
    with the two session cookies and a cleared refresh cookie. There is no successor token, so the
    204 never sets a refresh cookie. The outcomes: 401 `refresh_in_flight` for a token consumed less
    than 30 s ago (cookie untouched), 401 `unauthorized` for reuse and 401 `no_session` for an
    unknown or expired token (both clear it).

    **`/auth/refresh`, as built (stage 1a, until 1b).** With a refresh cookie it rotates, as
    before. A token replaced less than 30 s ago answers 503 `refresh_in_flight` and KEEPS the
    cookie, unless the request carries a live `password` session cookie born with the same refresh
    family, in which case the access token is minted from it. An unknown or expired token, or no
    refresh cookie at all, mints from any live `password` session cookie. A reused token never mints.
    The mint answers like a rotation (access token, `expiresIn`, user), issues no refresh cookie,
    runs the `Sec-Fetch-Site` refusal and the slide of decision 1, and needs no CSRF header, because
    the old client sends none. **From 1b** none of that exists: the route runs the `Origin` check,
    clears the refresh cookie and answers 401.

## Alternatives

- **Keep the access token in the tab and add a cookie only for the single sign-on.** Rejected by
  D4. It leaves a script-readable credential in the tab and two guards, one of which (Bearer) never
  reads a session row and so cannot carry the recheck of su10.
- **Treat GET as safe.** Rejected: `GET /waybills/:id/print` writes the audit row that sets the
  «напечатан» mark, and the list above is longer than one route.
- **Keep minting an access token from the session cookie after 1b.** Rejected for the hole of
  decision 6; the rules that do it end at 1b.

## Consequences

- Stage 1 touches every request of the portal. The bundle budget, `check:cache-invalidation` and
  the route-authorization test all see it, and stage 1a runs `pnpm check` and `pnpm check:db`.
- **The entry chunk.** The session client lives in the entry (it must run before the first
  page). To keep the byte-exact budget without raising a limit (owner, 08.12.2026), stage 1a also
  loads the public account pages on demand — registration, forgot and reset password, e-mail
  verification and the password change, behind the spinner the driver cabinet uses; `/login`
  stays in the entry and renders without a round trip — and moves the captcha field and hook from
  `@entities/session` to their own slice `@features/captcha`, which only those pages import.
  Measured in the main tree: the entry grew by about 350 B gzip over the pre-1a build.
- A cookie-authenticated GET sent from another site is refused. Stage 1a checks that no portal
  letter links straight to an API GET (letters are meant to open the portal's pages, which then
  call the API from the same origin).
- The ADR 0229 stream is a GET and meets decisions 3–4 like any request: it authenticates by the
  cookie, and the stage that builds it decides whether `EventSource` is now usable.
- The `Origin` check stays production-only, as the helper was; the CSRF token and the
  `Sec-Fetch-Site` check hold everywhere, so development and the stand exercise them.
- **Stage 1b, what changes for people and for operators.**
  - A tab on the Bearer client gets 426 on its next domain request once the floor is 9, and reloads
    into the cookie client. Two doors are exempt from that gate for good, `/auth/refresh` and
    `/auth/logout` (`client-contract.ts`): refresh answers every such tab 401, which the old client
    reads as «the session ended» and shows the login form, whose login is gated and answers 426
    with a self-contained text; and a logout from such a tab, sent without the CSRF header, is a 403
    while the tab clears itself, so the cookie session of that browser stays alive and the person is
    signed in again by the reload that the next request forces. It is a short window on a tab that
    is already stale, and the price of «logout requires CSRF».
  - The emergency switch-off of a feature flag used to reach an open tab by its periodic refresh.
    The tab now learns it from `/auth/me`, re-read when the tab becomes visible again and on a
    rights-changed signal; the server refuses a closed door on its own whatever the tab shows.
  - The epoch of ADR 0157 (decision 5) has nothing left to act on: its check lived in the Bearer
    guard. The configuration stays until 1c.
  - Tests that sign in with `Bearer` and a mocked token module fail on the 1b server and move to
    the cookie helper `apps/api/test/cookie-session.ts` (`loginWithCookies`, `nextAddress`,
    `withCookieSession`, `CookieSession.auth`), as decision 10 foresaw.
- **Deploy smoke.** After the 1a deploy, the command
  `curl -s -o /dev/null -w '%{http_code}' -X POST https://auto.su10.ru/api/v1/auth/refresh -H 'Origin: https://auto.su10.ru'`
  must print 401: the refresh route runs the `Origin` check before it reads any credential. A 403
  with `origin_mismatch` means `PUBLIC_ORIGIN` no longer equals the address people open, and every
  unsafe request of the portal is being refused. The `Origin` is written as a literal — the address
  people open — and never read from `PUBLIC_ORIGIN`, or the check would compare the value with
  itself. The command is in the runbook («Portal cookie session», next to the rollback).
- **Retention of `portal_sessions` (owner decision of 09.12.2026, shipped in 1b).** The worker
  deletes, in its hourly pass, the rows that were revoked or whose idle or absolute deadline passed
  more than 30 days ago (`PORTAL_SESSION_RETENTION_DAYS`,
  [portal-session-cleanup.ts](../../apps/worker/src/portal-session-cleanup.ts)): batches of 1000, no
  long transaction, no lock on `users`, rows held by somebody else skipped. It is a sequential scan,
  because 1b may carry no migration for an index; the table is small. `refresh_sessions` gets no
  such job: stage 1d drops it.
- The repository is public: this ADR names the technique and the configuration key, never a value.

# ADR 0261. Portal session in an httpOnly cookie with CSRF instead of an access token in the tab

- Статус: Принято (07.12.2026) — owner decision D4 of the survey of 07.12.2026
  ([plan](../sso-integration-plan.md)); stage 1s (the table) is built, stage 1a (the code) is next;
  nothing is deployed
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
  [cookies.ts](../../apps/api/src/lib/cookies.ts), [auth.ts](../../apps/api/src/routes/auth.ts),
  [config.ts](../../apps/api/src/config.ts); portal —
  [session.ts](../../apps/web/src/shared/api/session.ts),
  [http.ts](../../apps/web/src/shared/api/http.ts),
  [authContext.tsx](../../apps/web/src/entities/session/model/authContext.tsx); tests —
  [portal-sessions-schema.db.test.ts](../../apps/api/test/portal-sessions-schema.db.test.ts)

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
the code (stage 1s) so that the code stages carry none: an old image refuses to start on a schema
newer than itself (runbook, «Limit of code-only `--previous`»), and a stage without a migration is
the only kind a code-only `--previous` can undo.

## Decision

1. **A session is a row, and the cookie holds an opaque token for it.** The table
   `portal_sessions` has `id`, `user_id` (`ON DELETE CASCADE`), `token_hash`, `method`,
   `created_at`, `last_activity_at`, `idle_expires_at`, `absolute_expires_at`, `revoked_at`,
   `reported_auth_version`, `ip` and `user_agent`. The token is 32 random bytes; only its SHA-256
   (hex) is stored and is UNIQUE, the technique of `refresh_sessions.token_hash`, so a leaked dump
   gives no sign-in. `method` is a text with a CHECK (`password`, `sso`), not an enum: `sso`
   arrives at stage 3 and must need no type change. `user_id` has its own index because
   revoke-all-for-user scans by it.
   - **Lifetime.** A password session keeps today's: idle deadline = `REFRESH_TOKEN_TTL_SECONDS`
     (14 days), no absolute cap (`absolute_expires_at` is NULL; today's rotation slides without an
     end). Any request extends it, but the extension is written at most once a minute per session:
     a write per request would load the pool, and one minute of slack on a 14-day deadline costs
     nothing. The su10 session of stage 3 adds its own limits (idle ≤ 48 h, absolute ≤ 30 days).
   - **Lock order.** Creation takes `FOR SHARE` on `users` before it inserts, and every path that
     revokes sessions locks `users` first and the session rows second — the invariant of
     [sessions.ts](../../apps/api/src/auth/sessions.ts), extended to the new table.
     `revokeAllForUser` and `revokeAllForUsersTx` revoke both tables. The opposite order would
     deadlock with a scope change and reach the person as a random 500.

2. **Cookie.** httpOnly, `SameSite=Lax`, `Path=/`; `Secure` and the `__Host-` name prefix in
   production only, following `config.isProd` as the refresh cookie does: the stand serves plain
   HTTP on 8080, where a `Secure` cookie would never come back. The token is opaque, so the cookie
   is not signed (a signature broke the refresh cookie once).

3. **CSRF on every unsafe method (POST, PUT, PATCH, DELETE) of a cookie-authenticated request.**
   Two checks, both required:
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
   `CSRF_SECRET` invalidates every CSRF cookie and no session; stage 1a defines how the tab gets a
   fresh value. The internal service routes (`/internal/*`, their own tokens) are untouched.

4. **GET is not safe here either.** Some GET routes write (the subsection below), and with a cookie
   a cross-site navigation — or any `*.su10.ru` page, which `SameSite=Lax` counts as same-site —
   could trigger them. So every cookie-authenticated request, whatever the method, is refused when
   `Sec-Fetch-Site` is present and is not `same-origin` or `none`. The check needs no
   `PUBLIC_ORIGIN`, so unlike the `Origin` check it holds in every environment. `/api/auth/oidc/*`
   (stage 3) will be exempt: the callback arrives from su10 by design.

   **GET routes that write.** The inventory at stage 1s; the same refusal covers all of them, and
   stage 1a completes the list by a scan of the registered GET routes and keeps it checked:
   - `GET /api/v1/waybills/:id/print` — audit `waybill.print`, which sets the «напечатан» mark,
     and a render of up to 165 s;
   - `GET /api/v1/waybills/:id/export` — audit `waybill.export`;
   - `GET /api/v1/waste-requests/ticket-audit/events.csv` — audit
     `waste_request.ticket_audit_export` (the registration prefix is `/waste-requests`);
   - `GET /api/v1/files/:id/download` — audit `file.quarantine_access` for a quarantined file, and
     `waste_request.ticket_audit_view` for a scan opened by the audit right;
   - `GET /api/v1/office-equipment/:id/history.xlsx` — audit `officeEquipment.historyExport`;
   - `GET /api/v1/directories/:key/export` — audit `directory.export`.

5. **`authenticate`, in this order.**
   1. A request with `Authorization: Bearer` is authenticated by the token alone, as today (the
      epoch of ADR 0157, the principal, the `av` match); a session cookie sent with it is
      ignored, and CSRF does not apply — a Bearer header is not ambient.
   2. Otherwise the session cookie: token hash → row → expiry and revocation → principal, then the
      checks of decisions 3 and 4.
   3. Otherwise 401.

   Every request on the cookie path extends a password session (decision 1). For the su10 session
   of stage 3, last activity is written only by requests not marked as background (decision 9).

6. **No logout at deploy: the five coexistence rules of stage 1a.** Tabs opened before the deploy
   run the old client until 1b and send cookies on every request too (`credentials: 'include'`).
   A new tab in the same browser — any link from a portal letter opens one — must not log them
   out. So in 1a:
   1. a Bearer request is authenticated by the token alone; the session cookie is ignored for it,
      and CSRF does not apply (decision 5.1);
   2. a tab with a valid refresh cookie and no session cookie exchanges it once, by
      `POST /api/v1/auth/session`, for a session **without** revoking the refresh family, so the
      old tab keeps rotating it. The exchange creates `method = password` only. It carries no
      CSRF token, because the session does not exist yet: it is guarded as `/auth/refresh` is, by
      the exact `Origin` check and by decision 4;
   3. `/auth/refresh` also accepts a live session cookie and mints an access token from it;
   4. `/auth/login` returns the access token, the refresh cookie and the session cookie (an old
      login page needs the first two);
   5. `/auth/logout` passes on the `Origin` check alone (an old tab sends no CSRF header) and
      revokes both the refresh family and the session.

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
   request, and the header is a safety net for a bump that does not revoke — today only the
   restore, which is harmless.

8. **The epoch of ADR 0157 (decision 5) revokes no cookie session.** It kills access tokens only,
   while the refresh token survives the window by design (decision 4 of that ADR: after the
   window the tab works on without a password). A cookie session read on every request has no
   token to kill. For an su10 session the epoch at most resets its recheck time, forcing a recheck
   on the next request (stage 3).

9. **Web.**
   - No token in script. `session.ts` and `http.ts` drop it, use same-origin credentials and add
     the CSRF header on unsafe methods. A 401 ends the session with no refresh dance; 502, 503 and
     504 do not (ADR 0233).
   - **Bootstrap:** `/auth/me`; on a 401 that is not `maintenance_mode`, one
     `POST /auth/session` (the exchange) and `/auth/me` again — without it every reload after the
     1a deploy would land on the form. Until 1c; afterwards a 404 from the exchange means «signed
     out». An unreachable server keeps the retry of ADR 0233, except 503 `sso_unavailable`
     (stage 3), which is special-cased like `maintenance_mode`, or the bootstrap would retry it
     forever.
   - **A server older than the client** (a stage 1 rollback while tabs run the new client): the
     old server reads only Bearer, so every request is a 401, a sign-in returns a token the new
     client discards, and the exchange answers 404. So before 1c a 404 from the exchange, or a 401
     right after a successful `/auth/login`, means «the server is older than this client» and
     triggers one hard reload, guarded by a `sessionStorage` flag; the reload fetches the old
     client. Stage 1a adds the same line to the runbook's rollback.
   - Background requests — polling of chat unread counts, OCR batches, ticket health, and the
     server-sent stream of ADR 0229 when it lands — carry `X-Background: 1`. Stage 3 uses it so
     that an abandoned tab does not keep an su10 session alive.
   - The session generation number stays: it protects against a login/logout race, which still
     exists. `dadata.ts` keeps its own DaData key.

10. **Retirement, in three more releases.**
    - **1b** raises the client floor (ADR 0226 procedure), so stale tabs reload into the cookie
      client. From then on the server refuses Bearer, `/auth/refresh` answers 401, logout requires
      CSRF, and refresh tokens are no longer issued or rotated. Only the exchange stays: a browser
      that did not visit during 1a still holds a refresh cookie.
    - **1c**, no earlier than 14 days after the 1b deploy (rotation slid the expiry until then),
      removes the exchange, the Bearer guard, the access token and their configuration.
    - **1d**, a later release, drops the refresh table. Its migration runs while 1c serves, and 1c
      no longer touches the table (runbook: a `DROP` goes only when the serving release no longer
      reads or writes it).

    About 170 API test files sign in through `POST /auth/login` and send `Bearer`. They keep
    working through 1a, because the Bearer path stays, and move to a cookie-and-CSRF helper
    together with 1b, when Bearer is refused.

11. **Rollback.** The owner decided on 07.12.2026 to push 1s and 1a together, so they reach
    production in one deploy, and **a rollback of that deploy is
    `deploy-auto --previous --restore-db`**: the image before 1s refuses to start on the newer
    schema (runbook, «Limit of code-only `--previous`»). From 1b on, a code-only `--previous`
    works: 1a and 1b carry no migrations. 1a → the pre-1a image loses the sessions created in 1a,
    but 1a keeps issuing refresh tokens, so nobody is signed out once their tab reloads (decision
    9). 1b → 1a signs nobody out, because 1a reads sessions. Past 1a after 1b, everyone who signed
    in since 1b has no refresh token and signs in again — avoid.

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
- A cookie-authenticated GET sent from another site is refused. Stage 1a checks that no portal
  letter links straight to an API GET (letters are meant to open the portal's pages, which then
  call the API from the same origin).
- The ADR 0229 stream is a GET and meets decisions 3–4 like any request: it authenticates by the
  cookie, and the stage that builds it decides whether `EventSource` is now usable.
- The `Origin` check stays production-only, as the helper was; the CSRF token and the
  `Sec-Fetch-Site` check hold everywhere, so development and the stand exercise them.
- The repository is public: this ADR names the technique and the configuration key, never a value.

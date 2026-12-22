# Plan: sign-in through the su10 single sign-on next to the portal password

The su10 single sign-on (Keycloak at `auth.su10.ru`) connects portals by a standard prompt that its
administrator issues per portal (`/manage` → «Порталы» → portal → «Задание для команды…»). The
standard assumes a portal that stores no passwords. The owner chose otherwise for this portal: the
password stays for everybody, and su10 becomes a second way in. This plan adapts the standard to
that choice. Decisions D1–D11 record the owner's survey of 07.12.2026, D12–D13 the owner's answers
to the plan's review the same day; A1–A14 are derived from the code and are open to correction. A
numbered ADR records the decision when stage 1 starts.

The SSO team's guide and prompt template are not in the repository; local copies for the
implementing sessions are in `.local/sso/`. The filled prompt (issuer, realm, exact role name) comes
from the SSO administrator, and its two secrets come separately and live only in `prod.env`.

## 0. Owner decisions

| #   | Decision                                                                                                                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Password sign-in stays for every account: staff, drivers, contractors. su10 is an additional way in. For drivers and contractors nothing changes except the new button. Self-registration, password reset and e-mail verification stay as they are.           |
| D2  | The login screen gets a «Войти через su10» button **above** the password form, separated by «или».                                                                                                                                                            |
| D3  | After a successful su10 sign-in the browser keeps a marker in `localStorage`; `/login` with the marker goes to su10 before the form renders. Password sign-in and «Выйти» clear the marker; `?sso_error=` suppresses the automatic redirect (no loop).        |
| D4  | The whole portal moves to a server cookie session with CSRF protection, for both sign-in methods. The access token leaves the tab.                                                                                                                            |
| D5  | The portal's e-mail and full name are never overwritten from su10. The user card shows the su10 values when they differ.                                                                                                                                      |
| D6  | No organization claim (`su10_org_id`). The portal administrator assigns the counterparty as today; block 3.6 of the prompt is skipped.                                                                                                                        |
| D7  | Revoking access in su10 closes the password too, for a **linked** account: all its sessions end and password sign-in answers «Доступ отозван в едином входе». Returning to the group lifts it. Accounts without a link (drivers, contractors) are unaffected. |
| D8  | su10 access requests get their own admin tab «Заявки на доступ» with its own badge. Password registrations stay in «Пользователи».                                                                                                                            |
| D9  | Client `auto`, access group `auto-access`, sync client `auto-access-sync`. Tile «АВТО», description «Заявки на технику, вывоз мусора, механизацию и оргтехнику; путевые листы, гараж, кабинет водителя».                                                      |
| D10 | «Создать пользователя» from a request uses today's account form with a temporary password and a forced change, like «Добавить пользователя».                                                                                                                  |
| D11 | «Создать пользователя» and «Привязать» send the person a letter «Доступ открыт» (sign in through su10 at `https://auto.su10.ru`). Auto-link and rejection send nothing; with mail off nothing is sent.                                                        |
| D12 | Arriving from su10 (a referrer from the su10 vitrine) sends `/login` to su10 like the marker (A13).                                                                                                                                                           |
| D13 | «Снять блокировку единого входа» stays: the portal administrator may unlink an account that su10 revoked and so return its password sign-in; the action is audited and disclosed to the SSO administrator (§8 item 5).                                        |

## 1. Derived decisions

| #   | Decision and reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | The cookie session (D4) ships first, as its own release, before any su10 code. It is the riskiest change, it is invisible to users, and it must be rolled back separately from su10. Its sessions-table migration ships one release earlier (stage 1s), with code that ignores the table: 1a and 1b then carry no migrations, so a code-only `--previous` can still boot (an old image refuses a schema newer than itself — runbook «Limit of code-only `--previous`»). The owner decided on 07.12.2026 to push 1s and 1a together: the rollback of that deploy is in ADR 0261 decision 11, not the code-only `--previous` described here.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| A2  | There is no `AUTH_MODE` switch: su10 is on when all `OIDC_*` are set, and the group sync is on when all `KC_ADMIN_*` are set. Turning su10 off is unsetting them; password sign-in never depends on Keycloak.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| A3  | The OIDC routes live at `/api/auth/oidc/login` and `/api/auth/oidc/callback`, outside `/api/v1`: the SSO console builds the redirect as `<API>/api/auth/oidc/callback`, and the web container already proxies all of `/api/` to `technic-api` ([spa.conf](../deploy/nginx/spa.conf)). Admin endpoints stay under `/api/v1`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A4  | `auth.su10.ru` and `auto.su10.ru` resolve to the same host, so `technic-api` joins the external `edge` network (hairpin through infra-nginx), as the prompt prescribes. No `extra_hosts`, no internal issuer. This is not free: today the API is internal only on purpose, and on `edge` every peer reaches `technic-api:3000` directly. So in the same change: the `internal` network gets a pinned subnet (ipam; recreating the network once is a runbook step in a window — today it has none, so container addresses change on every recreate); `technic-api` gets an alias that exists only on `internal` (`technic-api-int`), and `spa.conf` and the worker use it — with the API on both networks the plain service name may resolve to its `edge` address; `TRUST_PROXY` becomes that pinned subnet instead of a hop count (a direct peer would otherwise set its own `X-Forwarded-For` and walk past the per-IP login rate limit); `/metrics`, `/health/*` and `/internal/*` refuse sources outside the internal subnet and loopback (the healthchecks run on loopback; today the outer wall of `/internal/*` is nginx's `return 404`). Recorded in the stage 3 ADR. |
| A5  | The group sync loop runs in the API process: the worker does not import API code, and the on-demand sync endpoint lives in the API anyway. It reads every Keycloak page first, holding no database client, and only then applies the result under a session-level advisory lock on one dedicated client (a busy lock means another instance is applying — skip), in short per-account transactions (stage 2, «D7, race-free»). The pool has 10 clients (`DB_POOL_MAX`); an HTTP wait must never hold one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| A6  | Auto-link goes only to an account that is active and not archived (`is_active AND deleted_at IS NULL`, ADR 0063). A pending password registration with the same e-mail is inactive: it becomes a «похожий пользователь» hint, and the administrator links it by hand.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A7  | The forced password change (D10, `must_change_password`) applies to password sessions only. An su10 session never lands on the change-password page: the person did not choose a portal password and does not need one to work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| A8  | A discovery failure at API start does not stop the API (the standard says it should): with a hybrid portal that would take password sign-in down with Keycloak. Malformed `OIDC_*` still fail the start; an unreachable discovery keeps the su10 button off and retries, and counts as «Keycloak unreachable» for existing su10 sessions — they are served until `kc_checked_at + OIDC_MAX_OFFLINE_SEC` like in any outage, so a restart during an outage signs nobody out; only unset config ends them; the last good discovery and JWKS may be kept in the database for this; readiness reports `sso: ok / unavailable` without addresses, as an informational field only: it never changes the status code of `/health/ready` or `noteReadiness` (that verdict drives the healthcheck and the ADR 0233 self-restart).                                                                                                                                                                                                                                                                                                                                                      |
| A9  | The sync results (counts) go to the application log, not to the audit table: a row every five minutes would drown the audit. State changes — link, request created, decided, withdrawn, unlinked, revoked — go to the audit (`sso.*` actions registered in [audit.ts](../packages/contracts/src/audit.ts)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A10 | Disabled su10 accounts (`enabled !== true`) count as outside the group: they are skipped when requests are created and treated as revoked for D7.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| A11 | Releases: stage 1 is invisible and carries no release entry. Stages 2 and 3 are implemented in separate sessions but pushed together, with one release entry (ADR 0077) and the env set at that deploy, so the entry never describes a button that is not there.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A12 | Reference implementation: EstiMat (`/root/projects/EstiMat/server/src/lib/auth/oidc/`, Fastify, `openid-client` 6 + `jose` 6) — patterns for the Admin API client, the sync and the return-URL check. Borrowed by reading, not copied: EstiMat keeps a different session model. `jose` is already a dependency of `apps/api`; whether to add `openid-client` is decided at stage 3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A13 | Arriving from su10 counts like the marker: when the origin of `document.referrer` is in a configured list (`SSO_ENTRY_ORIGINS`, default the issuer's origin), `/login` goes to su10 at once. Without it the prompt's smokes 3 and 4 (vitrine → portal without a password) would stop at the password form in a browser that never signed in through su10. Checked on 07.12.2026: `https://auth.su10.ru/` (the vitrine) and `/manage` answer `Referrer-Policy: strict-origin-when-cross-origin`, so the origin reaches the portal. Not checked: Keycloak's own pages (realm security headers may say `no-referrer`), where «Войдите заново» lives — stage 3 checks it; without a referrer that link leads to the form with the button, one click (§8). An addition to D3, confirmed by the owner (D12).                                                                                                                                                                                                                                                                                                                                                                        |
| A14 | The OIDC routes and the sync respect maintenance mode (ADR 0157 decision 2) themselves: both gates cover only `/api/v1` ([maintenance.ts](../apps/api/src/lib/maintenance.ts) `isGatedPath`). Login and callback redirect to `/login?sso_error=maintenance` without touching the database; the sync loop skips while the mode is on. The client-contract gate does not apply to them: they are browser navigations, which carry no client headers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

## 2. Current state the plan changes

- **Tokens.** An EdDSA access JWT (`ACCESS_TOKEN_TTL_SECONDS`, 900 s) lives in tab memory and goes as
  `Authorization: Bearer`; a refresh token lives in an httpOnly cookie on `/api/v1/auth`
  (`REFRESH_TOKEN_TTL_SECONDS`, 14 days, sliding by rotation, reuse detection by family), guarded by
  an exact `Origin` check ([tokens.ts](../apps/api/src/auth/tokens.ts),
  [sessions.ts](../apps/api/src/auth/sessions.ts), [cookies.ts](../apps/api/src/lib/cookies.ts)).
- **Guard.** `authenticate` checks the token epoch (`AUTH_EPOCH_SINCE`, ADR 0157), loads the principal
  from the database on every request and rejects an `av` mismatch; the tab then refreshes and gets
  the recomputed user (ADR 0106) ([plugin.ts](../apps/api/src/auth/plugin.ts)).
- **Lock order.** Every path that issues or revokes sessions locks `users` before `refresh_sessions`
  (header comment of [sessions.ts](../apps/api/src/auth/sessions.ts)); the new session table inherits
  this invariant.
- **Web.** [session.ts](../apps/web/src/shared/api/session.ts) keeps the token, a session generation
  number and the refresh outcomes (ADR 0233: 502/503/504 do not end the session);
  [http.ts](../apps/web/src/shared/api/http.ts) adds the client-contract headers that the client floor
  reads (ADR 0226). Only these two modules carry the portal token.
  [dadata.ts](../apps/web/src/shared/api/dadata.ts) sets `Authorization: Token …` with the DaData
  key for `suggestions.dadata.ru` — not the portal's, and it stays. Six more modules (waybill print,
  files, tickets, ticket scan, directory exchange) mention `Authorization` only in comments
  explaining why a download goes through `apiFetchBlob`; with a cookie session those comments
  become obsolete.
- **Accounts.** Self-registration with captcha (ADR 0034, ADR 0130) creates an inactive `users` row
  that the administrator approves in «Пользователи»; the administrator also creates accounts with a
  temporary password and resets passwords ([users.ts](../apps/api/src/routes/users.ts)). Drivers sign
  in by e-mail and password like everyone (ADR 0102).
- **Server-sent events.** [ADR 0229](adr/0229-server-sent-events-for-portal-updates.md) decision 3
  opens the stream with `fetch` and a Bearer token and rejects cookie authentication. D4 removes that
  premise: the stage 1 ADR changes decision 3 (the stream authenticates by the session cookie like
  every request).

## 3. Target picture

```
browser ──cookie session + CSRF──► technic-api ──OIDC (code + PKCE)──────► auth.su10.ru
   │                                   │  ▲                                   │
   │  password form or «Войти через    │  └── access token: role auto:access  │
   │  su10» (marker in localStorage)   └──── Admin API, read only ────────────┘
   │                                         (auto-access-sync, group auto-access)
   └── no tokens in JS                       → «Заявки на доступ»
```

| Who                      | What changes                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------- |
| Drivers, contractors     | The «Войти через su10» button above the form. Nothing else.                                     |
| Staff                    | Either way in; after one su10 sign-in the browser goes to su10 by itself (D3).                  |
| Portal administrator     | Tab «Заявки на доступ»; su10 marks and «Отвязать» in «Пользователи».                            |
| SSO access administrator | Grants and revokes access to «АВТО»; a revocation closes the linked person's password too (D7). |

## 4. Stage 1 — cookie session for the whole portal

No su10 code. Stage 1s ships the table first (A1), then 1a the code. Goal: every request
authenticates by an httpOnly session cookie with CSRF protection, without logging anybody out at
deploy.

**Server.**

- New table of sessions (name fixed at implementation): opaque token (32 random bytes, stored as
  sha256), `user_id`, `method` (`password` now, `sso` from stage 3), `created_at`,
  `last_activity_at`, idle and absolute deadlines, `revoked_at`, `ip`, `user_agent`. Password
  sessions keep today's lifetime: idle = `REFRESH_TOKEN_TTL_SECONDS`, no absolute cap beyond it
  (today rotation slides indefinitely). Creation takes `FOR SHARE` on `users` first (lock order);
  `revokeAllForUser` and `revokeAllForUsersTx` revoke the new table too.
- Cookie: httpOnly, `SameSite=Lax`, `Path=/`, `Secure` in production (as the refresh cookie today:
  the stand serves plain HTTP on 8080, so a `__Host-` prefix only in production).
- CSRF on every unsafe method (POST, PUT, PATCH, DELETE) of a cookie-authenticated request: the
  existing exact `Origin` check extended from two routes to all, plus a double-submit token — a
  readable CSRF cookie bound to the session (HMAC of the session id) echoed in `X-CSRF-Token`.
  Internal service routes (`/internal/*`, own tokens) are untouched.
- **GET is not safe here either.** Some GET routes write: `GET /waybills/:id/print` writes the
  `waybill.print` audit row that sets the «напечатан» mark and runs a render of up to 165 s
  ([waybills.ts](../apps/api/src/routes/waybills.ts)). With a cookie, a cross-site navigation — and
  any `*.su10.ru` page, which is same-site for `SameSite=Lax` — could trigger it. So every
  cookie-authenticated request, whatever the method, is refused when `Sec-Fetch-Site` is present and
  not `same-origin` or `none`; `/api/auth/oidc/*` is exempt (the callback arrives from su10 by
  design). The stage 1 ADR lists the GET routes that write (print and export marks).
- `authenticate`: session cookie → session row → expiry and revocation → principal. Any request
  extends a password session (today background polling rotates the refresh token and slides it
  too). Last activity for su10 (stage 3) is written at most once a minute and only by requests not
  marked as background; stage 1 already marks them, see Web.
- **The rights-changed signal.** Today an `av` bump makes the tab refresh and pick up recomputed
  rights without logging out. With a session read on every request the rights are always fresh on
  the server, but the tab must still learn of the change: the session stores the `av` it last
  reported, and a response whose principal has a newer one carries a header that makes the tab
  re-read `/auth/me`. Before coding, list the paths that bump `av` without revoking sessions.
- **The epoch** (ADR 0157 decision 5) revokes no session. Today it kills access tokens only, while
  the refresh survives the window by design (decision 4: after the window the tab works on without a
  password); a cookie session read on every request has no token to kill. For an su10 session the
  epoch at most resets `kc_checked_at`, forcing a recheck on the next request.
- **No logout at deploy: the 1a coexistence rules.** Tabs opened before the deploy run the old
  client until 1b, and they send cookies on every request too (`credentials: 'include'` in
  [http.ts](../apps/web/src/shared/api/http.ts) and on refresh). A new tab in the same browser
  (any link from a portal letter opens one) must not log them out, so in 1a:
  - a request with `Authorization: Bearer` is authenticated by the token alone; the session cookie
    is ignored for it, and CSRF does not apply (a Bearer header is not ambient);
  - a tab with a valid refresh cookie and no session cookie exchanges it once
    (`POST /api/v1/auth/session`) for a session **without** revoking the refresh family, so the old
    tab keeps rotating it (07.12.2026, as built: the exchange rotates the token within its family and
    binds the session to it, so a stolen refresh cookie stays visible to reuse detection; the 30 s
    in-flight rule — ADR 0261 decisions 6 and 12);
  - `/auth/refresh` also accepts a live session cookie and mints an access token from it;
  - `/auth/login` returns the access token, the refresh cookie and the session cookie (an old login
    page needs the first two);
  - `/auth/logout` passes on the `Origin` check alone (an old tab sends no CSRF header) and revokes
    both the refresh family and the session.

  These rules are a hole once su10 exists: the Bearer guard checks only the epoch and `av` and never
  reads the session row ([plugin.ts](../apps/api/src/auth/plugin.ts)), so a client that re-mints a
  token from a session cookie every 15 minutes would skip the su10 recheck, the `idle` answer and
  «`OIDC_*` unset ends su10 sessions». Therefore the mint never serves a `method=sso` session, and
  all five rules end at 1b — before stage 3 can ship (§10 gate).

- **Retirement.** 1b raises the floor (old tabs must reload); from then on the server refuses
  Bearer, `/auth/refresh` answers 401 (it is exempt from the client gate,
  [client-contract.ts](../apps/api/src/lib/client-contract.ts)), logout requires CSRF, and refresh
  tokens are no longer issued or rotated. The exchange alone stays: a browser that did not visit
  during 1a still holds a refresh cookie. 1c, no earlier than 14 days after the 1b deploy (rotation
  slid the expiry until then), removes the exchange, the Bearer guard, the access JWT and their
  config from the code. 1d, a later release, drops the refresh table: its migration runs while 1c
  serves, and 1c no longer touches the table (runbook: a `DROP` goes only when the serving release
  no longer reads or writes it).
- Login, logout, change-password and password reset create or revoke sessions as they do refresh
  sessions today.

**Web.**

- `session.ts`/`http.ts`: no token; same-origin credentials; the CSRF header on unsafe methods; a 401
  ends the session (no refresh dance); 502/503/504 still do not (ADR 0233).
- **Bootstrap** ([authContext.tsx](../apps/web/src/entities/session/model/authContext.tsx), today
  `refresh()` then `/auth/me`): `/auth/me`; on a 401 that is not `maintenance_mode`, one
  `POST /auth/session` (the exchange) and `/auth/me` again — without it every reload after the 1a
  deploy would land on the form. Until 1c; afterwards a 404 from the exchange means «signed out». An
  unreachable answer keeps ADR 0233's retry, except 503 `sso_unavailable` (stage 3), which is
  special-cased like `maintenance_mode` — otherwise the bootstrap would retry it forever.
- **A server older than the client** (a stage 1 rollback while tabs run the new client): the old
  server reads only Bearer, so every request is a 401, a sign-in returns a token the new client
  discards, and the exchange answers 404. So before 1c a 404 from the exchange, or a 401 right
  after a successful `/auth/login`, means «the server is older than this client» and triggers one
  hard reload, guarded by a `sessionStorage` flag — the reload fetches the old client. The stage 1
  rollback in the runbook gets the same line.
- `dadata.ts` keeps its own DaData key; the download comments that explain the missing
  `Authorization` are rewritten (downloads may become plain links, a separate decision).
- Background requests (polling of chat unread, OCR batches, ticket health; the SSE stream when it
  lands) carry `X-Background: 1`.
- The generation number stays: it protects against a login/logout race, which still exists.

**Client floor.** Stage 1a ships both paths; stage 1b raises the floor (ADR 0226 procedure) so stale
tabs reload into the cookie client; 1c and 1d retire the old path as above.

**Tests.** API test helpers sign in and carry cookie + CSRF. Cases: missing or foreign CSRF → 403;
foreign `Origin` → 403; `Sec-Fetch-Site: cross-site` and `same-site` on a GET → 403; idle expiry;
revocation by scope change ends the next request; upgrade from a refresh cookie, after which an old
tab still refreshes; a Bearer request with a session cookie and no CSRF header passes; old-tab
logout without CSRF; the rights-changed header; no deadlock between sign-in and a scope change (lock
order); web session tests on 401, 503 and the generation race.

**ADR.** «Сессия портала в httpOnly-cookie с CSRF вместо access-токена во вкладке»; changes ADR 0229
decision 3, touches ADR 0157 decision 5 and ADR 0233.

## 5. Stage 2 — links, access requests and the group sync

Works with only `KC_ADMIN_*` set and delivers the main requirement of the standard: a person granted
access to «АВТО» appears in «Заявки на доступ» before their first sign-in, within five minutes, and
at once on opening the tab or pressing «Проверить доступы».

**Schema** (new tables only, safe in the migration window):

- `identity_links`: `issuer`, `subject uuid` (= `sub`), `user_id` → `users` `ON DELETE CASCADE`,
  `source` (`email | request | admin`; the standard's `link_file` is not needed — there is no link
  file), `linked_by`, `linked_at`, `last_login_at`, `access_revoked_at` (D7), and the su10 view of
  the person that D5 shows — `kc_email`, `kc_full_name`, `kc_enabled`, `kc_seen_at`, refreshed by
  every sync and callback. UNIQUE `(issuer, subject)` and `(issuer, user_id)`.
- `identity_requests` as in the prompt §3.1: `status pending | linked | rejected`,
  `origin login | kc_sync`, `first_seen_at` / `last_seen_at` NULL until the first sign-in,
  `decided_by` (including `auto:email`), `linked_user_id`; UNIQUE `(issuer, subject)`; plus
  `auto_link_blocked_at` — set by an administrator's unlink, so that the e-mail auto-link does not
  undo it; and `in_group boolean`, refreshed by every complete sync (Endpoints, unlink).
- **Link lifecycle** (ADR 0063 archive, restore, deletion). Archiving or deleting an account removes
  its link (audit `sso.unlink`; the cascade covers a hard delete) and returns the request to
  `pending`. A link to an archived account counts as absent everywhere.

**Admin API client.** `client_credentials` token cached until `exp − 30 s`, one retry on 401; group by
exact name (`search=auto-access&exact=true`, then `name === 'auto-access'`); members in pages of 100
until a short page; 10 s timeout; only `id`, `username`, `email`, `firstName`, `lastName`, `enabled`
kept; bodies never logged.

**Sync** (prompt §3.3, plus D7 and A10). Per enabled member: link exists → refresh the `kc_*`
view (and lift `access_revoked_at`); otherwise, **only if** the `sub` has no request or a pending
request that no administrator decided and `auto_link_blocked_at` is empty, exactly one active
unlinked account with the same `lower(trim(email))` → link (`source=email`), request `linked` with
`decided_by=auto:email`, audit `sso.link` with `via: kc_sync`; an e-mail match whose account is
already linked to another `sub` → no link, audit `sso.link_conflict`; pending request → refresh
e-mail and name; rejected or linked → untouched; none → create `pending`, `origin=kc_sync`, insert
conflict is not an error. After a **complete** successful read only, and only when the brake below
does not hold the pass: delete never-seen pending `kc_sync` requests whose `sub` left the group
(`sso.request.withdraw`) — but never a request that carries `auto_link_blocked_at` or any decision
of an administrator (deleting it would let the next e-mail auto-link undo an unlink); apply D7 to
links whose `sub` is not among enabled members. A failed or partial read changes nothing. Result
`{ created, linked, updated, withdrawn, revoked, restored }` to the log and the endpoint answer.

**D7, race-free and idempotent.** The apply phase (no HTTP inside) runs under a session-level
advisory lock held on one dedicated client, so another instance skips the whole pass (A5). Within
it, revocation runs **per account, in ascending `user_id` order**, each in its own short
transaction: `users` row `FOR UPDATE` with `auth_version + 1`, `access_revoked_at` set, all sessions
revoked — the lock order of [sessions.ts](../apps/api/src/auth/sessions.ts) and the ascending order
the scope-change paths already use
([grant-catalog.ts](../apps/api/src/services/grant-catalog.ts)), so the two never deadlock. Password
sign-in takes `users` `FOR SHARE`, reads `access_revoked_at` and inserts its session in one
transaction, so a sign-in racing a revocation either commits first and is revoked, or waits and is
refused. Every sync also sweeps revoked links that still have a live session (one that slipped
through) and revokes those — only those, so a quiet pass locks nobody. A callback whose token
carries `auto:access` lifts `access_revoked_at` itself (audit), without waiting for the next sync;
it never touches an unlinked account (there is no link to lift).

**D7 has a brake.** An empty or re-created group is also a «complete successful read», and it would
cut every linked employee off both ways at once. So a pass that would newly revoke more than five
links and more than 20 % of the live links, or that reads an empty group while links exist, holds
the links of that pass (the held set): neither D7 nor the withdraw cleanup touches them, it logs,
and the tab shows a banner with «Применить отзыв» and «Отклонить». Later passes apply D7 and the
withdraw to everything outside the held set, so one held event freezes nobody else. «Отклонить»
keeps the held links unrevoked until their membership changes again. Each revoked link has «Снять
блокировку единого входа» (an unlink, see Endpoints). D7 is enforced only while `KC_ADMIN_*` is
configured: with the sync off, the revocation marks go stale and password sign-in ignores them.

**Password sign-in under D7.** `POST /auth/login` refuses an account whose link has
`access_revoked_at`: «Доступ отозван в едином входе — обратитесь к администратору». A password reset
does not bypass it: the password changes, the sign-in is still refused.

**Run.** At API start and every `KC_ACCESS_SYNC_INTERVAL_SEC`, read first and applied under the
advisory lock of the apply phase (A5), skipped while maintenance mode is on (A14);
`POST /api/v1/identity-requests/sync` (`users.manage`, CSRF, in-process lock, 15 s throttle; without
`KC_ADMIN_*` → 409 `kc_sync_unavailable`; Admin API failure → 503 with text; under the maintenance
gate like every `/api/v1` route).

**Endpoints** (`users.manage`, CSRF, body schemas in `packages/contracts`, audit on each):

- `GET /api/v1/identity-requests?status=` with «похожий пользователь» hints: same e-mail, same full
  name, or same e-mail local part, unlinked accounts only, with role and last sign-in;
- `POST …/:id/create-user` — today's account form (role, scope, counterparty, person card for a
  driver, temporary password, D10) prefilled from the request; link `source=request`; taken e-mail →
  409 offering «Привязать к существующему». The person works through su10 and may never change the
  temporary password (A7), so this one — and only this one — expires: unchanged after 14 days,
  password sign-in refuses it («Временный пароль истёк — попросите администратора сбросить
  пароль»); a nullable column on `users`, ignored by the old code, set only here and cleared by any
  later password change — the administrator's «Сбросить пароль» (which keeps today's behavior: its
  temporary password does not expire), the self-service reset and «Сменить пароль»;
- `POST …/:id/link { userId }`, `POST …/:id/reject`, `POST …/:id/reopen`;
- `DELETE /api/v1/users/:id/identity` — unlink (also a wrong auto-link) and revoke sessions; the
  request returns to `pending` with `auto_link_blocked_at` set, so neither the sync nor the callback
  links it by e-mail again — only the administrator's «Привязать» or «Создать пользователя» does.
  «Снять блокировку единого входа» is this same unlink: the account becomes a password-only account
  like a driver's, so D7 no longer applies to it, and the next sync cannot revoke it again. Requests
  carry `in_group`, refreshed by every complete sync: a blocked request of a person outside the
  group shows as «доступ снят в su10», outside the badge, and returns to «Ожидают» when the `sub`
  reappears in the group.

**Letter «Доступ открыт»** (D11): a new mail kind registered next to `registration_approved` in
[mail-log.ts](../packages/contracts/src/mail-log.ts) and [mailings.ts](../packages/contracts/src/mailings.ts);
sent on create-user and link, only when mail and su10 sign-in are both on. Its link is the explicit
su10 entry `https://auto.su10.ru/api/auth/oidc/login?returnUrl=/`, so the person lands in su10 and
not on the password form.

**Web.**

- Tab «Заявки на доступ» in Administration (`users.manage`), badge with the pending count; columns
  full name, e-mail, source («доступ выдан» / «вход»), «Входы» («ещё не входил(а)»), similar users;
  actions «Создать пользователя», «Привязать к существующему», «Отклонить»; filters «Ожидают»,
  «Привязаны автоматически» (with «Отвязать»), «Отклонённые» (with «Открыть заново»); sync on open
  and by «Проверить доступы»; a 409/503 shown quietly — the tab works without Keycloak.
- «Пользователи»: mark «связан с единым входом», «Отвязать», the su10 e-mail and name when they
  differ (D5, from the link's `kc_*` view), mark «доступ отозван в едином входе» with «Снять
  блокировку единого входа» (D7). «Добавить пользователя» and «Сбросить пароль» stay (D1).
- The D7 brake banner in «Заявки на доступ» with «Применить отзыв».

**Tests:** the prompt's «Сверка» and «Привязка» rows, plus: unlink → sync → still unlinked;
`sso.link_conflict`; D7 — revoked link refuses password sign-in, back in the group lifts it, a
sign-in racing the revocation ends revoked or refused, a repeated sync revokes a session that
slipped through; the brake on an empty group and on a mass revocation, a later pass applying D7
outside the held set, «Отклонить»; a blocked request of a person outside the group stays out of the
badge and returns when the `sub` reappears; archive removes the link
and re-registration under the same e-mail links again; A6 (inactive registrant is a hint, not a
link), A10.

## 6. Stage 3 — su10 sign-in, recheck, logout, login screen

**Config.** `OIDC_ISSUER`, `OIDC_CLIENT_ID=auto`, `OIDC_CLIENT_SECRET`,
`OIDC_REDIRECT_URI=https://auto.su10.ru/api/auth/oidc/callback`,
`OIDC_POST_LOGOUT_REDIRECT_URI=https://auto.su10.ru/login`, `OIDC_SCOPES=openid email profile`,
`OIDC_RECHECK_SEC=300`, `OIDC_ACTIVITY_WINDOW_SEC=1800`, `OIDC_MAX_OFFLINE_SEC=3600`, a new
`SSO_ENCRYPTION_KEY` (32 bytes, generated on the server) for state cookies and stored tokens;
`KC_ADMIN_API`, `KC_ADMIN_CLIENT_ID=auto-access-sync`, `KC_ADMIN_CLIENT_SECRET`,
`KC_ACCESS_GROUP=auto-access`, `KC_ACCESS_SYNC_INTERVAL_SEC=300`. All-or-nothing per group; the
redirect URI must start with `PUBLIC_ORIGIN`; discovery `issuer` must equal `OIDC_ISSUER` (A8).
Names only in `.env.example`, values only in `prod.env`.

**`GET /api/auth/oidc/login?returnUrl=`** — prompt §2.1 as written: PKCE S256, `state`, `nonce`; one
encrypted state cookie per `state` (max-age 600, at most five, oldest dropped); `returnUrl` a
relative path (starts with `/`, not `//` or `/\`, ≤ 2000 chars, else `/`); 302 to the authorization
endpoint.

**`GET /api/auth/oidc/callback`** — prompt §2.2: no own state cookie → existing session → `/` (the
`returnUrl` lived in the missing cookie), else `/login?sso_error=state`; Keycloak `error` →
`/login?sso_error=<code>`; code exchange; id_token (`iss`, `aud`, `nonce`) and the `iss` response
parameter (RFC 9207); access token by JWKS (RS256, `iss`, `aud ∋ auto`, `azp=auto`, `exp`, UUID
`sub`), refetching JWKS on an unknown `kid`; no `auto:access` role → `/no-access`. Then the link
(a link to an archived account counts as absent): by `(issuer, sub)` → a valid token lifts
`access_revoked_at` (D7, audit) → the portal's own checks, each refusal to a page that does not
bounce back to su10 — inactive or archived account → `/no-access`, a driver's closed person card
(ADR 0102) → `/login?sso_error=driver_closed`; no link → the e-mail auto-link under the same rule as
the sync (no administrator decision, not blocked; A6) or a `login` request → `/access-requested`;
rejected → `/no-access`. A **new** session `method=sso` (any session of this browser revoked —
fixation), state cookie dropped, 302 to `https://auto.su10.ru` + `returnUrl`.

**Stored on the session** (stage 3 migration adds nullable columns): `kc_subject`, `kc_sid`, refresh
token and id_token encrypted with AAD = session id, `kc_checked_at`. The access token is verified and
forgotten. su10 sessions: idle ≤ 48 h, absolute ≤ 30 days.

**Recheck** (prompt §2.4) inside `authenticate` for `method=sso`: after `OIDC_RECHECK_SEC`, on the
next request; a background request after `OIDC_ACTIVITY_WINDOW_SEC` of inactivity gets 401 `idle`
without revocation (otherwise an abandoned tab prolongs su10 in every portal for 30 days).

One refresh grant per session at a time, and **no database client held during the HTTP call**
(the pool has 10 clients; a 5 s wait per request would starve it and end in `db_unavailable` for
everybody and the ADR 0233 self-restart): a lease column taken by one atomic
`UPDATE … SET kc_lease_until = now() + 10 s, kc_attempt_at = now() WHERE id = $1 AND (kc_lease_until IS NULL OR kc_lease_until < now()) AND (kc_attempt_at IS NULL OR kc_attempt_at < now() - interval '30 s') RETURNING …`,
then the grant with no transaction open, then a short update of the result. Requests that find the
lease taken or the last attempt too recent do not wait: within `OIDC_MAX_OFFLINE_SEC` they are
served on the current state. A process-wide circuit breaker stops all rechecks for a minute after a
run of failures; it counts network errors, timeouts and 5xx only — `invalid_grant` and a missing
role are answers, not failures.

Outcomes: `invalid_grant` → revoke, 401 `session_expired`; no role → revoke, 403 `no_access`; `sub`
mismatch → revoke, 401; Keycloak unreachable (network, 5xx, 5 s timeout) → allow until
`kc_checked_at + OIDC_MAX_OFFLINE_SEC`, then 503 with its own code `sso_unavailable` (distinct from
`db_unavailable`, which the web treats as a transient outage). With `OIDC_*` unset nothing can
recheck an su10 session, so every `method=sso` session then answers 401 `session_expired`; with
`OIDC_*` set but discovery not yet reached (a restart during an outage) the sessions are served as
in an outage (A8). `GET /api/auth/oidc/login` is registered at all times: with `OIDC_*` unset,
discovery not yet reached, or the breaker open, it answers 302 to `/login?sso_error=unavailable` —
never a raw 404 and never a dead Keycloak. This is what a browser with the marker meets after the
su10 rollback.

**Maintenance mode** (A14): login and callback check it first and redirect to
`/login?sso_error=maintenance` without touching the database. During a cutover the API container is
stopped (ADR 0157), so `spa.conf` gets `location ^~ /api/auth/oidc/` with
`error_page 502 503 504 @oidc_down` and
`location @oidc_down { absolute_redirect off; return 302 /login?sso_error=maintenance; }` — a local
URI in `error_page` would be an internal redirect without `Location`, and `absolute_redirect off`
keeps the web container (plain HTTP behind infra-nginx's TLS) from writing `http://`. A user
mid-callback then lands on `/login`, which during the cutover shows the maintenance page.

**Logout.** `POST /api/v1/auth/logout` (CSRF) revokes the session; for an su10 session it returns
`endSessionUrl` (`id_token_hint`, `client_id`, `post_logout_redirect_uri=https://auto.su10.ru/login`),
and the web clears the marker and sets a `sessionStorage` flag that suppresses the automatic
redirect once (a Keycloak logout page may send its origin, and A13 would bounce the user straight
back) before `window.location.assign`. «Выйти везде» revokes all the user's
sessions and, for an su10 session, leaves su10 in the current tab.

**Network and logs.** `technic-api` joins `edge` in [docker-compose.yml](../deploy/docker-compose.yml)
(the service name is already unique on `edge`) together with the hardening of A4 — `TRUST_PROXY` by
address, `/metrics`, `/health/*` and `/internal/*` closed to sources outside the internal network;
discovery answers 200 from inside the container.
The [logger](../apps/api/src/logger.ts) drops the query string of `/api/auth/*` and redacts `code`,
`state`, `session_state`, `code_verifier`, tokens, secrets, the token-endpoint `Authorization` and the
session and state cookies; Admin API answers are never logged.

**Web.**

- Login page: «Войти через su10» above the form with «или» (D2), shown only when the server reports
  su10 on. With su10 on (the same flag), the marker (D3) or an arrival from su10 (A13), and no
  `sso_error`, the page leaves
  for `/api/auth/oidc/login?returnUrl=…` by `location.assign` before rendering — not `replace`, so
  that Back from the su10 page always has a `/login` entry to return to. The marker is set
  when `/auth/me` reports `method: 'sso'`, and cleared by a password sign-in and by «Выйти».
- The automatic redirect must not trap anybody. It is skipped on a `back_forward` navigation (Back
  from the su10 page returns the form when su10 asks for a password), when this tab already
  redirected in the last 60 s (a
  `sessionStorage` stamp), and on `/login?password=1`, a stable address of the form.
- A shared computer (a garage) where an employee signed in through su10 and left without «Выйти»:
  if the employee's su10 session is alive, the redirect passes su10 without a page and lands in the
  employee's account — the same exposure as today's live portal session. The driver presses
  «Выйти», which ends the employee's su10 session too, and the form appears.
- `?sso_error=` → readable text and the buttons, no automatic redirect.
- 503 `sso_unavailable` → a page «Единый вход недоступен» with «Войти по паролю портала»
  (`/login?password=1`); a password sign-in replaces the session. Accounts created from a request
  whose temporary password expired need the administrator.
- New pages `/no-access` («Нет доступа к АВТО. Запросите доступ у администратора», «Войти по паролю
  портала», «Выйти») and
  `/access-requested` («Заявка отправлена администратору портала. Вход откроется после её
  одобрения», «Проверить ещё раз», «Выйти»).
- 401 `session_expired` → sign-in with the current `returnUrl` (with the marker that is su10 again);
  403 `no_access` → `/no-access`; 401 `idle` → polling paused until the first user action.
- Profile: for an su10 session a link «Пароль единого входа» to `<issuer>/account`; the portal
  password change stays (D1). The forced change skips su10 sessions (A7).

**Tests** (Keycloak mocked: local RS256 JWKS, token endpoint and Admin API stubs): the prompt's
«Вход», «Токен», «Перепроверка» and «Журнал» rows, plus the hybrid cases — the marker and referrer
redirects and their suppression by `sso_error`, Back, the 60 s stamp and `?password=1`; password
sign-in clears the marker; driver password sign-in unchanged; the forced change skipped for su10;
callback refusals do not loop; maintenance mode on login and callback; a Keycloak outage — no
request waits on the lease, the pool is not starved, readiness stays 200; `OIDC_*` unset ends su10
sessions, while a restart with discovery failing keeps serving them; the login route with `OIDC_*` unset,
undiscovered or breaker-open goes to `/login?sso_error=unavailable` (and with the marker the user
sees the form with the message); `sso_unavailable` shows the page with «Войти по паролю
портала»; after «Выйти» a Keycloak page with a referrer does not bounce the user back.

**Login side image.** An SVG about 960×720 (≤ 300 KB, light background, content to the left: «АВТО»,
a subtitle, a drawing that still reads at 160 px high) at `https://auto.su10.ru/sso/login-side.svg`,
served by the web container with `Cache-Control: public, max-age=86400` and kept out of the SPA
fallback; no personal or internal data.

**Release** (A11): release entry migration, `VERSION` and its annotated tag, pushed with stages 2
and 3 together (ADR 0077, ADR 0191).

## 7. Rollout and acceptance

1. Stage 1s (sessions table) → stage 1a release → deploy → observe; stage 1b (client floor, refresh
   tokens no longer issued) → stage 1c (old path out of the code) no earlier than 14 days after 1b →
   stage 1d (refresh table dropped) in a later release.
2. Send the SSO administrator the portal data: name «АВТО» and description (D9), address
   `https://auto.su10.ru` (API on the same domain), organization not needed (D6), the image URL, the
   contact. Receive the filled prompt and, by a secure channel, `OIDC_CLIENT_SECRET` and
   `KC_ADMIN_CLIENT_SECRET`. The filled prompt goes to `.local/sso/`, never to git.
3. Stages 2+3 release, never before 1b is deployed (§4, the 1a rules): env in `prod.env`,
   `technic-api` on `edge` with the A4 hardening, discovery checked from the container, the deploy
   itself by `deploy/deploy-auto.sh`.
4. The SSO administrator adds the staff to `auto-access`; the sync links them by e-mail; the
   portal administrator works through the rest in «Заявки на доступ».
5. Smoke on production — the prompt's eight points, with no held D7 event pending (stage 2 brake).
   Smoke 3 opens `/login` directly or from the letter: through the letter link it lands in su10; on
   `/login` in a fresh browser it is one click on «Войти через su10», no password (§8). Smoke 4 goes
   through the referrer rule A13 — check first that the vitrine tile carries no `rel="noreferrer"`.
   Plus: a driver
   signs in by password with no change but the button; after an su10 sign-in the next visit to
   `/login` goes straight to su10, and Back from the su10 page shows the form; «Выйти» returns the
   form with the button; a revoked linked employee cannot sign in by password either (D7);
   `technic-api:3000/metrics` is not reachable from another container on `edge`. And the two
   checks the su10 auth team asked for (A9): two tabs with the su10 login form — the password typed
   in the first, then the second tab completes on its own and lands signed in, not on an error; and
   with a live portal session, a callback without its own state cookie goes to `/`, not to
   `/login?sso_error=state` (ADR 0266 decision 16: the `returnUrl` lived in the missing cookie).
6. Report to the SSO administrator: date, image URL, smoke result and the deviations of §8.

Rollback of su10: unset `OIDC_*` and `KC_ADMIN_*` and recreate `technic-api`. su10 sessions then
answer 401 `session_expired`, and the revocation marks of D7 stop counting (D7 holds only while the
sync is configured), so linked employees sign in by password again; those created from a request
need a password reset first. Nothing to roll back on the SSO side.

## 8. Deviations from the SSO standard (to tell the SSO administrator)

1. The portal keeps passwords for every account (D1): password routes do not answer 410,
   self-registration stays, «Добавить пользователя» and «Сбросить пароль» stay.
2. `/login` goes to su10 by itself only in a browser that already signed in through su10 (D3) or
   when the visit comes from su10 with a referrer (A13: the vitrine; «Войдите заново» only if
   Keycloak's own pages send their origin, unchecked); otherwise it shows the form with the button —
   one click. Back from the su10 page returns the form.
3. «Создать пользователя» issues a temporary portal password (D10).
4. An unreachable discovery at start does not stop the API (A8).
5. Compensation: a revocation in su10 closes the password of a linked account too (D7) — unless the
   portal administrator unlinks the account («Снять блокировку единого входа»), which turns it into
   a password-only account; and D7 holds only while the group sync is configured.
6. Smoke 3 in a fresh browser on `/login` is one click on «Войти через su10» (no password); the
   letter «Доступ открыт» links straight into su10. Smoke 4 passes without a click only if the
   vitrine sends its origin as the referrer (A13); otherwise it is the same one click.
7. Auto-link by e-mail never goes to a portal account that holds `users.manage`: that person lands
   in «Заявки на доступ» with the hint «совпала почта», and the administrator links in one click
   (owner's decision 21.12.2026, ADR 0266 decision 5). `email_verified` is not checked, as the
   standard says: the release was built requiring it, and the owner lifted that on 22.12.2026, before
   the deploy, after the su10 auth team's answer A1 (only an administrator sets an address; the flag
   is false because su10 has no SMTP).

## 9. Risks

- Stage 1 touches every request of the portal; the bundle budget, `check:cache-invalidation` and the
  route-authorization test all see it. Rollback: 1a and 1b carry no migrations (1s has them), so a
  code-only `--previous` boots. 1a → the pre-1a image: sessions created in 1a are lost, but 1a keeps
  issuing refresh tokens, so nobody is signed out once their tab reloads (the new client reloads
  itself on meeting an older server, stage 1 Web). 1b → 1a: no sign-out (1a reads sessions). The
  floor lives in `prod.env` (`MIN_CLIENT_CONTRACT`; the code carries only `REQUIRED_CLIENT_FLOOR` in
  [client-floor.ts](../apps/api/src/lib/client-floor.ts)), so it does not follow the image: 1a bumps
  the client contract and 1b raises `MIN_CLIENT_CONTRACT` to it, and the 1a build still satisfies it
  after a 1b → 1a rollback. Past 1a after 1b:
  everyone who signed in since 1b has no refresh token and signs in again — avoid. The stage 2+3
  migrations are rolled back by unsetting the env (A2), never by `--previous`.

  Note of 07.12.2026: 1s and 1a are pushed together by the owner's decision of 07.12.2026; the
  rollback of that deploy is in [ADR 0261](adr/0261-portal-session-cookie-and-csrf.md) decision 11,
  not the code-only `--previous` described here.

- The recheck adds a Keycloak round trip (≤ 5 s) to one request per session every five minutes; the
  lease, the retry pacing and the circuit breaker keep an outage from spreading to the database
  pool.
- Joining `edge` opens the API to every container of the shared host; the A4 hardening ships in the
  same change, never after it.
- The repository is public: no secrets and no personal data in the plan, the ADR, tests or fixtures;
  the filled prompt and secrets stay outside git.
- Migrations run while the old code serves (runbook): every stage adds tables or nullable columns
  only; the refresh table is dropped by 1d, while 1c — which no longer touches it — serves.

## 10. Stages

| Stage | Content                                                                                              | Release                 | Gate                                                  |
| ----- | ---------------------------------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------- |
| 1s    | Sessions table migration only; code ignores it (pushed with 1a: ADR 0261 decision 11)                | without entry           | `pnpm check:db`, teardown suite                       |
| 1a    | Cookie session + CSRF, both paths, upgrade from refresh cookie, ADR (no migration)                   | without entry           | `pnpm check`, `pnpm check:db`, web session tests      |
| 1b    | Client floor raised; Bearer, mint, refresh and CSRF-less logout end; refresh tokens no longer issued | without entry           | ADR 0226 preflight                                    |
| 1c    | Bearer guard, access JWT, exchange removed from code (≥ 14 days after 1b)                            | without entry           | `pnpm check`, `pnpm check:db`                         |
| 1d    | Refresh table dropped (later release than 1c)                                                        | without entry           | `pnpm check:db`, teardown suite                       |
| 2     | Links, requests, group sync, tab «Заявки на доступ», D7, letter                                      | with 3                  | prompt «Сверка», «Привязка» rows                      |
| 3     | su10 sign-in, recheck, logout, login screen, pages, image, `edge` — deploys only after 1b            | entry + `VERSION` + tag | prompt «Вход», «Токен», «Перепроверка», «Журнал» rows |
| 4     | Rollout, smoke, report to the SSO administrator                                                      | —                       | §7 smoke                                              |

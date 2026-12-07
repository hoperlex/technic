# Plan: sign-in through the su10 single sign-on next to the portal password

The su10 single sign-on (Keycloak at `auth.su10.ru`) connects portals by a standard prompt that its
administrator issues per portal (`/manage` → «Порталы» → portal → «Задание для команды…»). The
standard assumes a portal that stores no passwords. The owner chose otherwise for this portal: the
password stays for everybody, and su10 becomes a second way in. This plan adapts the standard to
that choice. Decisions D1–D11 record the owner's survey of 07.12.2026; A1–A12 are derived from the
code and are open to correction. A numbered ADR records the decision when stage 1 starts.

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

## 1. Derived decisions

| #   | Decision and reason                                                                                                                                                                                                                                                                                                                                                                 |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | The cookie session (D4) ships first, as its own release, before any su10 code. It is the riskiest change, it is invisible to users, and it must be rolled back separately from su10.                                                                                                                                                                                                |
| A2  | There is no `AUTH_MODE` switch: su10 is on when all `OIDC_*` are set, and the group sync is on when all `KC_ADMIN_*` are set. Turning su10 off is unsetting them; password sign-in never depends on Keycloak.                                                                                                                                                                       |
| A3  | The OIDC routes live at `/api/auth/oidc/login` and `/api/auth/oidc/callback`, outside `/api/v1`: the SSO console builds the redirect as `<API>/api/auth/oidc/callback`, and the web container already proxies all of `/api/` to `technic-api` ([spa.conf](../deploy/nginx/spa.conf)). Admin endpoints stay under `/api/v1`.                                                         |
| A4  | `auth.su10.ru` and `auto.su10.ru` resolve to the same host, so `technic-api` joins the external `edge` network (hairpin through infra-nginx), as the prompt prescribes. No `extra_hosts`, no internal issuer.                                                                                                                                                                       |
| A5  | The group sync loop runs in the API process under a PostgreSQL advisory lock: the worker does not import API code, and the on-demand sync endpoint lives in the API anyway.                                                                                                                                                                                                         |
| A6  | Auto-link goes only to an account that is active and not archived (`is_active AND deleted_at IS NULL`, ADR 0063). A pending password registration with the same e-mail is inactive: it becomes a «похожий пользователь» hint, and the administrator links it by hand.                                                                                                               |
| A7  | The forced password change (D10, `must_change_password`) applies to password sessions only. An su10 session never lands on the change-password page: the person did not choose a portal password and does not need one to work.                                                                                                                                                     |
| A8  | A discovery failure at API start does not stop the API (the standard says it should): with a hybrid portal that would take password sign-in down with Keycloak. Malformed `OIDC_*` still fail the start; an unreachable discovery leaves su10 off and retries; readiness reports `sso: ok / unavailable` without addresses.                                                         |
| A9  | The sync results (counts) go to the application log, not to the audit table: a row every five minutes would drown the audit. State changes — link, request created, decided, withdrawn, unlinked, revoked — go to the audit (`sso.*` actions registered in [audit.ts](../packages/contracts/src/audit.ts)).                                                                         |
| A10 | Disabled su10 accounts (`enabled !== true`) count as outside the group: they are skipped when requests are created and treated as revoked for D7.                                                                                                                                                                                                                                   |
| A11 | Releases: stage 1 is invisible and carries no release entry. Stages 2 and 3 are implemented in separate sessions but pushed together, with one release entry (ADR 0077) and the env set at that deploy, so the entry never describes a button that is not there.                                                                                                                    |
| A12 | Reference implementation: EstiMat (`/root/projects/EstiMat/server/src/lib/auth/oidc/`, Fastify, `openid-client` 6 + `jose` 6) — patterns for the Admin API client, the sync and the return-URL check. Borrowed by reading, not copied: EstiMat keeps a different session model. `jose` is already a dependency of `apps/api`; whether to add `openid-client` is decided at stage 3. |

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
  reads (ADR 0226). Eight more modules set `Authorization` by hand (waybill print, files, tickets,
  directory exchange, DaData proxy).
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

No su10 code. Goal: every request authenticates by an httpOnly session cookie with CSRF protection,
without logging anybody out at deploy.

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
- `authenticate`: session cookie → session row → expiry and revocation → principal. Last activity is
  written at most once a minute and only for requests not marked as background (stage 3 needs it;
  stage 1 already marks them, see Web).
- **The rights-changed signal.** Today an `av` bump makes the tab refresh and pick up recomputed
  rights without logging out. With a session read on every request the rights are always fresh on
  the server, but the tab must still learn of the change: the session stores the `av` it last
  reported, and a response whose principal has a newer one carries a header that makes the tab
  re-read `/auth/me`. Before coding, list the paths that bump `av` without revoking sessions.
- **The epoch** (ADR 0157 decision 5) is re-expressed for sessions: read the ADR first and keep the
  operator's promise exactly (what is revoked, what merely re-validates).
- **No logout at deploy.** A tab with a valid refresh cookie and no session cookie exchanges it once
  (`POST /api/v1/auth/session`): the refresh family is consumed, a session is created. This path and
  the Bearer guard live until the old refresh cookies have expired (14 days after the stage 1 deploy)
  and the client floor is raised; then stage 1c removes the access JWT, the refresh table and their
  config.
- Login, logout, change-password and password reset create or revoke sessions as they do refresh
  sessions today.

**Web.**

- `session.ts`/`http.ts`: no token; same-origin credentials; the CSRF header on unsafe methods; a 401
  ends the session (no refresh dance); 502/503/504 still do not (ADR 0233). The eight modules that set
  `Authorization` by hand drop it.
- Background requests (polling of chat unread, OCR batches, ticket health; the SSE stream when it
  lands) carry `X-Background: 1`.
- The generation number stays: it protects against a login/logout race, which still exists.

**Client floor.** Stage 1a ships both paths; stage 1b raises the floor (ADR 0226 procedure) so stale
tabs reload into the cookie client; stage 1c removes the Bearer path after the refresh cookies have
expired.

**Tests.** API test helpers sign in and carry cookie + CSRF. Cases: missing or foreign CSRF → 403;
foreign `Origin` → 403; idle expiry; revocation by scope change ends the next request; upgrade from a
refresh cookie; the rights-changed header; no deadlock between sign-in and a scope change (lock
order); web session tests on 401, 503 and the generation race.

**ADR.** «Сессия портала в httpOnly-cookie с CSRF вместо access-токена во вкладке»; changes ADR 0229
decision 3, touches ADR 0157 decision 5 and ADR 0233.

## 5. Stage 2 — links, access requests and the group sync

Works with only `KC_ADMIN_*` set and delivers the main requirement of the standard: a person granted
access to «АВТО» appears in «Заявки на доступ» before their first sign-in, within five minutes, and
at once on opening the tab or pressing «Проверить доступы».

**Schema** (new tables only, safe in the migration window):

- `identity_links`: `issuer`, `subject uuid` (= `sub`), `user_id` → `users`, `source`
  (`email | request | admin`; the standard's `link_file` is not needed — there is no link file),
  `linked_by`, `linked_at`, `last_login_at`, `access_revoked_at` (D7). UNIQUE `(issuer, subject)` and
  `(issuer, user_id)`.
- `identity_requests` exactly as in the prompt §3.1: `status pending | linked | rejected`,
  `origin login | kc_sync`, `first_seen_at` / `last_seen_at` NULL until the first sign-in,
  `decided_by` (including `auto:email`), `linked_user_id`; UNIQUE `(issuer, subject)`.

**Admin API client.** `client_credentials` token cached until `exp − 30 s`, one retry on 401; group by
exact name (`search=auto-access&exact=true`, then `name === 'auto-access'`); members in pages of 100
until a short page; 10 s timeout; only `id`, `username`, `email`, `firstName`, `lastName`, `enabled`
kept; bodies never logged.

**Sync** (prompt §3.3, plus D7 and A10). Per enabled member: link exists → nothing (or lift
`access_revoked_at`); exactly one active unlinked account with the same `lower(trim(email))` →
link (`source=email`), request `linked` with `decided_by=auto:email`, audit `sso.link` with
`via: kc_sync`; pending request → refresh e-mail and name; rejected or linked → untouched; none →
create `pending`, `origin=kc_sync`, insert conflict is not an error. After a **complete** successful
read only: delete never-seen pending `kc_sync` requests whose `sub` left the group
(`sso.request.withdraw`); for links whose `sub` is not among enabled members — revoke all sessions
and set `access_revoked_at` (D7). A failed or partial read changes nothing. Result
`{ created, linked, updated, withdrawn, revoked, restored }` to the log and the endpoint answer.

**Password sign-in under D7.** `POST /auth/login` refuses an account whose link has
`access_revoked_at`: «Доступ отозван в едином входе — обратитесь к администратору». A password reset
does not bypass it: the password changes, the sign-in is still refused.

**Run.** At API start and every `KC_ACCESS_SYNC_INTERVAL_SEC` under an advisory lock (A5);
`POST /api/v1/identity-requests/sync` (`users.manage`, CSRF, in-process lock, 15 s throttle; without
`KC_ADMIN_*` → 409 `kc_sync_unavailable`; Admin API failure → 503 with text).

**Endpoints** (`users.manage`, CSRF, body schemas in `packages/contracts`, audit on each):

- `GET /api/v1/identity-requests?status=` with «похожий пользователь» hints: same e-mail, same full
  name, or same e-mail local part, unlinked accounts only, with role and last sign-in;
- `POST …/:id/create-user` — today's account form (role, scope, counterparty, person card for a
  driver, temporary password, D10) prefilled from the request; link `source=request`; taken e-mail →
  409 offering «Привязать к существующему»;
- `POST …/:id/link { userId }`, `POST …/:id/reject`, `POST …/:id/reopen`;
- `DELETE /api/v1/users/:id/identity` — unlink (also a wrong auto-link) and revoke sessions.

**Letter «Доступ открыт»** (D11): a new mail kind registered next to `registration_approved` in
[mail-log.ts](../packages/contracts/src/mail-log.ts) and [mailings.ts](../packages/contracts/src/mailings.ts);
sent on create-user and link, only when mail and su10 sign-in are both on.

**Web.**

- Tab «Заявки на доступ» in Administration (`users.manage`), badge with the pending count; columns
  full name, e-mail, source («доступ выдан» / «вход»), «Входы» («ещё не входил(а)»), similar users;
  actions «Создать пользователя», «Привязать к существующему», «Отклонить»; filters «Ожидают»,
  «Привязаны автоматически» (with «Отвязать»), «Отклонённые» (with «Открыть заново»); sync on open
  and by «Проверить доступы»; a 409/503 shown quietly — the tab works without Keycloak.
- «Пользователи»: mark «связан с единым входом», «Отвязать», the su10 e-mail and name when they
  differ (D5), mark «доступ отозван в едином входе» (D7). «Добавить пользователя» and «Сбросить
  пароль» stay (D1).

**Tests:** the prompt's «Сверка» and «Привязка» rows, plus D7 (revoked link refuses password
sign-in; back in the group lifts it), A6 (inactive registrant is a hint, not a link), A10.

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

**`GET /api/auth/oidc/callback`** — prompt §2.2: no own state cookie → existing session → `returnUrl`,
else `/login?sso_error=state`; Keycloak `error` → `/login?sso_error=<code>`; code exchange; id_token
(`iss`, `aud`, `nonce`) and the `iss` response parameter (RFC 9207); access token by JWKS (RS256,
`iss`, `aud ∋ auto`, `azp=auto`, `exp`, UUID `sub`), refetching JWKS on an unknown `kid`; no
`auto:access` role → `/no-access`. Then the link: by `(issuer, sub)` → the portal's own checks
(active, not archived, a driver's person card alive per ADR 0102, link not revoked); no link →
auto-link (A6) or a `login` request → `/access-requested`; rejected → `/no-access`. A **new**
session `method=sso` (any session of this browser revoked — fixation), state cookie dropped, 302 to
`https://auto.su10.ru` + `returnUrl`.

**Stored on the session** (stage 3 migration adds nullable columns): `kc_subject`, `kc_sid`, refresh
token and id_token encrypted with AAD = session id, `kc_checked_at`. The access token is verified and
forgotten. su10 sessions: idle ≤ 48 h, absolute ≤ 30 days.

**Recheck** (prompt §2.4) inside `authenticate` for `method=sso`: after `OIDC_RECHECK_SEC`, on the
next request; a background request after `OIDC_ACTIVITY_WINDOW_SEC` of inactivity gets 401 `idle`
without revocation (otherwise an abandoned tab prolongs su10 in every portal for 30 days); one
refresh grant per session at a time (row lock + atomic update). `invalid_grant` → revoke, 401
`session_expired`; no role → revoke, 403 `no_access`; `sub` mismatch → revoke, 401; Keycloak
unreachable (network, 5xx, 5 s timeout) → allow until `kc_checked_at + OIDC_MAX_OFFLINE_SEC`, then
503 with its own code `sso_unavailable` (distinct from `db_unavailable`, which the web treats as a
transient outage).

**Logout.** `POST /api/v1/auth/logout` (CSRF) revokes the session; for an su10 session it returns
`endSessionUrl` (`id_token_hint`, `client_id`, `post_logout_redirect_uri=https://auto.su10.ru/login`),
and the web clears the marker before `window.location.assign`. «Выйти везде» revokes all the user's
sessions and, for an su10 session, leaves su10 in the current tab.

**Network and logs.** `technic-api` joins `edge` in [docker-compose.yml](../deploy/docker-compose.yml)
(the service name is already unique on `edge`); discovery answers 200 from inside the container.
The [logger](../apps/api/src/logger.ts) drops the query string of `/api/auth/*` and redacts `code`,
`state`, `session_state`, `code_verifier`, tokens, secrets, the token-endpoint `Authorization` and the
session and state cookies; Admin API answers are never logged.

**Web.**

- Login page: «Войти через su10» above the form with «или» (D2), shown only when the server reports
  su10 on. With the marker (D3) and no `sso_error` the page leaves for
  `/api/auth/oidc/login?returnUrl=…` before rendering. The marker is set when `/auth/me` reports
  `method: 'sso'`, and cleared by a password sign-in and by «Выйти».
- `?sso_error=` → readable text and the buttons, no automatic redirect.
- New pages `/no-access` («Нет доступа к АВТО. Запросите доступ у администратора», «Выйти») and
  `/access-requested` («Заявка отправлена администратору портала. Вход откроется после её
  одобрения», «Проверить ещё раз», «Выйти»).
- 401 `session_expired` → sign-in with the current `returnUrl` (with the marker that is su10 again);
  403 `no_access` → `/no-access`; 401 `idle` → polling paused until the first user action.
- Profile: for an su10 session a link «Пароль единого входа» to `<issuer>/account`; the portal
  password change stays (D1). The forced change skips su10 sessions (A7).

**Tests** (Keycloak mocked: local RS256 JWKS, token endpoint and Admin API stubs): the prompt's
«Вход», «Токен», «Перепроверка» and «Журнал» rows, plus the hybrid cases — the marker redirect and
its suppression by `sso_error`; password sign-in clears the marker; driver password sign-in
unchanged; the forced change skipped for su10.

**Login side image.** An SVG about 960×720 (≤ 300 KB, light background, content to the left: «АВТО»,
a subtitle, a drawing that still reads at 160 px high) at `https://auto.su10.ru/sso/login-side.svg`,
served by the web container with `Cache-Control: public, max-age=86400` and kept out of the SPA
fallback; no personal or internal data.

**Release** (A11): release entry migration, `VERSION` and its annotated tag, pushed with stages 2
and 3 together (ADR 0077, ADR 0191).

## 7. Rollout and acceptance

1. Stage 1a release → deploy → observe; stage 1b (client floor) → stage 1c (Bearer removal) after 14
   days.
2. Send the SSO administrator the portal data: name «АВТО» and description (D9), address
   `https://auto.su10.ru` (API on the same domain), organization not needed (D6), the image URL, the
   contact. Receive the filled prompt and, by a secure channel, `OIDC_CLIENT_SECRET` and
   `KC_ADMIN_CLIENT_SECRET`. The filled prompt goes to `.local/sso/`, never to git.
3. Stages 2+3 release: env in `prod.env`, `technic-api` on `edge`, discovery checked from the
   container, the deploy itself by `deploy/deploy-auto.sh`.
4. The SSO administrator adds the staff to `auto-access`; the sync links them by e-mail; the
   portal administrator works through the rest in «Заявки на доступ».
5. Smoke on production — the prompt's eight points (with «войти заново» meaning the login page, D1),
   plus: a driver signs in by password with no change but the button; after an su10 sign-in the next
   visit to `/login` goes straight to su10; «Выйти» returns the form with the button; a revoked
   linked employee cannot sign in by password either (D7).
6. Report to the SSO administrator: date, image URL, smoke result and the deviations of §8.

Rollback of su10: unset `OIDC_*` (and `KC_ADMIN_*`) and recreate `technic-api`; su10 sessions then
fail the recheck and end, people sign in by password. Nothing to roll back on the SSO side.

## 8. Deviations from the SSO standard (to tell the SSO administrator)

1. The portal keeps passwords for every account (D1): password routes do not answer 410,
   self-registration stays, «Добавить пользователя» and «Сбросить пароль» stay.
2. `/login` goes to su10 by itself only in a browser that already signed in through su10 (D3); the
   «Войдите заново» link of the su10 page leads to the login page with the button.
3. «Создать пользователя» issues a temporary portal password (D10).
4. An unreachable discovery at start does not stop the API (A8).
5. Compensation: a revocation in su10 closes the password of a linked account too (D7).

## 9. Risks

- Stage 1 touches every request of the portal; the bundle budget, `check:cache-invalidation` and the
  route-authorization test all see it. Its rollback is a code rollback with the refresh path still
  alive (until 1c).
- The recheck adds a Keycloak round trip (≤ 5 s) to one request per session every five minutes.
- The repository is public: no secrets and no personal data in the plan, the ADR, tests or fixtures;
  the filled prompt and secrets stay outside git.
- Migrations run while the old code serves (runbook): every stage adds tables or nullable columns
  only; the stage 1c removal goes after the floor.

## 10. Stages

| Stage | Content                                                                | Release                 | Gate                                                  |
| ----- | ---------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------- |
| 1a    | Cookie session + CSRF, both paths, upgrade from refresh cookie, ADR    | without entry           | `pnpm check`, `pnpm check:db`, web session tests      |
| 1b    | Client floor raised                                                    | without entry           | ADR 0226 preflight                                    |
| 1c    | Bearer path, access JWT and refresh table removed (≥ 14 days after 1a) | without entry           | `pnpm check`, `pnpm check:db`                         |
| 2     | Links, requests, group sync, tab «Заявки на доступ», D7, letter        | with 3                  | prompt «Сверка», «Привязка» rows                      |
| 3     | su10 sign-in, recheck, logout, login screen, pages, image, `edge`      | entry + `VERSION` + tag | prompt «Вход», «Токен», «Перепроверка», «Журнал» rows |
| 4     | Rollout, smoke, report to the SSO administrator                        | —                       | §7 smoke                                              |

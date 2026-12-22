# Runbook (эксплуатация)

Прод: VPS `89.232.188.170`, каталог `/opt/portals/technic`, compose-проект **`technic`**,
публичный URL **https://auto.su10.ru**. Edge: контейнер `infra-nginx` + vhost
`/opt/infra/nginx/conf.d/technic.conf`. Секреты: `/etc/technic-portal/prod.env`
(вне git). На VPS есть другие проекты — не трогать их compose/vhost и не запускать
глобальные destructive-команды.

## Деплой (`deploy-auto`)

Штатный деплой — одной командой `deploy-auto` (из любого каталога VPS; симлинк в
`/usr/local/bin`, скрипт — `deploy/deploy-auto.sh`). Делает: `git pull` ветки **main**
(с проверкой `HEAD == origin/main`) → сборку `technic-*:<sha>` → бэкап БД перед миграциями →
авто-накат новых миграций → `up -d` → health-гейт `:latest`. Portal-scoped: соседние
порталы/`infra-nginx` не трогает, `docker rmi` — только по whitelist `technic-*`, без
`docker system prune -a`/`down --volumes`.

```bash
deploy-auto                 # обычный деплой (main): pull → build → миграции → up → health
deploy-auto --skip-migrate  # деплой кода без наката миграций (даже если есть pending)
deploy-auto --previous      # быстрый откат кода на предыдущий SHA (без пересборки); схему НЕ трогает
deploy-auto --restore-db    # восстановление БД из последнего дампа (destructive, TTY-подтверждение)
deploy-auto --status        # read-only: релизы, образы, статус миграций, бэкапы, диск
deploy-auto --no-prune      # без чистки образов/кэша (ротация бэкапов — всегда)
deploy-auto --cutover       # необратимый выкат с остановкой записи (протокол, см. ниже)
deploy-auto --cutover-revert # откат незавершённого cutover, пока граница не записана
```

### Receipt-backed request creation after an incomplete release

If Vehicle, Waste Removal, Mechanization or Service Request creation and its "Check creation"
action both return 500, find the API log line by the response's request ID. PostgreSQL error
`42P01` for `request_create_attempts` identifies a missing receipt table. Check the actual release
and migration journal with `deploy-auto --status`, then check the table through the portal database
connection with `SELECT to_regclass('public.request_create_attempts');`. Do not infer production
state from a local checkout.

The repair release must contain the numbered
[`0384_request_create_idempotency.sql`](../apps/api/drizzle/0384_request_create_idempotency.sql)
migration. A normal `deploy-auto` applies it before restarting the API; `--skip-migrate` cannot repair
this failure. Preserve browser drafts and their original attempt keys until the API returns a
reconciliation result, and check the request list before starting any new attempt. The migration is
additive, but its `10s` lock timeout can refuse a blocked window; inspect the blocker and rerun the
normal deploy rather than starting code against an unknown schema. If the table already exists,
diagnose the actual log error before changing the database.

**Client floor preflight (ADR 0226).** Right after the build every deploy compares the floor the
release requires (`REQUIRED_CLIENT_FLOOR` of the candidate image) with `MIN_CLIENT_CONTRACT` in
`prod.env` and refuses before any change if the API would not start with it. What the refusal says
and what to run — [Client floor preflight and the raise to 7](#client-floor-preflight-and-the-raise-to-7-adr-0226).

**Git-поток:** деплоится только ветка **main**; перед деплоем код должен быть в `origin/main`
(скрипт откажет при ветке ≠ main или `HEAD ≠ origin/main` → `git checkout main` + push). Коммит,
который привёз миграцию выпуска, сразу после пуша помечается тегом — см. «Тег выпуска» ниже.

**Обновление самого скрипта:** `deploy-auto` стоит симлинком в рабочее дерево и пуллит сам
себя, поэтому после pull он перезапускается новой версией и продолжает деплой ею — правки в
`deploy/deploy-auto.sh` вступают в силу тем же деплоем. Без перезапуска запущенный bash дочитывал
бы старый файл через открытый дескриптор (git обновляет файл заменой inode), и деплой, привёзший
новый шаг, шёл бы по предыдущей версии — молча, без единой ошибки в выводе.

**Бэкапы (keep-2):** перед накатом миграций — `pg_dump -Fc` в
`/var/lib/technic/deploy/db-backups` (2 последних `<utc>-<sha>.dump` + `.meta`, плюс 1
аварийный `prerestore-*`); снимок `prod.env`+CA+vhost в `config-backups` (2 последних).
Ротация идёт всегда, даже при `--no-prune`. Бэкапы содержат ПДн/секреты — каталоги 700/600.

The dump's `.meta` records the exact set of applied migrations (`migrations_count`,
`migrations_sha256`, and `migration=` lines), which the restore gates verify. A neighboring
`<dump>.pin` excludes the pre-migration cutover dump from keep-2 rotation. Keep the pin during an
active cutover and after requesting PITR until the restored journal, image and host state agree.
The neighboring `<dump>.release.state` and `<dump>.schema-floor.state` files are captured **after**
the floor append. For PITR to before the cutover, use the exact pre-window `release.state` and
`schema-floor.state` in the earlier `config-backups` snapshot instead.

**Откат:** `--previous` возвращает прошлый код без пересборки, но схему НЕ откатывает.
После применения новых миграций `restore_gate` отклоняет предмиграционный дамп: `pg_restore --clean`
не удаляет объекты, созданные позже дампа. Согласованный откат схемы — **Yandex Managed PG PITR**
к состоянию до миграций вместе с подходящим образом кода. Отсюда
правило: **миграции backwards-compatible** — после применённых миграций/`up -d` скрипт
авто-отката кода НЕ делает.

**Limit of code-only `--previous` (found by the R1 window rehearsal, 13.10.2026).** The old image
refuses to START on a schema newer than itself: `assertMigrationsApplied`
(`apps/api/src/db/migration-check.ts`) throws «База новее кода» when `_migrations` holds names the
image does not carry, and there is no bypass. So after any release that carried migrations a
code-only `--previous` brings up a container that cannot boot, and so does a restart of the old API
container between the migrate step and `up -d`. Backwards-compatible migrations make the old code
SAFE while it keeps serving through the window; they do not make it bootable. After new migrations,
the rollback needs PITR to the pre-migration state and an image matching that state; the
pre-migration `--restore-db` dump fails `restore_gate` check 3.

**Гейты отката (протокол выката §4–§5).** Оба разрушительных режима теперь fail-closed и молча не
проходят:

- **нет или повреждён `/var/lib/technic/deploy/schema-floor.state`** — `--previous` и `--restore-db`
  отказывают целиком. Файл заводится **однократно** обычным деплоем и дальше только дополняется,
  поэтому его отсутствие означает потерю границы, а не «границ не было». Чинится восстановлением из
  снимка конфига (`config-backups/config-*.tar.gz`, файлы лежат в корне архива), а не
  переинициализацией — её нет ни под каким флагом;
- **`--previous` ниже границы** — если целевой образ не содержит какой-то миграции из `floors`,
  откат отклоняется навсегда: этот код не умеет жить с такой схемой;
- **`--restore-db`** принимает только дамп, чей состав миграций **в точности равен** составу
  целевого образа, содержит все границы и не старше текущей схемы. Дамп без `.meta` (снят версией
  скрипта до протокола) не принимается вовсе — для него остаётся PITR.

Текущее состояние обоих файлов показывает `deploy-auto --status` (строки `cutover` и `схема`).

**Отметки перехода к заморозке склада** (план чеков на автозапчасти, Р27/Р28). Рядом с
`release.state` лежат ещё три файла состояния, и все три ведёт сам скрипт:

- `last_healthy.sha` — SHA последнего релиза, чей health был **зелёным**. Пишется в каждом месте,
  где переставляется `:latest` (обычный выкат, `--previous`, `--cutover`), и отвечает на вопрос, на
  который `release.state` не отвечает: тот записывается после `up -d`, но **до** health, то есть
  знает «что запущено», а не «что оказалось здоровым»;
- `freeze.transition` и `freeze.done` — переход к безмиграционному выпуску «Заморозка» начат и
  завершён. Обе сверяются с журналом миграций на каждом деплое, поэтому PITR их не обманывает:
  отметка, которую журнал не подтверждает, снимается сама, а законное состояние восстанавливается
  само. Создавать их руками нельзя ни при каком отказе — отметка доказывает, что переход вёл скрипт
  при выполненном предусловии, а созданная руками доказывала бы только терпение создавшего.

В рабочем дереве им отвечают два файла, и оба снимаются **коммитом**, а не руками:
`deploy/no-new-migrations.marker` (выпуск объявлен безмиграционным — деплой откажет, если появилась
хоть одна неприменённая миграция или если каталог `apps/api/drizzle/` изменился с развёрнутой
ревизии; `--cutover` такому выпуску запрещён вовсе) и `deploy/requires-frozen-release.list` (имена
миграций, которым нужна уже развёрнутая и здоровая «Заморозка»; пока переход не завершён,
`--cutover` тоже отказывает). Маркер удаляет тот же коммит, который привозит миграции, — забыть
снять его невозможно по построению.

After a server move, the migration journal and the running images may survive while
`last_healthy.sha` and `freeze.done` do not. If the entire required set is already applied,
`deploy-auto` can reconstruct those marks only when `release.state` names a revision containing the
set, all three running images match both that revision's tags and `:latest`, and the current API
passes its readiness check. A missing tag, mismatched image, or failed health keeps the R28 refusal;
inspect the copied state and running release before retrying. Never create either mark by hand.

### Portal cookie session (ADR 0261, stages 1s + 1a + 1b): rollback and smoke

Stages 1s (the table `portal_sessions`, migration 0441) and 1a (the code) go in ONE deploy, so that
deploy brings a migration. Neither a code-only `--previous` (the image before 1s refuses to start on
the newer schema, see «Limit of code-only `--previous`») nor `--previous --restore-db` (check 3 of
`restore_gate` refuses the pre-migration dump once the migration is applied) works. Two exits.

**Precondition of exit (a), checked twice: before the push and right before `deploy-auto`.**
`--previous` returns to the image deployed before, so a second migration brought by the same deploy
would stay in `_migrations` and the old image would still refuse to start. The command must list
exactly `apps/api/drizzle/0441_portal_sessions.sql`:

```bash
git diff --name-only <deployed>..<candidate> -- apps/api/drizzle
```

`<deployed>` is the `buildId` of `https://auto.su10.ru/version.json` (or what `deploy-auto --status`
shows), `<candidate>` is the tip of origin/main, because `deploy-auto` deploys only that tip. Run it
again right before the deploy: other streams may have pushed migrations after ours. If it fails
then, exit (a) is gone — deploy anyway, accepting that the rollback is PITR alone, or hold the
deploy and let the owner decide.

**(a) Tear down the one migration by hand, then `deploy-auto --previous`.** It loses only the cookie
sessions. The same deploy carries the nginx 1.30.8 web image (ADR 0260) unless that went earlier;
rolling back rolls it back too, which is harmless. A fault right after the deploy has to be told
apart: nginx shows as static files, headers or the maintenance stub, the cookie session as 401 or
403 on API calls.

1. Stop the services that use the table (`--previous` starts them again on the old image), and open
   `psql` through `db-tools` with the migration URL, the owner of the table:

   ```bash
   docker compose -p technic stop technic-api technic-worker
   docker compose -f deploy/docker-compose.yml -p technic run --rm db-tools sh -c \
     'psql "${DATABASE_MIGRATION_URL:-$DATABASE_URL}"'
   ```

2. Run this transaction. `SET LOCAL lock_timeout` is there because `DROP TABLE` removes the foreign
   key's triggers on `users` and takes ACCESS EXCLUSIVE on it: a stuck attempt ends after 10 s
   instead of hanging. The `DO` block raises unless exactly one journal row was deleted, and an
   error leaves the transaction aborted, so `COMMIT` then rolls everything back.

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

3. `deploy-auto --previous`.

Tabs already on the new client meet an older server: every request is a 401 and the exchange
answers 404, which the new client reads as «the server is older than this client» and reloads once
(a `sessionStorage` flag guards against a loop) into the old client. The old client continues on its
refresh cookie, unless the last login or exchange is older than `REFRESH_TOKEN_TTL_SECONDS`
(14 days), because the 1a client never rotates that cookie.

The reloaded old client starts with `POST /auth/refresh`, and the old server has no 30 s rule: a
refresh token rotated once is revoked, and presenting it again is reuse, which revokes the family.
Several tabs of one browser that reload at the same moment all present the same token; the first
rotates it, the others get a 401 and the family is gone, so that person signs in again. The web
spreads the reloads over a random 0–10 s to make this rare, not impossible. What remains is one
extra sign-in for a person who had several portal tabs open in one browser when the rollback
happened; no data is lost. Expect a few such reports after a rollback and answer them with «sign in
again».

**(b) PITR to before the migrations.** It loses every write made since the deploy.

No file in `apps/api/teardown/` exists for this on purpose: `deploy-auto` takes a teardown in the
image for an irreversible migration and refuses the ordinary path until the cutover protocol is
followed, which is the wrong treatment for an additive table.

From stage 1b on, a code-only `--previous` works only for a deploy that brings no migration at all;
the 1b and 1c deploys check that `git diff --name-only <deployed>..<candidate> -- apps/api/drizzle`
is empty first.

**Deploy smoke, right after the 1a deploy.** With the cookie session every unsafe request of the
portal passes the exact `Origin` check, so a `PUBLIC_ORIGIN` that drifted from the address people
open (a server move) now refuses EVERY write, not only reload. The refresh route runs that check
before it reads any credential, so this answers without a session:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://auto.su10.ru/api/v1/auth/refresh \
  -H 'Origin: https://auto.su10.ru'
```

`401` is right. `403` is wrong: repeat it without `-o /dev/null`, and a body with
`"code":"origin_mismatch"` means `PUBLIC_ORIGIN` no longer equals the address people open — fix it as
in «Reload throws the user to the login form (`PUBLIC_ORIGIN`)». Write the `Origin` as a literal,
the address people open, and never read it from `PUBLIC_ORIGIN`, or the check compares the value
with itself.

#### Stage 1b: the deploy order, the smoke and the rollback

Stage 1b retires the old path (ADR 0261, decision 10): the server refuses `Authorization: Bearer`,
`POST /auth/refresh` always answers 401, login and change-password create only the portal session,
the exchange consumes a refresh token instead of rotating it, logout of a live session needs the
CSRF header, and `REQUIRED_CLIENT_FLOOR` is 9. It brings **no migration**:
`refresh_sessions.replaced_by` is a bare uuid, and the table of sessions has existed since 1s. That
is what keeps its rollback code-only.

**The order is fixed, and each step is verified before the next.** The owner decided on 10.12.2026
to raise the floor FIRST, on the running 1a, before anything of 1b is pushed.

1. **The floor, on the running 1a release.** 1a already serves the contract-9 bundle, so the floor
   may be raised to 9 now. The tabs that still run the Bearer client get 426 on their next domain
   request and reload into the cookie client:

   ```bash
   deploy-auto --client-floor              # shows the floor (8) and the served contract (9)
   deploy-auto --client-floor=9
   ```

   The command prints its own three-line check. Confirm it by hand: a request that carries the old
   contract to a domain route must answer `426` (the contract header is read before any credential):

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' https://auto.su10.ru/api/v1/auth/me \
     -H 'X-Client-Contract: 8'
   ```

   **What this step takes away from the code.** Once `prod.env` holds `MIN_CLIENT_CONTRACT=9`, the
   floor preflight of every later deploy passes without a word, so the refusal that names the «no
   migrations» precondition next to the floor command (`REQUIRED_CLIENT_FLOOR_REASON`) reaches only
   an environment whose floor is still below 9. From here on nothing in the code guards that
   precondition: steps 2 and 4 and the hold of step 3 do.

2. **The diff of migrations is empty.** With `<deployed>` the `buildId` of
   `https://auto.su10.ru/version.json` and `<1b sha>` the commit about to be pushed:

   ```bash
   git diff --name-only <deployed>..<1b sha> -- apps/api/drizzle
   ```

   It must print nothing. A migration in the diff means the 1b deploy would no longer be undoable by
   a code-only `--previous` (the old image refuses to start on a newer schema, see «Limit of
   code-only `--previous`»). Then 1b does not go yet: first deploy the release that brings those
   migrations (an ordinary `deploy-auto` of the tip of origin/main BEFORE 1b is pushed; its preflight
   passes, because the floor is already 9), and run this step again against the new `buildId`. On
   10.12.2026 the diff is not empty: origin/main carries migration 0442 of waves B+C over the
   production commit 6460ad06. Do not push 1b past a migration without the owner's decision.

3. **Push 1b.** `deploy-auto` deploys only the tip of origin/main, so from the push until the 1b
   deploy nobody deploys origin/main except as the 1b deploy itself: any deploy of the tip IS the 1b
   deploy, and it would skip step 4. A hold in the task journal («Ждёт») enforces it; read it before
   any deploy.

4. **The 1b deploy, right after the push, in one window.** First action, again: the same
   `git diff --name-only <deployed>..<candidate> -- apps/api/drizzle`, now with `<candidate>` the tip
   of origin/main, which is what `deploy-auto` deploys. If the diff is not empty, stop: the rollback
   of this deploy would be PITR alone, and that is the owner's call. If it is empty, run
   `deploy-auto`. The preflight passes (required 9, `MIN_CLIENT_CONTRACT=9`), and there are no
   migrations.

5. **The smoke** below.

**Smoke after the deploy** (without secrets, `Origin` written as a literal, never read from
`PUBLIC_ORIGIN`). Each check below tells 1b from 1a: a plain 401 on refresh or on Bearer is also
what 1a answers, so the checks read the cookie and the code, and the first one proves which
build is serving.

```bash
# 0. The serving build is the 1b commit: buildId starts with its first 8 characters.
curl -s https://auto.su10.ru/version.json
# 1. 1b only: the retired refresh route answers 401 AND sends a clearing cookie. 1a answers 401
#    with no Set-Cookie when the request carries no refresh cookie, so an empty result means 1a.
#    403 with "origin_mismatch" is the drifted PUBLIC_ORIGIN of «Reload throws the user to the
#    login form».
curl -si -X POST https://auto.su10.ru/api/v1/auth/refresh -H 'Origin: https://auto.su10.ru' \
  | grep -iE '^(HTTP/|set-cookie: refresh_token=)'
# 2. 403: a foreign Origin is refused before anything is read (the same on 1a).
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://auto.su10.ru/api/v1/auth/refresh \
  -H 'Origin: https://evil.example'
# 3. 1b only: an access token is no credential, and the code says so (`bearer_refused`, pinned by
#    the tests of the refusal). 1a answers 401 as well, with the code `unauthorized`. The contract
#    header is needed: without it the request counts as contract 1 and gets 426.
curl -s https://auto.su10.ru/api/v1/auth/me -H 'X-Client-Contract: 9' \
  -H 'Authorization: Bearer x' | grep -c '"code":"bearer_refused"'
```

Expected: check 1 prints `HTTP/… 401` and a `set-cookie: refresh_token=;` line (an emptied value
and an expired date); check 3 prints `1`.

The last check is by hand in a browser: sign in and look at the cookies. Login must set
`__Host-technic_session` and `__Host-technic_csrf`, a `refresh_token` that only CLEARS (an empty value
and an expired date: the server never issues a refresh token any more, and clears whatever the
browser still holds, so that an older account's token cannot be exchanged by the next 401), and the
answer body is the user alone, without `accessToken`. `deploy-auto` prints the 401 probe of check 1
itself right after the external health check.

**Rollback 1b → 1a is code-only: `deploy-auto --previous`.** It needs nothing else and signs nobody
out, because 1a reads the same sessions: a person who signed in after 1b holds a session cookie,
which 1a accepts, and the cookie client never asks 1a for a refresh token. It restores the Bearer
guard and the refresh rotation for tabs that could still use them, and none can: the floor stays at
9. It works only while the diff of `apps/api/drizzle` between the deployed commit and the previous
one is empty — that was the precondition above. Raising the floor to 9 is not undone by it and does
not need to be: the 1a client is the contract-9 client. Going further back, to the release before
1a, is not code-only (see the rollback above).

**Past 1a after 1b: avoid.** Everyone who signed in since 1b has no refresh token, and the release
before 1a reads only Bearer: they all sign in again.

**What a refresh token left from before 1b can still do.** Three paths still touch it, none of them
issues anything. The exchange: a browser that did not visit during 1a trades its cookie for a session
once, and the token is spent. A sign-in of the same account in that browser consumes the live token
too. Logout follows the family's `replaced_by` to the sessions exchanged from it, which is how the
victim's own logout ends a session that a thief obtained by exchanging a stolen token. Unused tokens
expire within 14 days of the last rotation; stage 1c, no earlier than 14 days after this deploy,
removes the exchange and the other two paths with it, so after 1c that logout no longer ends such a session
(ADR 0261, decision 10, the 1c bullet).

#### Calling an API route by hand (since stage 1b)

An access token is no credential any more: `curl -H "Authorization: Bearer …"` answers 401
`bearer_refused`, so no operator command may use it. A route called by hand takes what a browser
sends:

- the session cookie, `__Host-technic_session` in production (`technic_session` elsewhere), taken
  from a browser that is signed in as an account holding the right the route checks: DevTools,
  Application, Cookies. It is httpOnly: the cookie table shows it, `document.cookie` does not;
- `X-Client-Contract: 9`, because a request without the header counts as contract 1 and gets 426;
- for an unsafe request (POST, PATCH, PUT, DELETE) also the CSRF cookie `__Host-technic_csrf` and
  its value again in the header `X-CSRF-Token`, plus `Origin: https://auto.su10.ru` written as a
  literal. A read needs none of the three.

```bash
read -rs SESSION   # paste the cookie value; -s keeps it off the screen and out of the history
curl -s -H 'X-Client-Contract: 9' --cookie "__Host-technic_session=$SESSION" \
  https://auto.su10.ru/api/v1/auth/me
```

The session cookie is a credential worth the account's password for as long as the session lives:
never paste a value into a document, a ticket, a chat or the repository. Signing out in that browser
ends the session and the copied value with it.

### su10 group sync (ADR 0266)

**What switches it on.** Five variables in `prod.env`, all or none: `OIDC_ISSUER`, `KC_ADMIN_API`,
`KC_ADMIN_CLIENT_ID`, `KC_ADMIN_CLIENT_SECRET`, `KC_ACCESS_GROUP` (and optionally
`KC_ACCESS_SYNC_INTERVAL_SEC`, default 300, floor 10). `.env.example` lists the names without values;
the secret lives only in `prod.env`. With none of the four `KC_*` set the sync is off and the portal
behaves as before. With some but not all set, `technic-api` **does not start** and says which names
are missing («Сверка группы доступа su10 включается целиком или не включается вовсе: заполните …»):
half a configuration would run a sync that reads nothing and tell nobody. The migrations `0446` and
`0447` ship ahead of the use and are additive; the previous release keeps working on them.

**What it does.** At API start and every `KC_ACCESS_SYNC_INTERVAL_SEC` the API reads the whole access
group through the Admin API, then applies it: people nobody has seen become requests in the tab
«Заявки на доступ», a member whose address matches exactly one active account is linked to it, links
of people who left the group (or were disabled) are revoked together with their sessions and their
password sign-in, and unseen requests of people who left are withdrawn. The tab's button «Проверить
доступы» runs the same pass at once. The pass is skipped while maintenance mode is on.

**Log lines** (`docker compose -p technic logs technic-api`):

- «Сверка группы доступа su10» with the counts `created`, `linked`, `updated`, `withdrawn`, `revoked`,
  `restored`, `conflicts`, `held` — one per pass, every five minutes. A quiet group is all zeros.
- «Сверка группы доступа su10 выключена: KC_* не заданы» — once at start, when the sync is off.
- «Сверка группы доступа su10 не выполнена» (warning) with the error's `code` and `message` — the read
  failed and the pass changed nothing; the next turn tries again. The text names the step and the HTTP
  status and never a body.
- «Сверка su10: отзыв доступа придержан до решения администратора» (warning) with `held`, `live` and
  `reason` — the brake held a pass (below).
- «Сверка su10: сбой на одной записи, проход продолжается» (warning) with `phase`, the ids and the
  database's `code` and `constraint` — one account or one phase failed and the pass went on; a line
  that repeats every pass names a row to look at.
- «Сверка su10: участники группы без UUID пропущены» (warning) — Keycloak returned members whose id is
  not a UUID; they cannot be linked.

**The two answers of «Проверить доступы».**

| Answer                          | Meaning and what to do                                                                                                                                                                                                                                                  |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 409 `kc_sync_unavailable`       | The sync group is not configured on this server. Nothing is wrong with the portal: the tab still lists what is there.                                                                                                                                                  |
| 503 `kc_sync_failed` + a text   | Keycloak could not be read, and nothing was changed. «HTTP 401/403» — the secret is wrong, or the service client lost `view-users`; «группа не найдена» — `KC_ACCESS_GROUP` is not the exact name of a group; «адрес выдачи токенов» — discovery failed (the network, the `edge` network of ADR 0266 stage 3). |

While any link of the issuer is held, the cleanup of requests is suspended on every pass, not only
on the one that held.

Two more things can go wrong, and neither is Keycloak's fault:

- 503 `kc_sync_failed` with «Проход выполнен не полностью: сбоев N (…)» — Keycloak was read, the pass
  ran, but N accounts or phases failed (the text names the phases); everything else WAS applied. The
  log has one «Сверка su10: сбой на одной записи, проход продолжается» line per failure, with the
  ids and the database's `code` and `constraint`. Such a pass is not remembered as successful, so
  pressing the button again runs it again; the loop reports it as «Сверка группы доступа su10 не
  выполнена».
- A plain 500 on the button, or «Сверка группы доступа su10 не выполнена» with a PostgreSQL `code`
  and no `HTTP …` in it — a database problem (the portal's own), not a Keycloak one. Look at the
  database, not at the realm.

A second call within 15 s, and a call made while a run is in flight, are answered from that run
without a second round to Keycloak; the same goes for a failure.

**The brake banner.** A pass that would newly revoke more than five links and more than 20 % of the
live ones, or that reads a group with no enabled member while links exist, revokes nothing: it holds
those links, and the tab «Заявки на доступ» shows a banner naming them. This is what a re-created or
emptied group looks like, and applying it would close every linked employee's password at once.

- **Check the group in su10 first** (`/manage` → «Пользователи и доступы»). Was it re-created, or did
  somebody remove the people on purpose?
- «Применить отзыв» first reads the group again, then revokes the held links whose person is still
  absent from it, with their sessions (audit `sso.revoke`, `via` `hold_apply`), and releases the rest
  of the hold. A failed read applies nothing and answers 503 `kc_sync_failed`; a pass running at that
  moment answers 409 `kc_sync_busy` — press again in a minute. «Отклонить» keeps the links unrevoked
  until their membership changes again (audit `sso.hold_dismiss`). Either way later passes already
  act on everybody outside the held set.
- Not in the tab? `psql "$DATABASE_URL" -c "select l.user_id, h.reason, h.state, h.held_at from identity_revocation_holds h join identity_links l on l.id = h.link_id order by h.held_at;"`.

**A person cannot sign in by password.** Two refusals are this feature's:

- 403 `sso_access_revoked` — «Доступ отозван в едином входе — обратитесь к администратору». The person
  is linked and su10 revoked their access. Get them back into the group (the next pass lifts the
  mark), or press «Снять блокировку единого входа» on their card (below).
- 403 `temporary_password_expired` — «Временный пароль истёк …». The account was created from a request
  and nobody changed the 14-day temporary password. «Сбросить пароль» in «Пользователи» issues one
  that does not expire.

**Unlinking** (also «Снять блокировку единого входа», owner decision D13): the button «Отвязать» on the
card, or `DELETE /api/v1/users/<id>/identity` (users.manage, with CSRF). It removes the link, ends the
account's sessions and returns the request to «Ожидают» with a block, so the sync does not link it by
e-mail again; the account is password-only afterwards and cannot be revoked again. It is audited as
`sso.unlink`, and `wasRevoked: true` in its metadata marks the case that the SSO administrator must
be told about — a person su10 revoked got their password back.

```bash
# Links, requests and holds at a glance
psql "$DATABASE_URL" -c "select (select count(*) from identity_links) as links, (select count(*) from identity_links where access_revoked_at is not null) as revoked, (select count(*) from identity_requests where status = 'pending' and in_group) as pending, (select count(*) from identity_revocation_holds where state = 'held') as held;"
# Who was unlinked after being revoked, and when
psql "$DATABASE_URL" -c "select created_at, entity_id from audit_log where action = 'sso.unlink' and metadata->>'wasRevoked' = 'true' order by created_at desc limit 20;"
```

**Turning it off** (the rollback of su10, plan section 7): unset the `KC_*` variables and recreate
`technic-api`. The revocation marks then stop counting — password sign-in ignores them and the card
hides them — so linked employees sign in by password again. People created from a request need a
password reset first if their temporary password expired. Nothing to roll back on the su10 side.

### su10 sign-in: deploy of stages 2 and 3 (ADR 0266)

Stages 2 and 3 ship together, with one release entry, **never before stage 1b is serving** (the
cookie session; ADR 0261). Stage 2 is the group sync above; stage 3 is the sign-in itself: the buttons
`/api/auth/oidc/login` and `/callback`, the su10 session with its recheck, the logout and the network
change below. Migrations `0446`–`0448` are additive: the previous release keeps working on them.

**What switches the sign-in on.** Six variables in `prod.env`, all or none: `OIDC_ISSUER`,
`OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`
(`https://auto.su10.ru/api/auth/oidc/callback`, on `PUBLIC_ORIGIN`), `OIDC_POST_LOGOUT_REDIRECT_URI`
(`https://auto.su10.ru/login`) and `SSO_ENCRYPTION_KEY` (32 random bytes in base64,
`openssl rand -base64 32`, generated on the server and never written anywhere else). Optional, with
defaults: `OIDC_SCOPES` («openid email profile»), `OIDC_ACCESS_ROLE` («access»), `OIDC_RECHECK_SEC`
(300), `OIDC_ACTIVITY_WINDOW_SEC` (1800), `OIDC_MAX_OFFLINE_SEC` (3600), `SSO_ENTRY_ORIGINS` (the
origin of the issuer). A half-set group, an address that is not absolute (and not https in
production), a redirect URI outside `PUBLIC_ORIGIN`, a key that is not 32 bytes: `technic-api` **does
not start** and names the variables. The group sync of stage 2 is a group of its own (above); either
works without the other.

**Before the variables: the shared nginx must not log the query.** The callback carries the
authorization `code`, `state` and `session_state` in its query, and the logout sends the `id_token`
as `id_token_hint` to `auth.su10.ru`. `infra-nginx` writes the image's `main` format, whose `$request`
keeps the query, until the format the su10 auth team prepared in their repository (their answer A6,
`.local/sso/auth-answers-a1-a9-2026-10-20.md`) is applied on the host; it covers every site behind
it. Whether it is applied is not recorded (22.12.2026), so look before writing `OIDC_*` into
`prod.env`:

```bash
# The effective main format. A line with "$request" (or $request_uri / $args) means: not applied yet.
docker exec infra-nginx nginx -T 2>/dev/null | grep -A3 -E 'log_format +main'
```

Not applied: apply the auth team's `nginx.conf` change, `docker exec infra-nginx nginx -t`, then
`docker exec infra-nginx nginx -s reload`. Never add a `log_format main` to `technic.conf`: it is a
fragment of the shared `http` block, and a second `main` stops nginx for every site. After the first
su10 sign-in, `docker logs infra-nginx --since 15m 2>&1 | grep -c 'oidc/callback?'` must print `0`.
The web container's own nginx still logs the query — an accepted debt (ADR 0266 decision 24).

**The preflight.** `deploy-auto` asks the candidate image for the same verdict before it changes
anything, next to the client-floor preflight, and stops the deploy on a refusal:

```bash
TAG=<sha> docker compose -f deploy/docker-compose.yml -p technic run --rm -T migrate \
  pnpm --silent --filter @technic/api check:sso-config
```

It prints variable NAMES and what is wrong with them — never a value — and ends with
`sso-config pass` (exit 0) or `sso-config refused` (exit 3). It judges the shape only; it does not
call Keycloak.

**The window step: the `internal` network gets a pinned subnet.** From this release `technic-api` is
on two networks, and `TRUST_PROXY` is the subnet of `internal` (default `10.77.0.0/24`, variable
`INTERNAL_SUBNET`) — the same value pins the network (`ipam`) and tells the API whom to believe and
whom to let reach `/metrics`, `/health/*` and `/internal/*`. An existing network is not re-addressed
by `up`; it is recreated once, with the portal stopped. **`deploy-auto` guards this itself:** before
the dump and the migrations it finds the network by its compose labels and refuses the deploy — with
the instruction below printed — unless the network is absent or lives on the subnet the release pins
(`INTERNAL_SUBNET`, as compose renders it). Without the guard `up` would keep the old network and the
API would start healthy on addresses it does not trust.

```bash
# 0. The default subnet must not overlap a network of the host. A line printed here that contains
#    10.77.0. means «choose another»: put INTERNAL_SUBNET=<cidr> into deploy/.env (not committed,
#    read by every compose call from that directory) before step 1.
docker network ls -q | xargs docker network inspect \
  --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}' | grep -F '10.77.0.'
# 1. In the announced window (deploy-auto --maintenance=on), take the portal down. `down` removes the
#    containers and technic_internal; `edge` is external and stays.
docker compose -f deploy/docker-compose.yml -p technic down
docker network ls | grep technic_internal   # prints nothing
# 2. Deploy as usual: deploy-auto brings the stack up and creates the network with the pinned subnet.
docker network inspect technic_internal --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'  # 10.77.0.0/24
```

**Discovery from inside the container** (the portal and Keycloak are one host, reached through the
`edge` network and the front nginx; no `extra_hosts`, no internal issuer):

```bash
docker exec technic-api node -e "fetch(process.env.OIDC_ISSUER+'/.well-known/openid-configuration').then(r=>{console.log(r.status);process.exit(r.status===200?0:1)}).catch(e=>{console.error(e.message);process.exit(1)})"
```

Expected `200`. Anything else: the API is not on `edge` (`docker inspect technic-api` lists both
networks), or the issuer is wrong. An API that cannot reach it still starts — the button stays off.

**Smoke after the deploy** (no secrets; `<N>` is the serving client contract, `deploy-auto
--client-floor` prints it):

```bash
# 1. The settings the login screen reads: "enabled":true once discovery has been reached.
curl -s https://auto.su10.ru/api/v1/auth/sso -H 'X-Client-Contract: <N>'
# 2. The entry answers 302 to the realm with PKCE S256, and sets one state cookie.
curl -si 'https://auto.su10.ru/api/auth/oidc/login?returnUrl=/' \
  | grep -iE '^(HTTP/|location:|set-cookie: __Host-technic_oidc_)' | sed -E 's/(state|nonce|code_challenge)=[^&]*/\1=…/g'
#    Location starts with https://auth.su10.ru/realms/su10/protocol/openid-connect/auth and carries
#    code_challenge_method=S256.
# 3. An access token is still no credential (1b), and a foreign Origin is still refused.
curl -s https://auto.su10.ru/api/v1/auth/me -H 'X-Client-Contract: <N>' -H 'Authorization: Bearer x' \
  | grep -c '"code":"bearer_refused"'
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://auto.su10.ru/api/v1/auth/refresh \
  -H 'Origin: https://evil.example'
# 4. The service paths are closed to the rest of the shared host: from another container on edge.
docker run --rm --network edge curlimages/curl -s -o /dev/null -w '%{http_code}\n' http://technic-api:3000/metrics
docker run --rm --network edge curlimages/curl -s -o /dev/null -w '%{http_code}\n' http://technic-api:3000/health/live
# 5. The healthcheck of the container itself (loopback) still passes.
docker inspect --format '{{.State.Health.Status}}' technic-api
# 5b. deploy-auto already did this after `up`; by hand: the worker reaches /internal/* by the alias.
#     401 = reached the handler (no token sent); 403 = the wall, the worker is outside the subnet;
#     anything else = the alias does not resolve.
docker exec technic-worker node -e "fetch(process.env.INTERNAL_API_URL+'/internal/mail/schedules/due').then(r=>console.log(r.status)).catch(e=>console.log('network: '+e.message))"
# 6. Readiness carries the informational field: {"status":"ready","sso":"ok"}.
docker exec technic-api node -e "fetch('http://127.0.0.1:3000/health/ready').then(r=>r.text()).then(console.log)"
```

Expected: check 1 `enabled:true`; check 2 a 302 and one `__Host-technic_oidc_…` cookie; check 3 `1` and
`403`; check 4 both `403`; check 5 `healthy`; check 5b `401`; check 6 `"sso":"ok"`. Then the person-level smokes of
the plan (§7 item 5) in a browser.

**What the log and the readiness say.**

- «Единый вход: discovery недоступен, кнопка выключена до следующей попытки» (warning) — Keycloak could
  not be reached for discovery; the API keeps serving, password sign-in is untouched, `"sso":"unavailable"`
  in readiness, the next attempt follows the next request that needs it (at most one per 10 s).
- «Единый вход: Keycloak не отвечает, перепроверки приостановлены на минуту» (warning) — five failures
  in a row (network, the 5 s timeout, 5xx; never `invalid_grant` or a missing role) opened the breaker.
  Sessions are served on their last check until `OIDC_MAX_OFFLINE_SEC`; after it a request answers 503
  `sso_unavailable` and the portal offers «Войти по паролю портала». Nothing is revoked by an outage.
- «Единый вход: перепроверка сессии не удалась» (warning) with the session id and the reason — one
  recheck failed; the retry is paced at 30 s per session.
- Audit `sso.recheck_denied` (`reason`: `invalid_grant`, `no_access`, `subject_mismatch`,
  `invalid_token`, `undecryptable`) — a session was ended by the recheck; `sso.login` — a sign-in.

```bash
# su10 sessions at a glance: live ones, and how stale their last check is
psql "$DATABASE_URL" -c "select count(*) filter (where revoked_at is null and idle_expires_at > now()) as live, max(now() - kc_checked_at) filter (where revoked_at is null and idle_expires_at > now()) as stalest_check from portal_sessions where method = 'sso';"
```

**Rotating the secrets.** `OIDC_CLIENT_SECRET`: change it in `prod.env` and in Keycloak together and
recreate `technic-api`; until they agree the token endpoint answers `invalid_client`, which is neither
an answer about the session nor an outage — sessions are served until `OIDC_MAX_OFFLINE_SEC` and then 503. `SSO_ENCRYPTION_KEY`: a new key makes every stored token unreadable, so each su10 session ends at
its next recheck (audit `undecryptable`) and the people sign in through su10 again; password
sessions are untouched. Nobody loses data.

**Never run an old `technic-web` image against the new API.** The old `spa.conf` proxies
`http://technic-api:3000`, and since stage 3 that name has two addresses: `technic-web` is on `internal`
and `edge`, `technic-api` is on both, and Docker's DNS may answer with the `edge` one. The API then sees
the web container at an address outside the pinned subnet and stops believing its `X-Forwarded-For`:
every visitor becomes «the web container», so all the per-address limits (the password form's ten a
minute, registration) are shared by the whole portal — people are refused «too many attempts» without
having made any — and `/internal/*` reached through it is refused. The cause is a web image older than
this release, whatever the API's version; typical moments are `deploy-auto --previous`, a web-only
rollback and a `--cutover` revert.

- **Check:** `docker exec technic-web getent hosts technic-api` — an address inside the pinned subnet
  (`docker network inspect technic_internal`) is fine; an `edge` one is the case. Symptom in the log:
  `req.ip` of every request is the same address; `429` on `/auth/login` for people who tried once.
- **Fix:** run the web image of this release (or newer) together with whatever API image is serving:
  `TAG=<sha of this release> docker compose -f deploy/docker-compose.yml -p technic up -d --force-recreate technic-web`.
  The web image does not depend on the API's schema, so it is safe to keep it forward while the API is
  rolled back. The rollback of su10 (below) keeps the new web on purpose.
- **Only if the old web image must run** (an emergency, hours): widen `TRUST_PROXY` for the API to the
  `edge` subnet too — `docker network inspect edge` for its subnet, then in the compose environment
  `TRUST_PROXY=<internal subnet>,<edge subnet>` and recreate `technic-api`. That restores the client
  address and re-opens exactly the hole the pinned subnet closes (any container on `edge` can set
  `X-Forwarded-For`), so it is undone the moment the new web is back.

**Rollback of su10.** Unset the `OIDC_*` group (and `SSO_ENCRYPTION_KEY`, and the `KC_*` group) and
recreate `technic-api`: `docker compose -f deploy/docker-compose.yml -p technic up -d --force-recreate
technic-api`. su10 sessions then answer 401 `session_expired` (their rows are left alone), the login
entry answers `/login?sso_error=unavailable`, and password sign-in is exactly what it was. The
network change stays: it is harmless without the sign-in and rolling it back would repeat the window
step above. Nothing to roll back on the su10 side. A code-only `--previous` is NOT the rollback: the
migrations are not undone by it, and the old image refuses a newer schema (see «Limit of code-only
`--previous`»).

### A migration fails with `canceling statement due to lock timeout`

A migration that takes a strong lock on a live table (ACCESS EXCLUSIVE or SHARE ROW EXCLUSIVE; in
the R1 window: `users`, `service_requests`, `office_equipment`, `vehicle_request_assignments`,
`mech_requests`, `module_mail_event_settings`, `mailing_schedules`) opens with
`SET LOCAL lock_timeout = '10s'` (owner decision S-27). Without it a long transaction on the table
would make the migration wait, and every portal query on that table would queue behind it with no
error. With it the wait ends after 10 s, and the output of `deploy-auto` reads:

```text
→ применяю <file>.sql
Ошибка миграций: error: canceling statement due to lock timeout   (code 55P03)
ОШИБКА (deploy): миграция провалилась
миграции могли примениться частично. Сервисы работают на СТАРОМ коде (up -d не выполнялся).
```

**State.** The files before `<file>` are committed and stay (the runner commits each file in its own
transaction); `<file>` is rolled back whole and has no journal row; nothing was restarted, and the
old release keeps serving — every file of a window is self-contained, so the old code serves on any
prefix of it. The `--previous --restore-db` the failure message suggests is **not** needed here,
and once any file of the run is applied the restore gate refuses it anyway («текущая схема новее
дампа»): the schema rollback left is PITR. Until the rerun, do not restart `technic-api` or
`technic-worker` and do not run `--maintenance` or `--client-floor`: all of them recreate the API
on the old image, which refuses to boot on the newer schema (see «Limit of code-only `--previous`»
above).

**Find the blocker.** The migration has given up, but the blocker usually still holds its
transaction. Connect through `db-tools` and run both queries; the table is the one the header of
`<file>` names under «Lock timeout»:

```bash
docker compose -f deploy/docker-compose.yml -p technic run --rm db-tools sh -c \
  'psql "${DATABASE_MIGRATION_URL:-$DATABASE_URL}"'
```

```sql
-- Who holds a lock on the table (put the table name in the first line).
WITH t AS (SELECT 'service_requests'::regclass AS rel)
SELECT a.pid, a.usename, a.client_addr, a.state, now() - a.xact_start AS in_transaction_for,
       l.mode, left(a.query, 160) AS last_query
  FROM t
  JOIN pg_locks l ON l.relation = t.rel AND l.granted
  JOIN pg_stat_activity a ON a.pid = l.pid
 WHERE a.pid <> pg_backend_pid()
 ORDER BY a.xact_start;

-- Every transaction open longer than the timeout, whatever it holds.
SELECT pid, usename, client_addr, state, now() - xact_start AS in_transaction_for,
       left(query, 160) AS last_query
  FROM pg_stat_activity
 WHERE xact_start < now() - interval '10 seconds' AND pid <> pg_backend_pid()
 ORDER BY xact_start;
```

`last_query` reads `<insufficient privilege>` for sessions of another role unless the connecting role
may read all statistics; `pid`, `usename` and `in_transaction_for` are enough to decide.

**Then rerun the same `deploy-auto`.** It takes a fresh dump and continues from `<file>`. A stray
session (a forgotten `psql`, a report left `idle in transaction`) may be ended first with
`SELECT pg_terminate_backend(<pid>);`, which rolls back that session's transaction; a portal
connection that is merely busy is not terminated — wait for it. If the rerun fails on the same file
again with no long blocker in sight, the table has a steady stream of long reads: repeat at a quieter
hour.

### Тег выпуска (ADR 0191)

Тег `v<версия>` — аннотированный, на коммите, который **привёз миграцию выпуска**
(`apps/api/drizzle/NNNN_releases_*.sql`), а не на выкаченном. Ставит и пушит его тот, кто пушит
коммит выпуска в `origin/main`, — сразу после пуша, до всякого выката. Тег значит «выпуск собран»;
что выкачено, показывает `deploy-auto --status`. Окно из нескольких выпусков — у каждого свой тег
на своём коммите; два выпуска одним коммитом — два тега на нём. Правила —
[ADR 0191](adr/0191-version-numbering.md), раздел «Поправка 25.09.2026».

```bash
git push origin main
pnpm check:version                  # «Выпуск X не помечен тегом vX; его место — <sha>, …»
git log --diff-filter=A --format=%H -- apps/api/drizzle/NNNN_releases_x.sql | tail -1   # тот же <sha>
git tag -a v<версия> <sha> -m "Выпуск <версия>: коммит, который привёз NNNN_releases_x.sql (ADR 0191)"
git push origin v<версия>
pnpm check:version -- --tags --remote   # ошибок 0, «не запушен» для этого тега больше нет
```

Ошибка в теге **до** его пуша чинится локально: `git tag -d v<версия>` и повтор. Запушенный тег
молча не перевешивают: у тех, кто его уже забрал, `git fetch` старый тег не заменит, и
`--remote` покажет им расхождение как ошибку.

### Необратимый выкат (`--cutover`)

Режим для миграций, которые **меняют смысл данных** и потому не переживают «старый код на новой
схеме»: обычный деплой накатывает миграции до перезапуска, и старый код какое-то время пишет по
старым правилам. Нормативное описание — [протокол выката](schema-cutover-protocol.md); здесь только
команды. Параметры своего релиза (какая миграция, какой верификатор, какой teardown) даёт план этого
релиза.

Что обязано быть сделано **до** запуска:

1. **репетиция на копии базы** по чек-листу протокола §9 — без неё выкат не начинается;
2. в релизе ровно **одна** неприменённая миграция (§6): чужая рядом — отказ ещё до остановки
   сервисов, её выкатывают обычным деплоем первой;
3. релиз привёз `apps/api/teardown/<миграция>.sql` (обратная миграция) и
   `apps/api/teardown/<миграция>.sql.verify` (строка с командой-верификатором). Нет любого из них —
   отказ до остановки сервисов: без верификатора не проверить данные, без teardown невозможен откат.

```bash
deploy-auto --cutover        # pull → build → сверка бандла → стоп api/worker → дамп (закреплённый)
                             # → миграция → верификатор → ГРАНИЦА → up -d → health → архив состояния
deploy-auto --status         # где мы сейчас: строка cutover показывает фазу
```

Идёт всё **с остановкой записи**: `technic-api` и `technic-worker` лежат от дампа до подъёма,
снаружи это 502. `technic-web` остаётся поднятым намеренно — честная ошибка лучше белого экрана.

**Повтор безопасен и является штатным способом продолжить.** После любого обрыва (упал верификатор,
умер контейнер, Ctrl-C, разорвался ssh) повторный `deploy-auto --cutover` сверяет журнал миграций,
границу и фазу и пропускает сделанное. Продолжают **тем же коммитом**: чужой SHA — отказ.

Что делать по фазе, если что-то пошло не так:

| Phase | Action |
| --- | --- |
| `migrating` | Inspect the journal, then retry `--cutover` with the same candidate; a commit may precede the phase update. |
| `migrated`, narrow | Retry `--cutover`, or use `--cutover-revert` if the floor is absent. |
| `migrated`, wide | Retry `--cutover`; rollback after a committed migration requires PITR and a matching image. |
| `irreversible`, `done` | Retry `--cutover` for health, or deploy a forward fix on the new schema. |
| No active cutover | Use ordinary `deploy-auto`. |

**Health не подтвердился — выкат не заперт.** Схема уже новая, поэтому обычный `deploy-auto` с
исправленным кодом разрешён и ничего не обходит: он выкатывает следующий код на ту же схему и
закрывает состояние выката как `superseded`. Повтор `--cutover` прогоняет health заново.

**Narrow-window teardown is available only before the floor is recorded:**

```bash
deploy-auto --cutover-revert   # teardown релиза + возврат сервисов на прежний тег
```

This command requires phase `migrated`, an absent floor entry for the bundle migration, and an
empty `extras` field. It also checks that services are stopped, the applied set matches the
bundle, no unrelated migration is present, the pinned dump exists, and the candidate image is
available. After `irreversible`, use PITR or a forward repair.

**Wide-window rollback after a committed migration is an operator-managed PITR.** The pinned
pre-migration dump cannot be restored over the newer schema: `restore_gate` rejects it because
`pg_restore --clean` leaves new objects behind. `--previous --restore-db` is blocked while the
cutover is active. Before step 9, `release.state` still names the pre-window image as `current`;
`--previous` names an older image. Keep API and worker stopped. Restore the database to before the
window, compare its migration journal with the selected image, restore the exact pre-window
`release.state` and `schema-floor.state` from the config snapshot if changed, and reconcile
`last_healthy.sha`, `:latest`, `freeze.transition` and `freeze.done`. Those last three state files
are not in the config snapshot. The pinned dump's floor companion is post-floor and must not be
used as the pre-window floor. Restoring an exact old floor snapshot after PITR is distinct from
editing a floor by hand. Clear stale `cutover.state` and the dump pin only after these checks agree;
then start the matching image and verify health. See the [protocol §6](schema-cutover-protocol.md#6-бандл-одна-необратимая-на-выкат)
for the ordered checks.

**Граница совместимости** живёт в `/var/lib/technic/deploy/schema-floor.state` и переживает всё:
архивирование состояния выката, следующие релизы, перенос площадки (файл едет в снимке конфига).
Она и есть «ниже этой миграции откатываться нельзя» — см. «Гейты отката» выше. Руками файл не
правят.

**Teardown руками не запускают.** `pnpm --filter @technic/api db:cutover-down <миграция.sql>` не
проверяет ни фазы, ни границы — он снимает схему и запись журнала одной транзакцией и предназначен
`deploy-auto` и репетиции на копии базы. У человека для этого есть `--cutover-revert`.

### Режим технических работ (`--maintenance`)

Окно, в котором портал **закрыт объявлением**, а не выглядит сломанным. Отвечает на вопрос «открыт
ли портал вообще» и не заменяет ни `--cutover` (тот отвечает «можно ли откатиться»), ни гейт версии
клиента, ни заморозку модуля. Нормативное описание — [план режима](maintenance-mode-plan.md).

```bash
deploy-auto --maintenance          # состояние: три канала порознь, ничего не меняет
deploy-auto --maintenance=on --reason='Миграция схемы: перенос ездок' --until='2026-09-04T03:00Z'
deploy-auto --maintenance=off      # снять режим
```

Включение делает три вещи одной командой: кладёт объявление в
`/etc/technic-portal/maintenance/maintenance.json` (веб отдаёт его как `/maintenance.json`), ставит
в `prod.env` `MAINTENANCE_MODE=on` (гейт `api` отвечает `503 maintenance_mode`) и поднимает
`AUTH_EPOCH_SINCE`. **Since stage 1b of ADR 0261 the epoch acts on nothing** (decision 8): it used to
kill the issued access tokens, and since 1b no access token is a credential, while it never revoked
a cookie session. After the window people go on working **without a password and without a
captcha** because the cookie session lives in `portal_sessions` and outlasts the window; continuity
comes from that session, not from the epoch. `/auth/logout` stays outside the gate for good, so a
person can still leave during the window. The epoch is still raised for one reason: a rollback to 1a
(`deploy-auto --previous`) brings the Bearer guard back, and it must not revive tokens issued before
the window.

**Сквозь режим не проходит никто** — ни `admin`, ни именное полномочие. Запереть себя внутри
нельзя: выключатель живёт снаружи портала. Данные в окне проверяют доступом
`DATABASE_MAINTENANCE_URL` (`docker compose … run --rm`), а не входом в интерфейс.

#### Порядок работ в окне

1. **пол клиента поднят** до контракта раздаваемой сборки: `deploy-auto --client-floor` покажет оба
   числа. Иначе `--maintenance=on` откажет — заглушку рисует только новая сборка, и вкладки старее
   увидят в окне сетевые ошибки вместо объявления. Отказ снимается либо подъёмом пола
   (`deploy-auto --client-floor=N`), либо явным `--allow-old-clients`, и тогда команда громко
   печатает, что часть вкладок останется без объявления;
2. `deploy-auto --maintenance=on --reason='<что делаем>' --until='<когда>'` — портал закрыт;
3. **при необходимости** — `docker compose -p technic stop technic-worker`. Режим воркер **не
   гасит намеренно**: фоновые задачи гасятся своим порядком, остановкой контейнера в `--cutover`.
   Следствие принято осознанно — письма рассылок, ушедшие внутри окна, позовут человека в закрытый
   портал; если это не устраивает, воркер останавливают руками (и потом руками же поднимают:
   `docker compose -p technic start technic-worker`);
4. `deploy-auto --cutover` либо иная работа со схемой и данными;
5. проверка данных доступом `DATABASE_MAINTENANCE_URL` — в портал войти нельзя;
6. после подтверждённого health — `deploy-auto --maintenance=off`;
7. вкладки снимают заглушку сами по опросу файла, чистят кэш, перезапускают bootstrap и продолжают
   работу без входа.

`--reason` — **публичный текст**: он едет в `prod.env`, поэтому обрезается до 200 символов, а
`CR`/`LF` из него вычищаются (перевод строки разорвал бы файл окружения и уронил конфигурацию всего
сервиса). `--until` принимает ISO 8601 и вообще всё, что понимает `date -d`
(`--until='2026-09-04 06:30'` — местное время сервера), и нормализуется в UTC; неразобранное
значение — отказ до всякой правки.

#### Что печатают `--maintenance` и `--status`

Три канала **порознь**, а не общий `on`/`off`:

```
prod.env  : MAINTENANCE_MODE=on   AUTH_EPOCH_SINCE=1757000000
контейнер : MAINTENANCE_MODE=on            (фактическое окружение technic-api)
файл      : есть, until=2026-09-04T03:00:00Z, с 2026-09-03T22:10:05Z
состояние : режим ВКЛЮЧЁН целиком — портал закрыт, объявление раздаётся
```

**Расхождение любых двух строк — аварийное состояние, а не «включено»**, и команда называет его
прямо:

| Что видно                        | Что это значит                                                        | Что делать                            |
| -------------------------------- | --------------------------------------------------------------------- | ------------------------------------- |
| `prod.env=on`, `контейнер=off`   | `technic-api` не пересоздавали — портал ОТКРЫТ при закрытом на бумаге | повторить `--maintenance=on`          |
| `prod.env=off`, `контейнер=on`   | гейт живёт по старому окружению — портал закрыт при открытом на бумаге | повторить `--maintenance=off`         |
| `prod.env=off`, `файл=on`        | заглушка висит на работающем портале                                  | `--maintenance=off` (снимет файл)     |
| `prod.env=on`, `файл=off`        | гейт закрыт, а объявления нет: вкладка увидит ошибку, а не текст       | `--maintenance=on` (допишет файл)     |

Повтор `on` (или `off`) после обрыва **доводит состояние**: дописывает недостающее и не ломает
сделанного. Эпоху повторный `on` второй раз не поднимает, а начало окна (`startedAt`) не двигает.

**Ненулевой код возврата — это отказ, а не придирка.** Обе команды заканчиваются пробами исхода
(доменная ручка, обновление сессии, `/maintenance.json` у веба), и провал любой из них завершает
команду ошибкой. Состояние при этом остаётся ЗАКРЫТЫМ — объявление на месте, `prod.env` закрыт, —
потому что на закрытом портале заглушка честна, а снятая лжёт. Лечится починкой и повтором, а не
откатом. Частая причина отказа по третьей пробе — права каталога объявления: нужен `root:docker
0751`, при `0750` nginx (uid 101) не входит в каталог, отвечает 403 и проверку `-f` в `spa.conf`
проходит как «файла нет». Права каталога команда чинит сама при каждом запуске деплоя.

#### Чего команда не делает и почему

- **`AUTH_EPOCH_SINCE` не снимается при `off` и никогда не убывает.** Сними её вместе с режимом — и
  токены, выданные до окна, снова стали бы валидными: обнуление отменилось бы задним числом.
  Значение переживает и снятие режима, и восстановление базы. (Since stage 1b the epoch acts on
  nothing; the value stays until stage 1c removes the access-token code, and matters only after a
  rollback to 1a.);
- **`--restore-db` режим не возвращает**: он живёт в `prod.env`, а не в базе. Восстановленная база
  не притащит с собой чужое состояние портала — и это в пользу режима;
- **при активной фазе `cutover` (`migrating`, `migrated`, `irreversible`) команда отказывает**: там
  `api` остановлен протоколом намеренно, и пересоздание контейнера посадило бы код на схему,
  которой протокол его ещё не показывал. Портал в этих фазах и так закрыт — остановкой сервисов;
- обратная проверка мягче: `--cutover`, начатый при выключенном режиме, **предупреждает, но не
  отказывает** — окно бывает аварийным, и вторая дверь, которую придётся обходить, хуже, чем портал,
  закрывшийся без объявления;
- **журнала окон у режима нет** (`prod.env` хранит только текущее значение), и отчёта `deploy-auto`
  переключение не пишет. Что переход был, видно по времени пересоздания контейнера и по выводу
  самой команды.

#### Если что-то не так

| Симптом                                                          | Причина и что делать                                                                                                                     |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `нет каталога /etc/technic-portal/maintenance`                   | каталог заводит сам `deploy-auto` при запуске (`root:docker 0751`) — значит, не отработал `sudo` или каталог снесли. Завести: `sudo install -d -o root -g docker -m 0751 /etc/technic-portal/maintenance`, проверить маунт в `technic-web` |
| `веб не отдаёт /maintenance.json` после `on`                     | нет маунта `/etc/technic-portal/maintenance:/etc/nginx/maintenance:ro` или локации в `spa.conf`; проверьте также права: каталог `0751`, файл `0644` — при `0750`/`0640` nginx внутри контейнера получает `403`, а `403` заглушку у клиента не снимает |
| `гейт не отбивает доменную ручку` после `on`                     | контейнер не пересоздан или `prod.env` правили мимо команды — повторить `--maintenance=on`, посмотреть `logs technic-api`                  |
| `обновление сессии отбивается 503`                               | из-под гейта выпал `/auth/refresh` — режим выкинет всех на форму входа; разбирать до конца окна                                            |
| `--maintenance=off` отказывает «доменная ручка отвечает 503»     | гейт не снялся; объявление намеренно **не** снято. Починить `api` и повторить; если `api` заведомо здоров, а проба не выполняется — `sudo rm -f /etc/technic-portal/maintenance/maintenance.json` |
| `AUTH_EPOCH_SINCE опережает часы сервера`                        | разошлись часы площадки. Конфиг отвергает эпоху из будущего, `api` с ней не поднимется — чинить время, а не переменную                      |
| `--maintenance` отказывает «деплой уже выполняется»              | команда берёт тот же lock, что и деплой (иначе окно и выкат пересоздавали бы контейнеры наперегонки). Состояние режима видно и в `deploy-auto --status` — он lock не берёт |

### Ездки и точки маршрута: параметры выката (ADR 0108, миграции `0136` и `0146`)

Релиз, ради которого заводился `--cutover`: миграция `0136` переносит адреса, количество и контакты
с заявки на **ездку** и удаляет колонки-источники, то есть меняет смысл данных. Параметры, которые
протокол спрашивает у релиза:

| Параметр      | Значение                                                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| бандл         | одна миграция `0136`: три таблицы, `waybill_trips`, `issue_warnings`, бэкфил и запись выпуска (`seq 19`, версия `0.1.18.0108`) — всё в ней          |
| верификатор   | `apps/api/teardown/0136_route_trips.sql.verify` → `pnpm --filter @technic/api backfill:trips --check` (read-only, ненулевой код на любом нарушении) |
| teardown      | `apps/api/teardown/0136_route_trips.sql` — возвращает колонки заявки из **первой** ездки и снимает новые таблицы                                    |
| граница floor | `0136` — ниже неё откат запрещён навсегда                                                                                                           |

**Два предохранителя миграции стоят до первого изменения схемы, и разбирают их заранее** — выкат
идёт с остановкой записи, и разбираться по ходу означает держать портал лежащим:

- грузовая заявка **без строки деталей**: бэкфил ездок идёт от деталей, и такая заявка осталась бы
  без адресов вовсе;
- день линейного заказа, у объекта которого **нет ни наименования, ни адреса**: точке маршрута
  нечего записать адресом, а CHECK упал бы кодом `23514` без единого слова о том, у какого объекта
  дыра.

Оба запроса можно прогнать заранее на проде — они только читают. Остальные три предохранителя
сверяют числа после бэкфила (ездка на каждую строку деталей; две роли на грузовую строку состава и
одна на линейный день; строка `waybill_trips` на каждый талон грузовой заявки) и роняют транзакцию
целиком, ничего не оставляя.

**Миграция `0146` (порядок ролей внутри точки) в бандл выката не входит и войти не может**: протокол
§6 требует в релизе ровно одну неприменённую миграцию, а чужая рядом — отказ ещё до остановки
сервисов. Значит она выкатывается **отдельным обычным деплоем**, и у этого деплоя есть своё окно:
`ALTER TABLE … SET NOT NULL` накатывается **до** перезапуска API, а предыдущая версия кода про
колонку `position` не знает и на заведении роли получит отказ. Окно короткое (миграция → `up -d`),
но приходится оно ровно на сборку маршрутов, поэтому деплой ставят в нерабочее время и не
совмещают с чем-то ещё. Порядок обратный невозможен: `0146` правит таблицу, которую заводит `0136`.

После подъёма проверяют три вещи, и все три — на живых данных: карточка старой заявки открывается и
показывает одну ездку с прежними адресами и количеством; собранный до релиза маршрут показывает по
две точки на грузовую строку и по одной на линейный день; повторная печать ранее выданного листа
даёт **тот же** документ (он печатается из снимка и миграцией не трогается).

### Режим модуля истории назначения (заморозка записи, переключение чтения)

Два независимых переключателя в одной управляющей строке (`assignment_periods_control`, миграция
`0167`): **режим записи** — `normal` | `history_frozen` | `all_frozen` — и **режим чтения** —
`legacy` | `history`. Каждый переход пишется в `assignment_periods_mode_transitions`, журнал
физически неизменяем. Нормативное описание — [план периодов
назначения](assignment-periods-plan.md) §6 и §10; здесь только команды.

**HTTP-двери у этого пути нет и не будет.** Режим меняет отдельная команда со своим доступом:
`DATABASE_MAINTENANCE_URL`, а пока роль `technic_maintenance` не заведена — `DATABASE_MIGRATION_URL`.
Прикладной `DATABASE_URL` не используется даже как запасной: команда откажет, а не сделает молча.

```bash
# посмотреть режим (только читает; безопасно в любой момент)
docker compose -f deploy/docker-compose.yml -p technic --profile tools \
  run --rm assignment-mode status

# заморозить всю запись модуля перед необратимым выкатом
docker compose … run --rm assignment-mode set --write=all_frozen \
  --reason='<зачем>' --build=<sha образа>

# вернуть работу
docker compose … run --rm assignment-mode set --write=normal \
  --reason='окно закрыто' --build=<sha>

# журнал переходов
docker compose … run --rm assignment-mode log --limit=20
```

Эти команды — про **один** переход. Окно переключения чтения целиком проводит `assignment-cutover`
(ADR 0196), и порядок его шагов — в разделе «Переключение чтения на историю (cutover)» ниже.

`<sha образа>` — тег запущенного контейнера: `docker inspect -f '{{.Config.Image}}' technic-api`.
Умолчания у него нет намеренно: журнал читают через годы, и «переключили неизвестно чем» ничего не
доказывает. Причина обязательна, исполнитель — учётка портала, а не «system».

**За один вызов меняется что-то одно.** Дверь отвергает шаг, где двигаются оба режима сразу:
порядок выката — сначала полная заморозка, потом переключение чтения, потом разморозка. Слитые в
один шаг, они переключили бы чтение в тот же момент, когда открылись двери, то есть без drain.

**Прямой `history_frozen → normal` запрещён** (это не сбой команды): пока история была закрыта,
ручная выписка и смены двигали отменяемость бумаги. Путь один — `all_frozen`, полная revalidation,
затем `normal`.

**Что именно останавливает заморозка.** Пишущие двери портала режим читают — чтение `write_mode`
приехало предварительным релизом (подэтап 2a плана). Классов у дверей два:

- **`history_frozen`** (откат) закрывает всё, что пишет историю назначения или читает её ради
  бумаги: правку заявки и её срока, смену статуса, назначение и смену техники (в том числе
  коррекцией), запрос досрочного завершения, его визу и отзыв, применение недельной заявки,
  восстановление заявки из архива. Смены и ручная выписка ЭСМ-2 при этом **работают** — работа на
  площадке продолжается, история просто не меняется;
- **`all_frozen`** (cutover) закрывает и их: сохранение, удаление, подпись и снятие подписи смены
  плюс ручная выписка `on_demand` двигают множество листов и отменяемость бумаги уже после того, как
  прогон сверки увидел ноль расхождений.

Закрытая дверь отвечает `503` с кодом `assignment_mode_frozen` и текстом «модуль закрыт на запись».
Чтение карточек, журналов и кабинета водителя гейт не спрашивает вовсе — оно разрешено в любом
режиме. Двери самого модуля истории (команда машиниста, дверь ремонта, периодная коррекция) приедут
этапом 3 со своим гейтом класса `history`.

Заморозка — ещё и **drain**: команда меняет режим `UPDATE`'ом управляющей строки и потому дожидается
всех пишущих транзакций, начатых до неё (каждая держит эту строку `FOR SHARE` первым запросом).
Вернувшийся вызов означает, что старых писателей больше нет.

**Если режим застрял:**

| Что видно                                            | Что это и что делать                                                                                                                                 |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Административный путь не ходит прикладными кредами` | в окружении нет ни `DATABASE_MAINTENANCE_URL`, ни `DATABASE_MIGRATION_URL` — добавить в `prod.env` (или в отдельный `MAINTENANCE_ENV_FILE`)          |
| `URL СОВПАДАЕТ С ПРИКЛАДНЫМ` в строке `доступ`       | maintenance-переменная указывает на прикладную роль: читать можно, менять режим команда откажется. Завести `technic_maintenance` и задать свой URL   |
| `Дверь переходов не загружается`                     | контейнеру не хватает переменных приложения (дверь тянет общий конфиг). Запускать сервисом `assignment-mode` профиля tools, а не голым `tsx`         |
| `Режим уже такой`                                    | переход, ничего не меняющий, в журнал не пишется. Сверить `status` — возможно, окно уже открыто кем-то                                               |
| разморозка отклонена revalidation                    | остались заявки с непересчитанной готовностью: пересчёт идёт своей командой этапа 4, режим при этом остаётся `all_frozen` — это не тупик, а ожидание |
| портал лежит, а переключить нечем                    | это и есть аварийный вход: контейнер `assignment-mode` поднимается сам по себе, `technic-api` ему не нужен                                           |

**Руками управляющую строку не правят.** `UPDATE` мимо двери не проходит проверки перехода и не
оставляет записи в журнале — а журнал и есть доказательство «чем и когда разрешён переход»; дописать
его задним числом нельзя, правку и удаление отклоняет триггер.

### Разовый шаг: перенос истории в маршруты (ADR 0050)

Маршруты — рейс машины на дату между заявкой и путевым листом (ADR 0050) — выкатываются двумя
релизами, и между ними нужен ручной прогон. Порядок обязателен: миграция `0074` начинается
предохранителем и **прервёт деплой**, если история не перенесена (схема при этом не пострадает —
падение происходит до первого изменения).

```bash
# 1. Релиз с миграцией 0072 уже выкачен (таблицы рейсов, waybills.route_id nullable).
docker compose -p technic exec api pnpm backfill:routes --check   # отчёт, база не меняется
# 2. Разобрать блокирующие пункты отчёта:
#    · заявки сразу в нескольких действующих листах — аннулировать лишний бланк в журнале;
#    · заявка и на действующем листе без рейса, и уже в рейсе — аннулировать лист либо вынуть её.
docker compose -p technic exec api pnpm backfill:routes           # перенос: рейс на пару «машина + дата»
docker compose -p technic exec api pnpm backfill:routes --check   # «Листов без рейса: 0»
docker compose -p technic exec api pnpm backfill:routes --clear-orphan-drivers
#    ↑ обнуляет водителей в назначениях, где рейса не бывает (аренда, спецтехника): без этого
#      предохранитель миграции 0074 тоже не пропустит.
# 3. Только теперь деплой релиза с миграцией 0074 (NOT NULL, «один лист на рейс», снятие
#    старого UNIQUE, удаление driver_person_id у назначений).
```

Если релиз с `0074` уже в `main`, а перенос не сделан — деплойте `deploy-auto --skip-migrate`,
прогоните шаги выше и повторите обычный `deploy-auto`. Скрипт переноса идемпотентен: повторный
запуск ничего не дублирует.

### Role add-ons moved into assignable grants (ADR 0106) — finished

This replaces the one-off section «Перенос полномочий из надстроек роли»: the five expand/contract
steps of ADR 0106 §9 are complete, and there is nothing left to transfer or reconcile. Steps 1a–1d
shipped by 18.08.2026. Step 1e is a migration (`DROP TABLE user_role_addons`, then
`DROP TYPE role_addon`) that ships together with the removal of the dead readers `roleAddonsExpr` /
`addonsByUserIds`, of `backfill:grants` and of its db test: the transfer read the dropped table.

**Why 1e ships with an ordinary `deploy-auto`.** Migrations run before the restart, so during the
window the previous release keeps serving. Every release since 18.08.2026 contains step 1d
(`8e0d5874`): it neither reads nor writes `user_role_addons`, and its only remaining users of the
table are the dead readers and the CLI `backfill:grants`, which the server never calls. The
precondition is therefore just "the running release contains 1d", visible in `deploy-auto --status`.

**Rollback after 1e.**

| Rollback     | Safe   | Why                                                                      |
| ------------ | ------ | ------------------------------------------------------------------------ |
| `1e → 1d`    | yes    | version 1d neither reads nor writes the old table                        |
| **below 1d** | **no** | those versions read `user_role_addons`, which is gone; only PITR remains |

### Выкат полномочий в окне учётки (ADR 0119)

Полномочия выдаются прямо в карточке учётки — тем же решением, что рассматривает заявку на
регистрацию. Миграций фича не требует, но выкат ступенчатый, и порядок не переставляется:

| Шаг | Что везёт                                                                               | Расширяет доступ            |
| --- | --------------------------------------------------------------------------------------- | --------------------------- |
| 1d  | прекращение записи в `user_role_addons` (см. раздел выше)                               | нет                         |
| 1а  | `writeAuditTx` — журнал событий доступа пишется в транзакции и роняет операцию при сбое | нет                         |
| 1б  | сервер принимает `grants` в теле учётки, каталог отбирается ролью                       | нет: тела ещё никто не шлёт |
| 2   | портал: поле «Полномочия» вместо «Надстроек»                                            | да — это и есть фича        |

**Перед 1б обязателен preflight** — он отвечает на два вопроса по живым данным:

```bash
docker compose -f deploy/docker-compose.yml -p technic exec technic-api \
  pnpm --filter @technic/api check:grants-preflight
```

- **предел назначений.** Ненулевой код возврата означает одно: у кого-то назначений больше, чем
  `MAX_ASSIGNED_GRANTS`. Выкатывать в таком состоянии нельзя — карточка этого человека откроется
  в положении, из которого нельзя сохранить даже телефон. Лечится отзывом лишнего в реестре выдач
  либо поднятием константы новым релизом;
- **список держателей.** Ошибкой не считается, но его надо отдать администраторам до выката 1б:
  между 1б и 2 старый портал не сможет сменить роль тому, у кого от этой смены меняется действие
  назначения (400 «откройте карточку заново»). Такая правка в этом окне делается отзывом набора в
  реестре выдач и повторной выдачей после смены роли. Окно закрывается выкатом шага 2.

**Проверка после выката 2:** открыть карточку любой учётки с ролью, принимающей наборы, — поле
«Полномочия» показывает наборы, совместимые с ролью, а взведённые переводом ролей отмечены и
заблокированы. Если поле пришло заблокированным с сообщением о неполном списке — сервер не отдал
каталог целиком, и высказывание портал сознательно не отправляет; смотреть надо `GET /grants`, а не
форму.

### Старый набор исполнителя: любая правка отвечает 400 (справочники исполнителей, O16)

Что видно. Администратор открывает набор, собранный до решения O16
([ADR 0263](adr/0263-executor-directories-narrow-read.md)), и сохраняет в нём что угодно —
даже новое название, — а портал отвечает 400 «Набор «…»: право … нельзя выдать роли «Оператор
(внешний исполнитель)»: у модуля «…» нет фильтрации по её области …». Так бывает у набора, в котором
одновременно стоят роль «Оператор (внешний исполнитель)» (`operator`) и право модуля с запретом по
оси контрагента. Таких модулей четырнадцать, 52 права, из них 45 выдаются наборами: «Справочники»,
«Водители», «Путевые листы», «Механизация», «Орг.техника: справочник», «Гараж», «Кабинет водителя»,
«Показания техники», «Техобслуживание», «Архив и откаты», «Файлы», «Руководства», «Аналитика»,
«Администрирование». В четырёх модулях ось контрагента разрешена и права набора у исполнителя
действуют: «Вывоз мусора», «Заказ ТС», «Недельная заявка», «Орг.техника: заявки». Оба перечня берутся
из контрактов (`setPermissionsDroppedFor('operator')`, сгруппировано по `permissionModuleLabels`) и
закреплены тестом `grants-contracts.test.ts`.

Почему. Матрица «ось роли × модуль» проверяет при каждой правке сохранённый состав набора целиком
(барьер 3 в `checkComposition`), а не только то, что изменилось. Данные при выкате не правятся —
миграции набора нет, — поэтому такая пара остаётся в базе, пока её не уберут руками.

Что у исполнителя. Ничего не потеряно и ничего не открыто: сервер отбрасывает запрещённые матрицей
права набора при расчёте прав учётки (`setPermissionApplies`), и у держателя-исполнителя они не
действуют ни в сессии, ни в `can`, ни в рассылках. Права набора в четырёх разрешённых модулях у него
действуют как прежде. Сотрудники с тем же набором получают все его права.

Что делать. Правка проходит, только если одним сохранением устраняет пару «роль × запрещённое право».
Выбор зависит от того, кому набор нужен.

- **Набор нужен и сотрудникам, и исполнителям** (в нём есть права четырёх разрешённых модулей). Набор
  делят: (1) в каталоге полномочий создают копию для роли «Оператор (внешний исполнитель)» — в составе
  только права «Вывоза мусора», «Заказа ТС», «Недельной заявки» и «Орг.техника: заявки»; (2) копию
  выдают исполнителям, у которых был исходный набор (держатели — в его карточке); (3) в исходном
  наборе одним сохранением убирают роль «Оператор (внешний исполнитель)» из списка ролей. Порядок
  важен: роль снимают после выдачи копии, иначе исполнитель останется без прав этих четырёх модулей
  на время между шагами. Строки старых назначений у исполнителей остаются и ничего не дают — их снимают
  в реестре выдач.
- **Запрещённые права нужны только сотрудникам, а исполнителям набор не предназначался.** Роль
  «Оператор (внешний исполнитель)» убирают из списка ролей набора — это ничего не отнимает у исполнителя,
  кроме того, что у него и так не действовало.
- **Набор собирали ради исполнителей, а сотрудникам запрещённые права не нужны.** Убирают из состава
  права модулей из первого перечня; роль остаётся, права разрешённых модулей у исполнителя действуют.

Чего не делать: снимать роль «Оператор (внешний исполнитель)» с набора, который даёт исполнителям права
четырёх разрешённых модулей, без копии — эти права действуют, и исполнители их лишатся. Предпросмотр
правки покажет держателей и что у кого уйдёт; для исполнителей он учитывает ту же отсечку, что и сервер.

### Выкат набора позиций в фильтре техники (ADR 0124)

Фильтр «Тип ТС» принимает несколько позиций сразу. Миграций нет, но релизы разведены и порядок не
переставляется:

| Шаг | Что везёт                                                                         | Меняет поведение        |
| --- | --------------------------------------------------------------------------------- | ----------------------- |
| A   | сервер принимает `classifications` наравне со старой парой; обе формы сразу — 400 | нет: портал ещё не шлёт |
| B   | портал: множественный выбор в «Заявках», «Истории», «На объекте», «Гараже»        | да — это и есть фича    |

Календарного окна между A и B не требуется: любое сочетание контейнеров согласовано, и откат
`deploy-auto --previous` (поднимает оба контейнера прежнего тега) оставляет портал против сервера,
который понимает обе формы. Старая пара `vehicleTypeId` + `vehicleCategoryId` **не снимается** ни
этим выкатом, ни по календарю: вкладка живёт на своём билде сколько угодно — отложенный кнопкой
«Позже» баннер обновления для него больше не покажется.

**Проверка после A** (до выката портала), на dev-хосте — предельный адрес через оба nginx:

```bash
# 60 позиций в наборе: строка запроса ≈ 2,9 КБ при дефолтном лимите nginx 8 КБ
IDS=$(for i in $(seq 60); do printf 't%s,' "$(uuidgen)"; done | sed 's/,$//')
# Since stage 1b the request carries the session cookie of a signed-in browser, not a token; how
# to take it: «Calling an API route by hand» in «Portal cookie session». A read needs no CSRF header.
curl -s -o /dev/null -w '%{http_code}\n' -H 'X-Client-Contract: 9' \
  --cookie "__Host-technic_session=$SESSION" \
  "https://auto.su10.ru/api/vehicle-requests/feed?page=1&pageSize=50&classifications=$IDS"
```

Ответ `200` — бюджет сходится; `414`/`400` до Zod — потолок набора снижается новым релизом
(константа `CLASSIFICATION_FILTER_MAX`), буферы nginx при этом не трогаем: в `conf.d` живут чужие
vhost.

**Проверка после B:** в «Заявках» выбрать две позиции разных типов — в выдаче строки обоих, цифры
сводки над таблицей относятся к той же выборке; на телефоне тот же набор виден в шите «Фильтры» и
считается одним заданным фильтром.

### Гейт минимальной версии клиента: перевод фазы (ADR 0146, решение 7)

Портал шлёт каждому запросу к `/api/v1/**` два заголовка: `X-Client-Contract` — монотонное целое,
вшитое в бандл, и `X-Client-Build` — короткий commit SHA для диагностики. Сервер держит пол
`MIN_CLIENT_CONTRACT` (`prod.env`, умолчание `1`) и отбивает контракт **ниже** пола ответом
`426 client_upgrade_required`. Запрос **без** заголовка читается как контракт `1` — постоянно.

Гейт заведён затем, что баннер обновления отменяем кнопкой «Позже»: вкладка со старым JS живёт
сколько угодно и переживает выкат, после которого ответ ей больше не читается. Баннер просит, гейт
отказывает.

| Фаза | `MIN_CLIENT_CONTRACT` | Нет заголовка | Контракт 1 | Контракт 2 |
| ---- | --------------------- | ------------- | ---------- | ---------- |
| A    | `1`                   | пропускаем    | пропускаем | пропускаем |
| B    | `2`                   | → `426`       | → `426`    | пропускаем |

**Порядок нарушать нельзя.** Фаза A едет обычным выкатом: она никого не блокирует и только
раздаёт статику, которая заголовок шлёт. Фазу B включают **отдельным действием и вручную**, после
того как новая статика проверенно раздаётся:

Обе фазы делает `deploy-auto`, а не правка файла руками:

```bash
deploy-auto --client-floor          # что сейчас: пол, контракт раздаваемой сборки, что можно сделать
deploy-auto --client-floor=2        # фаза B: поднять пол и перезапустить api
```

**Почему командой, а не `sed` по `prod.env`.** У операции есть предусловие, которое глазами не
проверяется: пол нельзя поднимать выше контракта той сборки, которая **раздаётся**. Поднимете
выше — `426` получат все, включая только что открытую вкладку, и портал закрывается целиком.
`--client-floor=N` читает контракт из исходника запущенной ревизии (`current` в `release.state`,
а не HEAD рабочего дерева: раздаётся собранный образ, а дерево могло уехать вперёд) и отказывает
до всякой мутации. Он же правит `prod.env` атомарно, сохраняя `root:docker 0640`, пересоздаёт
`technic-api` (`env_file` читается при создании контейнера, обычный `up -d` мог бы счесть
конфигурацию неизменной) и проверяет исход.

Одним шагом с выкатом это не делается: `api` и `web` поднимаются одной командой, а `web` зависит
от `api`, — включение вместе с выкатом дало бы промежуток, в котором старый клиент уже
заблокирован, а новая статика ещё не раздаётся. Поэтому `--client-floor` и не сочетается с
выкатом и откатом: скрипт откажет.

**Проверку после B команда делает сама** и печатает три строки — старый контракт на доменной
ручке (ожидается `426`), раздаваемый контракт там же (`426` быть не должно) и обновление сессии
без заголовка (`426` быть не должно, иначе гейт разлогинивал бы живых людей). Руками то же самое:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://auto.su10.ru/api/v1/service-requests      # 426
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://auto.su10.ru/api/v1/auth/refresh  # 403 (нет Origin), но не 426
```

The API log records a client gate refusal as «Запрос отбит гейтом версии клиента» with
`clientContract`, `minContract` and `clientBuild`; the last field identifies the active old tab.
To lower the floor, run `deploy-auto --client-floor=N` with N at least the serving API's
`REQUIRED_CLIENT_FLOOR`. The command reads that requirement from the `current` revision in
`release.state` (the R1 module or the earlier `config.ts`) and refuses before editing `prod.env`
if N is lower or the requirement cannot be read. Its forced API recreation would otherwise fail to
start. For a lower floor, first roll the release back using the applicable rollback procedure and
verify which revision serves, then repeat the floor operation. A permitted decrease warns that old
tabs regain access to data they may not understand. `--client-floor=N` still runs before the deploy
lock; do not run it concurrently with a deploy.

**Чего гейт не делает.** Он блокирует старую вкладку, но не обновляет её: обработчика `426` у
сборок до этого выпуска нет, и человек увидит обычное окно ошибки — поэтому текст в теле отказа
самодостаточен («Портал обновился, обновите страницу»). И «в логах нет старых клиентов» ничего не
доказывает: спящая вкладка запросов не шлёт вовсе.

Ручки, выведенные из-под гейта **насовсем**: `POST /auth/refresh` и `POST /auth/logout` (старый
портал читает их неуспешный ответ не как отказ), а также `/health/*`, `/metrics` и `/internal/*` —
ими ходят healthcheck контейнера и worker, а не браузер. Плата за освобождение — обязательство
держать ответы этих двух ручек обратно совместимыми.

**Stage 1b of ADR 0261 breaks that obligation for logout, on purpose, and the gap is accepted.**
`/auth/refresh` now answers every request with 401 (after the `Origin` check), which an old client
reads as it always did, «the session ended». A logout of a live session needs the CSRF header, and a
build older than contract 9 does not send it. So an old tab whose FIRST request after the floor
raise is a logout gets 403, clears itself, and leaves the cookie session of that browser alive; the
next reload of that browser loads the cookie client and signs the person in again without a
password. It matters on a shared computer and nowhere else, and the window is one stale tab. The
floor of 9 exists so that every OTHER request of such a tab gets 426 and reloads before that can
matter.

### Client floor preflight and the raise to 7 (ADR 0226)

**What `deploy-auto` checks.** Right after the build — before the captcha preflight, the vhost
sync, `--cutover` and the migration status check — every deploy asks the candidate image whether
its `technic-api` would start with the floor in `prod.env`: the release's `REQUIRED_CLIENT_FLOOR`
against `MIN_CLIENT_CONTRACT`, read through the `migrate` service with the same `env_file` and the
same parser as the API. A pass is one line:

```text
==> предпроверка пола клиента (образ кандидата <sha>, раздаётся контракт 7)
  пол клиента: релиз требует не ниже 7, в prod.env MIN_CLIENT_CONTRACT=7 — пройдено
```

A refusal stops the deploy **before anything changes** — no dump, no migrations, the old containers
keep serving — and prints the command that will work:

```text
  ОТКАЗ: релиз требует пол клиента не ниже 7 (REQUIRED_CLIENT_FLOOR), а в prod.env MIN_CLIENT_CONTRACT=6.
  ...
  Раздаётся контракт 7 — пол можно поднять, затем повторить выкат:
    deploy-auto --client-floor=7
    deploy-auto
```

What to do, by what the refusal says:

- **«Раздаётся контракт N — пол можно поднять»** — run the two printed commands. `--client-floor=N`
  recreates only `technic-api` and checks the outcome; the repeated `deploy-auto` builds the same
  commit again and passes.
- **«Раздаётся контракт S — ниже N»** — `--client-floor=N` would refuse (the portal would close for
  everyone). The chain was skipped: deploy the release that carries `CLIENT_CONTRACT` N with the old
  `REQUIRED_CLIENT_FLOOR` first, then the floor operation, then this release.
- **«Контракт раздаваемой сборки прочитать не удалось»** — `deploy-auto --client-floor` (no value)
  shows the floor and the served contract; continue by one of the two cases above.
- **«MIN_CLIENT_CONTRACT в prod.env не читается»** — the line is empty or not an integer, and the API
  would not start at all. `deploy-auto --client-floor=N` rewrites it.
- **«предпроверку пола клиента выполнить не удалось»** — the check gave no answer (the image lacks
  the script, it crashed, docker failed). The deploy refuses rather than guess; the message prints
  the command to rerun the check by hand. There is no bypass flag: an API that fails the floor does
  not start anyway.

**The raise to 7 is three steps, each verified before the next** (owner decision of 12.10.2026: one
raise for every debt that waits for the floor):

```bash
# 1. Release R1 — CLIENT_CONTRACT 7, REQUIRED_CLIENT_FLOOR still 3: an ordinary deploy.
#    The preflight passes (required 3, production floor at least 4).
deploy-auto
# 2. The floor — only after the contract-7 static is verifiably served:
deploy-auto --client-floor              # shows: floor <4..6>, served contract 7
deploy-auto --client-floor=7            # tabs older than R1 get 426 and reload
# 3. Release R2 — REQUIRED_CLIENT_FLOOR 7 and the removals (deprecated waste statistics fields and
#    the other floor-gated debts). The preflight refuses it until step 2 is done.
deploy-auto
```

Between steps 1 and 2 nothing changes for open tabs. After step 2 a tab opened before R1 sees the
mandatory reload banner on its next request. Rolling step 2 back is `deploy-auto --client-floor=6`,
and the command permits it only while the serving release requires no more than 6. Once R2 serves,
its requirement is 7, so lowering to 6 is refused before `prod.env` changes.

**The raise to 9 (ADR 0261, stage 1b).** The same two-release pattern, in the same order: the
contract-9 bundle is served by the 1a release, `deploy-auto --client-floor=9` raises the floor while
1a is running, and only then is the 1b release deployed, whose `REQUIRED_CLIENT_FLOOR` is 9. Between
the two a tab older than contract 9 gets 426 on its next domain request and reloads into the cookie
client. The full order, the smoke and the rollback of 1b are in
[Portal cookie session](#portal-cookie-session-adr-0261-stages-1s--1a--1b-rollback-and-smoke).
Lowering the floor back is `deploy-auto --client-floor=8`, permitted only while the serving release
requires no more than 8, which is 1a — that is what the code-only `--previous` of 1b leaves.

### Mechanization lessor invoice and lessor accounts (ADR 0248, release 0.1.142.0248)

Migration `0420` adds the invoice table, two columns of `mech_requests`, the permission
`mechRequests.lessorReceipt` to every permission set that holds `mechRequests.status` (version +1
each) and the eleventh branch of `file_is_linked`; `0421` is the release entry. No client floor
raise, no maintenance mode. Before the release the owner confirmed (survey of 09.11.2026) that every
site with mechanization rentals in work has a visa holder and that no rental in work has a
`vehicle_lessor` as its lessor; ask again if the deploy is weeks later.

**1. No edits of permission sets between the migration and the restart.** Until `up -d` the old
API serves, reads `mechRequests.lessorReceipt` as an unknown string and **deletes it** from a set
on any save of that set's contents. Tell the administrators not to save anything under
«Администрирование» → «Права» for the duration of the deploy. An editor opened before the migration
is safe: the version bump turns its save into a 409.

**2. After the restart, sets that run rentals must also attach invoices.** Through `db-tools`
(the connection command is in «A migration fails with `canceling statement due to lock timeout`»):

```sql
-- Permission sets holding mechRequests.status without mechRequests.lessorReceipt.
-- Expected: no rows (deleted sets are included on purpose: a restore must be consistent).
SELECT g.id, g.code, g.name, g.version, g.deleted_at
  FROM grants g
 WHERE EXISTS (SELECT 1 FROM grant_permissions gp
                WHERE gp.grant_id = g.id AND gp.permission = 'mechRequests.status')
   AND NOT EXISTS (SELECT 1 FROM grant_permissions gp
                    WHERE gp.grant_id = g.id AND gp.permission = 'mechRequests.lessorReceipt')
 ORDER BY g.code;
```

A row means a set lost the permission in the window (step 1 was broken). Repair is the data step of
`0420` again — idempotent, it touches only the sets that lack the row and moves their version so an
open editor gets a 409 instead of saving over it:

```sql
BEGIN;
WITH touched AS (
  INSERT INTO grant_permissions (grant_id, permission)
  SELECT grant_id, 'mechRequests.lessorReceipt'
    FROM grant_permissions
   WHERE permission = 'mechRequests.status'
  ON CONFLICT (grant_id, permission) DO NOTHING
  RETURNING grant_id
)
UPDATE grants SET version = version + 1, updated_at = now()
 WHERE id IN (SELECT grant_id FROM touched);
COMMIT;
```

Then run the first query again: no rows. Holders need no re-login — the API reads a set's
permissions on every request. Until the repair, barrier 4 refuses saving such a set, and any access
change of its holders, whenever a holder's role does not bring `mechRequests.lessorReceipt` itself
(«Ведущий аренду прикрепляет и счёт арендодателя»).

**3. The storage bucket answers the receipt preview from the portal's origin.** The preview reads a
PDF with pdf.js by one plain `GET` of the signed link, straight from the bucket (files never pass
through the API, see «Загрузка файлов (S3 / CORS)»). `$DOWNLOAD_URL` is the `url` of
`GET /api/v1/files/<id>/download?disposition=inline` for any PDF attachment (the browser's network
tab, opening the file in any card):

```bash
curl -i -X OPTIONS "$DOWNLOAD_URL" \
  -H 'Origin: https://auto.su10.ru' \
  -H 'Access-Control-Request-Method: GET'
curl -s -D - -o /dev/null "$DOWNLOAD_URL" -H 'Origin: https://auto.su10.ru'
```

The first answer (`200`/`204`) carries `Access-Control-Allow-Origin: https://auto.su10.ru` and
`GET` among `Access-Control-Allow-Methods`; the second is `200` with the same
`Access-Control-Allow-Origin`. Without it the visa window shows no invoice while «Скачать» still
works: fix the bucket's CORS rule (`docs/setup-infra.md` §3, `AllowedMethods` with `GET`), not the
portal. The origin is the address people open, the same as `PUBLIC_ORIGIN`.

**4. Smoke.** As a dispatcher, attach a PDF to a rental «В работе»; as its site's visa holder, open
«Проверить счёт»: the pages are drawn in the window, on a phone too. «Завершить аренду» is disabled
until the invoice is approved or «Без счёта» is given.

**Lessor accounts.** The administrator creates them in «Администрирование» → «Пользователи»: the
role «Оператор (внешний исполнитель)» and a counterparty of type «Арендодатель механизации». Such an
account sees only «Механизация»: its rentals «В работе» and their receipts.

**Cutting a lessor off = deactivating his accounts.** Deactivating the counterparty in the directory
does **not** end its accounts' sessions — the session checks the account, not its counterparty (the
same for every executor type). Deactivate each account («Пользователи» → «Деактивировать»): that
revokes its tokens at once. To find them:

```sql
SELECT u.id, u.email, u.full_name, u.is_active,
       c.name AS counterparty, c.is_active AS counterparty_active
  FROM users u
  JOIN counterparties c ON c.id = u.counterparty_id
 WHERE c.type = 'mech_lessor' AND u.deleted_at IS NULL
 ORDER BY c.name, u.full_name;
```

A rental whose lessor is changed leaves the previous lessor's list at once, with every invoice
version of it; nothing has to be done for that.

### Snow removal request: steps after the deploy (ADR 0250)

Migrations `0427`–`0430` add the request type, the file mark `storage_verified_at` and the SQL
guards around the reserved waste type «Снег»; the migrations are forward-only (the previous image
refuses to start on the newer schema, see «Необратимый выкат»). If `0429` stops with
`Reserved waste type «Снег» collides with existing rows`, nothing was changed: resolve the named
row with the owner and rerun the same deploy. The release has one manual step, and it is about the
register of ticket review.

**The «Требуют разбора» register is long right after the restart.** The release raises the stored
review-state format (`WASTE_TICKET_REVIEW_STATE_VERSION` 1 → 2), which changes the input fingerprint
of every stored row. The register treats a row with a foreign fingerprint as "not known" and shows
the request (a false row costs less than a hidden one, ADR 0155, R21), so every request with ticket
paper — garbage and snow, settled ones included — is listed until its row is recomputed. Requests
recompute lazily when someone opens their list row or card; the bulk warm-up does the rest.

Note the register's count before the deploy («Вывоз мусора» → «Требуют разбора»), then run the
warm-up **after the restart** — a run before it would count requests by the old rules and write them
with the old fingerprint, which the first read throws away:

```bash
docker compose -f deploy/docker-compose.yml -p technic exec technic-api \
  pnpm --filter @technic/api recompute:ticket-review
```

It selects only requests that have paper, in batches of 200 (`-- --batch 500` changes the size),
takes no request lock and writes by revision, so it is safe next to live work and safe to rerun. Exit
code `0` — everything computed; `2` — some requests did not compute (the first errors are printed
with their numbers): run it again; `1` — a bad argument. Afterwards the register's count is back to
the number noted before the deploy, plus whatever really arrived meanwhile. A request that still
shows up with a recognition job queued or running is a real wait, not a leftover.

### Mechanization invoice wording and the day rate (ADR 0251, release 0.1.147.0251)

No manual step. Migration `0432` adds the value `day` to `mech_rate_unit` while the previous image
still serves (no row can hold it before the new portal offers it); `0433` is the release entry. An
enum value cannot be dropped in place, and the previous image refuses a newer schema: a rollback is
the usual one of «Необратимый выкат».

After the restart, check on a phone or a desktop: «Механизация» → a rental «В работе» → its menu
reads «Прикрепить счёт» / «Проверить счёт» (no «чек» left), and «Взять в работу» offers «сутки» in
«За что ставка». A tab opened before the deploy shows a day-rate rental without its unit until it
reloads; that is display only.

### Web container on nginx 1.30.8 (ADR 0260)

No manual step. The deploy builds `technic-web` on `nginx:1.30.8-alpine` instead of 1.27.5. The
first build after it downloads the base image from Docker Hub (about 30 MB). Docker Hub is already
reachable, since deploy-auto pulls `postgres:17` on every run. `spa.conf` is unchanged, and the
release has no migration and no release entry.

After the restart:

```bash
docker exec technic-web nginx -v   # nginx version: nginx/1.30.8
docker exec technic-web nginx -t   # syntax is ok, test is successful
```

deploy-auto's own probes of `version.json` and `/maintenance.json` pass as before. Users see no
difference. The only change on the wire is between nginx and the API: the API no longer receives
`Connection: close`, and connections are still not reused (ADR 0260, decision 3).

If the web container misbehaves, `deploy-auto --previous` brings back the previous image (nginx
1.27.5). The schema is not involved, so `--restore-db` is not needed.

### Документ выполненных работ и автосогласование оргтехники (ADR 0208)

Оба рабочих ключа включены миграцией `0341`: `service_estimate_document_mode` открывает подачу
счёта или скриншота, `service_estimate_exemption` применяет автосогласование для оператора
назначенной сервисной компании. Проверка после выката:

```bash
psql "$DATABASE_URL" -c "select key, is_enabled, updated_at from feature_flags
  where key in ('service_estimate_document_mode','service_estimate_exemption') order by key;"
```

Обе строки должны быть `true`. Затем smoke: под учёткой назначенной сервисной компании открыть
ремонт в статусе «В работе» — основное действие называется «Работы выполнены», принимает счёт или
скриншот, после отправки сообщает об автоматическом согласовании и показывает загрузку акта.
Подшитый акт должен оживить отдельное действие «Закрыть работы».

Аварийное выключение не требует отката схемы или перезапуска:

```bash
psql "$DATABASE_URL" -c "update feature_flags set is_enabled=false, updated_at=now()
  where key in ('service_estimate_document_mode','service_estimate_exemption');"
```

После выключения новые документные ревизии и автоподписи не создаются; существующие факты не
переписываются. К непосредственно предыдущей версии (ADR 0183) откат свободен. Откат к коду старше
ADR 0183 разрешён только после разбора всех активных документных ревизий: старый читатель не знает
роль `estimate_basis` и может ошибочно принять счёт-основание за закрывающий документ.

Since release B of ADR 0183 (the migrations `…_service_estimate_approval_source_strict.sql` and
`…_service_estimate_pending_source_strict.sql`) the estimate signature and its source, and the
pending estimate and its origin, are two pairs in the database. A rollback to any release that
already writes both — ADR 0183's own and every later one — needs nothing. Code older than ADR 0183
signs without a source and opens a wait without an origin, so before such a rollback, after the
review above, weaken both constraints back to the release A texts of `0306` (both constraints exist
since `0306`, so the command is valid whichever of the two migrations is applied):

```bash
psql "${DATABASE_MIGRATION_URL:-$DATABASE_URL}" -c "begin;
  alter table service_requests drop constraint service_requests_estimate_approval_source_check;
  alter table service_requests add constraint service_requests_estimate_approval_source_check check (
    estimate_approval_source is null
    or (estimate_approval_source in ('human','auto')
        and (estimate_approval_source <> 'auto' or estimate_approved_by is null)));
  alter table service_requests drop constraint service_requests_estimate_pending_source_check;
  alter table service_requests add constraint service_requests_estimate_pending_source_check check (
    estimate_pending_source is null or estimate_pending_source in ('submit','dispute'));
  commit;"
```

### Auto-close of office equipment requests (ADR 0133; anchor since ADR 0174 / plan Н14; terms since ADR 0257)

A request that has stood in «Решена» for 24 hours is closed by the portal itself: the worker calls
`POST /internal/service-requests/auto-close` every five minutes, and the handler picks the mature
requests and closes them in batches.

**What a request needs to mature (ADR 0257, section 2, decision 4).** It is in «Решена», not
archived, has a completion date, has no open dispute about an exemption, and **24 hours have passed
since `GREATEST(COALESCE(done_at, status_changed_at), auto_close_not_before)`**. That is all: no
closing document is needed, whatever the kind of the request and whoever executes it, and no
signature under an estimate — a contractor repair «Ведение» resolved by hand closes by the timer like
any other. A paper attached afterwards neither delays nor speeds the closing.

- **The anchor** is the MOMENT the request entered «Решена» (`done_at`, plan Н14), not `completed_at`:
  the latter holds the chosen date of the work at midnight, and a request closed with yesterday's
  date used to be mature the second it entered the status. `done_at` is rewritten on every entry
  into the status, so a return for rework and a second closing open the window anew.
- **`auto_close_not_before` is the floor** («the window starts anew from here»). Two sources: an old
  dispute resolution or signature of the retired estimate circle, and the **release day** — the
  migration [0436_service_request_done_without_executor.sql](../apps/api/drizzle/0436_service_request_done_without_executor.sql)
  stamps `now()` on every request that is in «Решена» when it runs. Contractor repairs that stood in
  «Решена» without a document never matured under the old selection, their `done_at` is long past,
  and without the stamp the first run after the deploy would have closed all of them at once with no
  day to object (owner's decision of 02.12.2026). The release day is the moment the migration runs,
  so there is no manual step at the push; the API does not read the migration journal for it (its
  runtime user is DML-only).
- **An open dispute holds a request**: the rows of `service_request_estimate_disputes` with
  `state = 'open'` survive the release, the circle that opened them is gone, and «Ведение» ends each
  with «Решена» or a cancel (ADR 0257, section 2, decision 1). The count before the push is the
  owner's check: `select count(*) from service_request_estimate_disputes where state = 'open';`.

**The first day after the release is a burst, not a steady state.** Every request that was in
«Решена» at the migration matures at the same moment, 24 hours after the migration, so the queue of
step 1 holds all of them at once and the batch (50 by default) drains it over several runs. Shrink
the batch if the count is dozens (step 2). In the deploy window the previous server still serves: it
reads the same column in the same `GREATEST`, so for it a request simply waits up to a day longer,
and it never writes the column except by a dispute resolution or a signature, both of which
overwrite the stamp with a later moment.

**The residual of the anchor (plan Н14), kept on purpose.** A request that was ALREADY in «Решена»
when `done_at` was backfilled and that an older server re-entered into the status keeps a stale
`done_at` (the old code writes `status_changed_at` but not the new column, and the older value
wins). It may close at the next five-minute tick instead of 24 hours after the real re-entry; the
case needs both the backfilled row and a move inside a window of minutes. A request that must not
close early is repaired by clearing its anchor by hand — the reader then falls back to
`status_changed_at`: `update service_requests set done_at = null where num = …`.

**The 24 hours are not a setting and are not touched**: it is a rule of the cycle, the same for
every request. Only the load and the frequency are settings:

| Variable | Read by | Default |
| --- | --- | --- |
| `SERVICE_REQUEST_AUTO_CLOSE_BATCH` | API, requests per run | `50` |
| `SERVICE_AUTO_CLOSE_TICK_INTERVAL_MS` | worker, how often to wake | `300000` (5 min) |

**1. The queue right now** (read-only; it repeats the selection of
`routes/internal-service-requests.ts`):

```bash
psql "$DATABASE_URL" -c "
select count(*) from service_requests r
 where r.status = 'done' and r.deleted_at is null and r.completed_at is not null
   and not exists (select 1 from service_request_estimate_disputes d
                    where d.request_id = r.id and d.state = 'open')
   and greatest(coalesce(r.done_at, r.status_changed_at), r.auto_close_not_before)
         <= now() - interval '24 hours';"
```

Up to a dozen — no need to shrink the batch. Dozens and more (the first day after the release of
ADR 0257, or a backlog after the worker was down) — step 2.

**2. Shrink the batch** in `/etc/technic-portal/prod.env`; a deploy starts the containers with it,
no separate restart is needed:

```bash
sudo sh -c 'echo "SERVICE_REQUEST_AUTO_CLOSE_BATCH=5" >> /etc/technic-portal/prod.env'
deploy-auto
```

**3. Watch the worker log**: a line is written only by runs that did something, with four numbers
— `taken` (in the batch), `closed`, `skipped` (the request was touched between the selection and
the closing — normal, the next run looks again), `failed`.

```bash
docker compose -f deploy/docker-compose.yml -p technic logs -f technic-worker | grep -i 'Автозакрытие'
```

The queue of step 1 drains in `ceil(N / 5)` runs, five requests every five minutes. `failed > 0` —
read the API log for the same event: one bad request does not drop the batch (each has its own
savepoint), but it has to be looked at by hand.

**4. When the count of step 1 reaches zero** — restore the default and restart:

```bash
sudo sed -i '/^SERVICE_REQUEST_AUTO_CLOSE_BATCH=/d' /etc/technic-portal/prod.env
docker compose -f deploy/docker-compose.yml -p technic up -d --force-recreate technic-api technic-worker
```

**A request the auto-close skips** — one with an open dispute (see above), which «Ведение» ends by
hand. Nothing else is skipped any more: before ADR 0257 a contractor repair that went into «Решена»
without a closing document was left out on purpose and needed a person to attach the paper or accept
the work; that bar is gone.

**To stop the auto-close for one request**, put it on hold: a held request is `on_hold`, and the
selection takes only `done`. This is a regular move of the portal, not an emergency measure. To
stop it entirely, `INTERNAL_API_TOKEN` cannot be removed — the mailing scheduler uses the same
secret; the switch for an emergency is `SERVICE_AUTO_CLOSE_TICK_INTERVAL_MS` set very high and a
worker restart. Moving the completion date of a request in «Решена» does NOT bring its auto-close
closer: the anchor is the moment of the transition.

### Разовый шаг: сверка перевода ролей (этапы 8 и 9, ADR 0113)

**Which CLI still exists after migrations 0363/0364.** `backfill:grants` and
`check:mailing-audience` were one-off checks and left the API package with the tables they compared.
Do not run a CLI from the previous image against the new schema during the migration-before-restart
window: its copy can still query `user_role_addons` or `mailing_schedule_roles`. The current
`check:role-migration` is different: it reads `users`, `user_role_migration` and the grant tables,
and is still available in `apps/api/package.json`. Run it from the **new, healthy API container after
the restart**, and again before the migrate release. A successful old-image check in the deployment
window is not a readiness result for the new release. The prepared R1g snapshot guard will make the
pre-migrate check an in-transaction migration gate when that separate release is numbered.

Упраздняемые роли переводятся тремя релизами каждая (план §13.2): **prepare** выдаёт замещающие
наборы держателям старой роли и закрывает вход в неё, **migrate** переводит учётки одним `UPDATE`,
**cleanup** убирает роль из кода. Выкачен пока prepare — миграции `0154` (снимок
`user_role_migration`), `0155` (площадка) и `0156` (отдел). Ручной шаг у него один и запускается
**дважды**:

```bash
# 1. Сразу после наката prepare: между миграцией и перезапуском работала версия, которая старую
#    роль ещё принимала, и заведённая в эти минуты учётка осталась без снимка.
docker compose -f deploy/docker-compose.yml -p technic exec technic-api \
  pnpm --filter @technic/api check:role-migration
# 2. Непосредственно перед выкатом migrate — как условие выката: за релиз между шагами могли
#    отозвать взведённое назначение или сменить кому-то роль руками.
```

Скрипт считает по каждой учётке старой роли два субъекта — сегодняшний и завтрашний, — и печатает
разницу **поимённо**. Считает он рабочим кодом: права наборов берёт то же выражение, которым их
считает принципал, а складывает источники та же матрица; отличается второй субъект ровно одной
ролью. Код возврата 0 означает «перевод ничего не меняет ни у кого».

Виды отказа и решение по каждому:

- **Missing snapshot:** an account was created on a retiring role after prepare, or its role was
  edited directly in the database. The transfer only visits snapshots. Repeat the idempotent seed
  statements in `0155`/`0156` for that account; if it also lacks `mech_ordering`, repeat section 6
  of `0290` after the snapshot exists. `db:migrate` skips already applied files.
- **Lost permissions:** an armed assignment was revoked or never seeded. The registry cannot issue
  its replacement to the old role, because that grant is intentionally compatible only with the
  target role. Repeat the relevant seed statements in `0155`/`0156` and section 6 of `0290` for
  `mech_ordering`, then rerun the check.
- **права появляются сверх объявленного** — расширение, которого заказчик не решал: разбирать до
  перевода. Объявленное расширение (комендант получает оргтехнику, решение №1) отказом не
  считается и печатается отдельной строкой с числом учёток;
- **снимок разошёлся с учёткой** — роль сменили руками между шагами. Перевод пропустит её по
  условию `WHERE u.role = m.role_before`; такие учётки разбираются поимённо, а не переписываются.

**Взведённые назначения выглядят в реестре выдач как «ждёт перевода роли», и это норма.** Права по
ним не идут — их даёт роль, — а гейт совместимости откроется в момент перевода. Отзыв такой строки и
есть единственный способ испортить перевод: сверка называет пострадавших поимённо.

**Откат prepare** — снятие посеянного, в порядке внешнего ключа: сначала `DELETE FROM user_grants
WHERE origin = 'migration'` по снимкам этапа, затем сами снимки. Прав это ни у кого не отнимает: до
перевода назначения не действуют. Откат кода безопасен сам по себе — снимок и назначения предыдущая
версия просто не читает.

### Шаги migrate и cleanup этапов 8 и 9: подготовлено, ждёт своих релизов

SQL обоих шагов написан заранее и лежит в `apps/api/drizzle/pending/` —
**подготовленный, но не выкатываемый**. Каталог миграций плоский, и файл с номером уехал бы
ближайшим же деплоем, то есть одним релизом с prepare; правило трёх релизов (§13.2 плана) запрещает
ровно это. Подкаталог мигратору не виден: список собирает единственная функция
`listMigrationFiles()` — `readdirSync(...).filter(f => f.endsWith('.sql'))`, обход плоский, имя
`pending` под фильтр не подходит. Через неё же ходят `db:migrate:check`, `db:migrate:files`
(состав образа для гейтов отката), `.meta` бэкапа и стартовая сверка сервера — второго обхода
каталога в проекте нет. Инвариант держит тест `apps/api/test/migration-pending-dir.test.ts`, а сам
SQL прогоняется на своей временной базе тестом `apps/api/test/role-migration-pending.db.test.ts`.

**Файл становится миграцией в релизе своего шага, и номер — единственное, что он получает:**

```bash
ls apps/api/drizzle/          # занятый номер + 1: номера идут параллельными потоками
git mv apps/api/drizzle/pending/stage8-migrate-site-role.sql \
       apps/api/drizzle/0157_stage8_migrate_site_role.sql
```

#### Релиз migrate (этапы 8 и 9)

Файлы: `pending/stage8-migrate-site-role.sql`, `pending/stage9-migrate-department-role.sql`.
Ехать могут одним релизом или разными — этапы независимы, снимок различает их номером.

Условие выката, все три пункта:

1. **этап 7 выкачен** (адресация рассылок правом, ADR 0111) — иначе перевод трёх площадочных ролей
   в одну сольёт три аудитории рассылок в одну. Для этапа 9 пункт не нужен;
2. **prepare выкачен предыдущим релизом и приложение перезапущено**: вход в упраздняемые роли
   закрыт, новых держателей без снимка не появляется;
3. **сверка возвращает 0 — прогнанная сейчас, а не после prepare:**

```bash
docker compose -f deploy/docker-compose.yml -p technic exec technic-api \
  pnpm --filter @technic/api check:role-migration
```

За релиз между шагами могли отозвать взведённое назначение или сменить кому-то роль руками; разбор
каждого вида отказа — в разделе про prepare выше. Ненулевой код — не выкатывать.

Что делает миграция: `UPDATE users SET role = m.role_after` по снимку с условием
`WHERE u.role = m.role_before`, отметка `migrated_at` тем же оператором через `RETURNING`, и
`auth_version + 1` переведённым. Права не меняются ни у кого, кроме объявленного расширения
(комендант получает оргтехнику, решение №1): наборы, которые их сохраняют, выданы релизом раньше и
начинают действовать ровно в момент смены роли.

**`auth_version + 1` — не разлогин.** Сервер роль из токена не берёт вовсе (принципал читает базу на
каждом запросе); гасится клиентский снимок роли и прав из `/auth/me`. Портал получает 401 «токен
устарел», молча дёргает `/refresh` и повторяет запрос — по одному лишнему обмену на переведённую
учётку. Без этого бывший комендант не увидел бы оргтехнику до истечения токена.

**The migrate SQL stops the deploy if anyone remains on a retiring role** (the guard after
`UPDATE`). An account without a snapshot can be missed. Repeat the idempotent seed statements from
`0155`/`0156` and section 6 of `0290` for `mech_ordering`, then rerun the deploy. `db:migrate` does
not rerun applied files for you. Because the SQL runs before the restart, a refusal leaves the old
application serving on its existing schema prefix; follow the migration failure procedure above.

**After the migrate release**, inspect `user_role_migration.migrated_at` and the grant registry for
the transferred accounts. `check:role-migration` only checks accounts **still** on retiring roles:
an exit code of 0 after they have moved does not prove that their permissions stayed equal. Keep the
pre-migrate result as the evidence for that comparison.

**Откат migrate** — тем же снимком и так же условно:

```sql
UPDATE users u SET role = m.role_before, auth_version = u.auth_version + 1, updated_at = now()
  FROM user_role_migration m
 WHERE m.user_id = u.id AND m.stage = 8 AND m.migrated_at IS NOT NULL
   AND u.role = m.role_after;
UPDATE user_role_migration SET migrated_at = NULL WHERE stage = 8;
```

Условие `u.role = m.role_after` обязательно: учётка, которой роль сменили руками уже после перевода,
в откат не попадает и разбирается отдельно. Взведённые назначения откат не снимает — они
принадлежат prepare и просто снова перестают действовать.

#### Релиз cleanup (этапы 8 и 9) — последний, и после него откат перевода невозможен

Файлы: `pending/stage8-cleanup-site-role.sql`, `pending/stage9-cleanup-department-role.sql`. **Едут
одним коммитом с правками кода** — половинки одного утверждения:

| Где                                        | Что                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/contracts/src/enums.ts`          | `ROLES` без четырёх ролей; подписи из `roleLabels` → `ARCHIVED_ROLE_LABELS`; строки уходят из `roleColors`, `OBJECT_SCOPED_ROLES`, `DEPARTMENT_SCOPED_ROLES`                               |
| `packages/contracts/src/role-addons.ts`    | `shtab` уходит из `ROLE_ADDON_BASE_ROLES` обоих оргтехнических наборов                                                                                                                     |
| `packages/contracts/src/permissions.ts`    | строки упразднённых ролей из `ROLE_PERMISSIONS`, `ROLE_VEHICLE_REQUEST_TYPES`, `ROLE_STATUS_TRANSITIONS`                                                                                   |
| `packages/contracts/src/role-migration.ts` | модуль уходит целиком вместе с пятью читателями: `retiringRoleIssue` в `routes/users.ts`, `isRetiringRole` в `UsersTab.tsx`, `roleMigrationOf` в `grantModel.ts` и `userAccountLabels.tsx` |
| `apps/api/src/check-role-migration.ts`     | сверка и её строка в `package.json`: сверять больше нечего                                                                                                                                 |

Оставлять `ROLE_MIGRATIONS` пустым нельзя: пометка «ждёт перевода роли» в реестре выдач считается по
нему, а строки `user_grants` с `origin = 'migration'` живут вечно — после перевода они означают
действующий набор, и вечно-мёртвая ветка врала бы про них при первом же взгляде.

Составлять список руками не придётся: `Role` — закрытое объединение, и компилятор назовёт каждое
место сам. Портал списков ролей не держит вовсе — он берёт их из `ROLES`.

**Одно место компилятор назовёт, но решение оставит человеку — `roleEnum` в
`apps/api/src/db/schema.ts`.** Он описывает тип в базе, а тот значения сохраняет: на них держится
`user_role_migration.role_before`. Убрать их из `roleEnum` — значит типизировать снимок ложью;
оставить — значит получить объединение шире, чем `Role`, и ошибку компилятора на
`role: u.role` в `loadPrincipal`. Предпочтительно второе: `roleEnum` остаётся полным, а сужение
делается на границе «база → код» — тем же приёмом, которым `isPermission` отсеивает право-сироту
(`grantPermissionsByUserIds`). Подпись для значения, не прошедшего сужение, уже есть — `roleTitle`
в контрактах (заведён 18.08.2026 вместе с `ARCHIVED_ROLE_LABELS`).

Условие выката:

1. **migrate выкачен предыдущим релизом** и приложение перезапущено;
2. `SELECT count(*) FROM users WHERE role IN ('shtab','rukstroy','commandant','department_head')`
   — ноль (предохранитель миграции проверяет это сам и роняет деплой, но узнать заранее дешевле);
3. `SELECT count(*) FROM user_role_migration WHERE migrated_at IS NULL` — ноль либо разобранный
   поимённо список: это учётки, которым роль меняли руками, и после cleanup возвращать их будет
   некуда.

What the SQL does: it removes the `grant_roles` rows with the retired roles, both the system ones
(two: `office_equipment_operator` and `office_equipment_it_approver` × `shtab`) and the user ones
where prepare added the target role alongside. The enum values in the database are **not removed**
(`ALTER TYPE ... DROP VALUE` does not exist, and rebuilding the type touches every `role` column,
`users.role` first, and needs an irreversible rollout): they stay dead, and
`user_role_migration.role_before` relies on them — the only answer to "who the person was".

**Почему вычитание `grant_roles` не в migrate, хотя соблазн велик.** Какие пользовательские наборы
были собраны под старую роль, нигде не записано: prepare добавлял целевую роль, а не запоминал,
кому добавил. Сними строку раньше — и откат перевода вернул бы человека на `shtab` уже без прав его
набора, молча. Между migrate и cleanup откат ещё разрешён, поэтому вычитание ждёт релиза, в котором
роль исчезает насовсем.

**Откат cleanup** — обычный откат кода: схема после него ровно та же, ни одного значения enum не
удалено. Необратимо не хранилище, а знание: строки `grant_roles` восстановить неоткуда, поэтому
откат **перевода** после cleanup означает ручной разбор пользовательских наборов.

### Реквизиты организации в шапке путевого листа

Основную организацию заводит миграция `0075` (АО «Служба механизации», по шапке бланков 4-П и
№ 3) — без неё выдача листа отвечает «Не заведена организация-владелец транспорта». Экрана у
справочника юрлиц пока нет (бэклог ADR 0037), поэтому реквизиты правятся SQL — через тот же
`db-tools`, которым ходит в базу `deploy-auto` (URL раскрывается внутри контейнера, секрета в
`argv` нет):

```bash
docker compose -f deploy/docker-compose.yml -p technic run --rm db-tools sh -c \
  'psql "${DATABASE_MIGRATION_URL:-$DATABASE_URL}"'
```

```sql
select name, address, phone, okpo, ogrn, inn from organizations where is_primary;
update organizations set inn = '<10 или 12 цифр>', updated_at = now() where is_primary;
```

Правка меняет шапку **будущих** листов: выданные печатаются из своего снимка `waybills.data` и
задним числом не переписываются (ADR 0037 п. 10).

### Реквизиты заказчика в графе «В чьё распоряжение» (ADR 0127)

Заказчик — генподрядчик, в чьё распоряжение поступает техника, — печатается графой «В чьё
распоряжение (наименование и адрес заказчика)» у 4-П и графой «Заказчик» у ЭСМ-2. Реквизит **один
на все листы** и живёт строкой-одиночкой `waybill_customer`: миграция `0164` заводит таблицу и
сразу заполняет её (наименование, адрес офиса, телефон). Экрана у настройки нет, как и у
справочника юрлиц, — правится тем же `db-tools`, которым правятся реквизиты организации выше:

```sql
select name, address, phone, updated_at from waybill_customer;
update waybill_customer set
  name = 'Генеральный подрядчик ООО «СУ-10»',
  address = 'г. Москва, ул. Полковая, д. 3, стр. 5',
  phone = '+7 (495) 616-23-22',
  updated_at = now();
```

`where` не нужен: строка в таблице ровно одна — вторую не даёт завести первичный ключ с CHECK.
Телефон хранится как записан, а печатается единым видом (ADR 0066); запись из нескольких номеров
уходит в бланк как есть.

**Выката правка не требует** — реквизит читается при каждой выписке, — и **ни одного листа не
перевыписывает**: сверка недельных листов (`esm2SyncPlan`) смотрит на набор недель, машину и
машиниста, а реквизитов бланка не знает вовсе. Меняет она шапку **будущих** листов: у листов,
выданных до выката ADR 0127, в этих графах стоит объект заявки, и повторная печать даёт именно его
(ADR 0037 п. 10).

**Предупредить бухгалтерию о двух записях даты.** Листы, выданные **до** выката `0.1.32.0127`,
печатаются с датой `2026-08-23`, выписанные **после** — `23.08.2026`. В подшивке за август это
соседние страницы с разной записью одного дня, и это ожидаемо, а не сбой печати: снимок листа
печатается как выдан, и переписывать выданное при печати портал не берётся. Тем же правилом
объясняются графа заказчика и объект в старых ЭСМ-2 — они печатаются такими, какими выданы.

### One-time setup (однократно на VPS)

```bash
sudo ln -sfn /opt/portals/technic/deploy/deploy-auto.sh /usr/local/bin/deploy-auto
# каталоги /var/lib/technic/... скрипт создаёт сам (sudo install при первом запуске)
```

`prod.env` должен быть **root:docker 0640**: владелец `corpsu` (в группе docker) обязан его
читать — это нужно и compose `env_file`, и снимку конфига. Значение из `.env.example`
(root:root 0600) устарело — канонично **0640 root:docker**.

Эти права `deploy-auto` **сверяет и приводит к канону сам**, на каждом запуске и в любом режиме
(`sudo -n chown root:docker` + `chmod 0640`), вслух и с печатью прежнего режима — и когда прав не
хватает, и когда их слишком много. Руками остаётся только то, чего деплою не поручено:

- **непроходимый каталог** `/etc/technic-portal` — права каталога с секретами скрипт не меняет;
  обычное состояние `root:root 0755`;
- **нет группы `docker`** или владелец в ней не состоит — `sudo usermod -aG docker corpsu`, затем
  **новый вход**: группа, выданная уже открытому сеансу, в нём не появляется (`id -nG`);
- **нет беспарольного `sudo`** — тогда отказ печатает готовую команду `chown`/`chmod`.

Что именно из этого — называет сам отказ preflight: общих слов «нужен режим root:docker 0640», не
говорящих о фактическом состоянии, он больше не печатает.

Ломается это обычно ручной правкой вида «подготовить файл рядом и `sudo mv новый.env prod.env`»:
`mv` приносит на площадку `root:root 0600`, портал в эту минуту работает (контейнеры уже читают
свой env), а следующий деплой встаёт. Правьте файл **на месте** (`sudo nano`, `sudo sed -i`) — либо
просто повторите `deploy-auto`, он вернёт права и пойдёт дальше.

### Ручной путь (fallback, если `deploy-auto` недоступен)

```bash
cd /opt/portals/technic
docker compose -f deploy/docker-compose.yml -p technic --profile tools run --rm migrate
docker compose -f deploy/docker-compose.yml -p technic up -d --force-recreate technic-api
docker compose -f deploy/docker-compose.yml -p technic up -d technic-worker technic-web
docker exec technic-api node -e "fetch('http://127.0.0.1:3000/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
curl -fsSI https://auto.su10.ru/
```

Edge-vhost. `deploy-auto` сам сверяет `/opt/infra/nginx/conf.d/technic.conf` с
`deploy/nginx/technic.conf` и раскатывает расхождение (бэкап → `nginx -t` → graceful
reload); результат — в логе деплоя и в поле `vhost_sync` отчёта, состояние на сейчас
показывает `deploy-auto --status`. Вручную нужно только если синхронизация вернула
`manual`/`blocked`/`rejected` (нет sudo, нет контейнера, конфиг не проходит `nginx -t`):

```bash
sudo cp deploy/nginx/technic.conf /opt/infra/nginx/conf.d/technic.conf
docker exec infra-nginx nginx -t && docker exec infra-nginx nginx -s reload
```

Первый администратор (однократно):

```bash
docker compose -f deploy/docker-compose.yml -p technic --profile tools run --rm \
  -e ADMIN_EMAIL=admin@company.ru -e ADMIN_PASSWORD='<strong>' seed
```

Сид идемпотентен по адресу: «такой уже есть — пропуск». Поэтому если адрес администратора сменили в
портале (ADR 0092), `ADMIN_EMAIL` нужно поправить здесь же — иначе следующий запуск сида заведёт
вторую учётку со старым адресом и с паролем из команды.

## Startup checks

API при старте падает с понятной ошибкой, если: нет обязательных env/секретов, есть
placeholder (`CHANGE_ME`) в проде, некорректен `DATABASE_URL`/TLS, нет S3-креденшелов
или ключей JWT, недоступна БД.

При старте `technic-api` и `technic-worker` пишут строку `S3 конфигурация`
(`endpoint/region/bucket/forcePathStyle`, без секретов) — по ней видно, если runtime
взял не тот bucket/endpoint.

Since the security review of 21.12.2026 two more production refusals exist. `technic-api` does not
build its HTTP app when `TRUST_PROXY` is empty or `true` (Compose sets `1`; the `assignment-*` tools
are unaffected, they never serve HTTP). `technic-worker` does not start without `PGSSLROOTCERT`,
the same rule as the API: it used to fall back to an unencrypted connection.

## Security checks on the host

The 21.12.2026 review ([report](reports/security-boundaries-2026-12-21.md)) could not see the
running infrastructure. These checks answer its open questions on the VPS itself. Every command
prints names, counts or yes/no, never a secret value; keep it that way when adapting them. Record
the answers in the task card «Безопасность: оценка сетевых границ…», not in this file.

```bash
cd /opt/portals/technic
C='docker compose -f deploy/docker-compose.yml -p technic'

# 1. Revision actually served (compare with the journal)
curl -s https://auto.su10.ru/version.json

# 2. Who can reach the web listener: every container on the shared edge network is a peer that
#    could talk to technic-web directly and bypass infra-nginx (TRUST_PROXY trusts one hop).
docker network inspect edge --format '{{range .Containers}}{{.Name}} {{end}}'
docker network inspect technic_internal --format '{{range .Containers}}{{.Name}} {{end}}'
sudo ss -ltnp | awk 'NR==1 || /:80 |:443 |:3000 /'

# 3. Outbound policy: is there any rule for container traffic at all?
sudo iptables -S DOCKER-USER; sudo ip6tables -S DOCKER-USER 2>/dev/null | head
sudo nft list ruleset 2>/dev/null | grep -c 'chain' || true
$C exec technic-api cat /etc/resolv.conf
# Expected today: an arbitrary destination is reachable. After an egress policy: it is refused.
$C exec technic-api node -e "fetch('https://example.com',{signal:AbortSignal.timeout(5000)}).then(r=>console.log('reachable',r.status)).catch(e=>console.log('refused',e.cause?.code??e.name))"

# 4. Tokens in proxy logs (counts only): links sent before the fragment change carry ?token=
sudo grep -c 'token=' /opt/infra/nginx/logs/access.log 2>/dev/null || echo 'find the infra-nginx access log path'
docker logs technic-web 2>&1 | grep -c 'token='

# 5. Secret distribution: names only. DATABASE_MIGRATION_URL in a runtime container means the DDL
#    role is delivered to code that never runs migrations.
$C exec technic-api printenv | cut -d= -f1 | sort | tr '\n' ' '; echo
$C exec technic-worker printenv | cut -d= -f1 | sort | tr '\n' ' '; echo

# 6. Image contents and user: nothing machine-local, and who the process runs as
for s in technic-api technic-worker; do
  img=$(docker inspect -f '{{.Image}}' "$s")
  echo "$s user=[$(docker inspect -f '{{.Config.User}}' "$img")]"
  docker run --rm --entrypoint sh "$img" -c 'for p in .local .claude deploy/stand.env .git; do [ -e "/app/$p" ] && echo "  present: $p"; done; true'
done

# 7. Resource ceilings: 0 means unlimited
for s in technic-api technic-worker technic-web; do
  docker inspect -f '{{.Name}} mem={{.HostConfig.Memory}} pids={{.HostConfig.PidsLimit}} cpus={{.HostConfig.NanoCpus}}' "$s"
done
```

Database grants are checked with the runtime role itself, so the answer is what the portal can do,
not what an administrator sees: run `$C exec technic-api node -e` with a short `pg` query of
`has_database_privilege(current_user, current_database(), 'CREATE')` and
`has_schema_privilege(current_user, 'public', 'CREATE')`. `true` for the runtime role means it can
change the schema. The object store (Cloud.ru console): is bucket versioning on, which keys may
`PutObject` into the upload prefix, and is the access log enabled — the browser talks to storage
directly, so neither nginx sees those transfers.

What each answer means for the next step is in the report's sections 1 and 3. A reachable
arbitrary destination, a foreign peer on `edge`, `DATABASE_MIGRATION_URL` in a runtime container,
an empty user or a zero memory limit are the expected findings today; they are the inputs to the
egress policy and the Compose limits stage, not incidents.

## Загрузка файлов (S3 / CORS)

Файлы грузятся **напрямую в cloud.ru** по presigned PUT: браузер (origin `https://auto.su10.ru`)
делает PUT на `https://s3.cloud.ru/<bucket>/<key>`. **nginx и Fastify в этом запросе не участвуют** —
preflight (OPTIONS) обрабатывает cloud.ru. Поэтому CORS настраивается **на бакете**
(`docs/setup-infra.md §3`), а не в nginx/Fastify. Архитектуру на проксирование файлов через API
не менять — файлы до 50 МБ идут прямо в S3.

Симптом `No 'Access-Control-Allow-Origin' header` при загрузке — обычно одно из:

1. **`S3_FORCE_PATH_STYLE=false`** → URL вида `https://<bucket>.s3.cloud.ru/...`. cloud.ru отдаёт на такой
   host `403 AccessDenied` вообще на всё, включая preflight, и **без** `Access-Control-*` заголовков —
   браузер показывает это как ошибку CORS, хотя политика бакета корректна. Поставить `true` (см. env ниже);
2. presigned URL содержит `x-amz-checksum-crc32` / `x-amz-sdk-checksum-algorithm` (авто-checksum AWS SDK) —
   **исправлено в коде** (`apps/api/src/lib/s3-client.ts`); убедиться, что задеплоена свежая версия;
3. на бакете нет/некорректна CORS-политика — настроить (`aws s3api put-bucket-cors`, см. setup-infra §3);
4. runtime использует не тот bucket/endpoint — проверить env (ниже).

Отличить (1) от (3) можно за один запрос: preflight на path-style URL отвечает `200` + CORS-заголовками,
на virtual-hosted — `403` без них (см. «Проверка preflight» ниже).

### Проверка runtime-окружения (без секретов)

```bash
docker exec technic-api sh -lc \
  'env | grep -E "^(PUBLIC_ORIGIN|S3_ENDPOINT|S3_REGION|S3_BUCKET|S3_FORCE_PATH_STYLE)="'
```

`S3_FORCE_PATH_STYLE` должен быть `true`. Если значения не совпадают с ожидаемыми — поправить
`/etc/technic-portal/prod.env`. **Изменение `prod.env` требует пересоздания контейнеров**
(restart/reload не перечитывает `env_file`):

```bash
docker compose -f deploy/docker-compose.yml -p technic up -d --force-recreate technic-api technic-worker
```

### Проверка preflight (CORS) напрямую к бакету

`$UPLOAD_URL` — presigned PUT из ответа `POST /api/v1/files/upload-session`:

```bash
curl -i -X OPTIONS "$UPLOAD_URL" \
  -H 'Origin: https://auto.su10.ru' \
  -H 'Access-Control-Request-Method: PUT' \
  -H 'Access-Control-Request-Headers: content-type'
```

Ожидаемый ответ (`200`/`204`) содержит:

- `Access-Control-Allow-Origin: https://auto.su10.ru`
- `Access-Control-Allow-Methods: PUT` (или список с PUT)
- `Access-Control-Allow-Headers: content-type`
- `Access-Control-Max-Age: 3600`

`403 AccessDenied` без `Access-Control-*` и с host `<bucket>.s3.cloud.ru` → virtual-hosted-style,
чинится `S3_FORCE_PATH_STYLE=true`. Ответ без CORS-заголовков на **path-style** URL → проблема
в CORS-политике бакета, а не в приложении.

## Reload throws the user to the login form (`PUBLIC_ORIGIN`)

Symptom: login works, but a page reload from any screen lands on the login form again. That was the
symptom while the portal kept an access token in tab memory and a reload called
`POST /api/v1/auth/refresh`. Since the cookie session (stage 1b of ADR 0261) a reload reads
`GET /api/v1/auth/me`, which carries no `Origin` check, and the portal opens and reads normally; the
drift shows as every save answering 403 (see below). Only a browser that still holds a refresh
cookie from before 1b meets the old symptom, on its exchange `POST /api/v1/auth/session`, which is
removed with stage 1c.

Cause: in production the API accepts `/auth/refresh`, `/auth/logout`, the exchange and every unsafe
request of the session cookie only if the browser's `Origin` equals `PUBLIC_ORIGIN` byte for byte
(`assertCookieOrigin`, `apps/api/src/lib/cookies.ts`), and the portal reads any refusal of the
exchange as "session ended". When `PUBLIC_ORIGIN` names another host than the one people open, each
of those calls is answered `403 Недопустимый источник запроса`. Login has no such check and keeps
working, which is why this looks like a lost cookie rather than a configuration error.

Seen after the move to the new server (October 2026): `prod.env` kept
`PUBLIC_ORIGIN=https://auto.213-171-26-249.nip.io` (the nip.io name of the new IP) while the portal
is opened at `https://auto.su10.ru`. The same value also sets the host SmartCaptcha must report
(registration and password reset fail with "токен выдан чужим доменом") and the base of the links in
mails, so fixing it is not optional even where reload happens to work.

`deploy-auto` warns about it without refusing, since a deploy never edits `prod.env`: before the
migrations of a deploy (and before the restart of `--previous`, `--restore-db`, `--cutover-revert`)
it compares `PUBLIC_ORIGIN` with the portal address (`HEALTH_EXTERNAL` in the script) and names both
values and the fix on a foreign host, `http`, a trailing slash or a missing value; after the
external health check it sends the first request below once and reports a `403`.

Since the cookie session (ADR 0261) the same check also guards every unsafe request authenticated
by the session cookie, and its refusal carries the code `origin_mismatch`: with a drifted
`PUBLIC_ORIGIN` the portal loads and reads normally but every save, status change and upload
registration answers 403. The check below is the same.

Check, without a session and without secrets. The first command must print `401` (no cookie); `403`
means the origin differs:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://auto.su10.ru/api/v1/auth/refresh \
  -H 'Origin: https://auto.su10.ru'
docker exec technic-api sh -lc 'env | grep -E "^PUBLIC_ORIGIN="'
# fields `origin` (what the browser sent) and `expected` (PUBLIC_ORIGIN) in one line:
docker logs technic-api 2>&1 | grep 'не равен PUBLIC_ORIGIN' | tail -3
```

Fix: set `PUBLIC_ORIGIN=https://auto.su10.ru` in `/etc/technic-portal/prod.env` — scheme and host
only, no trailing slash, no path — and recreate the containers, because a restart does not reread
`env_file`:

```bash
docker compose -f deploy/docker-compose.yml -p technic up -d --force-recreate technic-api technic-worker
```

Open tabs need no action. People who still hold a refresh cookie are let in by their next reload;
the rest sign in once.

## Database drop: API and worker recover on their own (ADR 0233)

Before 26.10.2026 a short drop of the managed cluster could leave `technic-api` hanging with a
healthy cluster behind it: login, refresh and `/health/ready` never answered, Docker showed
`unhealthy` and did nothing more, and only a manual restart helped. Now every database wait has a
deadline, a dead client leaves the pool, and a process that still does not recover exits so that
`restart: unless-stopped` starts a fresh one.

What a drop looks like now:

- for up to the query deadline (15 s) requests answer `503 db_unavailable` with `Retry-After: 5`;
  each one leaves a `PostgreSQL недоступен` line in the API log;
- an idle connection that broke leaves `Простаивающее соединение с PostgreSQL оборвалось`;
- a process that exits for a restart leaves one `fatal` line, `Пул PostgreSQL не выдаёт
  соединения…` (callers waited and the pool stayed silent for twice the query deadline; API and
  worker) or `Проверка готовности не проходит…` (three failed readiness checks over at least a
  minute; API only);
- in the browser a tab opened during the burst shows «Нет связи с сервером. Повторяем
  подключение…» and goes on by itself when the server answers; mid-work an action may fail with
  «Нет связи с сервером. Повторите через несколько секунд.», while the session and the open form
  stay. Nobody is sent to the login form unless the refresh cookie is really dead.

Check:

```bash
docker ps --filter name=technic- --format '{{.Names}}\t{{.Status}}'
docker inspect -f '{{.Name}} restarts={{.RestartCount}} started={{.State.StartedAt}}' technic-api technic-worker
docker logs --since 1h technic-api 2>&1 | grep -E 'PostgreSQL недоступен|оборвалось|для перезапуска' | tail -20
```

A restart count that keeps growing means the cluster itself does not accept sessions (between
restarts nginx answers 502): check the cluster in the Yandex Cloud console. Nothing has to be done in
the portal; the API comes back within about a minute after the cluster does.

The deadlines live in `/etc/technic-portal/prod.env` and are shared by both containers:
`DB_CONNECT_TIMEOUT_MS` (5000), `DB_IDLE_TIMEOUT_MS` (30000), `DB_QUERY_TIMEOUT_MS` (15000). A query
that legitimately runs longer fails with 503; raise the deadline there and recreate the containers,
because a restart does not reread `env_file`:

```bash
docker compose -f deploy/docker-compose.yml -p technic up -d --force-recreate technic-api technic-worker
```

A one-off maintenance script with long queries takes its own value for one run, for example
`docker compose -p technic run --rm -e DB_QUERY_TIMEOUT_MS=600000 …`.

## Backup / restore

- **PostgreSQL**: автобэкапы + PITR в Yandex Managed; периодически проверять restore.
- **Секреты**: `/etc/technic-portal/prod.env` и `certs/` — в защищённом хранилище.
- **S3**: файлы в cloud.ru; при необходимости — версионирование/репликация бакета.

## Мониторинг и алерты

- Логи — pino JSON с redaction.
- Health API: `/health/live`, `/health/ready` (на контейнере `technic-api:3000`).
- Обязательные алерты: недоступность VPS/`infra-nginx`/api, ошибки PostgreSQL,
  лимит соединений, рост 5xx, `jobs` в `dead`, ошибки S3, истечение TLS,
  аномалии логина, изменения ролей (audit), письма в `mail_messages.failed`.

### Жалоба «печать не работает» (ADR 0148)

Печать — единственная долгая ручка портала, и у неё своя лестница сроков. Что искать в журнале
API, в порядке убывания частоты:

```bash
docker compose -f deploy/docker-compose.yml -p technic logs --since 6h technic-api \
  | grep -E 'печать: (не уложились|конвертация|отменена)'
```

| Строка журнала                           | Что означает                                                        | Куда смотреть                                                       |
| ---------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `печать: не уложились в срок`            | конвертер не успел за отведённое (`budgetMs`, `elapsedMs` в строке) | загрузка VPS: печать упирается в срок только на занятой машине      |
| `печать: конвертация бланков в PDF`      | LibreOffice упал; рядом `code`, `signal` и его `stderr`             | чаще всего место на диске или память в контейнере API               |
| `печать: отменена — запросивший её ушёл` | человек закрыл окно; это норма, а не отказ                          | тревожит только частота: много таких — печать долгая, смотрите срок |

Человеку при этом приходит `print_timeout` (не успели) либо совет выгрузить файлом (упал
конвертер) — разные коды означают разные причины, и путать их не надо.

Одновременных конвертаций не больше `PRINT_CONCURRENCY` (по умолчанию 2), остальные ждут в
очереди. Если печать стала вязкой у всех разом, а `elapsedMs` в норме, — упирается очередь, и
поднимать надо её, а не сроки.

### Метрики почты (`GET /metrics` на `technic-api:3000`)

Формат — текстовый Prometheus. Наружу маршрут не проксируется: снаружи проходит только `/api/`.

Почта — единственная часть портала, которая работает без человека: письмо составляется ночью,
отправляется фоном и о своей неудаче никому не рассказывает. Ошибку в интерфейсе кто-нибудь заметит
и позвонит; молчащую рассылку — нет, и узнают о ней тогда, когда водитель не приедет. Отсюда набор:

| Метрика                                     | Что показывает                                          | Когда тревожить                  |
| ------------------------------------------- | ------------------------------------------------------- | -------------------------------- |
| `technic_mail_messages{status="failed"}`    | Письма, которые уже не уйдут (без отладочных)           | любой рост                       |
| `technic_mail_messages{status="pending"}`   | Ждут очереди                                            | не убывает дольше получаса       |
| `technic_jobs{status="dead"}`               | Задачи, исчерпавшие попытки                             | любой рост                       |
| `technic_mailing_runs_24h{status="failed"}` | Упавшие запуски рассылок за сутки                       | больше нуля                      |
| `technic_mailing_schedules_overdue`         | Включённые расписания, чьё время прошло 10+ минут назад | больше нуля — планировщик молчит |

Последняя метрика — главная для рассылок: штатный запуск сдвигает время сразу, поэтому её рост
означает, что worker не тикает или не достучался до API (`INTERNAL_API_TOKEN`, `INTERNAL_API_URL`).

Отладочные письма (`is_test`) из счётчиков исключены: проверка вёрстки не должна читаться как сбой
доставки.

### Метрики капчи (там же, `GET /metrics`)

Капча внешняя — Yandex SmartCaptcha (ADR 0130), и ломается она молча в обе стороны: сервис может
перестать отвечать (тогда портал пропускает всех) или начать отвечать «всё в порядке» на что
угодно (тогда портал пропускает всех, но выглядит здоровым). Отсюда три метрики.

| Метрика                                            | Что показывает                                                             | Когда тревожить                                                                                                                                                                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `technic_captcha_checks_total{result="fail_open"}` | Проверки, пропущенные вслепую: сервис не ответил или ответил невнятно      | любой рост за 15 минут — предупреждение; непрерывно дольше 5 минут — тревога                                                                                                                                                          |
| `technic_captcha_invalid_token_rejected`           | 1 — заведомо мусорный токен отвергнут; 0 — принят или проверить не удалось | ноль — тревога                                                                                                                                                                                                                        |
| `technic_captcha_canary_last_run_seconds`          | Время последней завершённой попытки canary                                 | возраст больше двух часов — тревога. Правило вешать только там, где `technic_captcha_enabled = 1`: при выключенной капче canary не запускается, и отметка остаётся нулём — иначе на любом стенде без ключей возраст считается от 1970 |
| `technic_captcha_enabled`                          | 1 — ключи заданы и проверка работает                                       | ноль в production — тревога: API с такими ключами не должен был подняться. Отличает «капчу выключили правкой env» от «регистраций не было»: у выключенной все счётчики нули                                                           |

Что означает `fail_open`. Серверная проверка при недоступности сервиса намеренно пропускает
запрос (ADR 0130 п. 5): отказ закрыл бы регистрацию и восстановление пароля целиком. В это время
формы держат только лимиты по адресу (5 попыток за 10 минут) и honeypot, поэтому непрерывный
`fail_open` — состояние «портал открыт», а не «немного деградировал».

Что означает ноль в `invalid_token_rejected`: ограниченный режим SmartCaptcha (платёжный аккаунт не
`ACTIVE`/`TRIAL_ACTIVE` — сервис отвечает `ok` на всё, и капча не защищает); неверный серверный ключ
(сервис отвечает `403` — в логе рядом будет «SmartCaptcha отвергла сам запрос»); или проверка не
удалась. Первым делом — лог API за последний час, затем статус платёжного аккаунта в консоли Yandex
Cloud.

Чего эти метрики НЕ показывают: что настоящий токен принимается. Самый неприятный случай — ключи
исправны, а боевой домен не внесён в список сайтов капчи: сервер видит здоровый сервис и рисует
единицу, а виджет в браузере токена не выдаёт, и три формы стоят закрытыми. Это ловится только живым
прохождением формы после релиза.

Два значения разделены намеренно: gauge — исход последней попытки, отметка времени — факт того, что
попытка была. Молчащий canary виден по возрасту отметки, плохой результат — по нулю; в одном
значении эти сигналы неразличимы.

**Missing series is an alarm of its own.** The captcha series live in the API process, not in the
database, so `GET /metrics` returns them in every answer — the full one and the fallback it gives
when the database part fails. A scrape without `technic_captcha_checks_total` is therefore an
exporter defect, and the growth rule above is blind while it lasts. From 24.08 until the
21.12.2026 security review this series was missing (lost in the merge `f72d02ed`), so the
`fail_open` rule never fired. Keep two rules next to the growth rule:

| Rule                                                             | Meaning                                                                               |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `absent(technic_captcha_checks_total{result="fail_open"})` > 10m | the exporter lost the series: the captcha alert is blind — alarm                      |
| `technic_metrics_database_ok == 0` > 5m                          | the scrape is partial: database series are missing, check `/health/ready` and the log |

`technic_metrics_database_ok` separates the two failure modes that used to look the same: a failed
database collection (`0`, process series still present) and a series missing from a healthy scrape
(`1`, series absent). Until both rules are in the monitoring system, watch the API log for
`SmartCaptcha: проверка пропущена (fail-open)` as the fallback signal.

### Turning the captcha off for a while

When SmartCaptcha misbehaves — the widget gives no token, people are refused on a solved check —
and the forms must keep working while the cause is investigated, pause it instead of removing the
keys (ADR 0130, item 16). Without the keys the API does not start in production at all.

```bash
# On the VPS: keep both SMARTCAPTCHA_* keys, add the pause, recreate only the API
echo 'SMARTCAPTCHA_DISABLED=true' | sudo tee -a /etc/technic-portal/prod.env
docker compose -f deploy/docker-compose.yml -p technic up -d --force-recreate technic-api

# Check from anywhere: the portal must get no key, so it hides the field
curl -s https://auto.su10.ru/api/v1/auth/captcha -H 'X-Client-Contract: 7'   # {"clientKey":null}
```

The header is required: without it the request reads as client contract 1, below the production
floor, and gets `426 client_upgrade_required` instead of the answer. `7` is the portal's current
`CLIENT_CONTRACT` (`apps/web/src/shared/api/clientContract.ts`); any value at or above the floor
works.

- Only the exact `true` pauses; any other value leaves the captcha on. A release older than the
  switch ignores the variable altogether.
- The API log says `SmartCaptcha выключена владельцем` at every start, `technic_captcha_enabled`
  drops to 0 (its alarm is expected for the duration), and the `deploy-auto` captcha preflight
  prints `ПРОПУЩЕН` and passes instead of asking Yandex.
- Registration, resending the verification mail and password reset then rest on the per-address
  limits (5 per 10 minutes), the honeypot and the per-account cooldown — the same protection as
  during a Yandex outage (fail-open).
- A tab opened before the switch already holds the key and keeps the widget until reloaded.

To turn it back on: delete the `SMARTCAPTCHA_DISABLED` line, recreate `technic-api`, check that
`/api/v1/auth/captcha` (same header) returns the `ysc1_…` key again, then pass the registration form by hand on
the production domain — only a live pass shows that a real token is accepted.

## Почта: очередь и разбор жалоб «письмо не пришло»

Письмо составляет API и кладёт в `mail_messages` вместе с задачей `send_email` — одной транзакцией.
Отправляет `technic-worker`: он же ограничивает частоту (`MAIL_MAX_PER_MINUTE`) и проставляет
результат. Тело письма хранится готовым, поэтому повтор отправляет ровно то, что было составлено.

Состояния письма: `pending` — ждёт очереди, `sent` — принято SMTP-сервером (в `sent_at` время, в
`provider_id` идентификатор у провайдера), `failed` — не уйдёт уже никогда.

```bash
# Что не отправлено прямо сейчас и почему
psql "$DATABASE_URL" -c "select kind, status, to_email, subject, last_error, created_at
  from mail_messages where status <> 'sent' order by created_at desc limit 20;"

# Письма конкретному человеку — первый вопрос при «мне ничего не приходило»
psql "$DATABASE_URL" -c "select kind, status, sent_at, provider_id, last_error
  from mail_messages where to_email = 'ivanov@example.ru' order by created_at desc limit 20;"

# Очередь отправки: задачи, которые ещё не выполнены
psql "$DATABASE_URL" -c "select status, count(*) from jobs where type = 'send_email' group by 1;"
```

Что означают состояния и что делать:

- **`pending` дольше нескольких минут, задача `pending` с далёким `next_run_at`** — упёрлись в
  потолок отправки: рассылка растянута во времени намеренно. Проверить `MAIL_MAX_PER_MINUTE` против
  тарифа провайдера.
- **`pending`, а задач `send_email` нет вовсе** — почта выключена (`MAIL_ENABLED=false`) либо worker
  не поднялся. Письма дождутся включения: задача откладывается, а не тратит попытки.
- **`failed` с текстом ответа SMTP 5xx** — окончательный отказ: адрес не существует, домен не
  принимает почту, отправитель отвергнут. Повторять бессмысленно, надо чинить адрес: у водителя — в
  карточке справочника, у пользователя — в его учётке.
- **`failed` после исчерпания попыток** — временные отказы не кончились: смотреть `last_error` и
  доступность провайдера.
- **письмо `sent`, но человек его не видит** — искать в спаме и проверять DNS домена отправителя
  (`docs/setup-infra.md`, п. 5.1): просроченный или отсутствующий DKIM/SPF выглядит именно так.

Секретов в журнале нет: тела auth-писем содержат ссылку с одноразовым токеном, поэтому доступ к
содержимому писем даётся отдельно от обычного администрирования, а в логи тело не пишется.

**Проверить доставку руками.** Администрирование → **Рассылки** → «Отладочная отправка»: тип
письма и получатель из числа действующих администраторов (право `mailings.manage`). Письмо уходит
по-настоящему — с пометкой `[ТЕСТ]` в теме и недействительными ссылками, — но помечено `is_test` и
в статистику запусков не попадает. Каждая отправка пишется в аудит как `mailing.test_sent`. Этим и
проверяется боевая настройка после правки DNS или смены SMTP-провайдера:

```bash
# Отладочные письма за сутки: что отправляли и чем кончилось
psql "$DATABASE_URL" -c "select kind, to_email, status, last_error, created_at from mail_messages
  where is_test and created_at > now() - interval '1 day' order by created_at desc;"
```

## Оргтехника: включение приёма ответов по почте

ADR [0258](adr/0258-service-request-mail-replies.md). A reply to a portal letter about an
office-equipment request («СО-<номер> · …») becomes a message of that request's discussion. The
worker reads a mailbox folder, the API decides what each letter is.

**State at release: OFF, on purpose.** The customer has not granted IMAP access yet (02.12.2026).
With no `SERVICE_REPLY_MAIL_*` settings the worker starts exactly as before and prints one line,
`Приём ответов по почте выключен: SERVICE_REPLY_MAIL_ENABLED не true`. Nothing in the portal depends
on the intake: letters already carry `Reply-To: repair@…`, people answer there and read the answers
there, as before.

### What the customer sets up (two things, both on THEIR side)

1. **A folder** in the mailbox the worker will log in to, e.g. `Ответы`. The worker reads only this
   folder. The exact path is whatever the server's `LIST` says: separators differ (Yandex uses `|`,
   a nested folder looks like `INBOX|Ответы`, not the name shown in the web interface). A folder
   that does not exist or is spelled differently shows up as `Папка «…» в ящике не открывается` in
   `last_error` (below).
2. **A server-side rule that COPIES (does not move) to that folder** the mail arriving at
   `repair@`. People keep working in `repair@`: a copy leaves their mail where it was.
   - **Put a condition on the rule: subject contains `СО-`** (and `CO-`, the Latin spelling people
     type by accident). Without it every letter that reaches `repair@`, spam included, becomes a row
     of the administrator's list of unmatched letters — the intake takes everything it is given and
     answers with a reason, it does not guess what was meant.
   - The rule must not copy letters SENT from `repair@` (the portal's own, and staff's). If it does,
     nothing breaks: the intake drops them as `own_channel`. It only fills the log.

### What staff must know

**A reply written from the shared `repair@` mailbox itself does NOT reach the discussion.** The
`From` of such a letter is the portal's own channel address, and the intake drops every letter with
that sender (reason `own_channel`): the address says nothing about WHO of the staff wrote, and the
same `From` is what anybody who forged it would carry. To put an answer into the discussion, write it
in the portal, or answer from your own address when you have a portal account that takes part in
the request (it is then recorded under your name).

### Settings

Worker (`/etc/technic-portal/prod.env`; the worker reads them at start, so **restart the worker**
after a change). The folder has no default.

| Variable                                     | Meaning                                                             | Default    |
| -------------------------------------------- | ------------------------------------------------------------------- | ---------- |
| `SERVICE_REPLY_MAIL_ENABLED`                 | the switch; anything but `true` — dormant                           | `false`    |
| `SERVICE_REPLY_MAIL_TRANSPORT`               | `imap`, or `dir` (a directory of `.eml` files, for checks)          | `imap`     |
| `SERVICE_REPLY_MAIL_IMAP_HOST` / `_PORT`     | server and port                                                     | — / `993`  |
| `SERVICE_REPLY_MAIL_IMAP_SECURE`             | `true` — TLS on 993, `false` — STARTTLS on 143; never cleartext     | `true`     |
| `SERVICE_REPLY_MAIL_IMAP_USER` / `_PASSWORD` | the mailbox account; the password is read by the worker only        | —          |
| `SERVICE_REPLY_MAIL_IMAP_MAILBOX`            | the folder; **required**, `INBOX` is lawful but must be said aloud  | —          |
| `SERVICE_REPLY_MAIL_IMAP_PROCESSED_MAILBOX`  | move taken letters here; empty — mark them read                     | empty      |
| `SERVICE_REPLY_MAIL_DIR`                     | the directory of the `dir` transport                                | —          |
| `SERVICE_REPLY_MAIL_ACCOUNT`                 | the key of the cursor in the portal                                 | `replies`  |
| `SERVICE_REPLY_MAIL_POLL_INTERVAL_MS`        | how often to visit                                                  | `300000`   |
| `SERVICE_REPLY_MAIL_BATCH`                   | letters per visit                                                   | `50`       |
| `SERVICE_REPLY_MAIL_MAX_SIZE_BYTES`          | a letter over this is NOT downloaded (an unmatched row `too_large`) | `20971520` |

The API reads three of them (the same `prod.env`): `SERVICE_REPLY_MAIL_ACCOUNT`,
`SERVICE_REPLY_MAIL_MAX_SIZE_BYTES` (it sets the route's body limit, with the base64 overhead) and
`SERVICE_REPLY_MAIL_RAW_TTL_DAYS` (how long the raw letter stays in the storage, `30`). The worker
and the API must agree on the account and on the size cap; restart both after changing them.
`INTERNAL_API_TOKEN` must be set for both, or the worker prints
`…включён, но INTERNAL_API_TOKEN не задан` and does not read the mailbox.

### Switch on

1. The customer creates the folder and the rule; check that a test letter with `СО-1` in the subject
   lands in the folder.
2. Set the variables above, `SERVICE_REPLY_MAIL_ENABLED=true` last.
3. `docker compose -p technic up -d technic-worker` (the worker only).
4. In the worker's log, once: `Приём ответов по почте включён` with the account, the transport and
   the folder. Instead of it, `…включён, но не настроен, не хватает: …` names what is missing.

### Check the first letters

Send a reply to a portal letter of a test request from a portal account (not from `repair@`), wait a
polling period (five minutes by default), then:

```bash
# The worker: it logs a visit only when it did something or ran into something
docker compose -p technic logs --since 15m technic-worker | grep "Приём ответов по почте"

# The mailbox: when it was last visited, why it could not be read, where the cursor stands
psql "$DATABASE_URL" -c "select account, uid_validity, last_uid, last_poll_at, last_error,
  stuck_attempts from service_reply_mail_mailboxes;"

# The letters: what the portal made of each
psql "$DATABASE_URL" -c "select received_at, status, reason, from_address, subject, request_id,
  chat_message_id from service_reply_mail_letters order by received_at desc limit 20;"
```

A matched letter is a message in the request's «Обсуждение» with «получено по почте от <адрес>»;
its files are visible to the service side and hidden from the requester («Вложения доступны
службе»).

**If the first test reply is `ignored` as `own_channel` or `auto_reply`, the server rule is wrong,
not the portal.** Such a letter arrives with the portal's own address in `From`, or with an
`Auto-Submitted` header, when the rule FORWARDS or REDIRECTS the mail (the server rewrites `From`
to the mailbox's own address or marks the letter as automatic) instead of COPYING it. Ask the
customer to change the action of the rule to «copy to folder» (keep the original in the inbox) and
send the test again; the earlier letter will not be taken a second time, its row stays as it is.
What the other outcomes mean and what to do:

| `status` / `reason`                | Meaning                                                               | Do                                                                                                                                                                              |
| ---------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `matched` / `ok`                   | became a message                                                      | nothing                                                                                                                                                                         |
| `unmatched` / `no_number`          | no `СО-<n>` in the subject                                            | attach by hand (the list)                                                                                                                                                       |
| `unmatched` / `ambiguous_number`   | two different numbers                                                 | attach by hand                                                                                                                                                                  |
| `unmatched` / `thread_mismatch`    | answers a letter about ANOTHER request than the subject names         | read it, attach by hand to the right one                                                                                                                                        |
| `unmatched` / `request_not_found`  | the number names no (or an archived) request                          | check the number                                                                                                                                                                |
| `unmatched` / `unknown_sender`     | the address is no active account and no assigned company's mailbox    | the sender is a stranger or writes from another address: read it, attach, or put the address into the company's card, field «Email для заявок» (its shared mailbox)             |
| `unmatched` / `sender_not_allowed` | an account, but not a party of THAT request                           | read it, attach by hand                                                                                                                                                         |
| `unmatched` / `request_closed`     | the request is «Принята» or «Отменена»                                | read it, reopen if needed                                                                                                                                                       |
| `unmatched` / `empty_body`         | nothing left after the quotes and the signature are cut               | read the raw letter                                                                                                                                                             |
| `unmatched` / `too_large`          | over `SERVICE_REPLY_MAIL_MAX_SIZE_BYTES`; the body was not downloaded | ask for a smaller one                                                                                                                                                           |
| `ignored` / `auto_reply`, `bounce` | a robot or a delivery report                                          | nothing — but on the FIRST test letter it means the server rule forwards or redirects instead of copying: fix the rule (see above)                                              |
| `ignored` / `own_channel`          | sent from the portal's own address                                    | staff's answer from the shared mailbox: see «What staff must know»; on the FIRST test letter the server rule forwards or redirects instead of copying: fix the rule (see above) |
| `ignored` / `processing_failed`    | the intake failed on this very letter ten times and gave up           | read the worker's and the API's log around its UID; the raw letter is NOT stored                                                                                                |

### The list of unmatched letters in the portal

The `unmatched` rows are worked in the portal: «Оргтехника» → the tab **«Нераспознанные письма»**
(ADR 0258, L1–L7), for the administrator and the holder of «Ведение»; nobody else sees it. The tab
does not exist until the worker has visited the mailbox once (a row in `service_reply_mail_mailboxes`)
— no tab on a fresh portal is not a fault, and it is the first sign that the intake has not run. The
badge is the number of letters waiting.

- **Open** a letter: the text, the sender, the reason, the names of the attachments, and the request
  its subject named (when it is open the number is already in the field).
- **Attach** by the request's number: the letter becomes a message of that request «получено по почте
  от <адрес>», its files are the service's, the office is mailed. Needs an OPEN request that the
  operator sees. The message has no author (the sender is named by the address), the history of the
  request says «привязано вручную: <кто>», the audit has the line `serviceReplyMail.attach`.
- **Discard**: for spam, a stranger's letter or a letter nobody can use. Final: the letter leaves the
  list, stays in the log as `ignored / discarded`, and cannot be brought back.
- **A letter whose raw is gone can only be discarded** (the screen says so): the raw letter is deleted
  thirty days after it was taken, and a letter over the size cap (`too_large`) never had one. So the
  list should be read at least every few days — a letter left for a month loses its files. To save
  the TEXT of an old letter, copy it from the screen before discarding.
- **Taking a raw letter out of the storage** (a `parse_failed` letter, or any letter whose text the
  portal does not show well): the portal never hands the raw letter to a browser. An administrator
  with access to the bucket takes it by its key, within the thirty days:

  ```bash
  psql "$DATABASE_URL" -c "select id, raw_object_key, raw_expires_at from service_reply_mail_letters
    where id = '<letter id>';"
  aws s3 cp --endpoint-url "$S3_ENDPOINT" "s3://$S3_BUCKET/<raw_object_key>" ./letter.eml
  ```

  Open the `.eml` in a mail client on a machine that is not the server; it is an unscreened file from
  a stranger, so read it as text and do not open its attachments there. After `raw_expires_at` the
  object is gone.
- **A letter to a closed request** (`request_closed`) cannot be attached to it: reopen the request
  first, or attach to the request the answer really belongs to.

### When it does not work

- **`last_error` of the mailbox row is not empty** — the worker could not read the mailbox (wrong
  password, no folder, TLS). The text is the server's. The row is cleared by the first letter taken
  after the fix.
- **`last_poll_at` is old** — the worker is not asking: the intake is switched off, the worker is
  down, or the API did not answer (`Приём ответов по почте: API не ответил` in the worker's log).
- **The cursor stands, the folder has letters** — the API refused the letter at the cursor. A 503
  (`service_reply_mail_paused`) is the storage being down: nothing is lost, the letter waits and the
  stuck counter does not grow. Another refusal grows `stuck_attempts`; after ten the letter is
  closed as `processing_failed` and the mailbox moves on.
- **A reply sent, no message** — look the letter up by address and subject in
  `service_reply_mail_letters`; the reason is there. No row at all means the letter never reached
  the folder (the server rule) or the worker has not visited yet.

### Switch off

Set `SERVICE_REPLY_MAIL_ENABLED=false` (or remove the variables) and restart the worker. Letters
already in the folder stay there and the cursor stays where it was: switched on again, the worker
reads from the cursor, nothing is lost and nothing is taken twice. Messages that already entered
discussions stay (the discussion only grows). To stop the copying itself, remove the rule on the mail
server.

### Retention and the storage

The raw letter (`message/rfc822`) of a matched or unmatched letter is kept `SERVICE_REPLY_MAIL_RAW_TTL_DAYS`
(30) days under `service-reply-mail/raw/`, then deleted by a delayed job; the row, the text and the
list of attachments stay. A person attaching an unmatched letter by hand re-reads the raw letter, so
the list can be worked through within those thirty days. The files of a matched reply are ordinary
files of the discussion (`service-reply-mail/files/`), kept as long as the message. Objects that
nothing refers to (a process that died between the storage and the database) are found by the prefix
`service-reply-mail/`.

### Check on a machine without a mailbox

`SERVICE_REPLY_MAIL_TRANSPORT=dir`, `SERVICE_REPLY_MAIL_DIR=/path/to/folder` and `.eml` files put into
it. The state of the directory (which file got which UID) lives next to it, in
`<folder>.device-mail-state.json`; delete it to start over.

## Рассылки по расписанию

Расписания заводит администратор: **Администрирование → Рассылки** (право `mailings.manage`).
Часы держит `technic-worker`: раз в минуту (`MAILING_TICK_INTERVAL_MS`) он спрашивает у API, чьё
время наступило, и просит выполнить запуск — сборка письма живёт в API, где есть права и область
видимости получателя (ADR 0075).

Для этого worker'у нужны две переменные в `/etc/technic-portal/prod.env`: `INTERNAL_API_TOKEN`
(общий секрет, одинаковый у API и worker) и `INTERNAL_API_URL` (по умолчанию
`http://technic-api:3000`). Без токена планировщик молчит, а `/internal/mail/*` отвечает `401`.
Наружу этот префикс не проксируется — во фронтовом nginx стоит явный `return 404`.

Что важно знать при разборе:

- **Двойной рассылки не бывает** даже при двух worker'ах: запуск уникален парой
  «расписание + назначенное время», второй экземпляр получает отказ и не делает ничего.
- **Повтор запуска безопасен**: ключ письма включает идентификатор запуска, поэтому повторное
  выполнение не создаёт новых писем. Упавшую рассылку можно просто выполнить заново.
- **Границы данных зафиксированы** в самом запуске (`period_start`/`period_end`) — повтор возьмёт те
  же дни, а не пересчитает окно от момента повтора.
- **Статистика запуска** показывает не только отправленное: `withoutEmail` — водители с рейсами, но
  без адреса (пробел справочника), `excluded` — исключённые администратором, `empty` — те, у кого
  после вычета исключённых дат рейсов не осталось.

```bash
# Что и когда сработает дальше
psql "$DATABASE_URL" -c "select name, type, is_enabled, send_at, run_weekdays,
  window_from_days, window_days, next_run_at
  from mailing_schedules order by next_run_at nulls last;"

# История запусков с итогами
psql "$DATABASE_URL" -c "select planned_at, status, is_manual, stats, error
  from mailing_runs order by created_at desc limit 20;"

# Письма конкретного запуска
psql "$DATABASE_URL" -c "select to_email, status, sent_at, last_error
  from mail_messages where mailing_run_id = '<uuid>' order by created_at;"
```

Если рассылка не ушла: сперва `mailing_runs` (создан ли запуск и в каком он статусе), затем
`mail_messages` того же запуска (составлены ли письма), затем очередь `jobs` типа `send_email`.
Пустой `next_run_at` у включённого расписания означает, что срабатывать больше нечему — например все
дни выполнения попали в исключения.

### Ролевые сводки

Сводка (`role_digest`) собирается каждому получателю своя: таблицы одни и те же, а строки в них —
только те, что человек видит в портале под собой (ADR 0078, ADR 0093). Адрес в расписании отвечает
лишь на вопрос «кому отправлять» — и с ADR 0111 адрес этот **право**, а не имя роли
(`mailing_schedule_permissions`). Право считается эффективным: дала его должность или назначенный
набор (ADR 0106), для рассылки разницы нет.

- **Получатель обязан иметь подтверждённый адрес** — иначе он в рассылку не попадает вовсе.
- **Пустая сводка не отправляется** и считается в статистике запуска как `empty`: если эта цифра
  равна числу получателей, значит рассылка настроена на тех, кому нечего показать. А если в итогах
  нули по всем счётчикам сразу — получателей не нашлось вовсе, и первым делом надо смотреть, есть ли
  у расписания хоть одно право-адресат.
- **Содержание — две таблицы по действующим путевым листам**: перевозки (4-П и форма № 3, по дате
  рейса) и техника на объектах (ЭСМ-2, по пересечению недели листа с окном). Нет листа — нет
  строки: рейсы на арендной технике в сводке не видны ни строкой, ни счётчиком, потому что лист на
  неё выписывает арендодатель. На жалобу «в письме не все рейсы» смотреть надо сюда.
- **Окно смотрит вперёд**: `window_from_days` (0 — сегодня, 1 — завтра) и `window_days`. «За вчера»
  сводка больше не рассказывает — разделов событий нет.
- **Аудитория задаётся отбором, а не исключениями**: режимы `all`/`selected` в
  `scope_mode`/`recipient_mode` и перечни в `mailing_schedule_scopes` /
  `mailing_schedule_recipients`. Режим `selected` фиксирует набор: заведённая позже площадка и
  новый сотрудник в рассылку сами не попадут, их надо отметить руками.

**После выката миграции `0124` расписания сводок перечитать глазами.** Прежний период сводки был
ретроспективным («за вчера», «за прошлую неделю»), а содержание письма переписано целиком и говорит
теперь о будущем — сохранить смысл было нечем. Перенос выбрал умолчание по времени отправки:
утренние (до 12:00) — на сегодня, вечерние — на завтра, недельные — на 7 дней вперёд. Настройка
правдоподобная, а не эквивалентная: пока каждое расписание не перечитали, что именно уходит людям,
видно только из этой таблицы.

```bash
# Окно и аудитория каждой сводки после переноса
psql "$DATABASE_URL" -c "select name, send_at, run_weekdays, window_from_days, window_days,
  request_scope, scope_mode, recipient_mode, show_trips, show_onsite
  from mailing_schedules where type = 'role_digest' order by name;"
```

```bash
# Кому ушла сводка последнего запуска и с какой темой
psql "$DATABASE_URL" -c "select to_email, status, subject from mail_messages
  where kind = 'role_digest' and mailing_run_id = '<uuid>' order by created_at;"
```

#### Addressing by permission (ADR 0111): the role addressing is gone

Migration `0151` moved the addressing to `mailing_schedule_permissions` and filled it from live
data; the one-off audience check after it (`check:mailing-audience`) compared the old role addressing
with the new one by name. Both halves of that comparison are history now: a later release drops
`mailing_schedule_roles`, and the check leaves with it — there is nothing left to compare against. A schedule without any addressee permission writes to nobody; it is set in the schedule
form («Права-адресаты»), and `digest-role-audience.db.test.ts` keeps orphan permissions (rows outside
the code dictionary) from going unnoticed.

## Подтверждение адреса при регистрации

Заявка на регистрацию заводится неподтверждённой, и письмо со ссылкой уходит в той же транзакции
(ADR 0072). Пока адрес не подтверждён, активация отклоняется — администратор видит это в колонке
«Адрес» списка пользователей.

- Ссылка подтверждения живёт `MAIL_VERIFY_TTL_SECONDS` (сутки), ссылка сброса пароля —
  `MAIL_RESET_TTL_SECONDS` (час). Оба значения в `/etc/technic-portal/prod.env`.
- Повторное письмо человек запрашивает сам на `/verify-email`: не чаще одного на учётку за пять
  минут и пяти запросов с адреса за десять.
- Заявка, не подтверждённая за `MAIL_REGISTRATION_EXPIRY_DAYS` (по умолчанию 7 дней), уходит в
  архив — адрес освобождается, и человек регистрируется заново. Ноль и меньше выключают закрытие.
- Ручного обхода подтверждения нет. Если письмо до человека не доходит, учётку заводит
  администратор — такая считается подтверждённой по факту создания.
- При `MAIL_ENABLED=false` саморегистрация отвечает `503`: заявку, которую невозможно подтвердить,
  портал не заводит.

```bash
# Заявки, ждущие подтверждения адреса
psql "$DATABASE_URL" -c "select email, created_at from users
  where deleted_at is null and role is null and email_verified_at is null order by created_at;"

# Ушло ли письмо конкретному человеку и что ответил SMTP
psql "$DATABASE_URL" -c "select kind, status, sent_at, last_error from mail_messages
  where to_email = 'ivanov@example.ru' order by created_at desc limit 5;"
```

## Аренда задач в очереди

`technic-worker` берёт задачу в работу под аренду: строка помечается `running`, за ней
записывается воркер (`locked_by`) и срок (`locked_until`). Пока аренда жива, задачу никто не
перехватит; когда истекает — возврат в очередь забирает её обратно, тратя попытку. Тратя, а не
обнуляя: задача, которая убивает процесс, снаружи неотличима от штатного перезапуска при выкате, и
без счётчика получился бы цикл «взял — умер — взял».

- `WORKER_LEASE_MS` в `/etc/technic-portal/prod.env` — срок аренды, по умолчанию **300000** (пять
  минут, как было до появления параметра). Минимум 30 секунд; значение ниже или мусор — берётся
  умолчание с предупреждением в лог.
- Аренда **продлевается** heartbeat'ом, пока воркер жив, поэтому длинная задача её не переживает.
  Но продление говорит «процесс жив», а не «работа идёт»: у каждого долгого вызова обязан быть
  собственный таймаут (у распознавания талонов это `TICKET_OCR_HTTP_TIMEOUT_MS`).
- Задачи, застрявшие в `running`, видно так:

```bash
docker compose -p technic exec -T technic-api node -e "…"   # либо напрямую в базе:
psql "$DATABASE_URL" -c "select id, type, attempts, locked_by, locked_until
  from jobs where status = 'running' order by locked_until limit 20;"
```

Строки с `locked_until` в прошлом означают, что воркер их не довёл: следующий такт вернёт их в
очередь. Если такие строки копятся, смотрите не на них, а на воркер — перезапускается ли он.

## Worker loop watchdog: the worker exits when its loop stops moving

Every job, mail tick, mailbox tick and cleanup pass of `technic-worker` runs in one sequential loop.
One call that never returns stops all of them while the container stays `Up`: on 22.10.2026 the
queue stood for four days that way. The worker now marks each step it enters (each job of a batch,
each tick, the cleanup) and exits with code 1 when no step has been entered for
`WORKER_LOOP_STALL_MS` (default **1800000**, 30 minutes; below 10 minutes or garbage falls back to
the default with a warning). Docker restarts it; jobs it held return to the queue when their lease
expires, spending an attempt (see the section above).

The exit leaves one line in the worker log:

```text
{"level":60,"phase":"job","detail":{"jobId":"…","type":"…"},"silentMs":1800412,"msg":"Цикл worker не продвигается: worker завершается для перезапуска"}
```

`phase` is where it hung: `job` (with the job's id and type), `jobs` (claiming or reclaiming),
`mailings`, `device-mail`, `service-auto-close`, `cleanup`. One such line is a recovered hang. The
same phase again after every restart is a defect in that step: the job row ends in `dead` after its
attempts, a tick repeats on every start. Raise `WORKER_LOOP_STALL_MS` only when a legitimate step
really takes longer: the longest known one is a five-page ticket, about a quarter of an hour.

The exit cures the hang only if it ends the container. Whether it does on prod is not yet
confirmed (`docker inspect -f '{{.RestartCount}} {{.State.StartedAt}}' technic-worker`, see
ADR 0233, consequences).

## Распознавание талонов вывоза (ADR 0114)

Модуль читает сканы контрольных талонов моделью через LLM-прокси заказчика и сверяет прочитанное с
заявкой: уникальность номера, объём, дата, адрес. Выключен по умолчанию.

Читаются талоны заявок **всех типов** (ADR 0150). Сверка объёма при этом считается только там, где
объём есть: у металлолома вывезенное лежит в весе (ADR 0067), у контейнерных операций его нет
вовсе — для них работают уникальность номера, дата вывоза и адрес площадки.

### Включение

Всё в `/etc/technic-portal/prod.env`, обе службы читают одни и те же переменные и обязаны
перезапускаться **парой** — API ставит задачи, воркер их выполняет:

```
AI_PROVIDER_MODE=proxy            # stub — заглушка без сети и без расхода
PROXY_LLM_BASE_URL=https://proxyllm.fvds.ru
PROXY_LLM_TOKEN=…                 # токен оператора прокси, в репозитории его нет
PROXY_LLM_ACK_NO_PROVIDER_POLICY=1
TICKET_OCR_ENABLED=true
TICKET_OCR_MODEL=…                # слаг каталога либо `proxy` — «выбирает прокси»
TICKET_OCR_ESCALATION_MODEL=…     # пусто — каскада нет, читает одна модель
```

`TICKET_OCR_ENABLED=false` при живом транспорте — законное состояние: задачи не ставятся вовсе, а
не копятся в очереди. Обратное сочетание (`enabled` без транспорта) API отбивает на старте.

**Выключенный модуль ничего не откладывает на потом.** Задача не заводится в момент закрытия
заявки, и после включения прошлые талоны сами не прочитаются — их поднимает кнопка
«Перераспознать» в карточке, по одному файлу.

### Пусковой чек-лист (этап 0)

Пока не пройден, `TICKET_OCR_ENABLED` остаётся `false`. Порядок именно такой: каждый следующий
пункт бессмысленно проверять, пока не закрыт предыдущий.

**1. Адрес портала в списке разрешённых у оператора прокси.** Проверяется одной командой с той
машины, откуда ходит воркер:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$PROXY_LLM_BASE_URL/api/v1/chat/completions" \
  -H "Authorization: Bearer $PROXY_LLM_TOKEN" -H 'Content-Type: application/json' \
  --data '{"model":"proxy","messages":[{"role":"user","content":"ping"}],"max_tokens":1}'
```

`403` от nginx — адреса нет в списке: **токен при этом не проверялся и вызов не оплачен**. Дать
оператору egress-адреса обеих машин (API и воркера — они могут отличаться). `401` — адрес прошёл,
не принят токен. `200` — идём дальше.

**2. Картинка проходит и модель её видит.** Это главный вопрос этапа, и ответить на него чтением
документации нельзя: `chat/completions` описан без единого слова о вложениях, а модель, до которой
изображение не дошло, честно вернёт `null` по всем полям — то есть будет выглядеть как плохо снятый
талон, а не как неверный транспорт. Поэтому — проба тем же кодом, что пойдёт в бой:

```bash
set -a; . /etc/technic-portal/prod.env; set +a
pnpm --filter @technic/worker exec tsx src/ticket-ocr/probe.ts /path/to/talon.jpg
```

Печатает `x-proxy-request-id`, фактическую модель, токены и разобранные поля. Проба ничего не
пишет в базу и стоит один вызов. Исходы различаются кодом возврата — по нему её можно поставить в
скрипт:

| Код | Что на экране | Что делать |
| --- | --- | --- |
| `0` | `ГОТОВО. Прокси пропускает изображение, модель его видит…` | можно включать модуль |
| `1` | `ОТКАЗ <код> (<класс>, <область>)` и человеческая причина | смотреть таблицу причин ниже |
| `3` | `ПУСТО. Транспорт работает, но полей нет ни одного…` | повторить на заведомо читаемом скане; если и он пуст — вопрос к оператору о мультимодальности |
| `2` | отказ до вызова: файла нет, `AI_PROVIDER_MODE=stub`, файл не изображение и не PDF | поправить команду; вызов не делался и не оплачен |

Вот как выглядит закрытый allowlist — это ровно то, что портал видит сегодня:

```
Прокси:  https://proxyllm.fvds.ru
Модель:  proxy (вариант A — выбирает прокси)
Файл:    talon.jpg, 11 КБ
Страниц: 1, пробуем первую: image/jpeg, 11 КБ, sha256 0b0ce6ad53d5…

Заняло:  1103 мс
Запрос:  x-request-id fee51e42-1456-4b47-9604-3ed62870b4ad
Прокси:  x-proxy-request-id (не назван)
Биллинг: upstream (не назван)
Модель:  отработала (не названа)
Токены:  вход ?, выход ?

ОТКАЗ http_403 (terminal, subsystem)
Прокси ответил отказом доступа (403) страницей nginx: адрес воркера не в allowlist либо
неверен токен. Нужен администратор.
```

`(не назван)` в трёх строках подряд — признак того, что до прокси запрос не дошёл вовсе: свои
идентификаторы он проставляет всегда, даже отказывая.

**3. Что спросить у оператора письменно** (это не развилки, а данные, без которых нельзя считать
ни расход, ни нагрузку):

| Вопрос | Зачем |
| --- | --- |
| `clientId` портала | по нему оператор находит наш трафик, когда разбираются |
| вариант политики модели: **A** — слаг выбирает оператор, **B** — выбираем мы, **C** — фиксирован | от этого зависит `TICKET_OCR_MODEL`. При варианте A портал **выключает кэш попыток**: за одним слагом в разное время стоит разная модель, и склеенные ответы сделали бы метрики выдумкой. Значит вариант A дороже — каждая страница читается заново |
| лимиты `maxConcurrency` / `maxPending` | `TICKET_OCR_MAX_PER_MINUTE` не должен их превышать: очередь у прокси общая с чужими сервисами |
| чей ключ OpenRouter и виден ли ему наш расход | при общем ключе расход портала виден оператору, а не порталу, — сверять счёт нечем, кроме `x-openrouter-request-id` |
| что попадает в журнал прокси и надолго ли; политика хранения у OpenRouter и провайдера | талон — документ заказчика; ответ нужен письменный |
| смысл `PROXY_LLM_ACK_NO_PROVIDER_POLICY` | переменной нет в документации ни строкой, её выдали отдельно. Пока смысл не подтверждён, портал её **хранит, но не отправляет** — толковать флаг по названию нельзя |

**4. Замер на реальных сканах** — 50–100 талонов через пробу с разными моделями и разрешением;
из них откладывается неизменяемый holdout, по которому потом сверяют смену версии промпта. Только
после этого выбирается `TICKET_OCR_MODEL` и включается модуль.

### Когда «не читается»

Первое, что нужно знать: **молчание — не признак порядка**. Поэтому у подсистемы есть своё
состояние, и портал показывает его баннером над карточкой:

The portal polls this route itself, so the plainest way to read the raw answer is a browser signed
in as a user who holds `wasteRequests.ticketReview`: DevTools, Network, the request
`ticket-recognition/health`, tab Response. By hand, with the session cookie of such a browser
(«Calling an API route by hand» in «Portal cookie session»; a read needs no CSRF header):

```bash
curl -s -H 'X-Client-Contract: 9' --cookie "__Host-technic_session=$SESSION" \
  https://<host>/api/v1/waste-requests/ticket-recognition/health
```

- `ok` — работает;
- `degraded` — временный сбой (сеть, 503 прокси, лимит): портал повторит сам, в карточке видно
  «попытка N из M»;
- `unconfigured` — нужен администратор: 401/403 от прокси, не настроенный транспорт. Само не
  восстановится.

Разбирать начинают с журнала попыток в карточке заявки (сворачиваемый блок «Файлы и попытки»):
в нём стоит `x-proxy-request-id` — **именно его называют оператору прокси**. Без него разговор
сводится к «у нас что-то не читается».

Частые причины отказа:

| Что видно | Что это | Что делать |
| --- | --- | --- |
| `403` на все попытки, `unconfigured` | адрес портала не в allowlist прокси | дать оператору egress-адреса обеих машин |
| `401` | токен не принят | сверить `PROXY_LLM_TOKEN` |
| `413`, файл `unsupported` | скан больше допустимого либо не картинка и не PDF | перезалить скан; талон можно завести руками |
| `503` с `Retry-After` | очередь у прокси занята | ничего: задача переносится ровно на названный срок |

### Что видно в журнале воркера

```bash
docker compose -p technic logs -f technic-worker | grep -i "Распознавание талона"
```

Строки жизненного цикла — по одной на событие, все с `requestId` и `fileId`:

| Строка | Когда |
| --- | --- |
| `Распознавание талона: начало` | задача взята, файл ещё не скачан |
| `Распознавание талона: страница взята из кэша попыток` | вызова не было, ответ переиспользован |
| `Распознавание талона: файл разобран` | итог: `pages`, `tickets`, `skippedPages` |
| `Распознавание талона: файл отвергнут — …` | подготовка не пропустила файл: не картинка, больше лимита |
| `Распознавание талона: страница не прочитана` | отказ модели с кодом, классом и областью |
| `Распознавание завершилось в пустоту…` | заявку откатили, пока шло чтение: результат не пишется |
| `Распознавание талонов выключено: задача пропущена` | `TICKET_OCR_ENABLED=false`, а задача в очереди осталась с прежних времён |
| `Потолок обращений к прокси на минуту исчерпан: задача отложена` | сработал `TICKET_OCR_MAX_PER_MINUTE` |

Тишина в этом гребне при закрытой заявке с талоном означает, что **задача не заводилась**: либо
модуль выключен в том процессе, что её ставит, либо файл приложен не как талон. Тип заявки задачу
больше не отбирает — с ADR 0150 читаются талоны всех типов, включая металлолом и операции с
контейнерами.

Отдельный случай той же тишины: задача заведена, а **воркер её пропускает**. Так выглядит
`prod.env`, поправленный без пересоздания контейнеров: у API `TICKET_OCR_ENABLED=true` — кнопка
«Перераспознать» отвечает успехом и задачу ставит, — а воркер живёт со старым окружением и каждую
задачу закрывает строкой `Распознавание талонов выключено: задача пропущена`. Ни попытки, ни
отказа, ни следа в аудите. Проверяется одной командой:

```bash
docker exec technic-worker printenv | grep TICKET_OCR
```

### Что видно в мониторинге

`GET /metrics` на `technic-api:3000` отдаёт четыре ряда про распознавание:

- `technic_ticket_attempts_24h{engine,status,scope}` — попытки за сутки. **Алерт ставится на
  `scope="subsystem"`**: он означает «сервис не работает». `scope="item"` — «эта бумага не
  читается», человеку работа, тревоге повода нет;
- `technic_ticket_tokens_24h{direction}` — расход боевых вызовов, пока счёт оператора не пришёл;
- `technic_ticket_blind_checks{status}` — перепроверки; растущий `mismatch` означает не плохую
  модель, а неразобранную очередь арбитража;
- `technic_ticket_review_pending` — заявки в реестре «Требуют разбора», тем же предикатом, что и
  список в портале.

### Что живёт по сроку

- `TICKET_OCR_ATTEMPT_TTL_DAYS` (по умолчанию **180**) — через столько дней воркер удаляет попытку
  распознавания целиком, в той же часовой уборке, что и файлы. Попытки, на которые ссылается живой
  талон, не убираются никогда: их ответ объясняет цифру, стоящую в талоне.
- Талоны, страницы и файловые строки уходят вместе с откатом заявки из «Выполнена» — распознанное
  не переживает отката. Попытки, наоборот, остаются: они принадлежат содержимому страницы и служат
  кэшем, поэтому повторное закрытие той же бумагой не стоит ни копейки.
- `TICKET_OCR_BLIND_CHECK_RATE` (по умолчанию **0.05**) — доля подтверждённых машинных талонов,
  уходящих в слепую перепроверку. Ноль выключает её целиком: заданий не заводится.

## Срок хранения отклонённых заявок на регистрацию

`technic-worker` раз в час (`WORKER_CLEANUP_INTERVAL_MS`) сносит из архива учётки, которым отказали
в регистрации: те, что лежат в архиве дольше срока, без роли и неактивны (ADR 0063). Учётки
работавших сотрудников уборка не трогает — их держат внешние ключи, и срока хранения у них нет.

- `USER_REJECTED_REGISTRATION_TTL_DAYS` в `/etc/technic-portal/prod.env` — срок в днях, по
  умолчанию **7**. Ноль и меньше выключают уборку.
- Пока отказ в архиве, его можно вернуть в очередь: карточка учётки → **Восстановить** (право
  `archive.restore`). После уборки восстанавливать нечего.
- След остаётся в журнале: `user.purge_expired` с адресом и сроком, без актора — удалил срок, а не
  человек. Ручное удаление администратором пишется как `user.purge`.

```bash
# Сколько заявок ждёт уборки прямо сейчас
psql "$DATABASE_URL" -c "select count(*) from users where deleted_at < now() - interval '7 days' and role is null and is_active = false;"
```

## Retention of dead portal sessions (ADR 0261)

`technic-worker` deletes dead rows of `portal_sessions` in the same hourly pass
(`WORKER_CLEANUP_INTERVAL_MS`): a row that was revoked, or whose idle or absolute deadline passed,
more than **30 days** ago. A live session never matches, because it slides its idle deadline forward.
The window is the constant `PORTAL_SESSION_RETENTION_DAYS` in
`apps/worker/src/portal-session-cleanup.ts`; there is no environment variable for it. Rows go in
batches of 1000 with no long transaction and no lock on `users`, and a row somebody else holds is
skipped until the next pass. `refresh_sessions` is not cleaned: stage 1d drops that table.

- The log line is «Убраны давно закрытые сессии портала» with a `count`; «Не удалось убрать давно
  закрытые сессии портала» is a warning, and the job tries again an hour later.
- After a sign-in is questioned, its row (`ip`, `user_agent`, `created_at`, `revoked_at`) is there
  for 30 days after it ended; after that nothing remains of it but the audit log.

```bash
# How many rows wait for the next pass
psql "$DATABASE_URL" -c "select count(*) from portal_sessions where revoked_at < now() - interval '30 days' or idle_expires_at < now() - interval '30 days' or absolute_expires_at < now() - interval '30 days';"
```

## Наполнение справочника водителей

Кадровая выгрузка приезжает JSON-файлом и в git не попадает: ФИО, дата рождения и СНИЛС живых
людей в репозитории не хранятся (ADR 0037 п. 12–13).

**Наполняют только из портала, доступ к серверу не нужен** (ADR 0047). Справочники → Водители →
**Загрузить выгрузку**: портал разбирает файл и показывает, кого заведёт (база при этом не
меняется), заведение — вторым шагом. Право то же, что у заведения водителя руками
(`drivers.write`). Ошибка в файле объясняется дословно — «Петров Пётр: СНИЛС … не проходит
проверку контрольной суммы», — и чинится в самом файле. Формат файла, разбор отчёта и частые
отказы — в [инструкции](guide-staff-import.md).

Пути через сервер нет: файл на VPS не кладут, деплой справочник не наполняет и `seed:drivers`
больше не существует. Повторная загрузка того же файла ничего не дублирует — ключ человека
СНИЛС, заведённые пропускаются.

Загрузка заводит физлицо, специализацию «Водитель», трудовое отношение и удостоверение с
категориями. Серия, номер и сроки удостоверения в кадровой выгрузке отсутствуют — они остаются
пустыми, документ помечен `unverified`. Такой водитель в отбор под машину попадает (пустой срок
отбор читает как бессрочный), но графа «номер удостоверения» в путевом листе печатается пустой.
Реквизиты вносит администратор в карточке водителя: **Добавить удостоверение** с настоящими
данными, затем **Аннулировать** временное — иначе человек покажется в списке выбора дважды.

## История назначения заказа техники

Модуль ведёт «кто и на какой машине работал по дням» отдельной таблицей
`vehicle_request_assignment_changes` — вместо одного назначения на весь срок (ADR 0126, план
`docs/assignment-periods-plan.md`). Код выкачен весь: схема, автомат режимов, двери, окна портала и
исполнитель отрезкового плана бумаги. **Не сделано одно — переключение чтения** (`read_mode`), и
это отдельная операция сопровождения, описанная ниже.

| Ручка | Что делает |
| --- | --- |
| `GET /api/v1/vehicle-requests/:id/assignment-changes` | история заявки и её состояние готовности |
| `POST …/assignment-changes` (+ `/preview`) | команда машиниста: `set` и `cancel` |
| `POST …/assignment-changes/repair` (+ `/preview`) | ремонт истории: якоря, заполнение `unknown`, машина после конца срока, режим `restore` |
| `GET …/assignment-changes/repair/state` | осмотр: что в истории чинить. Ничего не пишет |
| `POST …/assignment-changes/correction` (+ `/preview`) | правка прошлого решения о машине |
| `PATCH …/period` (+ `POST …/period/preview`) | правка срока работ: продление, сокращение, гашение решений |

В портале это окна «Сменить машиниста», «Починка истории» и правка срока в карточке заказа; «Состав
по датам» — панель истории внутри первых двух.

Каждая боевая ручка двухфазна: `/preview` считает и **не пишет ничего**, боевая принимает отпечаток
предпросмотра. Протухший отпечаток — 409 `assignment_preview_stale`: «Последствия изменились с
момента предпросмотра — посмотрите их заново и подтвердите». Это норма, а не поломка: между двумя
нажатиями заявку успели тронуть.

**Конкурентная запись повторяется сама.** Двери истории и их предпросмотры работают общим планом, и
под встречной записью PostgreSQL законно отвечает им `40001` — чаще всего на счётчике номеров бланков
ЭСМ-2, который один на весь портал. Такую транзакцию портал повторяет целиком, **вместе с
планированием** (решение В4 плана периодов): человек ничего не замечает, а счёт повторов виден в
`technic_assignment_retries`. Исчерпав попытки, дверь отвечает `503` с кодом
`assignment_retry_exhausted` и заголовком `Retry-After` — это «повторите, рядом идёт работа», а не
поломка; такие случаи считает `technic_assignment_retry_exhausted` (норма — ноль).

Потолок и пауза задаются `prod.env` и действуют с перезапуска `technic-api`:
`ASSIGNMENT_RETRY_ATTEMPTS` (всего попыток, включая первую; умолчание `5`, `1` выключает повторы) и
`ASSIGNMENT_RETRY_BACKOFF_MS` (основание случайной паузы, умолчание `25`). Потолок `N` покрывает `N`
одновременных писателей и ни одним больше — это измеренный закон, а не оценка, — поэтому массовые
прогоны по модулю запускают **однопоточно**: поднимать потолок под них дороже и всё равно не
помогает.

**Чтение сегодня идёт по-старому.** `read_mode = legacy`: «кто работал» портал по-прежнему берёт из
назначения и недельных листов, а история пишется рядом. Отсюда половина здешних оговорок — часть
проверок пока считает, но никого не останавливает.

```bash
# Режим модуля: запись, чтение, поколение сверки
psql "$DATABASE_URL" -c "select write_mode, read_mode, cutover_run_id, updated_at
  from assignment_periods_control;"

# То же с площадки, когда портал недоступен или заморожен (ходит своей ролью, не прикладной)
docker compose -f deploy/docker-compose.yml -p technic --profile tools \
  run --rm assignment-mode status
```

### Режим модуля истории назначения (заморозка записи, переключение чтения)

Два независимых переключателя в одной управляющей строке (`assignment_periods_control`, миграция
`0167`): **режим записи** — `normal` | `history_frozen` | `all_frozen` — и **режим чтения** —
`legacy` | `history`. Каждый переход пишется в `assignment_periods_mode_transitions`; журнал
физически неизменяем — правку и удаление отклоняет триггер. Нормативное описание — план периодов
назначения (§6 и §10), место заморозки в окне необратимого выката —
[протокол выката](schema-cutover-protocol.md) §10; здесь только команды.

Режим меняет отдельная команда со своим доступом: `DATABASE_MAINTENANCE_URL`, а пока роль
`technic_maintenance` не заведена — `DATABASE_MIGRATION_URL`. Прикладной `DATABASE_URL` не берётся
даже как запасной: команда откажет, а не сделает молча. Прикладного окружения (JWT, S3, почта) ей не
нужно — дверь исполняет транзакцию тем соединением, которое команда ей дала.

```bash
# заморозить всю запись модуля (перед необратимым выкатом или на время разбора аварии)
docker compose -f deploy/docker-compose.yml -p technic --profile tools \
  run --rm assignment-mode set --write=all_frozen \
  --reason='<зачем>' --build=<sha образа>

# заморозить только двери истории, оставив работу портала
docker compose … run --rm assignment-mode set --write=history_frozen \
  --reason='<зачем>' --build=<sha>

# вернуть работу
docker compose … run --rm assignment-mode set --write=normal \
  --reason='окно закрыто' --build=<sha>

# журнал переходов: чем и когда переключали
docker compose … run --rm assignment-mode log --limit=20
```

`<sha образа>` — тег запущенного контейнера: `docker inspect -f '{{.Config.Image}}' technic-api`.
Умолчания у него нет намеренно: журнал читают через годы, и «переключили неизвестно чем» ничего не
доказывает. Причина обязательна, исполнитель — учётка портала, а не «system».

**Заморозка действительно останавливает запись.** `history_frozen` закрывает двери, пишущие
историю; `all_frozen` — ещё и ручную выписку ЭСМ-2 со всеми ручками смен. Отказ приходит кодом 503
(`assignment_mode_frozen`), разбор его текста — ниже, в «Заявка не даёт сменить машиниста или
технику». Заморозка ждёт активных писателей: команда возвращается, когда пишущих транзакций больше
нет, — это и есть drain, и именно поэтому она ставится **до** остановки контейнеров, а не после.

**За один вызов меняется что-то одно.** Дверь отвергает шаг, где двигаются оба режима сразу:
порядок — сначала полная заморозка, потом переключение чтения, потом разморозка. Слитые в один шаг,
они переключили бы чтение в тот момент, когда двери уже открылись, то есть без drain.

**Прямой `history_frozen → normal` запрещён** (это не сбой команды): пока история была закрыта,
ручная выписка и смены двигали отменяемость бумаги. Путь один — `all_frozen`, полная revalidation,
затем `normal`.

**Переключение чтения — операция этапа 5, а не дежурное действие.** Сегодня `read_mode = legacy`, и
`--read=history` дверь без поколения сверки (`--run=`) и аттестации деплоя (`--attestation=`) не
пропустит. Аттестация живёт полчаса и потребляется **однажды**: повторное включение той же
аттестацией отклоняет уникальный индекс журнала, а не только проверка в коде. Возврат
`--read=legacy` ни поколения, ни аттестации не требует — он бывает аварийным.

**После восстановления базы режим сверяют отдельно.** Управляющая строка лежит в той же базе и
едет в дампе, поэтому `deploy-auto --restore-db` возвращает и режим — тот, что был на момент дампа.
Предмиграционный дамп необратимого выката снимается уже под заморозкой: после восстановления модуль
останется замороженным, и разморозка — отдельный шаг.

**Если режим застрял:**

| Что видно                                                                            | Что это и что делать                                                                                                                                             |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Административный путь не ходит прикладными кредами`                                 | в окружении нет ни `DATABASE_MAINTENANCE_URL`, ни `DATABASE_MIGRATION_URL` — добавить в `prod.env` (или в отдельный `MAINTENANCE_ENV_FILE`)                      |
| `URL СОВПАДАЕТ С ПРИКЛАДНЫМ` в строке `доступ`, а `set` отказан                      | maintenance-переменная указывает на прикладную роль: читать можно, менять режим — нет. Завести `technic_maintenance` и задать свой URL                           |
| `Не названа сборка`                                                                  | не передан `--build=<sha>`; взять тег у запущенного `technic-api`                                                                                                |
| `Режим уже такой`                                                                    | переход, ничего не меняющий, в журнал не пишется. Сверить `status` — возможно, окно уже открыл кто-то другой                                                     |
| `Разморозка запрещена: у N заявок поднята метка загрязнения истории`                 | revalidation не закончена, режим остаётся `all_frozen` — это ожидание, а не тупик. Кто именно: `select num from vehicle_requests where assignment_history_dirty` |
| `Аттестация уже потреблена другим переходом` / `описывает уже не сегодняшний раскат` | аттестация одноразовая и живёт полчаса — снять новую и повторить переключение                                                                                    |
| портал лежит, а переключить нечем                                                    | это и есть аварийный вход: контейнер `assignment-mode` поднимается сам по себе, `technic-api` ему не нужен                                                       |

**Руками управляющую строку не правят.** `UPDATE` мимо двери не проходит проверки перехода и не
оставляет записи в журнале — а журнал и есть доказательство «чем и когда разрешён переход»; дописать
его задним числом нельзя.

### Заявка не даёт сменить машиниста или технику

Отказ приходит от той двери, в которую постучали, и разбирать надо **текст**, а не код: 422 общий
почти у всех.

- **«История назначения этой заявки не восстановлена: …»** (422; команда машиниста и периодная
  коррекция) и **«История этой заявки ещё не построена и не восстанавливается: …»** (422; дверь
  ремонта) — отказ не про «истории ещё нет»: строк действительно нет, но двери достраивают её сами
  при первом же обращении, и отказывают только тогда, когда достроить её **не из чего**. Причина
  дописана в тот же текст, и путь у каждой свой:
  - «заявке не назначена техника — восстанавливать историю не от чего» — назначить технику, и
    история построится при следующем обращении;
  - «на 2026-03-02 действуют два путевых листа разных машин (2 шт.) — какая из них работала, из
    бумаги не следует» — разобрать бумагу и аннулировать лишний номер;
  - «периоды действующих путевых листов пересекаются — одной шкалы из них не построить» — то же:
    оставить на каждый период один действующий лист.
- **«История заявки полна: ремонтировать в ней нечего, кроме решения о машине после конца срока и
  отмены заполнения»** (422, код `assignment_history_ready`) — заявка `ready`, блокеров нет. В этом
  состоянии ремонт принимает только `tailResolution` и отмену заполнения.
- **«Чинить нечего: машинист с 2026-03-02 — в истории заявки это уже стоит. Откройте карточку
  заявки заново: пробелы и границы там посчитаются по свежей истории»** (422; дверь ремонта) —
  названное телом уже сделано (в перечне бывают «машинист с …», «заполнение … — …», «решение о
  машине после конца срока»). Обычно это второе нажатие по устаревшему окну.
- **«Назовите машиниста на отрезках без человека: 2026-03-02 (2026-03-02 — 2026-03-08)»** (422) —
  команда двухфазна: первый `/preview` без якорей называет границы (`requiredAnchors`), второй, с
  именами, отдаёт план и отпечаток. Якорь ставится на **начало отрезка**, а не на любую дату внутри
  него: строка посреди отрезка разрезала бы его надвое и оставила первую половину без человека.
  Фамилию портал не подставляет никогда — она уезжает в бланк строгой отчётности настоящей.
- **«Якорь на 2026-03-02 не нужен: предпросмотр этой границы не называл»** и **«Якорь на дату … не
  требуется: назначить машиниста на эту дату можно отдельной командой»** (422) — прислан якорь на
  дату, которой в списке предпросмотра нет. Взять список заново.
- **«Смена статуса заказа машиниста не назначает — в истории не назван машинист: заказ ТС-123 —
  01.03.2026. Назначьте его действием „Сменить машиниста“ в карточке заказа, и повторите
  операцию»** (422, код `assignment_history_incomplete`) — это бэкстоп: чужая дверь задела дни, о
  машинисте которых история молчит, а называть людей она не вправе. Дверей шесть: смена статуса,
  смена техники заказа, запрос и виза досрочного завершения, правка срока работ, применение
  недельной заявки. **Сегодня такого отказа не бывает**: при `read_mode = legacy` вердикт уходит в
  диагностику, а операция проходит (см. «Чего сегодня нельзя»).
- **«…история и назначение расходятся по технике: заказ ТС-123 — история ведёт „ЭО-3323“,
  назначено „ЭО-4321“. Выберите, какая машина работает дальше, в окне ремонта истории»**
  (тот же код) — расходится машина, которая числится за заявкой после конца срока. Спрашивается
  только у дверей, **открывающих новые дни**: правка срока вперёд и применение недельной заявки;
  статусу и сокращению срока это расхождение не мешает. Лечится дверью ремонта, поле
  `tailResolution`:
  - `assignment_wins` — история догоняет назначение: на `dateTo + 1` пишется граница с машиной
    назначения, само назначение и ставки не трогаются;
  - `history_wins` — назначение переводится на машину истории вместе со ставками (арендной нужна
    цена за час или за смену). Это **переключение уже принятого** `assignment_wins`; первый выбор
    «работает машина истории» делается обычной сменой техники.

  Отсюда четыре отказа-подсказки двери ремонта: «Портал уже записал, что после конца срока за
  заявкой числится машина назначения. Переигрывают это решение выбором «работает машина истории»…»;
  «История и назначение сходятся на конце срока — за заявкой числится одна и та же машина, и
  выбирать не из чего. Обновите карточку заявки…»; «Портал ещё не записывал, какая машина числится
  за заявкой после конца срока, — переигрывать нечего. Первый раз машину истории выбирают обычной
  сменой техники заказа…»; «Срок работ продлили, и запись о машине после конца срока попала внутрь
  срока — она описывает рабочие дни, и этой дверью уже не снимается. Снимайте её обычной отменой
  изменения в истории заявки».

- **«Коррекция задевает действующие листы ЭСМ-2 (№ …): переоформить их по отрезкам портал пока не
  умеет — недельная сверка знает одну машину на заявку и переписала бы эти недели машиной
  назначения, то есть ровно вопреки правке. Переоформление по отрезкам включится вместе с
  переключением чтения истории; до него правьте историю на днях, которых действующие листы не
  касаются»** (422) — задет действующий лист. Номера предпросмотр называет заранее и отказом не
  отвечает: посмотреть, какие недели заняты бумагой, и брать дату вне их. Если правка нужна именно
  на этих днях — она откладывается до этапа 5 либо идёт обычной сменой техники с переоформлением
  всей бумаги заявки.
- **«Исполнить эту команду нечем: до переключения чтения истории портал печатает во всех листах,
  которые выписывает, одного машиниста — того, кто работает на день расчёта, — а листам с
  2026-03-09 нужен другой. Смена машиниста отрезком включится вместе с переключением чтения;
  сейчас машиниста меняют датой не позже сегодняшней, и работает он до конца срока»** (422) —
  плановая смена машиниста будущей датой на заявке, по которой идёт бумага. Недельная сверка,
  которая эти листы выписывает, знает **одного** машиниста заявки и напечатает его во всех
  выписанных бланках; команда, после которой бумаге нужен другой человек, ей неисполнима. Выход
  один и назван в тексте: назначать датой не позже сегодняшней. Отвечают одинаково предпросмотр и
  боевая ручка — по кругу «предпросмотр обещал, команда отказала» человек больше не ходит.
- **«Такая дата режет уже выписанную неделю надвое, а до переключения чтения истории портал ведёт
  бумагу неделями: выберите границу недели или границу существующего листа»** (422) — гейт
  совместимости у команды машиниста: пока бумага ведётся неделями, дверь пропускает только те
  команды, у которых отрезковый и недельный планы совпадают. Этот отказ теперь означает именно
  разрез недели: дата, совпадающая с границей недели или существующего листа, его не получает.
- **«Дата за пределами срока работ: запись, которая ждёт продления срока, включается вместе с
  переключением чтения истории»** (422) — дремлющая запись за концом срока пока не заводится: при
  продлении она ожила бы, и старый расчёт разошёлся бы с новым. Отмена такой записи при этом
  разрешена.
- **«Список отработанных листов, которые переоформит операция, изменился»**, **«Список
  переоформляемых бланков изменился»** (422) и **«Бумага заявки не сошлась с составом по датам —
  операция отменена»** (409, код `assignment_paper_diverged`) — между предпросмотром и командой
  бумагу заявки тронули. Повторить с нуля: предпросмотр, затем команда. Прежняя вторая дорога к
  этому 409 — смена машиниста будущей датой — закрыта отказом выше, и теперь сюжет у него один.
- **«Ремонт занёс бы в историю новые пробелы: 2026-03-02 (нет данных), …»** (422, код
  `assignment_blockers_introduced`) — команда сняла бы одну дыру и открыла другую; не записано
  ничего. Частичный ремонт разрешён, ухудшение — нет.
- **Нет права** (403). Права спрашиваются по **посчитанному исходу**, а не по составу тела: смена
  машиниста сегодняшней датой коррекционных прав не требует, та же команда мартовской датой —
  требует.
  - «Изменение задевает прошедшие дни — правит их тот, у кого есть право коррекции задним числом» и
    «Ремонт трогает прошедшие дни: нужно право на коррекцию задним числом» — нужен
    `waybills.correct` (администратор и диспетчер);
  - «Изменение глубже тридцати дней — такую коррекцию проводит администратор» и «Такую давность
    правит администратор: попросите его выполнить коррекцию истории» — нужен
    `waybills.correctBeyondLimit` (неотчуждаемое, только администратор);
  - «Вывод заявки из архива — администраторское действие» — нужен `archive.restore`.
- **Заявка в архиве**:
  - команда машиниста и периодная коррекция отвечают **404 «Заявка не найдена»**: архив они не
    открывают вовсе;
  - дверь ремонта открывает архивную заявку **по идентификатору** и без `archive.read` — но
    отвечает «Ремонт разошёлся бы с действующими бланками архивной заявки — включите режим
    восстановления» либо «Решение о машине после конца срока у архивной заявки принимается только
    вместе с восстановлением — включите режим восстановления».
    Мягкое удаление сверку не зовёт, поэтому листы, выписанные до архивирования, остаются
    действующими, и «бесплатного» ремонта архивной заявки с непустым бумажным планом не бывает.
    Режим `restore` снимает архив **той же транзакцией**, требует `archive.restore`, и половинчатого
    исхода «историю починили, а архив не сняли» не бывает;
  - «Заявка не в архиве — восстанавливать нечего» — `restore` прислан живой заявке.
- **«Модуль периодов назначения закрыт на запись (заморожена история) — операция недоступна»**
  (503, код `assignment_mode_frozen`) — идёт откат или cutover. `history_frozen` закрывает двери,
  пишущие историю; `all_frozen` — ещё и ручную выписку ЭСМ-2 со всеми ручками смен. Вины запроса
  здесь нет: посмотреть режим (`assignment-mode status`) и дождаться разморозки.
- **«Управляющая строка модуля периодов назначения не найдена — запись остановлена»** (503, код
  `assignment_mode_unavailable`) — строки в `assignment_periods_control` нет, и модуль fail-closed
  остановил запись целиком. Строку заводит миграция `0167`, а удалить её триггером нельзя — значит
  был `TRUNCATE` или ручное вмешательство. Не вставлять новую наугад: она несёт режим, и «нормальный
  по умолчанию» откроет запись там, где всё было заморожено. Сначала журнал переходов
  (`assignment_periods_mode_transitions`) и последний дамп.

### Сверка истории с выданными листами (`assignment-drift`)

Между переключением чтения и [ADR 0212](adr/0212-assignment-old-doors-write-history.md) смена
техники и повторный перевод в работу после отката меняли назначение и листы ЭСМ-2, но не историю.
Команда находит такие заказы по бумаге: у каждого действующего листа история обязана называть ту же
машину и того же машиниста на все его дни (`unknown` под напечатанным человеком — не расхождение,
Р19). Где не называет, история переписывается по листам с первого расходящегося, а после последнего
листа — по машине назначения: новой своей машине — машинист «не знаем», арендной — снятый. Листы и
назначение починка по бумаге не трогает, номера не жжёт.

Той же командой видны **следы двери ремонта** (поправка 29.09.2026 к ADR 0212): там бумагу
выпустил дефект двери, и чинить историю по такой бумаге нельзя. Отчёт делит их на пять разделов:

- **В — протекание заполнения**: у заполнения неизвестных дней нет границы, его человек тянется за
  последний день отрезка, а в `history` ему выписаны бланки вперёд. Лечится `--fix=leak`: граница
  «не знаем» возвращается в группу заполнения, бланки вперёд аннулируются через журнал коррекций;
  заявка после этого просит якорь — назначить машиниста окном «Сменить машиниста» или ремонтом;
- **А — живые бланки отменённого заполнения**: заполнение отменили, а его бланки остались. Лечится
  `--fix=fill-paper`: такие бланки аннулируются через журнал, если история на их днях никого не
  называет;
- **Б — лист, сожжённый заполнением без замены**: у дней нет бланка. Только отчёт: диспетчер
  заполняет прошедшие дни человеком сожжённого листа (если он и работал) дверью ремонта, будущие —
  якорем;
- **Г — ремонт архивной заявки без восстановления**, выпустивший или сжёгший бланки. Только отчёт:
  решается вместе с архивом — восстановить заявку и сверить бумагу либо аннулировать выписанное;
- **Д — бланк, выписанный ремонтом попутно**, на дни вне его команды (прошлое — бланк задним числом,
  о котором никто не просил). Только отчёт: оставить или аннулировать — решение пользователя.

Заявка с любым следом починку по бумаге не получает — отчёт показывает её с пометкой «сначала
лечение следа» и тем, что было бы записано. Архивные заявки — тоже только в отчёте.

Порядок на проде:

```bash
# 1. Отчёт: ничего не пишет; у каждой излечимой строки назван её --fix
docker compose -f deploy/docker-compose.yml -p technic --profile tools run --rm assignment-drift \
  --report=/var/lib/technic/assignment/drift.txt

# 2. Разбор: строки «ВРУЧНУЮ» и разделы Б, Г, Д — диспетчерам и пользователю; излечимые строки
#    сверить с карточками заказов. Можно сузить до заказов: --request=1117,1120

# 3. Лечение следа — явным перечнем и с автором (одна операция журнала на заказ)
docker compose … run --rm assignment-drift --apply --fix=leak,fill-paper --actor=<email> \
  --request=1117,1120

# 4. Повторный отчёт: вылеченного в нём нет; заказы, где был след, теперь сверяются по бумаге
docker compose … run --rm assignment-drift

# 5. Починка по бумаге — только после разбора повторного отчёта (--fix=drift — умолчание --apply)
docker compose … run --rm assignment-drift --apply --actor=<email>
```

`--actor` — учётка, чьё имя встанет автором строк истории, операции журнала и событий. Команда её
права не проверяет (её пропускает роль сопровождения), поэтому выбирать учётку с `waybills.correct`,
а для лечения глубже 30 дней — и с `waybills.correctBeyondLimit`. При заморозке записи модуля
(cutover, откат) запись отвечает отказом «закрыт на запись» по каждому заказу — дождаться разморозки.
Лечение не строится из прочитанного отчёта: под блокировкой заказа оно считается заново, и
повторный прогон уже вылеченного ничего не пишет.

Код 3 — в отчёте есть строки «ВРУЧНУЮ» или разделы Б, Г, Д. Их команда не пишет ни при каких
флагах. В сверке по бумаге это:

- **лист уже перевыписан на прежнюю машину** — история и листы сходятся, но оба ведут не ту
  машину, что назначена. Так бывает, если после потерянной смены техники прошла команда
  машиниста. Решает диспетчер: какая машина на самом деле работает. Потом либо смена техники
  окном портала, либо ремонт истории;
- **история противоречит листу посреди его дней** — разбирается по карточке заказа и журналу
  листов;
- **нет ни одного действующего листа** — сверять не с чем;
- **сначала лечение следа** — у заказа есть след двери ремонта (буквы следа в строке);
- **заявка в архиве** — решается вместе с восстановлением.

В следах «ВРУЧНУЮ» стоит с причиной: несколько заполнений или заполнение с якорем одной операцией,
лист через границу заполнения, отработанный лист, лист с показаниями, сканом или подписанной сменой,
другое заполнение на тех же днях, архив, заказ не в работе. Такое решают диспетчеры по карточке
заказа.

Каждая починка оставляет событие `assignment.drift_repair` в журнале заказа: граница, записанные
точки и расходившиеся листы. Каждое лечение — операцию журнала коррекций вида `crew` (в её снимке
`door = assignment-drift`: что вылечено и какие номера аннулированы) и событие
`assignment.drift_heal`; у аннулированных бланков причина — в `cancel_reason`, операция — в
`cancel_correction_id`.

### Переключение чтения на историю (cutover)

Операция необратимая по последствиям и делается один раз. Порядок ниже — не рекомендация, а условие:
дверь перехода проверяет каждый его шаг и без доказательств не пропустит.

**До окна — тень бэкстопа по каждой двери.** В `legacy` бэкстоп чужих дверей только записывает то,
чем в `history` ответит отказом: счётчик `technic_assignment_backstop_shadow{door=…}` и строки журнала
`assignment.backstop_shadow`. Ненулевая тень двери — не шум, а её отказ после переключения, и до окна
она обязана быть нулём или объяснена. Так было пропущено в сентябре 2026: перевод в работу оставлял
тень на каждом заказе, а после переключения отказывал всем
([ADR 0212](adr/0212-assignment-old-doors-write-history.md)).

```sql
SELECT metadata->>'door' AS door, count(*), max(created_at)
  FROM audit_log
 WHERE action = 'assignment.backstop_shadow' AND created_at > now() - interval '14 days'
 GROUP BY 1 ORDER BY 2 DESC;
```

**Само окно исполняет одна команда** — `assignment-cutover` (ADR 0196). Она проводит все шесть шагов
подряд, не перенося идентификаторы руками, и останавливается на первом же отказе. Ручной порядок
ниже при этом остаётся полностью: он нужен для разбора отказов, для аварийного входа и для случаев,
когда шаг хочется сделать отдельно.

Шаги внутри уже закрытого портала проводит [deploy/cutover.sh](../deploy/cutover.sh): он снимает
аттестацию, переносит её идентификатор в переход и зовёт окно, печатая перед каждым шагом саму
команду.

```bash
# 1. Предполёт — за день до окна и ещё раз перед ним; ничего не меняет
deploy/cutover.sh --check

# 2. Выкат кода и пол версии клиента. Пол поднимается ТОЛЬКО после выката: выше контракта
#    раздаваемой сборки его поднять нельзя — 426 получат все, включая новую вкладку
deploy-auto
deploy-auto --client-floor                  # печатает пол, контракт сборки и что можно сделать
deploy-auto --client-floor=<контракт>       # у нынешней сборки это 5

# 3. Объявление порталу: заморозка закрывает запись модулю, а не порталу, и без объявления
#    человек видит не окно, а заявку, которая молча не сохраняется
deploy-auto --maintenance=on --reason='Переключение истории назначения' --until='<когда>'

# 4. Окно: аттестация и переход (заморозка → ревалидация → поколение → сводка → переключение →
#    разморозка). Подписать переход учёткой можно, но не обязательно: --actor=<email> (ADR 0198)
deploy/cutover.sh

# 5. Снять объявление
deploy-auto --maintenance=off
```

Те же шаги 4 вручную, если нужно развести их по времени:

```bash
docker compose -f deploy/docker-compose.yml -p technic --profile tools run --rm \
  assignment-attest --build=<sha>                                  # печатает attestation-id
docker compose … run --rm assignment-cutover run --build=<sha> \
  --attestation=<attestation-id> --reason='cutover истории назначения'
```

Что стоит знать про эту команду, прежде чем на неё положиться:

- **она не заменяет ни одной проверки двери.** Всё, что решает переход, считает `setModuleMode` под
  блокировкой; собственный разбор команды — предполётный, и его отказ означает «не начинаем»;
- **аттестацию она не снимает** и не станет: разрешение переключаться и его обоснование исходят от
  разных рук. Аттестацию, которой осталось меньше десяти минут, команда отвергает **до** заморозки —
  впереди ревалидация и полное сравнение;
- **повтор доделывает, а не начинает заново.** Шаг, чей результат уже достигнут, пропускается;
  окно, оборвавшееся после переключения, повторный запуск закрывает одной разморозкой;
- **свою заморозку она снимает сама**, если дальше что-то не сошлось. Чужую — ту, что стояла до
  неё, — не трогает: снять её можно `assignment-cutover abort --build=<sha>`;
- **`--keep-frozen`** оставляет запись замороженной после переключения — для разбора в закрытом
  портале;
- **`--run=<uuid>`** продолжает уже заведённое поколение вместо нового (после обрыва на сравнении).

Дальше — тот же порядок вручную, шаг за шагом.

**Что должно сойтись до окна.**

1. **Данные готовы.** У всех заявок предиката (заказ спецтехники «В работе»/«Выполнена» со сроком,
   включая архивные) `assignment_history_state = 'ready'`. Доводит массовый прогон:

   ```bash
   # сначала dry-run — он ничего не пишет и печатает те же числа
 docker compose -f deploy/docker-compose.yml -p technic --profile tools run --rm assignment-backfill --state=/var/lib/technic/backfill.json
   # затем запись
   docker compose … run --rm assignment-backfill --apply --state=/var/lib/technic/backfill.json
   ```

   Тот же прогон с флагом `--revalidate` делает **другую** работу: не достраивает пустую историю, а
   пересчитывает валидность непустой под заданным днём. Он нужен в самом окне (шаг 1a ниже), а до
   окна им проверяют, что пересчёт проходит без отказов.

   Заявки, которым историю строить не из чего (в работе, но без назначенной машины), прогон
   пропустит: это работа диспетчера, а не оператора. Их список — в отчёте и в сводке.

2. **Клиентский гейт пройден** (И5): срок работ никто не правит старым широким маршрутом. Метрика
   `technic_assignment_legacy_period_calls` показывает число за неделю; ноль — условие перехода.
   Кто ходил:

   ```bash
   psql "$DATABASE_URL" -c "select created_at, entity_id, metadata
     from audit_log where action = 'assignment.legacy_period_call'
     order by created_at desc limit 20;"
   ```

3. **Сводка готовности зелёная.** Она и есть машинный вердикт: два яруса — `data` (готовность
   заявок, снимается прогоном) и `window` (заморозка, поколение, аттестация, гейт — снимается в
   самом окне).

   ```bash
 docker compose … run --rm assignment-report # человеку
 docker compose … run --rm assignment-report --json # машине
 docker compose … run --rm assignment-report --data # только ярус данных
   ```

**Окно выката.** Здесь считаются минуты: заморозка останавливает запись всему модулю, и портал в это
время «не сохраняет заявки».

```bash
# 1. Заморозить запись целиком и дождаться завершения активных писателей
docker compose … run --rm assignment-mode set --write=all_frozen --reason='cutover истории назначения' --build=<sha>

# 1a. Ревалидация: пересчёт состояния всей непустой истории под единым днём. Обязательна и
#     обязательно здесь — календарь двигает границу изменяемого сам, каждую полночь, а дверь
#     активации требует `validated_on = день поколения` у всех заявок. 3 тыс. заявок — 7 секунд.
docker compose … run --rm assignment-backfill --revalidate --apply

# 2. Поколение теневого сравнения — на сегодняшний день и на раскатанной сборке
docker compose … run --rm assignment-shadow start --build=<sha> # печатает run-id
docker compose … run --rm assignment-shadow run --run=<run-id> # считает цели манифеста
docker compose … run --rm assignment-shadow finalize --run=<run-id> # исход: completed или mismatch

# 3. Аттестация раската — её пишет тот, кто раскатывал (годна 30 минут, на одно переключение)
docker compose … run --rm assignment-attest --build=<sha> # печатает attestation-id

# 4. Сводка обязана быть зелёной именно с этим поколением
docker compose … run --rm assignment-report --build=<sha> --run=<run-id>

# 5. Переключение чтения. Дверь проверит всё заново под блокировкой и запишет cutover_run_id
docker compose … run --rm assignment-mode set --read=history --reason='cutover истории назначения' --build=<sha> --run=<run-id> --attestation=<attestation-id>

# 6. Разморозить запись
docker compose … run --rm assignment-mode set --write=normal --reason='cutover завершён' --build=<sha>
```

**Почему шаги нельзя переставить.** Поколение, снятое до заморозки, доказывает состояние, которое
успело измениться: legacy-транзакция, начатая до проверки, закоммитит старый план уже после того,
как прогон увидел ноль. Поколение, пережившее полночь, дверь не примет вовсе — календарь двигает
валидность истории сам. Аттестация живёт 30 минут и потребляется один раз: снятая заранее «чтобы
была» протухнет к шагу 5.

**Что делать с отказом двери.** Каждый её отказ называет предмет: незавершённое поколение,
расхождения в манифесте, неготовые заявки, поднятый `dirty`, чужая сборка, ненулевой гейт. Ни один
не обходится — все они и есть смысл операции. Разбирать по сводке: она печатает то же самое числами
и номерами заявок.

**Как прогнать это на стенде (репетиция 14.09.2026).** Последовательность проверена целиком на
`technic_dev`, и вне docker у неё четыре особенности, которых в командах выше не видно:

- **запускать не через `pnpm`.** Менеджер пакетов съедает аргументы вида `--write=all_frozen`, и
  команда отвечает подсказкой по использованию, а не делом. Разделитель `--` не помогает: скрипт
  получает его первым аргументом. Запускать напрямую — `cd apps/api && ./node_modules/.bin/tsx
  scripts/assignment-mode.ts set …`;
- **окружение приложения командам модуля не подставляется.** У соседних скриптов пакета есть
  `--env-file-if-exists=../../.env.dev`, у `assignment:*` его нет: в деплое окружение приходит от
  профиля `tools`. На стенде теневое сравнение без него падает на разборе конфига («JWT_PUBLIC_KEY_PEM
  … received undefined»), потому что зовёт боевой расчёт бумаги. Добавлять флаг руками:
  `./node_modules/.bin/tsx --env-file-if-exists=../../.env.dev scripts/assignment-shadow.ts …`;
- **`--actor` больше не обязателен** (ADR 0198): переход проводится без подписи, и на репетиции
  это снимало бы отказ «Исполнитель не найден», случавшийся до всякой работы. Названный адрес
  по-прежнему обязан быть учёткой портала — журнал ссылается на `users`;
- **барьеры срабатывают в своём порядке.** Переключение с отклонённым поколением сначала упирается в
  отсутствие аттестации и лишь после неё — в сам исход поколения («к переключению допускается только
  `completed`»). То есть аттестацию придётся снять даже для того, чтобы увидеть отказ по поколению, а
  живёт она 30 минут.

Что репетиция показать не может: совпадение планов. Заявки стенда заведены мимо дверей и бумаги у
них нет, поэтому все цели сравнения законно расходятся по покрытию — это свойство стенда, а не
признак дефекта. Проверяются на нём механика команд и отказы дверей, а не готовность данных.

### Откат

**Точка невозврата — не переключение чтения, а появление пользовательских команд** (они выкачены).
До них история была производной и пересобиралась из бумаги и назначения; после — в ней есть то,
чего в бумаге нет вовсе: отмены решений, автор и время решения, операции коррекций и якоря.
Пересборка потеряет их молча.

Поэтому откат — это не «вернуть старую сборку», а **остановить двери и вернуть старую сборку**.
Останавливать нужно не те, что историю меняют, а все, что читают её ради бумаги: старая сборка
испортит документы, не тронув ни одной строки истории.

| Дверь                                                            | При откате                                                                    |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| команда машиниста, ремонт, коррекция назначения, смена техники   | остановлены                                                                   |
| статус, правка срока, досрочное завершение, недельное применение | остановлены — читают историю ради бумаги                                      |
| восстановление из архива                                         | остановлено                                                                   |
| ручная выписка `on_demand`, сохранение и подпись смен            | разрешены в `history_frozen` (откат) и **запрещены** в `all_frozen` (cutover) |
| чтение карточек, журналов, кабинет водителя                      | разрешено                                                                     |

Порядок:

```bash
# 1. Режим: history_frozen при откате, all_frozen при незавершённом cutover
docker compose … run --rm assignment-mode set --write=history_frozen --reason='откат релиза истории' --build=<sha>

# 2. Дождаться завершения активных писателей и убедиться, что новых записей нет
psql "$DATABASE_URL" -c "select max(created_at) from vehicle_request_assignment_changes;"

# 3. Откатить API на нужный образ (digest — в журнале выката)

# 4. Обязательный путь возврата к работе: history_frozen → all_frozen + полная revalidation → normal
docker compose … run --rm assignment-mode set --write=all_frozen --reason='возврат после отката' --build=<sha>
docker compose … run --rm assignment-backfill --revalidate --apply
docker compose … run --rm assignment-report # dirty и stale должны быть нулями
docker compose … run --rm assignment-mode set --write=normal --reason='после отката: история пересчитана' --build=<sha>
```

Шаг 4 не формальность: в `history_frozen` разрешены `on_demand`, сохранение и подпись смен — они
двигают отменяемость бумаги, а откатившаяся сборка пересчёта не делает. Флаг `dirty` для этого и
заведён; его ненулевое значение запирает и разморозку, и cutover.

**Возврат чтения** (`history → legacy`) дверь разрешает всегда и доказательств не требует: запрет
стоит на включении, а не на выключении. Но это деградированный режим, а не восстановление обычной
работы: бумага снова ведётся неделями, а разрезы, сделанные после переключения, из неё не выводятся.

**Обратный прогон** (удалить историю и вернуть заявкам `empty`) — крайняя мера, и он проверяет
предикат обратимости заново под блокировкой каждой заявки: строку, которую человек отменил вручную,
прогон не тронет и вынесет заявку в отчёт.

```bash
docker compose … run --rm assignment-rollback --dry-run
docker compose … run --rm assignment-rollback --apply
```

### Метрики модуля

Все — в общем `GET /metrics` на `technic-api:3000`, префикс `technic_assignment_`. Нормы, разбор и
готовые правила алертов — в [assignment-periods-observability.md](assignment-periods-observability.md).

| Метрика                                      | Норма                                             | Беда                                                                                                     |
| -------------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `technic_assignment_mode{write,read}`        | `write="normal"`; `read="legacy"` до переключения | пара `write="missing"` — управляющей строки нет, запись остановлена                                      |
| `technic_assignment_write_frozen_seconds`    | `0`                                               | `> 3600` — заморозку забыли снять: портал «не сохраняет заявки» без ошибок                               |
| `technic_assignment_history_requests{state}` | `ready` растёт, `empty` и `materialized` падают   | `materialized` растёт — двери понижают состояние быстрее, чем чинит ремонт                               |
| `technic_assignment_history_flags{flag}`     | `dirty = 0`                                       | `dirty > 0` дольше получаса — ревалидация не идёт                                                        |
| `technic_assignment_legacy_period_calls`     | к переключению — `0`                              | не убывает — живой клиент правит срок мимо двери `/period`                                               |
| `technic_assignment_backstop_shadow{door}`   | медленно растёт до переключения                   | резкий рост — волна операций по старым заказам либо неизвестный путь                                     |
| `technic_assignment_backstop_refusals{door}` | до переключения ровно `0`                         | устойчивый рост после — подготовка не доделана, люди упираются в отказ                                   |
| `technic_assignment_command{door,outcome}`   | `ok`/`repeat` растут                              | `serialization > 0` — человек увидел ошибку из-за конкуренции; `frozen > 0` вне окна — забытая заморозка |

### Как довести историю заявки до полной

Состояний три, и хранятся они прямо в заявке. `empty` — строк нет; `materialized` — строки есть, но
на изменяемой части остались дни без машиниста (`unknown`) или со снятым машинистом у собственной
машины (`cleared`); `ready` — история полна. Изменяемая часть — это дни, чей лист ещё можно
аннулировать (`period_to >= сегодня`), плюс будущее, обрезанные сроком заявки: за отработанное
прошлое портал человека не требует, иначе ни одна старая заявка не стала бы `ready` никогда.

```bash
# Состояние конкретного заказа
psql "$DATABASE_URL" -c "select r.num, r.status, r.deleted_at is not null as archived,
  r.assignment_history_state, r.assignment_history_validated_on, r.assignment_history_dirty,
  d.date_from, d.date_to
  from vehicle_requests r
  join special_equipment_request_details d on d.request_id = r.id
  where r.num = 123;"

# Срез по всем заказам спецтехники
psql "$DATABASE_URL" -c "select assignment_history_state, count(*) from vehicle_requests
  where request_type = 'special_equipment' and deleted_at is null group by 1 order by 1;"

# Сама история заказа: что и когда решали, что погашено
psql "$DATABASE_URL" -c "select c.effective_date, c.dimension, c.vehicle_id, c.driver_state,
  c.origin, c.change_group_id, c.superseded_kind
  from vehicle_request_assignment_changes c
  join vehicle_requests r on r.id = c.request_id
  where r.num = 123 order by c.effective_date, c.dimension;"
```

Что делать по состоянию:

- **`ready`** — делать нечего. Расхождение «машина назначения против машины на конце срока»
  готовности не отменяет: это предупреждение, а не блокер, и мешает оно только продлению срока.
- **`materialized`** — лечится дверью ремонта: якорями на границах, которые назвал предпросмотр, и
  решением о машине после конца срока. Ремонт по частям разрешён: снять июньскую дыру, оставив
  сентябрьскую, — законный исход, состояние останется `materialized` и поднимется до `ready`, когда
  снимут последнюю. Дни блокеров предпросмотр отдаёт интервалами (`blockedDays`) — их у многолетней
  заявки бывают тысячи, и списком они не ходят.
- **`empty`** — «строк ещё нет», а не «работать нельзя». Историю строит автомат готовности, и зовут
  его три двери истории (расчётом — на входе, записью — шагом 11) и восстановление из архива:
  первое же обращение к такой заявке достраивает её по назначению и выписанным листам и записывает
  состояние. Машина начала срока берётся из назначения, смены шкалы — по границам листов, а человек
  **назад не тянется**: дни до первого листа получают `unknown`, потому что бумага о них молчит.
  Заявка остаётся `empty` только тогда, когда достроить историю не из чего, — и тогда дверь
  называет причину (см. отказы выше и запросы ниже). Массовый прогон по всей базе — этап 4; до него
  заявки, к которым никто не подошёл, так и стоят `empty`, и это нормально.
- **`assignment_history_dirty = true`** — внутри дня заявку тронули ручки, двигающие бумагу или её
  отменяемость (сохранение, удаление, подпись и снятие подписи смены, ручная выписка ЭСМ-2). Метка
  говорит «пересчитать состояние, не дожидаясь смены суток», и снимает её один-единственный путь —
  тот же автомат готовности, то есть команда истории или восстановление из архива. Сама по себе она
  не авария: заявки, к которым за день не подошла ни одна дверь, разбирает массовый пересчёт перед
  cutover. Значение метка получает к разморозке модуля: пока хоть одна поднята, переход в «обычный
  режим» отвечает «Разморозка запрещена: у N заявок поднята метка загрязнения истории».

**Чего бэкфилл честно не восстановит.** Заявка, историю которой из бумаги однозначно не построить,
остаётся `empty` без единой строки, и это лучше выдуманной истории: заявку без истории видно, а с
выдуманной — нет. Причин три, и все три ищутся заранее:

```bash
# 1. no_assignment — нет назначения, а из него берётся машина начала срока и после его конца
psql "$DATABASE_URL" -c "select r.num, d.date_from, d.date_to
  from vehicle_requests r
  join special_equipment_request_details d on d.request_id = r.id
  left join vehicle_request_assignments a on a.request_id = r.id
  where r.request_type = 'special_equipment' and r.assignment_history_state = 'empty'
    and a.request_id is null order by r.num;"

# 2. ambiguous_sheets — два действующих листа с одной датой начала (машины разные: тройка
#    «заказ + начало + машина» уникальна)
psql "$DATABASE_URL" -c "select r.num, w.period_from, count(*) as sheets
  from waybills w
  join vehicle_requests r on r.id = w.source_request_id
  join vehicle_types t on t.id = r.vehicle_type_id
  where w.status <> 'cancelled' and w.period_from is not null
    and coalesce(r.is_linear_frozen, t.is_linear) = false
  group by r.num, w.period_from having count(*) > 1 order by r.num;"

# 3. overlapping_sheets — периоды действующих листов пересекаются
psql "$DATABASE_URL" -c "select r.num, a.id as sheet_a, b.id as sheet_b,
  a.period_from, a.period_to, b.period_from
  from waybills a
  join waybills b on b.source_request_id = a.source_request_id and b.id <> a.id
  join vehicle_requests r on r.id = a.source_request_id
  join vehicle_types t on t.id = r.vehicle_type_id
  where a.status <> 'cancelled' and b.status <> 'cancelled'
    and coalesce(r.is_linear_frozen, t.is_linear) = false
    and a.period_from < b.period_from and b.period_from <= a.period_to order by r.num;"
```

Линейные заказы в двух последних запросах исключены намеренно: у них неделю законно закрывают два
листа разных машин, и история им строится не из бумаги, а одной строкой из назначения.

Что делать с находками: у первой — назначить технику (без неё восстанавливать не от чего); у второй
и третьей — разобрать бумагу и **аннулировать лишний лист**, оставив по неделе один действующий.
Пока неоднозначность в листах живёт, заявка останется `empty`, и двери истории будут на ней закрыты.

Заявка «Выполненная» ремонтируется тем же порядком, что и всякая правка выполненного заказа
(ADR 0101): администратор возвращает её в работу (`requests.rollbackStatus`), диспетчер исправляет,
заявку закрывают заново. Причину вписывают в **оба** статусных события — иначе в журнале останется
необъяснимый откат.

### Чего сегодня нельзя — и почему это нормально

- **Разрезать неделю пока нельзя — исполняет её недельная сверка.** Отрезковый план считается и
  показывается предпросмотром, но пока `read_mode = legacy`, бумагу пишет прежний путь: он знает
  одну машину и одного машиниста на заявку. Отсюда три отказа, и все три — про одно: команда
  машиниста проходит, только если отрезковый и недельный планы совпадают по документам (границы
  недели) **и** по человеку (дата не позже сегодняшней), а периодная коррекция, задевающая
  действующий лист, отвергается до единой записи. Снимаются они переключением чтения — все три
  разом, отдельной ветки в коде для этого нет.
- **Часть отказов работает диагностикой, а не запретом.** Пока `read_mode = legacy`, бэкстоп чужих
  дверей считает вердикт, пишет его в журнал и **пропускает операцию**. Это сделано нарочно:
  включи отказы сейчас — продление заявки с неизвестным машинистом стало бы тупиком, потому что
  чинить историю нечем (дата ремонта обязана лежать внутри срока, которого ещё нет).

  ```bash
  # Что задели чужие двери и чем именно
  psql "$DATABASE_URL" -c "select a.created_at, r.num, a.metadata->>'door' as door,
    a.metadata->>'readMode' as read_mode,
    jsonb_array_length(coalesce(a.metadata->'requiredAnchors','[]'::jsonb)) as anchors,
    a.metadata->'requiredVehicleResolution' as tail
    from audit_log a
    left join vehicle_requests r on r.id::text = a.entity_id
    where a.action = 'assignment.backstop_shadow'
    order by a.created_at desc limit 50;"
  ```

  Не заглядывая в базу, то же видно метрикой `technic_assignment_backstop_shadow{door}` в
  `GET /metrics` на `technic-api:3000`. Она процессная и растёт с запуска: перезапуск обнуляет, и
  это нормально — счётчик отвечает на вопрос «идти ли смотреть», а «что именно» отвечает журнал.

- **История ничего не решает в бумаге и в кабинете.** До переключения чтения задание водителя,
  занятость гаража, отбор заявок по машине и срез «Техника на площадке» идут от назначения. Заявка
  с неполной историей работает как прежде — модуль на неё пока только смотрит.

**Заполнение неизвестных дней (`knownFills`) открыто** с 24.08.2026: бухгалтерия согласовала выписку
бланков задним числом. Там, где листа за эти дни не было вовсе (а `unknown` восстановление ставит
именно туда), сверка **выпишет недостающие бланки** на прошедшие даты — номера показываются
предпросмотром до нажатия. Свернуть фичу обратно — одно значение `KNOWN_FILLS_ENABLED` в
`services/assignment-repair.ts`; сервер тогда отвечает `409 backdated_issue_not_authorized`, а
остальной ремонт (якоря и решение о машине после конца срока) от него не зависит.

### Кто что может

| Действие                                                   | Право                                      | Кто держит                                         |
| ---------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------- |
| Смотреть историю; предпросмотр смены машиниста и коррекции | `vehicleRequests.read` + `waybills.read`   | администратор, менеджер, диспетчер                 |
| Предпросмотр ремонта и любая боевая команда истории        | `vehicleRequests.status` + `waybills.read` | администратор, менеджер, диспетчер                 |
| Правка, задевающая прошедшие дни                           | + `waybills.correct`                       | администратор, диспетчер                           |
| То же глубже тридцати дней                                 | + `waybills.correctBeyondLimit`            | только администратор (право неотчуждаемое)         |
| Ремонт архивной заявки с `restore`                         | + `archive.restore`                        | только администратор                               |
| Вернуть «Выполненную» в работу                             | `requests.rollbackStatus`                  | администратор, диспетчер                           |
| Смена режима модуля (заморозка, чтение)                    | HTTP-двери нет вовсе                       | maintenance-доступ к БД, команда `assignment-mode` |

Три уточнения, которые в таблицу не помещаются:

- **Менеджер** входит в двери, но правку прошлого не проводит: `waybills.correct` у него нет, и
  историческая команда упрётся в 403. Смена машиниста сегодняшней датой ему доступна — а будущей
  датой её сегодня не проводит никто, независимо от прав (см. «Исполнить эту команду нечем»).
- **Площадка** (роль «Площадка», а также штаб и руководитель строительства) машиниста не называет
  никогда и `anchors` не присылает: её правка срока работ — чужая дверь, и максимум, что она
  получит, — отказ бэкстопа с указанием, к кому идти. Право на её стороне одно —
  `vehicleRequests.update` (полномочие «Заказ техники»), и открывать ей двери истории не нужно.
- **Архивную заявку** дверь ремонта открывает по идентификатору и `archive.read` не требует — это
  намеренное отступление, сделанное ради диспетчера: `archive.read` означает «видит удалённые
  записи» во всём модуле записей, то есть открыло бы ему весь архив портала. Дверь архив не
  показывает ни в списках, ни в поиске, а запрошенный идентификатор и результат идут в аудит.

## Частые операции

```bash
cd /opt/portals/technic

docker compose -f deploy/docker-compose.yml -p technic logs -f technic-api
docker compose -f deploy/docker-compose.yml -p technic logs -f technic-worker

# Перезапуск API без смены env (portal-scoped)
docker compose -f deploy/docker-compose.yml -p technic restart technic-api

# После правки /etc/technic-portal/prod.env:
docker compose -f deploy/docker-compose.yml -p technic up -d --force-recreate technic-api technic-worker
```

```bash
psql "$DATABASE_URL" -c "select id,type,status,attempts,last_error from jobs where status in ('failed','dead') order by updated_at desc limit 50;"
psql "$DATABASE_URL" -c "update jobs set status='pending', attempts=0, next_run_at=now() where id='<id>';"
```

> Запрещены `docker system prune -a`, `down --volumes` и правки чужих файлов в
> `/opt/infra/nginx/conf.d/` (кроме `technic.conf`).

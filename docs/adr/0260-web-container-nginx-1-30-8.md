# ADR 0260. The web container runs nginx 1.30.8, pinned to the exact release

- Статус: Реализовано (07.12.2026); not deployed
- Домены: схема-и-выкат
- Связано: [ADR 0248](0248-mechanization-lessor-receipt.md) (the pdf.js worker is served as `.js`
  because nginx has no `mjs` type: still true on 1.30.8), [ADR 0157](0157-maintenance-mode.md) (the
  maintenance stub's exact location: re-verified on 1.30.8), [ADR 0148](0148-print-timeout-ladder.md)
  (the proxy timeouts and the server-level proxy headers of `spa.conf`: unchanged)
- Миграции: none
- Область: [Dockerfile.web](../../deploy/Dockerfile.web) (the base image),
  [spa.conf](../../deploy/nginx/spa.conf), [pdfjs-assets.ts](../../apps/web/scripts/pdfjs-assets.ts)
  and [deploy-config.test.ts](../../apps/api/test/deploy-config.test.ts) (comments that named the
  nginx version they were verified on), [runbook.md](../runbook.md)

## Context

The web container serves the SPA, proxies `/api` to `technic-api:3000` and answers navigation with
the maintenance stub during a window. It was built `FROM nginx:1.27-alpine`, which has meant nginx
1.27.5 since April 2025: 1.27 was a mainline branch, it ended when 1.28 became stable, and the tag
gets no more fixes. Since then the 1.28, 1.29 and 1.30 lines have shipped many security fixes
([CHANGES-1.30](https://nginx.org/en/CHANGES-1.30)). Several of them are in code this container
runs: `try_files` together with `alias` (1.30.7), `alias` (1.29.7, 1.30.6), the evaluation of string
expressions with variables that computes the document root and the log line (1.30.6), and the
rewrite module that executes `if` and `return` (1.30.1, 1.30.2).

The owner asked on 07.12.2026 to move the web image to `nginx:1.30.8-alpine`, the newest release of
the 1.30 stable branch (23.11.2026).

## Decision

1. **`FROM nginx:1.30.8-alpine`, an exact release.** BuildKit resolves the tag on Docker Hub at every
   build (`load metadata for docker.io/library/nginx:…` in the build log). A floating tag
   (`1.30-alpine`, `stable-alpine`) would therefore change nginx on whatever deploy comes next, and
   the repository would no longer say which nginx serves the portal. The official image may still
   rebuild `1.30.8-alpine` for Alpine package fixes, so the digest under the tag can move. nginx
   itself does not change. The price: a security release of nginx reaches production only through a
   bump like this one, and the checklist below says what such a bump must verify.

2. **No configuration change.** The two images were compared directly:
   - `/etc/nginx` (`nginx.conf`, `mime.types`, `conf.d/default.conf`, the fastcgi/scgi/uwsgi
     params) is byte-identical, and so are the `configure` flags. The surroundings changed: Alpine
     3.21 → 3.24, OpenSSL 3.3 → 3.5, njs 0.8.10 → 1.0.2 (not loaded), and the nginx-acme module is
     now shipped (not loaded).
   - The entrypoint scripts differ in two small fixes (the IPv6 `listen` check and the envsubst
     filter). We replace `default.conf` and use no templates, so the effect is the same.
   - `mime.types` still has no `mjs`, so the worker rename of ADR 0248 stays necessary.
   - `spa.conf` behaves the same under both versions. The same probe was run against each, with a
     stand-in for the API behind the proxy, and gave the same results for: content types and cache
     headers of `/`, a SPA route, `/index.html`, `/version.json` and `/assets/…`; `nosniff` and
     `Referrer-Policy` on every response, 404s included; `/internal/` → 404; `/maintenance.json`
     404 without the flag and `application/json` with it; in the window, navigation → 503 with the
     stub, while assets and `/api` still pass; the print location; the client's `X-Forwarded-For`
     passing through. The negative case was reproduced on both versions: without the exact
     `location = /maintenance.html`, a window shows the bare "503 Service Temporarily Unavailable"
     page.
   - Host validation follows RFC 3986 since 1.29.4. The hosts the portal meets are accepted, as
     before: the domain, the domain with a port, the server's IP, and `technic-web`, which
     deploy-auto's probe uses from inside the API container. A Host with a space gets 400 on both
     versions.

3. **One difference on the wire, accepted as is.** Since 1.29.7 the proxy module no longer sends
   `Connection: close` to the proxied server. nginx now keeps upstream connections alive by default,
   and `proxy_http_version` defaults to 1.1 (ours already set it). Our `proxy_pass` points at
   `http://technic-api:3000`, an implicit upstream with no `upstream` block. Measured on 1.30.8:
   nginx still opens a new connection for every request and closes it itself after the response, so
   the API sees the same number of connections as before and keeps none between requests. There is
   nothing to pin back with `proxy_set_header Connection close`.

   This becomes relevant the day someone adds an `upstream` block (SSE, ADR 0229): connections are
   then kept by default. nginx's idle upstream timeout (60 s) is shorter than Fastify's
   `keepAliveTimeout` (72 s, the Fastify 5 default; the API does not override it), so nginx closes
   an idle connection first, and the race "the server closed it, nginx writes a POST into it" does
   not arise. During `app.close()`, Fastify answers 503 to requests that arrive over a kept
   connection (`return503OnClosing`). The portal treats a 503 without the `maintenance_mode` code
   like a 502 ([session.ts](../../apps/web/src/shared/api/session.ts)).

4. **The stand's outer nginx stays on `nginx:1.27-alpine`**
   ([docker-compose.stand.yml](../../deploy/docker-compose.stand.yml)). It stands in for production
   `infra-nginx`, which this repository does not version. Its version should follow `infra-nginx`,
   not the web image.

## Consequences

- **Deploy**: an ordinary `deploy-auto`, with no migration, no client-floor change and no release
  entry (no user notices the change). The first build after the change downloads the new base
  (29.4 MB compressed), so Docker Hub must be reachable from the VPS. It already is: deploy-auto
  pulls `postgres:17` on every run. The base grows from 21.9 to 29.4 MB compressed (Alpine 3.24,
  OpenSSL 3.5 and the extra modules). See the runbook section «Web container on nginx 1.30.8».
- **Rollback**: `deploy-auto --previous` returns the previous `technic-web` image (nginx 1.27.5). No
  schema is involved, so `--restore-db` is not needed.
- **The next bump** (any nginx release) repeats the comparison above: diff `/etc/nginx` and the
  entrypoint scripts of the two images; read the `Change` and `Security` entries of the changelog
  between the versions; run `spa.conf` under both versions with a stand-in API and compare the
  responses listed in decision 2, the maintenance window included; build the real image and check
  that it serves the bundle, the pdf.js worker as `application/javascript`, `version.json` and the
  stub. If `mjs` ever appears in `mime.types`, the `.js` rename of ADR 0248 is no longer needed.
  It stays harmless.

## Rejected

- **A floating tag** (`1.30-alpine`, `stable-alpine`): automatic patch releases, but nginx would
  change on an unrelated deploy, and the repository would not record which version runs. See
  decision 1.
- **Pinning by digest** (`@sha256:…`): it freezes the Alpine fixes too and cannot be read in review.
- **Mainline 1.31**: it gets features and their changes of behaviour every few weeks. The stable
  branch gets fixes only, which is what a static server and proxy needs.
- **Restoring `Connection: close` explicitly**: measured equivalent (decision 3), so it would only
  add a line to explain.

## Verification

- `deploy/Dockerfile.web` built from a clean worktree in about a minute. The two
  `SecretsUsedInArgOrEnv` build warnings predate this change: the DaData suggestion token is baked
  into the public bundle on purpose. The image reports `nginx/1.30.8`. In a container of it, the
  bundle, a SPA route, `version.json` with the build id, the stub and
  `/assets/pdfjs-6.4.299/pdf.worker.min.js` as `application/javascript` all answer 200.
- The probe of decision 2: 1.27.5 and 1.30.8 differ only in the absent `Connection: close`. The
  connection count was measured with `$connection` / `$connection_requests` on the stand-in API and
  with `netstat` inside the proxy.
- `deploy-config`, `print-budget` and `trust-proxy` test suites (they read `spa.conf` and the compose
  files): green.

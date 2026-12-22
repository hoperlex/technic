# Portal security review, 21 December 2026

**Revision** `bc69f188b793dc13f3022f76b8cb03abfde7dde7`. This engineering review covers the checked-in production configuration, selected application paths and local tests. The live revision, effective ingress configuration, firewall, DNS, database grants, object store and mail gateway were outside the review. No production traffic, credentials, user files or incident logs were used.

## Decision summary

The configured public path has fixed destinations. The strongest existing controls are server-side access checks, session revocation and limits on specific document processors. **End-to-end resistance to tunnelling and concealed content remains unverified.** Two things matter most for containment. A service should reach only the destinations it needs, and a document reader should see exactly the bytes the portal approved.

| Question                                                      | Evidence at this revision                                                                                                                                             | Next decision                                                                       |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Can a client choose a network destination through the portal? | The two nginx configurations route to named services. The offline API inventory has no CONNECT handler. Control of outbound traffic beyond those services is unknown. | Verify allowed peers, destinations and DNS at the host and gateway.                 |
| Can an approved attachment be treated as safe and stable?     | Access and size controls exist. Document activation, storage confirmation and byte validation have different guarantees.                                              | Approve an immutable object version before showing it or sending it to a processor. |
| How far does a service or user's authority extend?            | Permissions are narrowed for external accounts. Runtime services share configuration and the worker holds several responsibilities.                                   | Separate operator, runtime and parser privileges. Keep the contractor restriction.  |

Priority below reflects impact and prerequisites. “Confirmed” means visible in source or observed locally. A conditional risk needs the stated deployment condition. No finding establishes a breach.

## 1. Network paths and encapsulated traffic

### High priority · Bound outbound traffic per service

[Production Compose](../../deploy/docker-compose.yml#L46) gives the API and worker only the `internal` network and the web service both `internal` and `edge`. None of these services publishes a host port. The [network definition](../../deploy/docker-compose.yml#L420) uses a regular bridge. Docker normally allows same-bridge communication and outbound connectivity through the host. The name `internal` has no isolation effect. See [Docker bridge networking](https://docs.docker.com/engine/network/drivers/bridge/) and [Compose network isolation](https://docs.docker.com/compose/how-tos/networking/).

The repository supplies no enforced, per-service list of outbound destinations. The [fixed OCR address](../../deploy/docker-compose.yml#L36) affects name resolution for one dependency. An external firewall could provide additional controls. Review effective rules, including Docker forwarding, IPv6 and any office routes, before rating production exposure.

| Flow                          | Intended traffic to preserve                                                                                              | Acceptance evidence                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Browser → edge → web → API    | HTTPS at the edge, web to the API over the private service network. Browser uploads and downloads go directly to storage. | Only the designated proxy can reach each ingress listener. Gateway records correlate a client request across both hops.          |
| API and worker → dependencies | Approved PostgreSQL and storage services. SmartCaptcha from the API. OCR proxy from the components that use it.           | Service-specific rules, verified TLS peers and a record of denied destinations. Confirm feature settings and actual ports first. |
| Worker → API and mail         | Scheduled jobs, mailbox intake and delivery on the configured channels.                                                   | Scope internal callers by job. Allow mail only to approved relays and mailboxes.                                                 |
| API → office equipment        | Optional reads from configured devices.                                                                                   | A route and ACL for each approved device and port, with no general transit to the office LAN.                                    |

Start with observed flows on a replica, including failure handling and the deployment tools. Apply default deny after defining the exceptions. Switching the bridge to `internal: true` alone would also remove required connectivity. Restrict DNS to monitored resolvers, including the Docker resolver's upstreams. Alert on new destinations, unusual DNS volume or names, unexpected session duration and outbound byte counts by service. Review policy for unused IP tunnels, GRE, IP-in-IP and IPv6 transitions. At approved tunnel endpoints enforce policy on the inner traffic too. See [joint network hardening guidance](https://www.cyber.gov.au/advisory/enhanced-visibility-and-hardening-guidance-for-communications-infrastructure), [ASD DNS guidance](https://www.cyber.gov.au/publication/domain-name-system-security-for-domain-resolvers) and [RFC 6169](https://www.rfc-editor.org/rfc/rfc6169.html).

An allowed HTTPS destination can still receive sensitive content. In proxy mode [OCR](../../apps/worker/src/ocr-engine/proxy.ts#L198) transmits page images. Verify the approved recipient, retention terms and permitted document classes. Require HTTPS, constrain redirects, limit volume and record job identity and bytes without retaining content. Storage audit logs matter separately because browser transfers bypass both portal proxies.

### High priority · Verify the immediate proxy at each hop

The [edge template](../../deploy/nginx/technic.conf#L51) fixes the web upstream and replaces forwarded addresses with the peer address. [Web nginx](../../deploy/nginx/spa.conf#L16) passes those values on to the fixed API, returns 404 for `/internal/` and has no WebSocket upgrade forwarding. The configuration provides no general forward proxy. See [nginx WebSocket handling](https://nginx.org/en/docs/http/websocket.html) and [RFC 9110 section 9.3.6](https://www.rfc-editor.org/rfc/rfc9110.html#name-connect).

[Compose](../../deploy/docker-compose.yml#L9) defaults to one trusted hop. [Fastify initialization](../../apps/api/src/app.ts#L98) accepts that count and defaults to trusting all proxies if the setting is missing outside Compose. A hop count alone does not identify the caller. If another peer on a shared network can reach the web listener directly, address-based limits and audit attribution are less reliable. This depends on the actual peer list and firewall. The edge vhost is managed separately per [infrastructure setup](../setup-infra.md#L107).

Use a dedicated ingress network or enforce proxy identity at the listener. Trust forwarded headers only from the intended peer at each hop, and reject unsafe production defaults. Keep API and metrics off the shared edge. Verify normal routing, consistent client identity and rejection of unauthorized peers on a replica before changing production. Retest before any SSO network change.

### Conditional · Office network access

[Device polling](../../apps/api/src/routes/device-poll.ts#L198) requires authorization and a key in a server-controlled registry. The [target parser](../../apps/api/src/services/device-snmp/targets.ts#L106) supports configurable hosts and ports. The [client](../../apps/api/src/services/device-snmp/client.ts#L100) uses SNMPv2c GET. The device serial check protects attribution. [The decision](../adr/0205-device-network-poll.md#L98) describes a route prerequisite. Actual routing and activation are unknown.

Keep any legacy polling inside a restricted, encrypted management path, with read-only access and a device-side manager list. Avoid public UDP forwarding. Prefer SNMPv3 with authentication and privacy where supported. See [joint guidance on management protocols](https://www.cyber.gov.au/advisory/countering-chinese-state-sponsored-actors-compromise-of-networks-worldwide-to-feed-global-espionage-system).

## 2. Files, embedded content and mail

### High priority · Tie approval and reads to the same bytes

The [upload contract](../../packages/contracts/src/files.ts#L4) accepts a name, a type string and a positive size. The API checks the declared size. The [presigned PUT](../../apps/api/src/lib/s3-client.ts#L43) includes the content type and omits length. [Completion](../../apps/api/src/routes/files.ts#L934) checks the owner and storage metadata, including actual length, and timestamps verification. Defaults are 50 MiB per file, 600 seconds for upload and 120 seconds for download in [configuration](../../apps/api/src/config.ts#L102). Existing signed URLs have a lifetime separate from the portal session.

Two distinct assurances are missing from the general path.

1. **Activation can precede storage verification.** [Shared attachment checks](../../apps/api/src/services/request-files.ts#L115) enforce ownership, linkage and incident quarantine. Storage verification is optional. [Waste tickets](../../apps/api/src/routes/waste-requests.ts#L791) request it. [Vehicle documents](../../apps/api/src/routes/vehicle-request-documents.ts#L198) can mark a file active on attachment alone. The [download handler](../../apps/api/src/routes/files.ts#L1034) checks visibility and status. An active row alone cannot establish receipt or content safety.
2. **Verification is not bound to a storage version.** The [storage helpers](../../apps/api/src/lib/s3.ts#L33) use the same key to authorize writing, inspect metadata and authorize reading. If another write to the key is permitted, a later read can refer to different bytes. [Cloud.ru versioning](https://cloud.ru/docs/s3e/ug/topics/concepts__versioning) describes replacement and current-version selection. [AWS presigned URL semantics](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html) allow reuse within the lifetime. Actual Cloud.ru write policy and reuse were not tested.

Separate the upload area from the approved object. Freeze a specific version or copy it to a unique server-only key **before** scanning, then check that exact object. Store the approved identifier, measured length, digest and verdict. Make download, preview, OCR and audit use that identifier. Preserve the existing incident quarantine and its evidence rules. Define a migration path for existing active rows.

### High priority · Process untrusted content with bounded resources

[Inline display](../../packages/contracts/src/files.ts#L105) excludes SVG and restricts types. The general path has no demonstrated inspection of actual bytes before distribution. Incident quarantine is valuable after discovery. It does not establish a clean verdict for each upload. Mail is a second intake path with [attachment count and size rules](../../apps/api/src/services/service-reply-mail/intake.ts#L474).

The [workbook reader](../../apps/api/src/lib/xlsx.ts#L1657) selects XML and relationship parts and limits declared expansion to 64 MiB, with cell limits. [OCR preprocessing](../../apps/worker/src/ticket-ocr/preprocess.ts#L450) detects file type and limits input. The [ticket](../../apps/worker/src/ticket-ocr/job.ts#L1181) and [receipt](../../apps/worker/src/receipt-ocr/job.ts#L268) paths first buffer the whole storage response. [External converters](../../apps/worker/src/ticket-ocr/subprocess.ts#L41) have deadlines, captured-output limits and a best-effort virtual memory limit. Compose defines no service-level CPU, memory or PID budgets for these workloads.

Use a shared pre-publication policy across mail and browser uploads. Allow required business formats, validate structure and actual size, limit nesting, expanded bytes, entry count and processing time. Keep opaque or unscannable content out of normal preview and OCR pending review. Enforce a streaming byte limit before buffering. Run parsers with minimal privileges, temporary storage quotas, no outbound network and no application credentials. Test benign fixtures at limits, scanner outages and recovery while normal requests remain available. See [OWASP File Upload](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html) and [Docker resource constraints](https://docs.docker.com/engine/containers/resource_constraints/).

### Before enabling reply intake · Establish sender identity

[Reply matching](../../apps/api/src/services/service-reply-mail/intake.ts#L385) checks the request, known participants, applicable mailbox, thread contradictions and permissions. It acts on the sender address. [ADR 0258](../adr/0258-service-request-mail-replies.md#L449) records the residual authorship risk. No live mailbox state was checked. This concerns discussion messages and attachments. It does not demonstrate a portal login or a status change.

Require a trusted gateway verdict, discard untrusted copies of authentication headers and send failures or ambiguous replies to manual review. Require correlation to an outbound message for automatic posting. Domain authentication alone cannot identify an individual mailbox user. See [RFC 8601](https://www.rfc-editor.org/rfc/rfc8601.html).

## 3. Isolation of services, modules and permissions

### High priority · Reduce secret distribution and build inputs

[Setup](../setup-infra.md#L16) separates runtime DML and migration DDL roles. [Production Compose](../../deploy/docker-compose.yml#L9) loads the same environment file into the API, worker and migration service. When migration credentials are present there, they are also delivered to both runtime containers. The API and worker both use `DATABASE_URL`. The worker calls [internal services](../../apps/worker/src/index.ts#L148) over HTTP by default with a common token. [Internal handlers](../../apps/api/src/routes/internal-mail.ts#L22) reject an absent secret. The token is shared across jobs, including mail and service operations.

[API](../../deploy/Dockerfile.api#L18) and [worker](../../deploy/Dockerfile.worker#L20) copy the repository context into the runtime image. [Docker exclusions](../../.dockerignore) leave `.local/` and `deploy/stand.env` in scope, even though [Git excludes them](../../.gitignore#L75). A build from a populated checkout can include non-source files. No built image was inspected. Neither Dockerfile sets a non-root user. Both the [print converter](../../apps/api/src/services/office-pdf.ts#L103) and the OCR subprocess inherit the parent's environment by default. See [Docker build context](https://docs.docker.com/build/concepts/context/) and [Node.js subprocess environments](https://nodejs.org/api/child_process.html#child_processspawncommand-args-options).

- Give the migrator privileged credentials only for the maintenance window. Split API and worker database roles, storage prefixes and secrets. Restrict job credentials by operation. Use authenticated transport if calls cross trust zones. See [Compose secrets](https://docs.docker.com/compose/how-tos/use-secrets/).
- Allowlist build inputs, pin dependency resolution to the lockfile, run as a dedicated unprivileged user and remove unnecessary capabilities. Give converters a minimal environment. Verify the built image and build cache with harmless markers. Check runtime secret names and role grants without printing values.
- Preserve the deploy preflight, migration and backup paths. Rehearse an upgrade and recovery on an isolated database with the restricted runtime roles. Verify restoration of linked object versions alongside database rows.

### Confirmed · Access and module boundaries

The [contract matrix](../../packages/contracts/src/grant-scope.ts#L271) bars the office equipment directory for a counterparty. [The predicate](../../packages/contracts/src/grant-scope.ts#L473) is reflected in [the SQL for grants](../../apps/api/src/services/user-scopes.ts#L509) and the [principal](../../apps/api/src/auth/principal.ts#L43). The API reloads permissions on authenticated requests. The [service denial audit](../../apps/api/src/lib/service-access-audit.ts#L106) is scoped to the service plugin. This hook is not a global denial log. Treat the API's checks as the primary record boundary. The numbered migrations reviewed show no independent row-level security policy for these records. Verify effective database privileges separately.

Offline registration using the [route test's method](../../apps/api/test/route-authorization.test.ts#L191) found **518 distinct method and path pairs**, excluding HEAD. Of these, 483 had permission annotations, four used a record-level handler marker, nine were internal, nine had other pre-handlers, and 13 were public or operational routes at the API layer. This inventory checks declarations. The [handler marker](../../apps/api/src/auth/plugin.ts#L229) still relies on the handler for the record decision. Continue testing access across users, companies, files, exports and revoked grants.

Two [contractor history test cases](../../apps/api/test/equipment-history-blocks.db.test.ts#L464) manually attach a set containing `officeEquipment.read` and expect success at lines 795 and 1192. Both returned 403 twice. The [route](../../apps/api/src/routes/office-equipment.ts#L1405) requires this right and [ADR 0263](../adr/0263-executor-directories-narrow-read.md#L89) explicitly filters it out. The observed denial matches policy. Update these fixtures to assert denial and preserve positive history and amount tests for an authorized role. Keep the restriction in place.

The [frontend dependency rules](../adr/0228-frontend-architecture.md#L96) check layer direction and public module entries. ESLint reported zero errors and warnings across 1,241 web source files. Frontend separation aids maintenance. Server-side authorization remains necessary even when controls are hidden.

## 4. Authentication, confidentiality and monitoring

### Confirmed locally · A documented SmartCaptcha alert lacks its input

The [captcha policy](../adr/0130-smart-captcha.md#L64) allows certain public form checks to continue if the provider is unavailable. [The verifier](../../apps/api/src/auth/captcha.ts#L154) warns and increments an in-memory counter. The [runbook](../runbook.md#L1958) expects `technic_captcha_checks_total{result="fail_open"}`. The [exporter](../../apps/api/src/services/metrics.ts#L564) emits the enabled flag and two canary values but omits all three per-result check totals.

**Reproduction in isolation.** With the test configuration, synthetic keys, a freshly migrated PostgreSQL database and a local throwing fetch stub, one verifier call moved `checks.fail_open` from 0 to 1. Fastify's in-process `GET /metrics` returned 200, `technic_captcha_enabled 1` and both canary series. It contained no `technic_captcha_checks_total`. All seven existing metrics database tests passed. A rule relying on growth of that series cannot see this event from this exporter. External log alerts were not inspected.

Restore the three bounded result labels and add an integration assertion on the exported text for each outcome. Verify both the growth alarm and a missing-series alarm end to end. Until then use the warning log as a separate signal. Retain rate limits on affected forms. The [password login](../../apps/api/src/routes/auth.ts#L520) uses its own rate limit and does not rely on this captcha.

### Confirmed · Readiness and metric completeness are separate signals

The [API pool](../../apps/api/src/db/client.ts#L12) sets connection and query deadlines. The [readiness watcher](../../apps/api/src/lib/readiness-watch.ts#L18) tracks repeated failures and the [worker watchdog](../../apps/worker/src/loop-watch.ts#L39) tracks stalled work. These measures support recovery from a stalled dependency, as described in [ADR 0233](../adr/0233-database-pool-deadlines-and-self-restart.md).

On a collection error, the [metrics route](../../apps/api/src/routes/health.ts#L21) can return HTTP 200 with just the liveness gauge. The captcha experiment above returned the full set of canary gauges, which rules out this fallback for that observation. Monitor readiness, expected series, restart frequency and queue delay independently. On a replica, verify that a database outage raises a visible alert and that the queue recovers after service returns.

### High priority to verify · One-time links and logging

[Email links](../../apps/api/src/services/mail-auth.ts#L32) carry verification or reset tokens in the query. [API redaction](../../apps/api/src/logger.ts#L5) covers cookies, authorization, passwords and CSRF values. Browser navigation to these pages goes through the proxies first. Neither nginx template defines a query-free log format. The [nginx combined format](https://nginx.org/en/docs/http/ngx_http_log_module.html#log_format) includes the request and referrer. Actual production logging is unknown.

Use a synthetic marker in staging to verify that query strings, referrers, cookies, internal tokens and signed storage URLs stay out of both proxy logs, traces and downstream collectors. Strip sensitive values at collection, use a no-referrer policy on recovery pages, limit log access and retention, and issue a trusted request ID at ingress. See [OWASP password recovery](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html) and [OWASP logging](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html).

### Next hardening cycle · Session lifetime and transport

- In stage 1b, [authentication](../../apps/api/src/auth/plugin.ts#L140) refuses Bearer credentials on protected routes, reloads the principal and requires CSRF on unsafe cookie-authenticated methods. [Cookie helpers](../../apps/api/src/lib/cookies.ts#L99) set HttpOnly on the session, Secure in production, SameSite=Lax and check the exact production origin for writes. Verify the [stage 1b rollout](../runbook.md#L238) before relying on these properties in production.
- [Password sessions](../../apps/api/src/auth/portal-sessions.ts#L78) have a sliding lifetime of 14 days by default without an absolute end. Define an absolute lifetime and require renewed authentication for sensitive administration. Prioritize MFA for privileged users across every sign-in method and complement IP throttling with account-based controls. See [OWASP sessions](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) and [authentication](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html).
- [API startup](../../apps/api/src/config.ts#L507) requires a PostgreSQL CA in production. The [worker](../../apps/worker/src/index.ts#L209) removes the URL's `sslmode` and selects `ssl: false` when the CA path is absent. Enforce the same production requirement and test rejection of missing or invalid trust settings. This is a configuration risk. The common deployment normally supplies the same CA.
- [SMTP](../../apps/worker/src/mail-transport.ts#L105) sets `secure` per channel. Where implicit TLS is disabled, require STARTTLS explicitly and test refusal when unavailable. [IMAP](../../apps/worker/src/device-mail/mailbox-imap.ts#L42) already requires it in that mode. See [Nodemailer TLS options](https://nodemailer.com/smtp). The documented implicit TLS configuration on port 465 does not depend on STARTTLS.

## Verification and follow-up

### Local results

Node 22.23.1, pnpm 9.15.9 and disposable PostgreSQL 16 clusters with 429 migrations. The images target Node 24. The local results apply to the selected checks and environment.

| Suite                                      | Distinct files | Passed | Failed |
| ------------------------------------------ | -------------: | -----: | -----: |
| API without a database, selected controls  |             32 |  1,474 |      0 |
| Worker without a database                  |             13 |    141 |      0 |
| Web session and import boundary checks     |             10 |    125 |      0 |
| API with PostgreSQL, selected scenarios    |             31 |    490 |      2 |
| Worker with PostgreSQL, selected scenarios |              6 |     77 |      0 |
| Total                                      |             92 |  2,307 |      2 |

The database filter also selected 38 cookie tests already in the API total. They are counted once. One ticket OCR test failed in parallel and passed on the standard serial retry. The two contractor cases failed again on retry. Network-dependent fixtures used loopback servers. The separate SmartCaptcha measurement and route inventory are outside the test count.

### Suggested order of work

1. **Operations and platform team** — verify the deployed revision, effective proxy chain, peer lists, firewall and DNS rules, bucket access and version policy. Review a sanitized inventory of image contents, granted database roles and log fields. Check the captcha warning log while the export gap remains.
2. **API and infrastructure team** — restore the missing metric, protect recovery links, reduce build inputs and distribute secrets by role. Stage outbound restrictions with evidence of successful portal login, document exchange, mail, OCR, monitoring and backup under the proposed rules.
3. **Storage, API and worker team** — demonstrate that changing a staging object cannot change a published document. Verify unknown, expired, over-budget or unapproved content stays unavailable to ordinary readers and downstream jobs. Demonstrate bounded memory and queue recovery after processor failure. Confirm mail sender policy before enabling automatic posting.
4. **Access and QA team** — reconcile the two contractor fixtures with the access model, define privileged session requirements, and add negative transport and cross-role tests. Rehearse restoring linked records and objects to one consistent point.

The work did not include a production penetration test, packet capture, dependency advisory audit, full test suite, capacity test or disaster recovery exercise. A deployment decision needs evidence from the running infrastructure.

## Remediation stage, 21 December 2026

The owner decided the forks by survey the same day. The changes are local commits on top of the
report and wait for the stage 1b rollout before any push. Line links in the sections above point
into revision `bc69f188`; the files below have moved since. Each closes one finding above, or a part
of one, with a test.

| Finding                                     | Change                                                                                                                                                                               | Commit     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| SmartCaptcha alert lacks its input          | `technic_captcha_checks_total` exported again (lost in merge `f72d02ed`, 24.08.2026); process series survive a database failure; `technic_metrics_database_ok` marks partial scrapes | `ccd9fd3d` |
| Contractor history fixtures                 | Both cases now require 403 with and without the directory set (ADR 0263, item 8); the restriction is unchanged                                                                       | `f3bb1990` |
| Immediate proxy and worker TLS              | Production refuses an empty or `true` `TRUST_PROXY`; the worker refuses to start without `PGSSLROOTCERT` instead of dropping TLS                                                     | `0473ba11` |
| SMTP without implicit TLS                   | `requireTLS` on every channel with `secure=false`, no opt-out (owner decision)                                                                                                       | `9717593e` |
| Converters inherit secrets                  | LibreOffice and the OCR rasterizers start with `PATH`, `HOME`, locale, `TMPDIR` and `TZ` only                                                                                        | `0a00b959` |
| Whole object buffered before the size check | Recognition refuses by declared length and cuts the stream at the preprocessing limit                                                                                                | `29e2c791` |
| Build context                               | `.local`, `.claude` and `deploy/stand.env` excluded from the image build context                                                                                                     | `4f1bfbbb` |
| One-time links in logs                      | New letters carry the token in the fragment; old `?token=` links still work and move it there at once (owner decision)                                                               | `9ec9954e` |

What this stage does not change: the per-service outbound policy, ingress peer identity, Compose
resource limits and a non-root runtime user, split database roles and secrets, the binding of an
approved attachment to an immutable object version, mail sender identity (intake is still off) and
an absolute session lifetime (owner decision: after the stage 1b rollout). The host checks that
feed the network and isolation items are in the runbook section
[Security checks on the host](../runbook.md#security-checks-on-the-host). Already sent letters keep
their `?token=` in the proxy logs until those logs rotate.

## Accepted debt, 22 December 2026

| Finding                    | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Decision                   |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| One-time links and logging | The su10 sign-in (ADR 0266, release 0.1.151.0266) adds a query that must stay out of logs: `/api/auth/oidc/callback?code=…&state=…&session_state=…`. The API drops it (`loggedUrl`). The shared `infra-nginx` gets a query-free format from the su10 auth team, applied by the owner on the host. The web container's nginx (`spa.conf`, the image's `main` format with `$request`) still writes it to `docker logs`, and its `error_log` writes the request line on a 502. | Kept as is (owner, survey) |

Why this is accepted: the authorization code is single-use and short-lived (Keycloak's access code
lifespan), and it cannot be exchanged without the client secret and the PKCE verifier, which lives
only in the encrypted state cookie; the log stays on the host. Closing it is a log format of our own in `spa.conf` (under a name
other than `main`: it is our own nginx process, so it does not clash with the shared one) that writes
`/api/auth/` without the query, with a test in `deploy-config.test.ts`.

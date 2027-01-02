# @fabrika/operations

The runtime-neutral Operations kernel. It owns Sentry envelope parsing and
fingerprinting, issue lifecycle decisions, event-detail parsing, source-map
resolution, alert decisions, and portable persistence capabilities.

`src/repositories.ts` is the ADR-0015 portability seam. SQLite and Postgres may
replace one complete repository operation, but shared domain code never branches
on a database identifier. `migrations/` and `migrations-postgres/` are the
parallel final schemas.

Shared entrypoints must not import Cloudflare, Bun, SQL drivers, or the
dashboard. Cloudflare adapters live in `platform-cf.ts`; Bun-only lifecycle code
lives under `src/node/`. The direct ingest surface and authenticated operator
surface remain separate exports.

`src/app.ts` serves Operations' two service contracts (`src/service.ts`,
`@fabrika/app/service`): the request's host picks the table, so the public
hostname is served only `OPERATIONS_PUBLIC_SERVICE` and every other host only
`OPERATIONS_PRIVATE_SERVICE`. There is no other router. Both runtime entrypoints
dispatch through `operationsApp`; the Bun server uses `@fabrika/app/bun`.

`src/operator-rpc.ts` implements `OperationsRpcContract` at `/api/rpc` for the
console. It calls typed operator use cases; administrative REST routes are not mounted.
Keep public ingest, source-map upload, and private reconciliation as
their protocol-specific HTTP surfaces.

The public hostname accepts only Sentry-compatible
`/api/:projectId/envelope/` ingest and the authenticated source-map upload path.
`OPERATIONS_PUBLIC_SERVICE` therefore declares exactly those two `protocol` rows,
and it is what Operations' proxy decides from on both providers (the Cloudflare
`operations-proxy` and the Zerops template entry): every other path is a proxy 403
(`no_endpoint`). The never-published `OPERATIONS_PRIVATE_SERVICE` holds liveness,
the reconcile paths, the settings read, and `POST /api/rpc` as a `protocol` row, because Control's
gateway forwards the console's own `X-Fabrika-Endpoint`, which names no Operations
row; never make that row `service`. Every row authenticates itself, so Operations
requires no endpoint header anywhere. Control's same-origin gateway
transports operator requests; Operations owns authentication, scoped
authorization, IAM audit, and principal lookup. Authentication is verification
only (ADR-0022): the proxy in front of whichever surface the request arrived on
injects the access token and `iam.authenticate(request)` re-verifies it locally
against IAM's JWKS, and an unresolved caller never reaches a handler. Because the
operator surface is fronted by the CONSOLE's proxy, `OPERATIONS_AUTH_APP_ID` is
the console's app id, not `OPERATIONS_APP_ID` — see
[`backlog 54`](../../docs/backlog/54-give-operations-its-own-proxy-app-identity.md).
`FABRIKA_OPERATIONS_OAUTH_RESOURCE`, when the deploy writes it, names the ONE OAuth resource (the console's
`/operations/api/rpc` for the command-line client) whose tokens are accepted beside native ones; a token for any
other resource is refused. The deploy derives it from the template resource marked `verifiedBy: 'operations'`. IAM
lists people only to a native token, so a delegated caller gets a 403 from `listPeople` (assignees, an assignment to a
person) before IAM is asked.
Operations makes no enforcement decision, writes no cookie, and never produces a login URL.

Ingest redacts before it parses (`src/redact.ts`, called by `buildParsedEvent`): every URL fragment,
every `Authorization` header (an object key or a `[name, value]` pair) and every `px_` credential pattern
is replaced in the raw payload, so no title, culprit, fingerprint or stored blob carries one. A share link
travels as `/s/#<key>`; the fragment rule is what keeps it out of Operations.

An approval request in Control (ADR-0083 §8) changes alert and health settings through two things here. Control reads
them under its sync key (`settings-handler.ts`, `OPERATIONS_SETTINGS_READ_PATH`): the host and SHA-256 of a webhook,
never its address, and null for the installation's own source. The change is `applySettingsChange`, called with the
approver's console token: the use cases' checks and audit, and a write whose own `WHERE` holds what the request expected
(409 otherwise). The sync key reads only; never let it write. The console's own procedures stay last-write-wins.

Exact occurrence counts come from the append-only SQL occurrence index. Do not
replace that correctness source with sampled Analytics Engine data. Blob storage
holds raw bodies, while SQL indexes every event, source map, and dead event; the
`BlobStore` port deliberately has no listing operation.

`sourceSummaries` answers each readable source's open issues and last event in one statement over `issues`: open as
the Errors page counts it (`issueStatusCounts`), the time from `issues.last_seen`, merged issues included. Change what
counts as open in both.

On D1 a statement run alone is a round trip, so the health page (`HealthRepository.overview`) and a page of issues
(`OperatorRepository.issuePage`) each read everything after the source filter in one batch, never once per source or
check; `operator-reads.test.ts` pins their round trips.

Issue triage uses an optimistic `revision` plus `last_mutation_id`; the guarded
issue update and its activity insert must stay in one `SqlDatabase.batch`.
Occurrence transitions are staged on the unapplied occurrence so duplicate
queue delivery cannot repeat a regression or unsnooze activity.
That statement (`record` in `repositories/ingest.ts`) is the only place that
decides a reopening. It orders releases by `releases.created_at`, the time
Control observed the commit's first reported deploy, as the release list does; a
redeploy keeps it, and a report delivered late does not move it.
Ingest resolves one `merged_into` hop before choosing the blob key or counting
the occurrence; merge targets must therefore remain canonical. Worker batches
group at most 50 events by source and effective fingerprint and perform one
issue write for an open/new group.

Notification delivery is an outbox with leased claims and six attempts.
External senders receive the stable outbox dedup key as their idempotency key.
New-issue and regression producers run after durable ingest persistence. A health
transition and its alerts are stored in one batch, so a failed write leaves both to the next pass. The
scheduled maintenance pass evaluates the preceding one-minute occurrence window
for spikes and claims each source/fingerprint for fifteen minutes before enqueue.
New-issue alerts take one of ten source/channel claims (`alert_claims`, ten minutes each); none free means no alert.
The outbox claim takes health kinds (`HEALTH_ALERT_KINDS`) and `security` before other rows, then oldest first, on both runtimes.

One source belongs to the installation, not to an application: `origin = 'installation'`, IAM's app id and the
environment `_installation`, which the catalog's coordinate pattern cannot name (`installation-source.ts`). The
maintenance pass creates it (`SecurityAlertsRepository.ensureInstallationSource`), so an existing installation gains it
on upgrade; the catalog reconcile and `getByCoordinate` touch only `origin = 'control'` rows. **Its access is not the
app/environment union**: only an app-scoped grant at IAM's app id or a global grant reaches it (`access.ts`), never an
environment-scoped grant. It carries the `security` kind (`security-alerts.ts`): with an enabled `security` rule and
channel there, each pass asks IAM's full entrypoint for its sign-in signals (`IamSignInSignalsRpc`; the `IAM` binding on
Cloudflare, the process's one `HttpIamRpc` on Bun) for privileged sign-ins from the stored mark minus fifteen minutes and for refusals over the last fifteen minutes, raises
an alert per account and installation-wide at the thresholds (`security_alert_config`, defaults 5 and 50, each claimed
for an hour) and per privileged sign-in (deduplicated by its `auth_log` id), and only then advances the mark (to the last listed privileged sign-in when that list was cut). An IAM
that does not answer, or is older than the method, leaves the mark and logs one line; without a rule and channel IAM is
not asked and the mark is cleared. Payloads carry principal ids, counts, reasons and times, never an email or address.
Logs may contain the notification id and attempt number, never the target,
payload, or caught error detail. Cloudflare owns scheduled invocation; the Bun
consumer owns its abortable loop and can restart after `stop()`.
Webhook targets are syntax-validated on write and delivery, HTTPS-only, and
redirects are rejected; delivery is time-bounded and response bodies are
cancelled. DNS resolution and rebinding remain a production egress concern
shared with active HTTP health checks; see
[`backlog 38`](../../docs/backlog/38-add-dns-safe-operations-egress.md).

Releases are unique by source and immutable commit. A release name is therefore
unique per source only, and the name that selects a source map comes from the
stored raw event, so every source-map lookup is scoped by the event's own source
id. Every deploy attempt has a separate run link. The commit-level release row
is a latest-observed summary: `observedAt` updates `run_id`, state, finish time,
and artifact state as one tuple, and delayed older projections cannot roll it
back.

Event detail resolves source maps for the whole event at once (`resolveEventFrames`): one map cache per event, at most
250 frames (in-app first, then the top of each stack), 16 distinct maps, 16 MiB of map text and 4 concurrent map loads; the rest stay unresolved.
`resolveFrames` is the one-stack case and applies the same caps.

The Bun migration wrapper uses `definePostgresServiceMigrations` and composes the
`platform-node` job-queue bundle before the Operations service bundle. Bundle names and filenames are
migration identity under ADR-0017; do not rename them. Before 1.0 the history may be squashed when
installations are reinstalled. Real Postgres and S3 tests require
`FABRIKA_TEST_POSTGRES_URL` and `FABRIKA_TEST_S3_*` and otherwise skip.

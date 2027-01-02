# Operations Errors

Operations accepts Sentry envelopes, groups events into issues, correlates releases and source maps, drives issue triage, and delivers source-scoped alerts. The public ingest protocol and the authenticated operator API are separate surfaces.

Operator administration uses `OperationsRpcContract` at private `/api/rpc`, reached by the console through `/operations/api/rpc`. There is no parallel operator REST API; see [core application composition](core-application-composition.md#administrative-rpc-and-protocol-http-surfaces).

## Ingest and grouping

The direct ingest endpoint accepts the Sentry envelope protocol with query or header authentication. It binds the numeric project path to a managed source, limits envelope and event sizes, applies a per-source rate limit, and queues at most 32 events from one request.

Grouping uses an SDK fingerprint when present. The `{{ default }}` token expands to the derived fingerprint. The default fingerprint contains the exception type and the last five in-app frames, falling back to all frames. Line numbers do not split a group. Message-only events use their message value.

Queue consumers resolve a merged issue to its canonical fingerprint before storing the payload or occurrence. They coalesce at most 50 events for one source and effective fingerprint into one issue write while retaining every exact occurrence. Duplicate queue deliveries do not duplicate occurrences, transitions, or notifications.

## Application server reports

A contract application reports to the ingest of its own `FABRIKA_OPERATIONS_DSN` ([ADR-0059](../decisions/0059-application-server-errors-carry-their-stack-and-message.md)). Each report is one `event` item:

| Logger              | Last exception value (the issue title)            | Fingerprint                                       | Tags                                                                |
| ------------------- | ------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------- |
| `fabrika.requests`  | `RequestFailed`, endpoint, status, code           | `fabrika-request-failed`, endpoint, code          | `endpoint`, `code`, `status`, `reason`, `request`                   |
| `fabrika.jobs`      | `JobFailed` or `JobMissed`, job and code          | `fabrika-job-failed` or `fabrika-job-missed`, job | `job`, `code`, `reason`                                             |
| `fabrika.process`   | what was thrown                                   | none: the derived fingerprint                     | `crash`: `uncaught_exception`, `unhandled_rejection`, `boot_failed` |
| `fabrika.workloads` | `WorkloadKeyRefused`, kind, name and IAM's reason | `fabrika-workload-key-refused`, kind, name        | `workload_kind`, `workload`, `reason`                               |

The values before a request's or job's last value are what was thrown and its causes, the deepest first: the error's type, its message and its stack frames (file, function, line, column, in-app). A framework failure sends its reason and catalog text instead of its message. The application scrubs every text first: the values of its secret framework variables and of application variables named as secrets, JWTs, authorization schemes, credential headers, URL userinfo and credential query parameters. It caps a message at 2,048 characters, the frames at the 50 nearest the throw, the chain at five errors and the encoded chain at 64 KiB. Request bodies, headers, input and rows are never sent. Ingest redaction then applies as to any event.

A report that meets a network error, a timeout (5 s) or a 5xx is sent once more after a pause of 200–500 ms, with the same `event_id`, which the ingest stores once. A 4xx is not retried. A report still undelivered is one line in the application's log and is lost.

A job, a webhook or a public procedure whose key IAM refuses (`invalid_key`, `unknown_principal`, `disabled`) does
nothing until Control hands it a valid key; one whose declared permissions do not fit in a token (`token_too_large`)
does nothing until its contract declares fewer. Its credential reports `WorkloadKeyRefused` once an hour while the key stays
refused, as an issue of its own beside the job's `JobFailed`.

An application whose contract declares `realtime` reports `LiveTriggersNotOurs` once an hour from each process while its
open pages are told of no change because the live triggers in its database are not those of its own deploy: logger
`fabrika.requests`, fingerprint `fabrika-live-triggers-not-ours` and the reason, tags `why` and `code`
([What is written down of a change](application-runtime.md#what-is-written-down-of-a-change)).

Control warns the same ingest, at most once per key and day (the keys of one environment due together in one event),
when a workload key the running version holds has a week or less left: logger `fabrika.control`, `WorkloadKeyExpiring`, fingerprint `fabrika-workload-key-expiring`,
level `warning`, and `error` once the key has expired. A key Control renews and hands over in time never warns; the
warning means the renewal could not reach the running version (a provider that writes no credential without a deploy,
or a write that keeps failing), and a deploy clears it. An environment left with an expired key reports its `error`
daily until it is deployed or removed. A warning the ingest refuses with a 4xx is logged and not sent again that day.

A request's and a job's fingerprint and title do not depend on the thrown value, so grouping is the same with or without it. A crash groups by the thrown value's type and in-app frames.

## Issue lifecycle and read model

Issues support open, resolved, and ignored states; comments; assignment; time and count snooze; resolution in a release; and merge into a canonical issue. A new event reopens a resolved issue as a regression. An issue resolved in a release reopens only from an event of a release whose first deploy was reported after that one's, so an older version that still runs, or is deployed again, does not reopen it. An event without a release, or of a release Operations does not know, does not reopen it either; it is counted. An expired snooze reopens without recording a regression.

Historical occurrences keep their original fingerprint after a merge. Canonical issue counts, trends, and occurrence history aggregate those merged children at read time. List queries support source, status, severity, time window, text, assignee, and recent/new/frequency ordering. All orderings and occurrence history use opaque keyset cursors.

`sourceSummaries` answers, for every source the caller reads, the number of open issues (as the list counts them: a snoozed, ignored, resolved or merged issue is not open) and when the source last received an event, in one call. A source without an event is listed with zero and no time.

The console polls the active query every five seconds when no mutation or selection is in progress. It provides load-more pagination, 24-hour sparklines, bulk status and same-source merge actions, searchable merge targets, occurrence navigation, all exception causes, source-mapped frames, tags, breadcrumbs, raw event context, and the complete triage controls.

## Reading Operations from the command line

`fabrika operations` reads what the console's Operations pages show, through the same API (`/operations/api/rpc` on
the console's origin), and nothing else: `issues` (filtered by source, status, level, time window and text),
`issue <id>` (its activity, its recent events and the latest event in full), `releases` and `health`. It holds no
write. Rows are tab-separated, `--json` prints the parsed answer, and the exit code tells an answer (0) from a failed
call (1), a usage error (2), a key problem (3) and a missing or invisible issue or source (4). `fabrika operations
--help` lists every option and column.

It reads `FABRIKA_CONTROL_URL` (the console's `https://` origin, or `--url`) and `FABRIKA_CONTROL_KEY`, a `px_` key of
the console app, from the environment only. The key's rights are the reader's: a source outside the key's scope is not
listed, and its issues answer `not_found`. A key that holds `operations.read` in no scope exits 3 before Operations is
asked.

Issue titles, exception messages, breadcrumbs, tags and the raw event are written by an application's users and code.
The command prints them as data: `issues` and `issue` put their rows between two lines that call them untrusted data
and carry one random marker, with control characters removed, each cell kept on its line and cut at 1,000 characters,
and the rows cut at 20,000 characters. With `--json` every string is escaped and cut at 4,000 characters, and stderr
says the strings are untrusted. An agent that reads the output still reads untrusted text; the frame tells it so.

### Setting it up for a support person's coding agent

1. Someone who administers access opens the console at **Access → Credentials → Provision API key**.
2. **Label**: who and what it is for, such as `support-ana-claude`. It names the key in the list and the audit trail.
3. **Application**: Console. Under **Advanced options**, tick **Choose individual permissions instead of a role** and
   choose `operations.read` alone: the key then reads issues, events, releases and health, and cannot triage, change
   alerts or health checks, or deploy.
4. **Scope**: an **App** with the application's id reads that application only; an **Environment** reads that
   environment of every application; no scope reads everything.
5. **Expires**: a few days out. The form starts at 30 days, so shorten it; **No expiry** would let it live until
   revoked. The key and its access end together, and Credentials revokes it sooner.
6. Copy the key from the dialog; it is shown once. Hand it over through a secret channel, never chat or a ticket.

On the support person's machine, with the `fabrika` CLI installed (`bun add -d @fabrika/cli`, or run it with `bunx`):

```bash
export FABRIKA_CONTROL_URL=https://console.example.com   # the console's origin
export FABRIKA_CONTROL_KEY=px_…                           # environment only; there is no flag
fabrika operations health
fabrika operations issues --app=<app> --env=prod --status=open --since=24h --json
fabrika operations issue <issueId> --json
```

Start the agent (Claude Code) from a shell that holds both variables and tell it to use `fabrika operations … --json`.
Exit 3 means the key is missing, expired, revoked, or lacks `operations.read`; mint a new one as above.

## Alert production and delivery

`new_issue` and `regression` producers run after durable ingest persistence. A source sends at most 10 `new_issue` alerts per channel in any 10 minutes: each alert takes one of ten source-and-channel claims that expire after 10 minutes, and a new issue that finds all ten taken produces no alert for that channel. The alert that takes the last free claim carries `limitReached: true` in its webhook payload, and its `text` says that further new issues in the source are shown only in the console for up to 10 minutes. The issue itself is recorded as usual and appears in the console; a dropped alert is not sent later, and the consumer logs the dropped count. A redelivered ingest message whose alert is already queued takes no claim. `regression` alerts are not capped. Spike detection runs every minute and counts exact applied occurrences in the preceding 60 seconds. A spike fires when its count reaches the configured threshold. A source-and-fingerprint claim suppresses repeat spike production for 15 minutes.

Every producer writes the durable notification outbox. It never sends inline. The outbox dedup key prevents duplicate rows when ingest or maintenance retries. Each maintenance pass claims up to 50 rows: health and security alerts (`failed_check`, `recovery`, `unhealthy_telemetry`, `security`) first, then the rest oldest first, so such an alert is claimed ahead of every older row in the next pass. Delivery claims use leases, make at most six attempts, and pass the stable dedup key as the webhook `Idempotency-Key`. Webhooks are HTTPS-only, time-bounded, and reject redirects.

Alert settings expose only redacted channel destinations. Operators can inspect source-scoped delivery state and individual attempt timestamps/error codes; payloads and full targets never enter the response. Every notification stays in that history and names its channel, so a channel that has one cannot be deleted: the delete answers 409 and the operator disables the channel instead, which stops new notifications.

### Settings changed by an approval request

An agent asks for an alert, a channel or a health check through Control ([ADR-0083 §8](../decisions/0083-an-environment-chooses-what-waits-for-approval.md)), which uses two calls that exist for it:

- `POST /private/settings/read`, under `OPERATIONS_SYNC_KEY` beside the catalog reconcile, answers the settings of one source by app, environment and service key, or null where there is no such source. A channel carries its host, whether the delivery history names it, and the SHA-256 of its target in normal form, never the target. A health check carries when it was created, so a check created again under the same id is not taken for the one a person was shown. It reads; nothing is changed under this key. The installation source is never answered.
- `applySettingsChange` on the operator RPC applies one change as the signed-in person, with the same `operations.manage`, validation and audit as the console's procedures. The caller sends the setting it expects, and the write holds only over exactly that; otherwise it answers 409 and nothing changed.

A message goes only to a channel that is on and serves the alert it was queued for. The claim of the outbox abandons one whose channel serves another alert now, whoever changed it: a change of a channel's alert in the console therefore drops what waits for it, messages queued before an upgrade included, while a change of its target there sends them to the new target. `applySettingsChange` also abandons, in the transaction of the change, whatever waits for a channel whose target or alert it changes; on Postgres a message being queued and that change wait for each other, so it is dropped with the rest or queued after. A channel that is off keeps its messages until it is on again, save one a delivery has already claimed, which still goes out, and a rule that is off does not hold back a message already queued.

The console's procedures keep their rule: the last write wins. The page of a source shows the ids of its channels and checks, by which a request names them.

### Security alerts on the installation source

Every source but one is Control's projection of an application environment (`origin = 'control'`). The installation source (`origin = 'installation'`, IAM's app id `propustka`, environment `_installation`, service `default`) carries signals that belong to no application. The maintenance pass creates it, so an existing installation gains it on upgrade; Control's catalog reconcile never touches it, and no catalog coordinate can name it. Only an app-scoped grant at `propustka` or a global grant reads or manages it; an environment-scoped grant never does.

Its one alert kind is `security`. While the source has an enabled `security` rule and channel, each maintenance pass asks IAM's full entrypoint for its sign-in signals (`signInSignals`: the `IAM` binding on Cloudflare, `FABRIKA_IAM_RPC_URL` / `FABRIKA_IAM_RPC_KEY` on Bun) for privileged sign-ins from its stored mark minus 15 minutes and for refusals over the last 15 minutes, and raises:

- `account_refusals` when one account reaches the account threshold (default 5) of refused password sign-ins in 15 minutes, at most once an hour per account;
- `installation_refusals` when the counted refusals reach the installation threshold (default 50) in 15 minutes, at most once an hour. They are refused passwords (unknown accounts included), refused second factors and refused `px_` keys; a stale form, a refused handoff, an IdP failure or a terminal assertion is not a credential guess and does not count;
- `privileged_sign_in` for each sign-in of an installation or user administrator, once per `auth_log` row.

Both thresholds are set on the source (`updateSecurityAlert`, console: the source's alert routing). Without a rule and channel IAM is not asked and the mark is cleared, so enabling the alerts raises nothing for the time before. An IAM that does not answer, or predates the method, leaves the mark; the pass logs one line and the next pass reads the same time. Payloads carry principal ids, counts, thresholds, reasons and times, never an email, an address or a credential.

Webhook is the supported notification channel. Portable email delivery is tracked in [`backlog 46`](../backlog/46-add-portable-email-alert-delivery.md).

## Telemetry health

Telemetry health has one rule per source: more than zero archived dead events means `failed`, otherwise `healthy`. Error silence is not evidence of a stalled pipeline, so quiet sources stay `healthy`. A source with no telemetry observation yet shows `unavailable`. Active HTTP checks remain independent of telemetry health.

Dead events are never deleted, so a failed source does not recover. The first `failed` observation produces one `unhealthy_telemetry` alert; later observations produce none. Current state and bounded history are kept per source.

## Release source maps

Control mints one upload credential per deploy run (`releaseContext`, `packages/control/src/operations-releases.ts`):
an HMAC bearer over the run, the release and its expiry, two hours after the run started. Operations stores only its
verifier, and the upload endpoint (`/api/artifacts/source-maps/`) accepts a map only under the app, environment, service
key, release and run the credential names. Both providers upload with `@fabrika/check/source-maps`, and an upload that
fails never fails the deploy: the run's release artifacts are `incomplete`, otherwise `complete`.

- **Cloudflare.** The runner uploads every `*.map` of the checkout after `wrangler deploy`, named by its own `file`
  field.
- **Zerops.** The platform build runs `fabrika-source-maps` as its last command. It uploads every `*.map` under the
  approved contract's SPA and share-link directories, each named by the URL path of the file it maps
  (`<prefix>/<path under dir>` without `.map`), and prints one report line. The provider reads that line back from the
  relayed build log; a log it cannot read leaves the artifacts `incomplete`. The bearer reaches the build as a sensitive
  service variable ([Zerops platform facts](zerops-platform.md#verified-in-production-2026-10-19-to-2026-10-27-a-build-lifts-a-sensitive-service-variable-through-runtime_)).

An event selects a map by its own source, its `release` and the logical path of each frame's file, so a map never
resolves another application's, environment's or release's frames.

## Runtime evidence

Control's release replay repairs existing frozen contexts when their runs have
become terminal, including contexts whose earlier revision was already applied.
It uses the deployment's app/environment ownership and a fenced conditional
update; it releases ownership before delivering to Operations. A validated matching terminal
context needs no ownership mutation. Discovery scans a captured key range in
100-row pages, so memory is bounded while total scan work grows with retained history.

Repair preserves the original release identity and upload verifier/expiry. It
uses the historical finish time, retains known artifact outcomes, and marks
unfinished available-release artifacts incomplete. Invalid, mismatched or
newly expiry-invalid contexts remain unchanged with a fixed diagnostic. Absent
contexts and exact artifact results that were never persisted cannot be recovered
from current configuration; the required decisions are tracked in
[backlog 95](../backlog/95-close-release-recovery-without-frozen-context.md).

Cloudflare and Bun/Postgres compositions use the same domain producers and outbox. Cloudflare Cron Triggers and Zerops `crontab` both invoke maintenance once per minute. SQLite tests cover the complete error workflow. Real Postgres and S3 suites require the `FABRIKA_TEST_POSTGRES_URL` and `FABRIKA_TEST_S3_*` variables; absent variables produce explicit skips rather than simulated coverage.

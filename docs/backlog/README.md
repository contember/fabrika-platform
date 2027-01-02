# backlog

Decided work items ("issues") not yet scheduled into a sprint. One self-contained
file per item: `NN-<slug>.md` (zero-padded, **folder-local** sequence — don't
renumber, gaps are fine). Copy [`_template.md`](_template.md).

**No `status:` field** — an item is alive because it lives here. It leaves by being
**deleted** on ship (default; git holds the record) or moved to `../archive/` if it
documents something a future reader needs. Dependencies go in frontmatter:
`blocked-by: [./NN-other.md]`.

Add scope sub-folders (`security/`, `perf/`, …) only once the flat list gets
unwieldy; numbers stay folder-local. A number a deleted item used is retired with
it — the next item takes the next free number, so a link in an archived sprint
never resolves to a different item than the one it meant.

## The phase ladder

Items 01–05 formed the portability ladder. Phases 0–4 are complete. Phase 5, the live-account bring-up, is done:
Zerops runs production workloads on the `light` tier. The checks no live run has recorded (the `standard` tier, the
rest of custom domains, a client address on a dedicated IPv4, a release and recovery rehearsal) are item
[05](05-bring-up-on-a-real-zerops-account.md).

## Items

<!-- one line each: NN — short summary (link). Keep it short. -->

- [05](05-bring-up-on-a-real-zerops-account.md) — Zerops runs production on `light`; no live run records the `standard` tier, the rest of custom domains, a client address on a dedicated IPv4 or a release and recovery rehearsal.
- [22](22-unix-second-columns-overflow-in-2038.md) — int4 timestamps; `BIGINT` costs every reader a string. Decide before it is urgent.
- [36](36-complete-zerops-release-artifact-correlation.md) — Production Zerops builds upload their maps; prove original-source frames, report artifacts after `reconcile`, and link Delivery runs to Operations evidence.
- [38](38-add-dns-safe-operations-egress.md) — Prevent private-address and DNS-rebinding egress through Operations webhooks and active health checks; production runs without it.
- [46](46-add-portable-email-alert-delivery.md) — Add email alert delivery without coupling the portable Operations outbox to Cloudflare Email Routing.
- [54](54-give-operations-its-own-proxy-app-identity.md) — Half shipped; what is left is moving the operator surface onto the Operations host, which is a console architecture change, not a rename.
- [63](63-a-one-click-install-from-the-public-repository.md) — The second install shape: a running platform without creating a repository or a CI system.
- [64](64-close-the-bootstrap-admission-hatch-automatically.md) — A Cloudflare installation comes up admitting on a standing admin list, and closing it is an instruction printed to a human.
- [71](71-deliver-domain-audit-events-durably.md) — Deliver Control's and Operations' audit events to IAM through transactional outboxes, with stable event ids and an idempotent IAM acknowledgement.
- [84](84-a-catalog-projection-can-wait-out-a-dead-flush-holders-lease.md) — Catalog projection windows that remain after the shared lease: four small findings (handoff window, relay run-log line, `markApplied` row count, an unrecorded remote apply).
- [85](85-the-maintenance-replays-outcome-never-reaches-the-service-log.md) — Control's cron replay prints its outcome to a process whose output the platform does not collect; the sync that repairs a stale lease is invisible.
- [86](86-a-cloudflare-deploy-holds-the-account-token-beside-the-repositorys-code.md) — The repository's code no longer meets the token (ADR-0086), but the token is account-wide and no Cloudflare app owns its resource names; the ownership record is still owed.
- [89](89-another-worker-can-still-start-its-own-runner-containers.md) — A real run's container is keyed and its run-naming methods check the instance; another Worker on the account can still start and drive runner containers of its own.
- [91](91-add-an-organizational-directory-to-iam.md) — Add a source-aware organizational-unit tree, access groups, and group role assignments without turning app scopes into a hierarchy.
- [92](92-an-app-audit-event-takes-its-correlation-id-from-a-caller-cf-ray-on-zerops.md) — `@fabrika/auth` reads `cf-ray` on every composition; on Zerops no edge writes it and the proxy does not strip it, so a caller picks an app audit event's `request_id`.
- [94](94-an-older-iam-schema-can-land-after-a-newer-one.md) — IAM holds one vocabulary per app but runs are serialized per environment, so two environments (or a run recovered late) can leave the older schema in IAM.
- [95](95-close-release-recovery-without-frozen-context.md) — Decide durable release intent, exact artifact evidence and expiry semantics before repairing runs whose original release context is absent.
- [96](96-operations-sees-only-failed-job-runs.md) — Operations ingest takes error events only, so a successful job run, its duration and its start never reach the console; job reports ride the public ingest key.
- [98](98-application-migrations-have-no-destructive-change-rules.md) — The checker accepts a dropped column, a rename or a `GRANT` in an application migration; the expand-only rules are not built (the runner already refuses the `GRANT`).
- [99](99-no-check-builds-the-runner-image.md) — No CI job builds or smoke-tests the runner image, and its `bun install` runs without a lockfile.
- [100](100-a-principal-in-many-scopes-gets-no-token.md) — One permission entry per action and scope meets the 24 KiB application token bound at about 150 entries; a compact claim shape and the 1000-value `Within` cap remain.
- [103](103-runs-keeps-an-unused-pending-access-column.md) — Nothing reads or writes `runs.pending_access_json` since contractless applications are refused; a later migration drops it.
- [116](116-verify-the-paved-road-zerops-facts-on-a-real-account.md) — New roles on an HA service's direct port and the unmeasured half of ClamAV (build `freshclam`, a scan run, peak memory) need one live sitting.
- [117](117-an-application-test-cannot-inject-a-database-fault.md) — The checker refuses Bun's SQL and `process.env` in tests too; only the job clock can fail an attempt.
- [122](122-a-generated-case-cannot-seed-a-child-rows-state.md) — The leak sweep cannot seed a child row's state, and a mutation's 409 passes without a hint.
- [135](135-deleting-a-zerops-secret-named-like-a-descriptor-variable-is-forbidden.md) — A Zerops secret named like a `run.envVariables` entry can fail to delete with `userDataDeleteForbidden`.
- [154](154-an-endpoint-reads-its-own-target-only-under-an-action-its-table-names.md) — The skill's "reads its own target, whatever its action" holds only for actions the table names.
- [155](155-creating-a-top-level-value-makes-the-creator-its-member.md) — `creates` makes the creator a member; staff cannot create a value without joining it.
- [159](159-an-application-directory-page-and-an-expired-role-regrant.md) — A 100-person directory page exceeds D1's bind limit; an expired global role cannot be regranted.
- [161](161-app-dev-review-findings.md) — The kit's share links never expire, and an app dev seed error can print a record key.
- [160](160-an-xlsx-text-cell-loses-carriage-returns.md) — An XLSX text cell loses its CR.
- [163](163-the-installation-hosts-send-no-hsts.md) — Only an `https` application host gets HSTS; IAM's and Control's hosts get none.
- [164](164-a-job-without-handle-prints-the-builders-type.md) — A job, webhook, link or export procedure without `.handle` prints the builder's type, not a one-line fix.
- [165](165-app-dev-has-no-stand-in-for-an-import.md) — `fabrika app dev` stands in for a form's challenge and an outside HTTP provider, not for a `connect` import.
- [166](166-the-ui-kit-has-no-prop-or-token-for-common-layout-rules.md) — `DataTable`, `PageHeader` and `Checkbox` lack a prop, a wrapped column breaks inside words, and many layout rules read no token.
- [167](167-a-mutations-mutate-is-new-every-render-and-the-screen-test-dom-empties-a-form.md) — `mutate` cannot drive an effect, and there is no `useQueries`.
- [168](168-the-error-union-drops-the-refusals-type.md) — A failed challenge reads as any 400, and issue codes are dropped.
- [169](169-the-stand-in-iam-lists-no-invitation.md) — the stand-in IAM's `listMembers` lists no open invitation, under `app dev` and in the test kit.
- [170](170-a-column-write-scoped-update-cannot-bump-the-version.md) — A raw UPDATE under a column's write action is refused when it also bumps `version`.
- [172](172-a-list-of-values-cannot-show-each-values-last-sign-in.md) — A last sign-in per value needs one call per row and `members.manage`; needs a privacy decision.
- [173](173-the-skills-test-recipes-leak-a-files-globals-and-render-outside-act.md) — The `fetch` stand-in recipe leaks under `--isolate`, and the screen example renders outside `act`.
- [175](175-a-scoped-user-administrator-lists-every-principal.md) — A user administrator scoped to one application still reads the whole directory and anyone's sessions.
- [176](176-the-runtime-does-not-know-the-declared-secret-names.md) — An error report scrubs an application secret only when its variable name says it is one; the platform does not hand the runtime the declared names.
- [178](178-an-installation-transport-through-an-outside-relay.md) — Control's own transport can use only a built-in provider; a `relay` provider over the platform mail wire and a reference relay reach any adapter.
- [179](179-build-a-platform-distribution-that-bundles-extra-email-adapters.md) — Build IAM and Control with extra email adapters as composition inputs; needs another build source, a version lock, and IAM's local-only `EMAIL_SENDER` guard kept.
- [180](180-verify-the-smartemailing-adapter-on-a-live-account.md) — The SmartEmailing adapter is verified only against a stubbed `fetch`; six points of its mapping wait for a live account.
- [185](185-no-release-is-accepted-on-a-live-zerops-account.md) — Run a fresh-install acceptance (namespace, app with a database, one authenticated request, teardown) on a dedicated Zerops account per release.
- [186](186-send-email-in-batches.md) — Every adapter sends one message per call (`maxBatch: 1`); `sendBatch` would cut requests and rate-limit use for bulk sends.
- [187](187-set-or-rotate-the-installation-mail-transport.md) — `fabrika platform mail` sets or rotates the installation's mail transport on IAM and Control and redeploys the environments that use it; today an application gets a change only at its next deploy.
- [188](188-application-mail-review-follow-ups.md) — Application mail review follow-ups: two upgrade release notes, an IAM `delivery_failed` retry, and three `ctx.mail`/`then` runtime edges.
- [189](189-cross-origin-endpoints-review-follow-ups.md) — Cross-origin endpoints review follow-ups: the `http://` host rule, `Vary: Origin` on every answer, a recorded release for a namespace proxy pin, and the preflight's request headers.
- [192](192-a-signed-in-person-cannot-manage-their-own-account.md): No self-service password change; a section of IAM's account page, after rewriting ADR-0020.
- [193](193-loose-ends-of-the-declared-surface.md): The legacy file marker, admission buckets, the platform rollback and other P2s of the surface revision.
- [194](194-mail-relay-follow-ups.md): Mail relay follow-ups: maintenance and console edges, the sender's error mapping, expired keys' vault values, no final-failure answer to IAM or an application, and the sprint's end-to-end run.
- [196](196-mcp-authoring-has-no-live-acceptance.md): MCP authoring's real connectors were exercised on a test installation; the full PR-to-production sequence is unrecorded, and four known limits remain.
- [197](197-local-compat-has-no-0.7-release.md): `local:compat` deploys no Notes at v0.7.0: its proof needs a release without a file collection.
- [198](198-an-in-container-env-write-may-reach-another-services-credentials.md): Measure whether `zsc` can write a `${host_KEY}` reference that Zerops resolves; if so, a `cheap` namespace's superuser is reachable by its applications.
- [199](199-operations-keeps-every-event-forever.md): Operations prunes nothing; a retention window for occurrences, dead events, observations and raw bodies.
- [200](200-recovering-a-lost-operations-database.md): What Control re-syncs, and what an operator redoes, when the single-node `operationsdb` is lost or restored.
- [202](202-relayed-mail-content-is-plaintext-at-rest.md): Control stores relayed mail content, IAM's links included, as plain text until the row is final; seal it under the vault key.
- [203](203-deleting-an-app-or-env-leaves-its-secrets-and-iam-keys.md): An app or env delete leaves its vault rows, its IAM keys and its IAM schema.
- [204](204-a-redelivered-push-webhook-creates-a-second-run.md): A redelivered push creates another run; deduplicate over the signed push.
- [205](205-operations-ingest-robustness.md): An item type echoed into a response header, an unbounded redaction recursion, untruncated frames.
- [207](207-three-service-log-lines-skip-redaction.md): Three `console.error` calls print an error's text or object without redaction.
- [208](208-application-framework-and-data-layer-review-follow-ups.md): Six small `@fabrika/app` and `@fabrika/db` findings: two clocks, `bound` insert, `.input()`, prototype methods, insert under `in`, `releaseBytes`.
- [209](209-a-public-procedure-binds-a-token-id-to-its-purpose.md): Any text of any verified token unlocks a row; bind the id to its purpose and table.
- [210](210-platform-review-fix-follow-ups.md): Twelve P3s the reviews of the platform review's fixes left: device bucket, test gaps, run trigger.
- [211](211-zerops-preset-review-follow-ups.md): Minor findings of the Zerops presets review: adoption refusal on republish/update, the backup live row, restore history, hourly on `standard`, the admin hop's request id.
- [293](293-the-application-objects-probes-on-a-live-account.md): The application object's probes still lack live rows, beyond the happy path of PITR and the upload half of R2 multipart, and the example's opice suite has not run on a Cloudflare installation.
- [215](215-file-scanning-on-cloudflare.md): A scanning file kind is refused on Cloudflare: no ClamAV runs in a Worker.
- [216](216-cloudflare-application-runtime-follow-ups.md): Smaller gaps of the Cloudflare application runtime.
- [217](217-postmark-managed-unsubscribes-never-reach-the-application.md): An unsubscribe through Postmark's own link or footer reaches only Postmark; the application's consent records drift.
- [218](218-the-skill-names-no-working-one-click-unsubscribe-target.md): The skill's unsubscribe procedure is POST JSON, which refuses a mailbox's RFC 8058 one-click POST.
- [223](223-terminal-authority-outlives-the-terminal-in-a-membership-change.md): A membership change made on a terminal rests on the terminal's grants and outlives sign-out, release or revoke.
- [230](230-a-zerops-platform-deploy-rebuilds-every-service.md): A Zerops platform deploy rebuilds all four services every time, and a bring-up compiles Caddy for 5 min.
- [231](231-operator-traps-of-an-mcp-authoring-bring-up.md): MCP authoring bring-up traps: `put` loses bucket provenance, no `authoring` flag, a bare `forbidden`, `admin` offered for a contract app.
- [232](232-the-platform-build-runs-no-postgres-backed-test.md): No Postgres-backed application test runs on the platform, the leak sweep included; a throwaway Postgres in the build container would run them.
- [233](233-platform-services-share-postgres-server-sessions.md): On Zerops one Postgres server session serves IAM, Operations and Control in turn; the services connect through pgBouncer on `portTls`; measure its mode, check what leaks between services, and decide whether to connect directly.
- [224](224-terminal-follow-ups.md): Smaller gaps of terminals: sign-out without `Sec-Fetch-Site`, re-enrolment, sign-out of a personal login.
- [225](225-password-minimum-follow-ups.md): Smaller gaps of the installation's minimum password length: audit, an upper cap, the console page.
- [227](227-authorization-model-follow-ups.md): Smaller gaps of the authorization model's fixes: the workload token bound, a stale doc line, an early terminal re-mint.
- [228](228-application-object-review-follow-ups.md): The P2s and open decisions of the application object waves 0–3 reviews: checker lexer, timers, ledger digest, read path, entry pin.
- [219](219-the-cloudflare-executor-s-managed-environment-parse-is-untested.md): No test shows the Cloudflare executor refuses a managed value Control would not hand.
- [229](229-provider-neutral-core-review-follow-ups.md): The provider-neutral core reviews' gaps; P2: a late cancel leaves a Cloudflare version without its IAM schema.
- [234](234-mcp-authoring-review-follow-ups.md): Review follow-ups of MCP authoring and dev environments: one failing repository fails `list_workspaces`, a long `run_checks` reads as a gone launcher, a crash loop never idles, a committed launcher state file or booted marker misleads a new container, and the SPA type check awaits an ADR-0062 decision.
- [235](235-a-long-job-on-cloudflare-has-no-workflow-escape-hatch.md): A job that cannot chunk through claims has no form on Cloudflare; a contract-declared Workflow generated into the entry.
- [237](237-application-object-waves-4-7-follow-ups.md): The application object's waves 4–7 follow-ups: no R2 lifecycle rule for dumps yet (needs oblaka), dump and restore edge cases, the CLI's strict parse, the deploy-time reconcile, migrate recovery, the console's modal focus.
- [236](236-an-in-handler-upload-leaves-bytes-after-an-eviction.md): A `ctx.files.put` inside a writing handler on Cloudflare leaves its bytes in the bucket when the object is evicted before the release; an R2 intent the sweep lists.
- [240](240-channel-prereleases-sort-below-the-release-floors.md): A channel prerelease (`0.9.0-cloudflare.<n>`) sorts below the `0.9.0-dev.5` release floors, so the Cloudflare gates deny it the alarm, segment cap, data operations and raw SQL its code has; decide before the next channel release.
- [241](241-verify-the-cloudflare-email-adapter-on-a-live-account.md): The Cloudflare email adapter is checked live only for an accepted send; its sender, quota, account and size refusals wait for a live check.
- [242](242-the-legacy-names-in-persisted-identities.md): 24 deployed or stored identities still carry `vozka` or `propustka`; each listed with what renaming it costs an existing installation. No decision yet.
- [243](243-the-reader-and-classifier-fixes-of-pr-73-have-no-regression-tests.md): The vocabulary fields and the `strftime` allowance that #73 restored have no test that fails when they regress.
- [244](244-dev-sandbox-vault-rows-outlive-what-they-protect.md): A namespace's sandbox host key and removed sandboxes' return origins outlive their owners.
- [245](245-a-namespace-keeps-its-box-host-after-its-last-dev-environment.md): Nothing removes a namespace's `zbox` service once its last dev environment is gone.
- [246](246-a-dev-build-cannot-be-interrupted.md): Reconcile and cancel cannot interrupt a running dev build: no sandbox key on that path, no session interrupt in the Box client.
- [247](247-dev-sandbox-size-is-not-a-namespace-policy.md): A dev sandbox's CPU, memory and disk are constants, not namespace policy.
- [248](248-confirm-the-ops-key-reconcile-skips-laned-runs-on-zerops.md): Confirm, with a test, that a laned dev bootstrap on Zerops never reconciles an ops key.
- [249](249-the-challenge-hostname-reads-the-request-host.md): `@fabrika/app` issues a challenge for the request's Host, which in a dev sandbox is the Box router's.
- [251](251-the-launcher-runs-authored-commands-as-root.md): In a dev sandbox the launcher runs `apply_changes`' SPA commands and `run_checks` as root with the app's secrets.
- [252](252-a-bind-can-race-the-deletion-of-its-dev-environment.md): A dev environment delete that releases no claim checks for sandbox rows apart from the delete; a bind between them leaves an unnamed Box sandbox.
- [255](255-a-failed-inserting-bind-removes-a-joined-binds-sandbox.md): A failed `bind_dev` that inserted the sandbox row removes the sandbox of a bind that joined it.
- [256](256-a-sandbox-host-fault-fails-the-shared-namespace.md): A Box sandbox host failure marks the whole namespace `failed`, refusing every member's deploy.
- [257](257-a-failed-sandbox-delete-is-replayed-forever.md): The sandbox delete's fixed `Idempotency-Key` replays a failed delete, so the sandbox is never removed.
- [258](258-maintenance-can-park-a-sandbox-mid-bootstrap.md): The idle park ignores a running bootstrap, so a sandbox waiting for the lease is parked mid-build.
- [259](259-a-browser-visit-does-not-keep-a-sandbox-awake.md): A request that wakes a parked sandbox does not count as activity, so it is parked again within 5 minutes.
- [260](260-an-operator-cannot-remove-an-authors-sandbox.md): An operator cannot delete a dev environment or app while an author keeps a sandbox; the 409 names an owner-only tool.
- [261](261-a-dev-schema-reconcile-revokes-keys-other-sandboxes-hold.md): IAM's schema reconcile revokes keys that other sandboxes of a dev environment still get handed as fresh.
- [262](262-report-a-replaced-archived-sandbox-and-the-box-operator-steps.md): `ensure` replaces an `ARCHIVED` sandbox without reporting the lost database, and the Box release's operator steps (one reload, a base rebuild) are undocumented.
- [263](263-rows-fixture-review-findings.md): The leak sweep cannot seed a named row of an `in` endpoint whose table allows one row per target.
- [264](264-a-case-writes-into-a-stored-scope-row.md): A leak sweep case writes into a scope row a migration wrote, and nothing restores it.
- [265](265-known-scope-values-collide-in-a-container-or-a-shared-from-field.md): The leak sweep reports a false leak when both known scope values lie in one container.
- [266](266-fleet-wide-framework-upgrades.md): For each application below the platform's framework release, an upgrade workspace, `run_checks` in a dev sandbox and a pull request.
- [268](268-opice-journeys-as-a-stage-gate-and-production-checks.md): opice browser journeys gate a stage run and run against production as a health check; the browser runtime per provider is undecided.
- [269](269-masked-production-data-for-dev-and-stage.md): Columns declare a personal-data class through the approval, and Control seeds dev or stage from a masked copy of a production backup.
- [270](270-a-self-healing-loop.md): An `agent` alert channel hands an issue or a suspect release to an external agent with a task key; a person merges its pull request.
- [271](271-fast-dev-sandboxes-on-cloudflare.md): A Cloudflare dev environment keys the application object by workspace, for the seconds-per-commit loop Zerops has.
- [272](272-authoring-workspaces-on-kompjutr.md): A kompjutr working tree per workspace, so search and multi-file edits stop costing one GitHub request per file.
- [273](273-automatic-rollback-of-a-suspect-release.md): An opted-in environment rolls a suspect release back when the observed verdict is `suspect` and the rollback verdict `safe`; its own ADR first.
- [274](274-scope-a-view-through-its-parent.md): Read a view under a `Ref` through a subquery on its parent, so its containment rests on the parent's foreign keys; after the relational predicates.
- [275](275-view-review-follow-ups.md): Codegen leaves out a view it cannot name instead of refusing it, and a test witnesses how a view row with a null parent column is scoped.
- [276](276-iam-serves-sign-in-on-an-invalid-mail-transport.md): An invalid mail transport makes IAM refuse only mail-dependent actions and keep serving sign-in, as Control does.
- [277](277-platform-deploy-writes-each-services-env-before-its-build.md): `platform deploy` on Zerops writes every service's environment before any build, so a partial run leaves new variables on old code.
- [278](278-control-alerts-when-iam-or-operations-is-down.md): Operations health-checks IAM, and Control probes Operations; the channel for an Operations outage is open.
- [279](279-an-application-reports-the-reports-it-lost.md): A report lost after its retry is counted, and the count rides on the next delivered report.
- [280](280-operations-on-a-shared-db-errors-after-the-nightly-backup.md): Operations kept in `db` on an older light installation errors for a while after each nightly backup reload.
- [281](281-the-review-proxy-binds-a-name.md): The `agent-canvas` review proxy binds and prints one loopback address instead of `localhost`, so no other server on the other family answers in its place.
- [282](282-the-solution-build-refuses-a-missing-reference.md): A check fails when a project's program holds another project's sources, so a missing `references` entry is no longer silent.
- [283](283-the-contract-subpath-names-every-type-its-results-carry.md): `@fabrika/app/contract` re-exports the `@fabrika/auth-core` types its public results carry, so an application's declarations name them under TypeScript 7.1.
- [285](285-a-quoted-export-default-in-an-inlined-file-drops-the-canvas-wrapper.md): A canvas whose inlined file contains a quoted `export default` compiles without its `Plan` wrapper.
- [286](286-access-view-statements-without-a-test.md): Aggregates, queue claims, deletes, moves and unowned-node inserts through an access view have no test.
- [287](287-an-attachments-row-schema-is-not-compared-with-its-approved-columns.md): An attachment's cells are validated by the evaluated row schema, not the approved columns.
- [288](288-reader-input-discovery-parses-every-held-module-each-round.md): Control's import discovery parses every held module in each round, so a deep import chain can exceed the Worker's CPU limit.
- [289](289-caller-rows-reach-only-the-global-case.md): The leak sweep's callers carry no caller rows and no principal-shaped id, so a handler that needs a caller's record answers 403.
- [290](290-verify-the-brevo-email-adapter-on-a-live-account.md): The Brevo email adapter is verified only against a stubbed `fetch`; its idempotency key, text-only body, unsubscribe headers and refusals wait for a live account.
- [291](291-an-existing-cloudflare-installation-keeps-its-legacy-names.md): A Cloudflare installation created before `FABRIKA_CLOUDFLARE_NAMES` keeps its legacy resource names; nothing moves it onto the `fabrika-*` names.
- [292](292-boot-every-platform-worker-in-workerd.md): Only Control's Worker is booted in workerd by a test; a module-load error only workerd refuses in IAM's, Operations' or the runner's Worker reaches a live deploy.
- [295](295-any-of-refuses-more-than-the-union.md): An `anyOf` endpoint refuses some work one of its held actions alone may do (several insert path conditions, `ctx.sql.scope` on a writing site, own-read columns); nothing widens.
- [297](297-control-accepts-any-default-branch.md): Control stores any string as an application's default branch, so a workspace branch or a name git refuses becomes what Deploy runs.
- [301](301-framework-secrets-stay-in-the-initial-environment.md): The captured framework variables leave `process.env` but stay in `/proc/self/environ`, which code in the same process can read.
- [302](302-scope-value-keys-pile-up-unbounded.md): Each scope-value call writes a 60-second key that is never pruned, and nothing bounds how often an administrator asks.
- [307](307-security-alert-privileged-list-can-stall.md): 500 or more privileged sign-ins within 15 minutes stall the security alerts' mark, so newer privileged sign-ins go unalerted for up to a day.
- [308](308-verify-the-ses-email-adapter-on-a-live-account.md): The SES email adapter and the AWS installation's SES grant follow AWS's documentation and are checked against a stubbed `fetch` only; confirm them on a live account.
- [309](309-ses-bounces-and-complaints-reach-the-platform.md): SES reports bounces and complaints to an event destination or the Return-Path, which Fabrika reads neither of, so a bounced sign-in mail shows as `sent`.
- [310](310-the-aws-platform-services-have-no-connection-budget.md): Nothing sizes the AWS platform services' connection pools against the small database's limit, so more tasks or a busy rolling deploy can exhaust it.
- [311](311-the-location-hint-for-the-object-and-the-platform-d1.md): The location hint places the files bucket and new objects; IAM's and Operations' D1 (hard-coded `weur`) do not read it.
- [312](312-hashed-spa-chunks-are-downloaded-on-every-load.md): Every SPA answer carries `no-store`, so a 1 MB hashed chunk is downloaded again on every load; caching hashed files needs an ADR-0022 decision and a manifest change.
- [313](313-hashed-spa-chunks-could-skip-the-application-worker.md): On Cloudflare every SPA file starts the application Worker (~315 ms in a new isolate); Workers Assets could answer hashed chunks first, at the cost of the application's own check.
- [314](314-isolate-wide-promises-awaited-across-objects.md): `setup.booted` and `WorkloadCredential.#pending` are isolate-wide promises that other Durable Object instances await; one whose I/O context ended may never settle.
- [315](315-github-review-import-gaps.md): A GitHub review's evidence points to a check row a re-run rewrites, the import runs under the namespace lease, and who counts is judged at the deploy.
- [316](316-the-runner-container-instance-type-is-deprecated.md): The runner's local container uses the instance type `dev`, which wrangler deprecates in favour of `lite`; a later wrangler will refuse it.
- [317](317-a-failed-migrations-rollback-deploy-gets-no-second-try.md): A failed migration's rollback deploy that changed nothing (a failed build or check) ends the operation `closed` for an operator; one automatic retry of it.
- [318](318-no-verb-retries-the-backup-of-a-rewound-original.md): When a side restore fails `export_failed`, no verb takes the rewound original's backup again, so its rows at the target time are unreachable through Control.
- [320](320-private-service-follow-ups.md): The private service has no local run (Lopata ignores `enableInternet`), a retried call can run twice, a platform refusal reads as the service's answer, and two Cloudflare API shapes are unprobed.
- [321](321-data-import-follow-ups.md): An import's upload is never deleted, the clone keeps the developer's framework bookkeeping, a link may outlive its window by seconds, and no test follows an import request to its execution.
- [322](322-the-run-log-relay-has-no-size-cap.md): The runner Worker keeps and rewrites a run's whole log on each flush with no byte cap; a very chatty build could press its memory.
- [336](336-the-push-inbox-checks-access-on-a-second-connection.md): A read of the push inbox holds its transaction while it checks each notification on another connection, so as many reads at once as the pool has connections wait for each other.
- [347](347-removing-a-push-subscription-can-deadlock-with-a-prune.md): On Postgres, deleting a push subscription can deadlock with a transaction that writes several notifications while many are expired.
- [337](337-a-list-reads-an-access-view-by-the-time-its-transaction-began.md): A list whose access view compares a grant's end with `now()` still answers its rows when the grant ended while the statement waited for a lock.
- [323](323-the-console-offers-recovery-on-an-operation-the-pass-has-not-taken.md): A restore, and a recovery that resumes one, wait for the maintenance pass, yet the console shows them stuck with both recovery buttons at once.
- [324](324-two-environments-can-name-one-files-bucket.md): A files bucket is `<env>-<app>-files`, so environments of two applications whose names join alike share one bucket.
- [325](325-switching-histories-sweeps-files-a-kept-state-names.md): Serving another history again after `env restore --backup` sweeps stored files the kept state's rows still name, after the file retention.
- [326](326-the-azure-provider-to-a-first-real-installation.md): What the Azure provider lacks compared with AWS, in the order an operator meets it: infrastructure, a Blob Storage store, the platform's services, the install commands, the namespace proxy, a contract's data, the suites.
- [329](329-platform-backups-for-postgres-environments-on-cloudflare.md): A Postgres environment on Cloudflare gets no platform backup, restore, export, import or Data Studio; its cluster's operator keeps backups.
- [330](330-verify-framework-migrations-against-the-release-checksums.md): The framework's migrations come from the checkout's `node_modules` and skip Control's data-loss classification, on Zerops and on Cloudflare over Postgres; nothing checks them against the release.
- [331](331-drop-the-per-connection-type-query-on-hyperdrive.md): Every new connection of a Cloudflare application on Postgres sends postgres.js's array type query first; drop it once porsager/postgres#1219 is fixed or worked around.
- [332](332-verify-the-hyperdrive-origin-certificate.md): Hyperdrive's leg to the operator's Postgres is written with no origin TLS setting, so the origin's certificate is not checked; upload the database's CA and write `verify-full`.
- [335](335-set-the-hyperdrive-origin-connection-limit.md): A Hyperdrive config gets Cloudflare's default origin connection limit, more than a small server has, and below 15 a job run can stall; make it a checked setting of the environment.
- [339](339-a-replaced-file-is-marked-on-a-second-connection-beside-the-request.md): A request that opens a scanned file whose object was replaced marks it on a second connection; one that wrote a reference to that file waits 30 seconds for itself. A kind that starts to scan sends all its old files down that path.
- [340](340-a-writing-sites-scope-fragment-leaves-out-revealed-rows.md): On a `sql: 'write'` site, `ctx.sql.scope` leaves out the rows a member reveal reaches and does not say so; refusing it would break statements that run today.
- [341](341-fabrika-check-does-not-warn-about-a-fragment-of-another-table.md): `fabrika check` could warn where a `ctx.sql.scope` fragment names a table and alias that its statement does not read.
- [342](342-an-administrator-cannot-link-a-person-to-another-account-of-the-provider.md): a person whose account at the identity provider changed, but not their address, has to be erased and invited again; an administrator should be able to unlink the old account.
- [343](343-ctx-files-put-waits-for-a-second-connection-inside-a-transaction.md): `ctx.files.put` commits its row on a second connection, so as many handlers that `put` inside their transaction as the pool has connections wait for each other.
- [344](344-the-unit-suite-does-not-get-through-in-one-process.md): `bun run test:unit` without shards fails after a file that moved the clock, or ends early with exit code 0 after a forgotten signal listener; a shard without its summary line should fail.
- [345](345-mcp-tools-behind-the-aws-azure-and-gcp-proxies.md): AWS, Azure and GCP cannot tell whether a pinned proxy reads MCP tools, so turning them on there is refused.
- [346](346-cut-the-value-a-failed-migration-names-without-quotes.md): the report of a failed Postgres migration prints a value that the server's message names without quotes.
- [348](348-loose-ends-of-the-data-jurisdiction.md): an exception by object id does nothing, and the console and the CLI leave out two limits on Cloudflare.
- [349](349-a-rate-limited-read-is-refused-while-an-environment-is-read-only.md): a public query with a rate limit answers 503 while its environment is read-only, because its counter is a write.
- [350](350-a-request-step-checks-its-lease-but-does-not-fence-its-writes.md): an approved request checks its lease before each write, not in it, so a process stalled past the lease can land one late write.
- [351](351-the-page-does-not-name-the-earlier-holders-of-a-role.md): grants an earlier application of a name left take effect again with its role, and the request page says so without names.

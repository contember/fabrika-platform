# fabrika-platform docs — index

The map of everything under `docs/`. Read [`CLAUDE.md`](CLAUDE.md) for the rules.
When sources disagree, precedence is: invariants/hard-rules → active sprint →
decisions → reference → archive.

**New here?** Start with [`reference/overview.md`](reference/overview.md) — what
fabrika-platform is, its authoritative employee-built application product goal and how the pieces fit — then skim
[`decisions/README.md`](decisions/README.md) for the _why_. For the current error
ingest, grouping, triage, and alert workflows, read
[`reference/operations-errors.md`](reference/operations-errors.md). For how
authentication and authorization work, read
[ADR-0022](decisions/0022-the-proxy-is-the-only-enforcement-point.md) — one document
that supersedes the four which decided it in stages — then
[ADR-0026](decisions/0026-bind-session-handoffs-to-the-browser.md) for the browser-bound
handoff amendment.

For local application development connected to an installation, see [Local builder](reference/local-builder.md).

The current hosted redesign is [Git-first workspaces (ADR-0057)](decisions/0057-use-git-first-zerops-workspaces.md):
ordinary Bun/Postgres applications, Zerops branch previews and explicit PRs. ADR-0057
supersedes the earlier hosted requirements below for this variant. The
[completed implementation record](archive/sprint-2026-10-05-git-first-builder.md) states the local acceptance results and remaining verification limits.
See [Git-first Builder setup and workflow](reference/git-first-builder.md) for runtime ownership, operator setup and the local verification boundary.

For the approved hosted builder extension, read [ADR-0049](decisions/0049-host-a-bounded-builder-through-iam-and-control.md)
and [ADR-0050](decisions/0050-bound-hosted-git-writes-separately-from-source-delivery.md), followed by
[ADR-0051](decisions/0051-trust-exact-managed-cimd-endpoints.md) for the exact operator-managed CIMD
endpoint/DNS trust boundary; public-only DNS enforcement is not claimed.
[ADR-0052](decisions/0052-select-preconfigured-bindings-and-provision-revision-previews.md) defines
preconfigured creation bindings and automatic, fresh per-revision previews.
[ADR-0053](decisions/0053-separate-execution-providers-from-deployment.md) separates static execution
adapter selection from application deployment. [ADR-0054](decisions/0054-isolate-generated-code-from-app-data.md)
and the approved [trusted-data spec](specs/hosted-builder-trusted-data.md) select per-app/environment
trusted front doors with isolated generated execution, native Worker/D1 and Bun/Postgres data kernels.
[ADR-0055](decisions/0055-connect-private-preview-routing-artifacts-and-delivery-flows.md) connects private candidate routing,
unpublished preview artifacts, and publication-flow-scoped delegation without extending old authority.
[ADR-0056](decisions/0056-derive-runtime-allocation-and-inspection-from-operator-policy.md) supplies operator-owned
allocation templates, exact automatic read-only inspection policy and independent hosted proxy artifact verification.
The [Zerops startup contract](specs/zerops-trusted-startup.md) fixes the per-version manifest,
credential names and initialization order for the default trusted listener.
The [implementation sprint](sprints/sprint-2026-10-02-hosted-builder-productionization.md) records the
`6b79dba` baseline, disjoint work units and acceptance/fault/recovery gates.
[Real-host verification](backlog/92-verify-hosted-builder-on-real-infrastructure.md) is a separate follow-up.

## Folders

- [`reference/`](reference/README.md) — how the system works now.
- [`ideas/`](ideas/README.md) — proposals, no commitment.
- [`decisions/`](decisions/README.md) — ADRs (the _why_), immutable.
- [`specs/`](specs/README.md) — approved pre-build designs; implementation gates remain in sprints.
- [`backlog/`](backlog/README.md) — decided work, not yet scheduled.
- [`sprints/`](sprints/README.md) — active thematic work-plans.
- [`archive/`](archive/README.md) — shipped sprints + reference-worthy records.

## Active sprints

[Static validation and parser simplification](archive/sprint-2026-10-05-static-validation.md) is complete: owner-local schemas, static Zerops installation validation, 5,056 passing tests, ten browser walkthroughs and natural-lease Docker recovery. Public Zerops type-generator replacement remains deferred.

[Source identity and provider cleanup](archive/sprint-2026-10-05-source-identity-and-provider-cleanup.md) completed on 2026-10-05: verified Cloudflare commit/checkout/release/map identity and bounded provider cleanup; 4,615 tests passed with PostgreSQL/S3. C2 normalization reuse and operator-owned live acceptance remain deferred.

[ADR-0048](decisions/0048-bind-cloudflare-delivery-to-the-recorded-commit.md) defines verified Cloudflare checkout identity and pre-submission Worker/image compatibility admission.

[Platform simplification](archive/sprint-2026-10-04-platform-simplification.md) completed on 2026-10-04: fourteen reviewed and verified implementation commits preserve the complete product, remove unused/shared code, and repair deployment/Operations completion ownership. Missing release context requires the decisions in [backlog 95](backlog/95-close-release-recovery-without-frozen-context.md).

[ADR-0047](decisions/0047-settle-pretrigger-cancellation-by-confirmed-version-deletion.md) defines deletion-based settlement for pre-trigger cancellation.

[ADR-0046](decisions/0046-share-durable-namespace-proxy-attempt-ownership.md) defines shared ownership and recovery for namespace proxy rebuilds.

[ADR-0045](decisions/0045-upload-immutable-platform-and-namespace-proxy-sources.md) defines exact-source installation uploads and per-namespace proxy pins.

[ADR-0044](decisions/0044-bind-zerops-managed-configuration-to-application-versions.md) defines the approved new-application configuration binding, collision-safe provisioning and fenced recovery contract for Zerops readiness.
[Hosted builder productionization](sprints/sprint-2026-10-02-hosted-builder-productionization.md)
implements one organization's hosted MCP builder with IAM OAuth/CIMD, Bun/Postgres/S3 durability,
independently selected Docker/Swarm VM execution, separate PR/merge/environment capabilities and Control-owned app
deployment, with both provider gates required. Implementation and CI are approved; live public
deployment is outside this sprint. IAM authority, the trusted SQL kernel, Source revision enrollment,
execution adapters and bounded transports are locally committed. Control/Source connected provisioning
and publication pass their PostgreSQL gates. Default production startup, actual provider preview
composition and the complete two-provider hosted E2E gate remain open. ADR-0055 records the approved
remaining seams; the sprint records measured checks and failures. A separately authorized temporary
Swarm lifecycle probe was cleaned up; it does not authorize further cloud execution or deployment.

[Zerops production readiness](sprints/sprint-2026-09-23-zerops-production-readiness.md) prepares the next release for a small internal fleet: deployment/configuration identity, immutable installation revisions, descriptor validation, safe egress, automatic source maps and real authentication/recovery witnesses. The sprint is approved and starts with platform probes and contract design; production deployment is separate.

[Connect the local builder to an installed platform](archive/sprint-2026-09-21-local-builder-platform-flow.md) completed on 2026-09-23: human consent, local Zerops development and repeated Control deployment, with in-process cross-plane verification and documented browser/recovery limits.

[Remove duplicate administrative REST](archive/sprint-2026-09-21-remove-duplicate-rest.md) shipped on 2026-09-21: RPC-only administration for Control and Operations, following [ADR-0041](decisions/0041-one-administrative-transport-for-control-and-operations.md).

[Simplify existing boundaries](archive/sprint-2026-09-21-simplify-existing-boundaries.md) shipped on 2026-09-21: shared Operations input definitions, one bound-source provider contract, and decomposition of sixteen large source files.

The [bring-up without surprises](archive/sprint-2026-08-21-bring-up-without-surprises.md)
shipped on 2026-08-21: `platform install --create-project`, `platform upgrade --to=<tag>` with the
first three platform builds concurrent, a machine-key block after `admin`/`init`, registration that
refuses a proxy target without its domain and a `namespaces get` that lists the hosts, a catalog
sync that logs every outcome and a deploy that names a missing ingest config (backlog 84's cause:
the lease a roll's dead container leaves behind), a registry smoke that waits out npm, a build-log
relay scoped to one app version, a table of 48 platform facts asserted by the emulator and an
opt-in live suite, and the `source` memory reading (1 × 128 MB through a 250 MB upload).

The [cheap rebuild from scratch](archive/sprint-2026-08-21-cheap-rebuild-from-scratch.md)
shipped on 2026-08-21: it emptied both live Zerops projects, removed the legacy v1 source credential path
their deletion made unreachable ([ADR-0039](decisions/0039-retire-the-legacy-v1-source-credential-path.md)),
made `source` stream GitHub tarballs ([ADR-0037](decisions/0037-stream-github-tarballs-for-zerops-sources.md)),
sized namespaces cheaply by default ([ADR-0038](decisions/0038-size-namespaces-cheaply-by-default.md)),
fixed the five bring-up defects, and stood one installation back up unattended with two private
applications from two GitHub organizations — the second-organization deploy the multi-connection sprint
had left open. The live run found two platform facts the emulator had hidden (recorded in
[`reference/zerops-platform.md`](reference/zerops-platform.md)) and left backlog 83–84.

The archived [multi-connection sprint](archive/sprint-2026-08-14-multiple-private-github-source-connections.md) —
extend the Zerops source path to one private GitHub App per organization and multiple connections per
installation. [ADR-0032](decisions/0032-support-multiple-private-github-source-connections.md) gives
every connection a keyed v2 credential and a scoped webhook, and binds every Zerops private app to a
connection-and-installation pair. Cloudflare keeps its static-secret and installation-id webhook
model. Fabrika sets no explicit connection-count limit. Deterministic local compatibility and isolation
gates are complete. Live setup created and verified Apps for two additional organizations, and a
keyed-v2 scoped push deployed its bound private application. A private deploy from a second
organization remains open; the legacy-v1 generic delivery no longer does —
[ADR-0039](decisions/0039-retire-the-legacy-v1-source-credential-path.md) retired that path with the
account that held its only credential.

Two auth sprints shipped on 2026-08-05 —
[hardening](archive/sprint-2026-08-04-auth-hardening.md), then
[track closeout](archive/sprint-2026-08-05-auth-track-closeout.md). The Access-plane
hardening backlog is closed; the later source-aware organizational directory and group-entitlement
expansion is tracked in [item 91](backlog/91-add-an-organizational-directory-to-iam.md). What is left
of item 54 is a console architecture decision, not auth work.

## What's hot

<!-- hand-maintained, keep short: the few things actually in motion + what's next.
     If everything is "hot", nothing is. -->

- **Auth:** there is now one enforcement point and one enforcement ADR —
  [0022](decisions/0022-the-proxy-is-the-only-enforcement-point.md), superseding
  0007/0008/0010/0021. The SDK's duplicate in-process gate path is deleted, and the
  one question 0022 left open is answered by
  [0023](decisions/0023-one-session-per-host.md): one session-delivery mechanism, one
  session per host, `__Host-` on both cookies. [0026](decisions/0026-bind-session-handoffs-to-the-browser.md)
  binds each callback to the browser that started it, removes the unused JWT-cookie path, and strips
  Fabrika cookies before the application. A session is now refused as soon as its
  authentication method is disabled, and an abuse limit is keyed on a client coordinate
  the caller cannot set — the proxy observes and injects it, IAM enforces, because
  0022 forbids the proxy holding state a decision depends on.
- **Enforcement is one decision, two deployments.** `@fabrika/proxy-core` holds the decision and is
  public; `@fabrika/proxy` is the Caddy artifact that serves it and stays private. That split is what
  lets the published Cloudflare provider reach the enforcement code without publishing a binary, and
  it is what unblocked `release:validate`.
- **Configuration names:** one spelling per setting. `FABRIKA_*` is the only family anything
  reads — [ADR-0024](decisions/0024-retire-the-legacy-environment-name-fallback.md) retired
  0018's `VOZKA_*`/`PROPUSTKA_*` fallback and deleted the shared alias reader with it. Durable
  identifiers that carry those words as VALUES (app ids, worker/database/bucket/queue names,
  migration identities) are untouched and stay that way.
- **Releases are live and tokenless.** All twenty-two `@fabrika` packages are on npm at **`0.0.2`**,
  every one published by `release.yml` through OIDC with a provenance attestation, and every one
  trusting only that workflow ([`25`](backlog/25-bootstrap-npm-trusted-publishing.md)). `0.0.1` was
  the bootstrap: npm demands an interactive one-time password for a first publish, so it went up from
  a laptop and carries no provenance — which is exactly why `0.0.2` exists. **`v0.0.2` is also the
  first tag this repository has ever had**, which is what the sidecar install path was waiting on.
- **Zerops application delivery is live.** The light platform tier is installed and rolled forward by
  its operator-owned CI. The archived
  [application deploy sprint](archive/sprint-2026-08-11-fabrika-deploys-an-app-on-zerops.md) proved the
  same exact application commit through the public and private source-upload paths, a private push
  webhook, fast failed-build detection, readable run logs, cross-host sign-in and release-correlated
  browser exception ingest. ADR-0029 owns the source transport and ADR-0031 the authenticated Control
  setup. The archived
  [multi-connection sprint](archive/sprint-2026-08-14-multiple-private-github-source-connections.md)
  handed its second-organization deploy to the cheap-rebuild sprint's WU8; keyed-v2 scoped delivery is proven live, and
  [ADR-0039](decisions/0039-retire-the-legacy-v1-source-credential-path.md) retired the legacy-v1
  generic delivery it used to owe. The
  production two-project shape and custom domains remain in
  [`05`](backlog/05-bring-up-on-a-real-zerops-account.md); one-command local registration is
  [`78`](backlog/78-register-a-zerops-app-from-local-config-in-one-command.md).
- **Domain audit delivery is best-effort today.** `IamRpc.audit` intentionally returns before the IAM
  write is durable, which is the existing semantics followed by every Control mutation, including the
  source-connection flow. Repository-wide stable event ids, idempotent IAM acknowledgement and
  transactional producer outboxes are tracked in
  [`71`](backlog/71-deliver-domain-audit-events-durably.md); this is not a blocker for the source
  connection workflow.
- **The session handoff is the ONLY way a browser gets a session for an app.** IAM
  issues a browser-bound one-time code and the proxy on the app's own host redeems it
  ([ADR-0023](decisions/0023-one-session-per-host.md),
  [ADR-0026](decisions/0026-bind-session-handoffs-to-the-browser.md); how it works is
  [`reference/cross-host-sso.md`](reference/cross-host-sso.md)). The shared parent-domain
  cookie is gone, both session cookies carry the `__Host-` prefix, and the control plane
  projects an app's return origins into IAM on every deploy.
- **Operations follow-up:** complete
  [Zerops release artifact correlation](backlog/36-complete-zerops-release-artifact-correlation.md),
  settle [managed-environment activation](backlog/37-activate-zerops-managed-environment-transactionally.md),
  add [DNS-safe Operations egress](backlog/38-add-dns-safe-operations-egress.md),
  and add [email as an Operations notification target](backlog/46-add-portable-email-alert-delivery.md).
  The [broad target](ideas/operations-plane.md) and credentialed
  [Poplach cutover](backlog/34-retire-standalone-poplach.md) remain separate.

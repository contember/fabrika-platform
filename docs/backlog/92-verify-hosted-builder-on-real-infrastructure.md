---
id: 92
title: Verify the hosted builder on real infrastructure
blocked-by: []
---

# 92 — Verify the hosted builder on real infrastructure

**Summary.** Prove managed-client, provider and recovery behavior on an operator-prepared hosted
installation after the implementation and CI gates pass; no live deployment is authorized by this item.

## Problem

The [hosted-builder sprint](../sprints/sprint-2026-10-02-hosted-builder-productionization.md) starts at
`6b79dba` with scripted modern MCP E2E and SQLite store evidence. It does not prove public HTTPS,
ChatGPT/Claude web-client interoperability, an actual dedicated execution host, cloud deployment from
hosted delegation, or a coordinated Postgres/S3 restore. Accepted architecture is in
[ADR-0049](../decisions/0049-host-a-bounded-builder-through-iam-and-control.md) and
[ADR-0050](../decisions/0050-bound-hosted-git-writes-separately-from-source-delivery.md), with the
managed-CIMD endpoint/DNS trust amendment in
[ADR-0051](../decisions/0051-trust-exact-managed-cimd-endpoints.md).
Creation bindings and revision-scoped previews follow
[ADR-0052](../decisions/0052-select-preconfigured-bindings-and-provision-revision-previews.md).
The core data API needs a detailed proposal and user approval before affected template, consumer and
data-provisioning implementation can supply these witnesses; no data API topology is selected here.

## Approach / acceptance

Schedule this separately after implementation and CI, with explicit authorization for the target
installation and disposable application/provider operations. The operator supplies public DNS/TLS,
exact IAM/builder/review/preview origins, Postgres/S3 and backup custody, dedicated Docker host and
private network, official managed CIMD identities/redirects, and existing repositories/connections.
GitHub owners approve `contents:write` and `pull_requests:write`, allowed branches and protection
rules. Cloudflare and Zerops require prepared app/environment/namespace identities and scoped
provider credentials. Record only non-secret coordinates in the witness.

Acceptance requires all of the following, with revision/configuration identities and redacted results:

1. **Real managed clients.** First look up ChatGPT and Claude's current official documentation for
   CIMD client identities/metadata URLs, exact callback URLs, supported OAuth profile and protocol
   requirements. Record source links and lookup date; do not derive production registrations from
   guessed URLs or fixtures. The operator approves the exact HTTPS metadata URLs and callback
   allowlists, including trust in each metadata endpoint's DNS authority under ADR-0051.
   Verify that unregistered identities cause no metadata request, fetches use only configured URLs,
   redirects are rejected with manual redirect handling, and body/deadline/metadata restrictions deny
   issuance on failure. Public-only DNS enforcement or generic SSRF-safe fetch is not claimed or
   required for this managed witness. Generic clients need a separately approved future egress layer;
   neither arbitrary CIMD nor DCR is enabled.
   Connect ChatGPT and Claude independently through HTTPS, CIMD and IAM consent.
   Write, read, check, inspect logs and resume the same project in a new conversation. Record
   actual negotiated protocol and metadata behavior. If a client cannot use `2026-07-28`, report the
   blocker; do not change protocol policy without an explicit decision. Verify disconnect/revoke and
   fresh consent without token exposure.
2. **Private routing and custody.** Test direct service-port refusal, forged injected-header refusal,
   cross-project read/write/preview denial and generated-app separation from the trusted review origin.
   Inspect running containers for secrets, host mounts, Docker socket, resource/network constraints
   and unexpected public listeners. Demonstrate fail-closed IAM unavailability without a login loop.
3. **GitHub behavior.** Use an existing selected disposable repository. Open one PR from an exact
   checked revision, confirm PR-only authority cannot merge/deploy, and exercise authorized merge
   under real protection rules. Move the base/head and remove App access; observe refusal. Verify
   distinct read-only deploy-token requests despite write-enabled App authority, and reconcile a lost
   write response without duplicate external work. Invoke Git mutations through the authenticated
   trusted private source adapter and confirm App keys/tokens never reach the builder. Reject a
   cross-provider binding before credential selection: Zerops uses `connectionId` + `installationId`,
   while Cloudflare uses its independent installation/source/Control path, without a Zerops row.
4. **Both cloud targets.** Through typed Control and audience-limited IAM delegation, deploy the exact
   available commit to prepared Zerops environments first, then independently prepared Cloudflare
   environments. Both target gates remain required. Wrong audience/app/environment/source-provider
   must fail. Observe run/release identity, source/configuration mismatch refusal and provider recovery
   after an interrupted trigger. Application tooling must not deploy the installation. Existing
   Cloudflare runner limitations in [item 86](86-a-cloudflare-deploy-holds-the-account-token-beside-the-repositorys-code.md)
   remain separately visible.
5. **Creation and preview provisioning.** Select a permitted opaque MCP binding ID and verify consent
   identifies its concrete preconfigured repository/app/environment coordinates. Unknown or
   unauthorized IDs and attempted coordinate replacement deny; no model tool provisions/administers
   those resources. Observe the authorized platform job derive literal hosts and isolated placement
   from operator configuration and complete proxy/IAM registration without exposing credentials.
   Verify no wildcard gate matcher or model-chosen host participates in routing authorization.
   Write data in revision A's preview, start revision B and prove its preview data is fresh and separate
   from A and real staging/production. Fail B's provisioning/registration/startup/health and observe
   healthy A remain selected with its data intact. Candidate cleanup cannot delete selected data.
6. **Execution-host faults.** Kill the worker/host during check and activation; restart and reconcile
   leases, jobs, labeled containers and routing. Old healthy selection remains on failed activation;
   no duplicate run or cross-project deletion occurs. Exercise bounded output, deadline, cancellation,
   process/memory/disk limits and retention on real host resources.
7. **Restore and rollback.** Restore Postgres and S3 into an isolated installation, verify immutable
   digest/source/artifact correspondence and recover pending work without replaying irreversible
   operations. Exercise the existing provider's rollback/redeployment procedure for a known commit;
   report migration/data-rollback limits explicitly rather than inferring them from container routing.

Close only when both clients, both providers and fault/restore witnesses have recorded outcomes.
Any unsupported client behavior, missing custody/topology input or unverified recovery is an explicit
blocker, not a production-ready result.

## Touch points

Operator installation/CI configuration, managed client setup, existing GitHub App permissions,
dedicated execution infrastructure and target provider environments. Add durable measured behavior to
`docs/reference/` when verified; retain run-specific results in the scheduled sprint outcome.

<!-- Origin: ../sprints/sprint-2026-10-02-hosted-builder-productionization.md -->

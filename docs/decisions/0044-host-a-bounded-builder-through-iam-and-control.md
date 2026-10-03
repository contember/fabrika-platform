---
id: 0044
title: Host a bounded builder through IAM and Control
status: accepted
date: 2026-10-02
amended-by: 0046, 0047
---

# 0044 — Host a bounded builder through IAM and Control

## Context

[ADR-0042](0042-connect-local-builders-through-human-consent.md) deliberately selected local coding
and app-scoped device pairing. The executable hosted MCP experiment at baseline `6b79dba` proves a
different interaction: a client writes code through tools while Fabrika stores revisions, runs checks,
and presents durable human feedback. It runs no language model. Its SQLite store and local Docker
staging do not establish hosted durability, OAuth interoperability, or provider deployment.

The approved next requirement is one organization's hosted builder, managed ChatGPT and Claude
connections, and application delivery to both Cloudflare and Zerops. This is an implementation and CI
decision; public deployment and real-client acceptance require a separate witness.

## Decision

We will add a hosted builder beside the local builder. This supersedes **only the platform-wide
local-only reading** of ADR-0042's opening decision and rejected remote-workspace alternative. Its
local daemon, device pairing, credential custody, explicit remote commit, and no-commit/no-push
contract continue to govern the local builder. Hosted Git writes are defined separately by
[ADR-0045](0045-bound-hosted-git-writes-separately-from-source-delivery.md).

1. **IAM owns bounded OAuth.** Implement authorization-code flow with S256 PKCE, explicit resource
   binding, consent, hash-only single-use codes and refresh credentials, rotation and revocation using
   existing `jose`, Web Crypto and SQL operations. Add no runtime dependency. Recheck live authority at
   issuance and refresh. Lost exchange responses cannot replay a consumed code or recover stored
   plaintext; restart consent. Refresh reuse terminates its credential family. Access tokens remain
   bounded by the existing IAM TTL and revocation semantics.
2. **Manage clients through CIMD.** Permit only operator-managed ChatGPT and Claude Client ID Metadata
   Documents and their approved redirect URIs. Validate exact HTTPS client identity, bounded metadata,
   supported authentication method and exact redirects at the boundary. Metadata fetches must refuse
   private destinations and redirects and have byte/time limits. Cache validated metadata with bounded
   lifetime; failed validation or unavailable required metadata denies issuance. Do not introduce open
   dynamic client registration, an arbitrary URL fetcher, or a second identity database. Provider
   protocol support must be measured against the actual managed clients.
3. **Keep the proxy enforcement model.** The proxy alone admits public paths and evaluates gates
   under [ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md). Declare OAuth discovery and
   authorization endpoints in the proxy manifest as needed; public protocol endpoints are not a
   public private-service port. The proxy validates the IAM-issued bearer for the builder resource;
   the builder verifies only its injected token and checks project permissions. Browser consent still
   uses existing human login and browser-bound session handoff. No application-local OAuth verifier,
   session mint, or second gate evaluator is added.
4. **Separate capabilities from project policy.** Platform authority separately limits PR creation,
   merge, and deployment to each named environment. A project policy can only narrow that authority;
   it defaults to PR-only. A PR grant implies neither merge nor deploy. Human review is mandatory only
   where effective policy requires it, and then binds the exact revision, operation and environment.
   A model instruction or test result cannot substitute for a required approval. Recheck policy,
   current source identity and authorization immediately before an irreversible operation.
5. **IAM owns builder-to-Control delegation.** Exchange verified builder authority for a short-lived,
   Control-audience credential bounded to the approved app, actions and, for deployment, environment.
   The effective grant is the intersection of current caller authority, platform limits and project
   policy. Explicitly represent app-and-environment restrictions; independent OR-scopes are not an
   intersection. No arbitrary audience, global app creation, namespace management or transferable
   administration credential is implied. Control verifies and authorizes the delegated request
   through its existing typed RPC. Do not forward the incoming OAuth token as a Control token.
6. **Use the existing runtime ports.** Hosted control services run as long-lived Bun processes with
   Postgres for durable records and S3-compatible storage for immutable source/artifact bytes. Domain
   code depends on `SqlDatabase`, `BlobStore`, `JobQueue` and `DeployLocks` where required; the
   composition root uses `@fabrika/platform-node`. Each service owns its migrations and ledger.
   Runtime-neutral packages gain no Bun, filesystem, Docker, vendor SDK or HTTP-server imports.
7. **Execute on a dedicated Docker host.** Run generated source, dependency installation, tests,
   compiler and previews outside credential-bearing Control/IAM processes. The execution host is
   dedicated to this installation; trusted orchestration is distinct from generated containers. Jobs
   have bounded CPU, memory, processes, time, bytes and retention, authenticated host communication,
   leases and explicit reconciliation. Generated containers receive no Docker socket, platform/GitHub
   credentials or control-service mounts. Private per-project networking and browser origins preserve
   the boundary between generated code and review UI. This does not claim multi-tenant SaaS isolation.
8. **Control owns provider deployment.** Compilation produces the selected provider's artifact on the
   execution host. The builder submits typed registration/environment/deployment operations for an
   explicit available Git commit. Implement and witness Zerops first, then the independent Cloudflare
   path; both target acceptance gates remain required. Each uses its statically composed provider
   bundle and provider-specific source binding. A single Control instance does not acquire a
   dynamic multi-provider registry. Docker preview/staging is not evidence of either cloud deployment.
   Control and source never execute the hosted workspace, and application delivery never updates the
   platform installation.

**Invariant: hosted automation delegation never conveys interactive browser/session authority,
administration secrets, or authority broader than the live IAM-issued delegation.** The browser review
UI may use a session-provenance verified proxy-injected JWT as its human context; that context is not
an automation credential. Generated source/jobs, model-visible files, tool results and logs never
receive sessions, injected JWTs, delegated tokens, GitHub credentials or administration secrets.

**Invariant: public access to builder, review and generated runtimes passes through the existing proxy
gate path; only verified injected identity and explicit object authorization reach builder use cases.**

## Consequences

Local and hosted interaction modes share platform identity and deployment contracts without sharing
credential custody or execution assumptions. Managed OAuth enables browser-hosted MCP clients, but a
scripted SDK witness cannot certify their protocol support or usability.

Durable leases, immutable blobs, external-operation correlation, backups and execution-host recovery
become required operating surfaces. Database and object-store restore must be tested together. One
organization simplifies the deployment boundary; authorization and project separation still remain
structural requirements.

Policy-specific review avoids requiring a person on every low-authority PR operation. Enforcing
per-environment delegation requires a real typed contract and checks in both IAM and Control; the
app-only local-pairing grant is insufficient for this hosted path.

Implementation gates live in the [active sprint](../sprints/sprint-2026-10-02-hosted-builder-productionization.md).
Real HTTPS, managed-client and provider witnesses remain in
[backlog 92](../backlog/92-verify-hosted-builder-on-real-infrastructure.md).

## Alternatives considered

- **Keep only the local builder.** Retains the smallest operational system, but cannot satisfy the
  approved hosted-client workflow. It remains a supported mode under ADR-0042.
- **Use a separate OAuth server or new OAuth runtime dependency.** Adds custody, deployment and grant
  synchronization boundaries. The accepted scope reuses IAM and its existing cryptographic and SQL
  dependencies.
- **Forward the builder bearer to Control.** Smaller wiring, but defeats audience restriction and
  per-operation delegation.
- **Run workspaces in Control or source.** Reuses existing hosts, but places application-controlled
  code beside deployment/source credentials and contradicts their ownership boundaries.
- **Require human approval for every operation.** Simple but broader than the approved policy model;
  PR-only defaults and independent merge/environment capabilities bound automation directly.

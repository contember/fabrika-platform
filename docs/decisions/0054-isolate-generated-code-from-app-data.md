---
id: 0054
title: Isolate generated code from application data
status: superseded by 0057
date: 2026-10-04
amends: 0052
---

# 0054 — Isolate generated code from application data

## Context

[ADR-0052](0052-select-preconfigured-bindings-and-provision-revision-previews.md)
accepts binding selection, fresh revision previews and healthy-candidate activation,
but leaves data topology open. The initial product includes custom entities,
relations, workflows and generated server-side business logic. Loading generated
code into the identity/database-owning runtime does not isolate it; stripping
request headers cannot protect credentials or authorization in that shared realm.

The user approved the detailed
[trusted-data design](../specs/hosted-builder-trusted-data.md). This resolves the
earlier data-design approval gate without claiming implementation acceptance.

## Decision

1. Deploy one trusted front door/data service per application and environment,
   separate from generated server execution. Keep public admission and gate
   evaluation exclusively at the existing proxy under
   [ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md). The trusted service
   verifies injected identity and owns object/action/data authorization; it is
   not a second gate evaluator.
2. Share contracts and a logical data kernel with native Cloudflare Worker/D1 and
   Zerops Bun/Postgres compositions. Cloudflare requires only native Cloudflare
   services. On Zerops, trusted services/Postgres and generated execution occupy
   different projects/networks. On Cloudflare, explicit proxy/front-door/generated
   managed roles, graph validation, deployment ordering and secret targeting change
   together; wrapping the old deepest-`APP` chain is insufficient. Trusted source
   and bindings come only from platform-owned inputs.
3. Generated code receives no DB, IAM, provider/admin or integration credential.
   Its data-only API requires a hashed, short-lived invocation capability bound to
   trusted project/app/environment/dataset/revision/actor/action/policy/fence state.
   Every call enforces live IAM authority intersected with operator ceilings,
   active application policy and invocation limits. Generated coordinates and
   filters cannot widen authority. GET/HEAD is read-only; mutating actions require
   trusted origin/CSRF checks.
4. Accept a restricted versioned JSON schema/policy/workflow AST, not supplied SQL,
   JavaScript or arbitrary expressions. Keep identity, scope, ownership, version
   and workflow protections kernel-owned. Apply field restrictions to projection,
   filtering, sorting, joins, counts and aggregates. Definitions cannot grant IAM
   roles or disable operator ceilings.
5. Compile mutations into bounded predetermined prepared SQL batches through the
   existing `SqlDatabase` port. SQL assertions must fail before commit when required
   guarded effects do not occur; post-batch JavaScript checks cannot roll back.
   Commit domain/workflow changes, audit/outbox authority and idempotency receipts
   atomically. Preserve migration ledger identities and use dialect-specific DDL.
6. Bound each invocation to 30 seconds and 32 data calls, request/response to
   64 KiB/256 KiB, and mutation to 64 SQL statements/100 affected domain rows.
   Page size defaults to 25 and cannot exceed 100; relation depth is at most two.
   Specify remaining AST node/field caps before implementation. These are data-API
   limits, not resolution of Delivery's separate publication-budget review.
7. Commit separate bounded outbox authority with an explicitly permitted effect.
   Normal invocation completion/expiry does not invalidate it. Bind immutable
   payload/target, verified actor provenance, policy/revision and dispatch fence;
   allow at most 24 hours and three sends, further narrowed by approved ceilings
   and source-grant validity. Reauthorize live IAM/policy before every send. Actual
   revocation, cancellation, policy-generation change or revision deactivation
   invalidates pending authority. Unknown sends cannot retry without safe upstream
   idempotency/status reconciliation; expiry or duplicate queue delivery is not
   permission to resend. No distributed transaction or exactly-once claim follows.
8. Allocate fresh D1/Postgres preview data per immutable revision. Provision,
   migrate, start and verify health before a routing CAS; preserve the selected
   healthy runtime/data on candidate failure. Keep staging/production datasets
   separate and require explicit destructive-migration/backup/restore authority.
9. Reuse existing dependency versions and SQL/runtime/provider contracts. Contember
   model/ACL concepts may inform the restricted kernel; neither its tenant system
   nor its Node/Postgres callback-transaction engine is adopted as a Worker/D1
   implementation.

**Invariant: generated code cannot access database or IAM/provider credentials;
trusted authorization and data ceilings are enforced outside its runtime.**

**Invariant: app policy narrows live IAM/operator authority; it cannot grant wider
scope, replace protected fields or bypass workflow transitions.**

**Invariant: mutation atomicity comes from one validated SQL batch, including
pre-commit failure assertions; committed outbox authority has a separate bounded
lifecycle with live reauthorization and conservative uncertain-send recovery.**

## Consequences

Per-app placement limits credential blast radius and fits individual native D1
bindings, but adds services, provisioning and rollouts. Shared code keeps policy
fixes unified. Generated code can calculate values and orchestrate authorized
operations; it can still make bad business decisions or misuse readable data.
Neither this boundary nor a VM proves deny-all egress or business correctness.

The [spec](../specs/hosted-builder-trusted-data.md) defines custody, invocation,
SQL, outbox, migration and acceptance details. Implementation must prove actual
D1/Postgres assertion/rollback/fencing, live IAM inspection, direct-call and
cross-scope denials, provider custody and fresh-preview lifecycle. Independent
reviews, verified local commits and both deployment target gates remain required
by the [sprint](../sprints/sprint-2026-10-02-hosted-builder-productionization.md).
Approval removes the data-design hold; it does not approve additional deployment
or accept unfinished templates, runtime, Delivery integration or the full product.

## Alternatives considered

- **Central trusted API with separate datasets.** Fewer services and easier kernel
  rollouts; preferable if measured provisioning cost or concrete cross-app operations
  dominate. Neither condition is established for the small fleet. Central routing
  and custody would enlarge the blast radius of selection/auth defects.
- **Generated code in the trusted runtime with stripped headers.** Simpler startup,
  but modules can reach the identity/database-owning realm. It cannot enforce the
  required structural boundary.
- **Declarative workflows without generated server code.** Easier to constrain, but
  excludes the explicitly approved initial-product business-logic requirement.
- **Raw SQL or a database credential behind an authenticated wrapper.** Flexible,
  but connectivity/root authority is not invocation-scoped data authorization.
- **Adopt the existing Contember engine wholesale.** Rich models and ACL behavior;
  its Node/Postgres dependencies and callback transactions do not demonstrate the
  required native Worker/D1 implementation. Reuse concepts and meaningful edge cases.
- **Expire outbox authority with the request.** Simple lifecycle, but loses an
  authorized effect committed before normal completion. Separate bounded authority
  retains live revocation checks without becoming a general background-job grant.

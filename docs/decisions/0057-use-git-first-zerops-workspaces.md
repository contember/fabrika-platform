---
id: 0057
title: Use Git-first Zerops workspaces for hosted authoring
status: accepted
date: 2026-10-05
amends: [0049, 0050, 0052, 0053, 0054, 0055, 0056]
---

# 0057 — Use Git-first Zerops workspaces for hosted authoring

## Context

The approved product flow is employee-owned ChatGPT through authenticated MCP,
application editing, private previews, and an explicitly requested GitHub pull
request. The user selected application-owned object/data authorization, Zerops
as the first target, and working Git branches before pull requests. These choices
remove the need for a platform-owned data language and a second source identity.

This decision supersedes the hosted-path requirements for restricted data ASTs,
separate trusted/generated application runtimes, mandatory isolated CHECK jobs,
fresh datasets per revision, and unpublished prepared-source identities in
ADRs 0049 and 0052–0056. Their accepted texts remain historical evidence. Existing
data and unresolved operations are not discarded or reinterpreted by this change.

## Decision

1. Git is the source of truth. A workspace owns a working branch. Bounded batched
   file edits name an expected head and create ordinary commits. Concurrent stale
   edits fail; no automatic rebase or force update is permitted. GitHub REST ref
   updates are not claimed to provide strict expected-old-value CAS against
   arbitrary external writers.
2. Offer an ordinary Bun/Postgres application template. Application code owns
   migrations and object/row authorization and may access its own database.
   Proxy-only gates, locally verified injected identity, and private application
   ingress remain unchanged under ADR-0022.
3. Keep provider, GitHub, IAM administrative and production credentials outside
   authored code. Control owns authorization and deployment; Source owns GitHub
   credentials. MCP credentials authorize specific user actions, not administration.
4. Use a stable preview environment per workspace branch, with application,
   Postgres and authentication proxy in a separate Zerops project/network.
   Further commits reuse the environment and dataset. Seed synthetic data once;
   reset is an explicit operation. Code rollback is not database rollback.
5. The platform owns the deployment recipe and resource/access configuration.
   Prefer a committed, digest-verified recipe excluded from model-writable paths,
   using existing exact-commit archive verification. Record recipe identity with
   the source SHA; do not execute repository configuration in privileged services.
6. Native Zerops build/deploy is the execution path. Provisioning happens once;
   recovery must not reapply start-without-code to a live service. Serialize
   deployment through known remote completion, including process restarts.
   Expose requested SHA, branch head and observed active SHA separately.
7. Preserve durable effect intent, actor attribution, request-key conflicts,
   remote identifiers and reconciliation. Unknown external effects never become
   retryable merely because a timeout or lease elapsed.
8. Open a normal pull request only on explicit request. Review and merge remain
   GitHub operations outside automatic Builder behavior. Production deploys the
   approved merged commit through ordinary Delivery.
9. Implement the new variant on Zerops first. Preserve historical migrations and
   existing installations during transition. Remove obsolete hosted components
   only after connected replacement witnesses and caller inventory demonstrate
   that their contracts are no longer required.

## Consequences

The initial product needs no custom data kernel, invocation capability language,
per-commit database or prepared-to-published source conversion. A backend bug can
violate that application's data permissions; application tests and review now own
that risk. Preview isolation still limits cross-environment authority.

Stable databases make iteration cheaper but require migration discipline. A failed
migration can affect preview data even when the old application version remains
active. Separate preview projects also have provider cost and provisioning latency
that local tests cannot establish.

Approval covers implementation and local verification, including related existing
changes needed for coherent commits. It does not assert live ChatGPT/Zerops
acceptance or authorize local publishing or deployment.

## Alternatives considered

- Keep the restricted platform data kernel: appropriate when authorization must
  survive arbitrary application-backend defects; that requirement was withdrawn.
- Keep edits outside Git until PR creation: useful when unpublished work must not
  enter GitHub, but introduces a second revision and publication system.
- Share one preview across branches: cheaper for strictly single-workspace apps,
  but concurrent authors overwrite each other's runtime and database state.
- Allocate every commit independently: stronger dataset separation, at the cost
  of repeated provisioning and loss of ordinary iterative preview data.

---
id: 0055
title: Connect private preview routing, artifacts, and delivery flows
status: accepted
date: 2026-10-05
amends: [0049, 0052, 0054]
---

# 0055 — Connect private preview routing, artifacts, and delivery flows

## Context

The connected hosted Builder requires three boundaries that its initial test
composition did not supply. The user approved these changes after a status
report identified the remaining production-composition gaps.

Cloudflare revision-specific Workers are private. An existing service binding
cannot select an arbitrary new Worker name at runtime. An injected test fetcher
does not establish production connectivity to a new candidate.

Zerops preview must run before independent Git publication. Its published-source
upload requires an actual commit, so it cannot represent an unpublished checked
Builder revision without inventing a Git identity or publishing prematurely.

The initial Builder connector reused one IAM delegation request for an entire
binding and consent identity. Once its original expiry ceiling passed, new
authorized publication flows reused the expired delegation indefinitely.

## Decision

1. Install an operator-owned private Cloudflare probe router for each approved
   application/environment binding. Builder holds its fixed service binding.
   Trusted orchestration uploads a fixed router version whose `APP` binding
   targets the exact trusted candidate. The router authenticates private probes,
   refuses other paths, and holds no database, IAM, or provider credentials.
   It has no public route, Workers development endpoint, or preview URL.
2. Serialize probe-router changes by concrete account and remote router name.
   Persist immutable ownership, dispatch admissions, versions, and target
   receipts. Unknown admissions do not expire or transfer. Router target/version
   evidence binds the private health result to the candidate; the trusted probe
   independently checks live enrollment, runtime versions, kernel identity, and
   generated health before stable-proxy activation.
3. Give Zerops role sources an explicit tagged identity. An unpublished preview
   carries revision ID, compilation digest, and prepared-artifact digest. A
   published source carries its actual Git commit. A separate private Source
   prepared-artifact entrypoint resolves approved bytes and allocation identity
   from broker custody. Requests carry no selectable artifact URL or storage key.
   Published delivery retains its existing exact-commit archive path.
4. Allocate required native origins before final compilation. Compilation reads
   completed immutable allocation receipts and performs no provisioning effects.
   Prepared artifacts bind the checked revision, trusted compiler output, exact
   role files, and provider allocation. Preview does not mutate Git.
5. Bind Builder delegation requests to the publication operation and its durable
   delivery chain. New publication flows may establish fresh bounded delegations.
   Exact retries retain the original request, actor, delegation, and expiry
   ceiling. Builder never stores source JWTs or holds Control's private refresh
   credential. A fresh observer may read historical outcomes only after live,
   exact-coordinate authorization; observation cannot replace mutation identity
   or authorize another dispatch.

## Consequences

The installation gains a private Delivery-owned router resource. The public
proxy remains the sole gate evaluator and public application ingress under
ADR-0022. Router serialization covers cooperating writers and does not assert
an atomic Cloudflare deployment API compare-and-swap.

Unpublished previews and published deployments have different source identities
and separately validated entrypoints. Neither arbitrary model-supplied bytes nor
an unverified compilation result can become a trusted prepared artifact.

Expired chains retain their historical receipts and conservative unknown
outcomes. New user authority starts a new flow rather than extending an old one.
Connected acceptance must exercise the actual production compositions with
external transports mocked; local preview state maps do not prove these seams.

## Alternatives considered

- Public candidate Worker endpoints violate the private application boundary.
- Dynamic dispatch infrastructure would add a different Cloudflare resource and
  operating model. Fixed private bindings reuse the existing Worker model.
- Publishing to Git before preview changes the approved employee flow.
- A fabricated commit conflates independent source identities and defeats exact
  source verification.
- Indefinitely refreshing a binding-level delegation changes the original
  authority ceiling; giving Builder Control's refresh key changes credential
  custody. Neither is required to authorize a new publication flow.

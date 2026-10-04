---
id: 0048
title: Separate execution providers from deployment
status: accepted
date: 2026-10-04
amends: 0044
---

# 0048 — Separate execution providers from deployment

## Context

[ADR-0044](0044-host-a-bounded-builder-through-iam-and-control.md) selects dedicated
Docker execution for the hosted builder. Checks and generated workloads need a
replaceable execution boundary without changing the application's deployment
provider. Swarm VM offers a second execution implementation, not a new application
deployment path. A VM lease or runtime fence alone cannot prevent an already
admitted sender from making a late external mutation.

[ADR-0011](0011-static-provider-bundles.md) already establishes an open, versioned
provider-envelope pattern and static composition. Reuse it rather than making the
neutral contract enumerate Docker and Swarm or coupling execution to cloud choice.

## Decision

1. Put the public execution contract in `@fabrika/provider-contract`. Keep the
   concrete adapters in two private packages: `@fabrika/provider-execution-docker`
   and `@fabrika/provider-execution-swarmvm`. Reuse existing dependency versions.
   Contract types and codecs live in code, not duplicated interfaces in docs.
2. Compose exactly one execution adapter statically at the hosted composition
   root, independently of the selected Cloudflare or Zerops deployment bundle and
   the runtime SQL/blob ports. A selected execution adapter can serve checks for
   either deployment target. Persisted provider IDs do not load arbitrary code.
3. Use versioned provider-owned envelopes for targets and credential-free handles.
   The selected adapter validates its ID/version and payload at the boundary.
   Handles identify private custody; they are not external mutation authority.
   Provider tokens, external lease secrets and transport credentials remain in
   provider-private storage and trusted orchestration. Error paths expose bounded
   categories, never codec messages or provider payloads containing secrets.
4. Prepare local durable metadata without external effects. Before each external
   mutation, the provider persists a SQL-CAS exclusive active admission bound to
   the exact attempt/input and project lane. Ownership checks precede effects but
   are not themselves an external fence. Across attempts in the same project lane,
   unresolved admitted work blocks conflicting admission.
5. Stop establishes a monotonic tombstone that prevents future admission. Report
   `confirmed` only after every admitted sender is proven closed **and** external
   termination is proven. Paused/crashed senders and lost-response admissions stay
   unknown. Clock advance, TTL/lease expiry, a new fence, budgets or a new attempt
   cannot expire/reclaim that authority or bypass the project lane.
6. A late acquire response goes only to private durable custody and cleanup; it
   must not execute after closure. Swarm acquire has no idempotency key, and GET
   inspection cannot recover its lease secret. A lost acquire response therefore
   remains uncertain; lease TTL is not termination proof.
7. Preserve credential-free, network-disabled Docker checks. Preview dispatch
   requires authorized provisioning, revision-scoped data and the trusted boundary
   under [ADR-0049](0049-isolate-generated-code-from-app-data.md); adapter existence
   alone cannot enable previews.

**Invariant: execution and deployment are independent static provider axes behind
an open contract; neutral code contains no central union of execution providers.**

**Invariant: execution handles contain no credentials, and provider-private lease
custody never becomes generated-code or model-facing mutation authority.**

**Invariant: external mutation admission cannot auto-expire or be lease-reclaimed;
stop confirmation requires both sender closure and external termination proof.**

## Consequences

Execution can change without adopting a different deployment cloud. Two private
packages and composition checks add maintenance cost, while keeping provider API
details and secret custody out of the public neutral contract. Conservative unknown
states can block a lane and require reconciliation/operator intervention; availability
cannot take precedence over duplicate or late mutation prevention.

The user approved implementation, independent review and verified local unit commits.
This decision does not accept unfinished contract code, an adapter or a full hosted
product. The [active sprint](../sprints/sprint-2026-10-02-hosted-builder-productionization.md)
records the pending codec-error redaction fix and leader gate, adapter progress and
the separately authorized temporary Swarm manual probe. That probe is not a
regression test, hostile-isolation proof or approval for further cloud deployment.

## Alternatives considered

- **Keep Docker embedded in the builder.** Fewer packages and suitable for the
  original spike; it does not meet the approved replaceable execution requirement.
- **Choose execution from the deployment cloud.** Convenient when infrastructure
  always pairs them; prevents independent check placement and confuses application
  delivery with generated-code execution.
- **Use a closed Docker/Swarm union or runtime registry.** Useful for a product that
  dynamically dispatches several execution backends. Current installations select
  one adapter; the existing open envelope pattern avoids central provider maps.
- **Reclaim mutation admission when a lease expires.** Improves availability only
  if the external service fences every old sender. That proof is absent; a paused
  sender can resume, and Swarm TTL does not establish termination.

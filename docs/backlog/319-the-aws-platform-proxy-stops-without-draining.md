---
id: 319
title: The AWS platform proxy stops without draining on the shared balancer
blocked-by: []
---

# 319 — The AWS platform proxy stops without draining on the shared balancer

**Summary.** Every platform release drops IAM's, Control's and Operations' requests for about ten seconds on the shared
balancer. This is a small change to the proxy's shutdown and its task definition.

## Problem

On the shared balancer ([ADR-0095](../decisions/0095-what-an-aws-installation-pays-for-at-rest.md)), ECS does not
manage the platform proxy's target group. The balancer guard (`packages/provider-aws/src/installation/balancer-guard.ts`)
registers and deregisters the proxy's tasks instead, so ECS does not wait for that group when it replaces a task.

During every platform proxy deployment, the new task is not yet healthy while the task it replaces is already stopping.
Requests fail for about ten seconds, plus the delivery of the task's state change event and the guard's run.

## Approach / acceptance

- The platform proxy keeps serving for a few seconds after `SIGTERM`: long enough for the guard to deregister it and for
  the balancer to stop sending it new requests. Then it shuts down gracefully.
- The proxy's task definition sets a `stopTimeout` that covers that delay and Caddy's grace period.

Done when a proxy deployment on the shared balancer drops no request in a test against an account, and the ADR and the
operator guide no longer mention the gap.

## Touch points

`packages/provider-aws/src/installation/services.ts` (the proxy's task definition), the platform proxy image's entry
(`packages/proxy`), `docs/decisions/0095-…`, `packages/provider-aws/src/installation/guide.md`.

<!-- Origin: review round 1 of the shared balancer's PR. -->

---
id: 311
title: The location hint for the Durable Object and for IAM's and Operations' D1
blocked-by: []
---

# 311 — The location hint for the Durable Object and for IAM's and Operations' D1

**Summary.** `FABRIKA_CLOUDFLARE_LOCATION_HINT` places an application's files bucket, and a person's `relocate`
operation moves an older one (ADR-0070 §12). The object beside it, and the platform's own D1 databases, do not read
it. Effort: a day each.

## Problem

- **The object.** `@fabrika/app` creates an environment's object with `get(idFromName(name))`
  (`packages/app/src/cloudflare.ts`), so a new object lands near its first caller, and "next to the bucket" holds by
  chance. An existing object never moves.
- **IAM's and Operations' D1 databases** hard-code `locationHint: 'weur'` (`packages/iam/fabrika.config.ts`,
  `packages/operations/fabrika.config.ts`), which is wrong for an installation outside Europe.

## Approach / acceptance

- **The object.** The platform writes the hint as a new `FABRIKA_*` variable on the application Worker, and the
  framework passes it on `get(id, { locationHint })`. It is protocol between the application and the platform: additive,
  gated by the framework release that reads it (ADR-0062), and it places only objects created after it: a new
  environment's, a rehearsal, a side restore's clone. Durable Objects take more hints than R2 (`sam`, `afr`, `me`);
  the variable keeps R2's set. A test shows a new object's stub requested with the hint, and none without it.
- **The D1 databases** read the same variable, falling back to `weur` when it is unset so an existing installation's
  configs do not change. The hint applies at creation only; an existing database stays where it is, and moving one is
  a backup and restore that this item does not cover.

## Touch points

`packages/app/src/cloudflare.ts`, `packages/provider-cloudflare/src/provider.ts` (the variable),
`@fabrika/auth-core` framework variables, `packages/iam/fabrika.config.ts`, `packages/operations/fabrika.config.ts`.

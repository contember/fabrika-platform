---
id: 311
title: The location hint for IAM's and Operations' D1
blocked-by: []
---

# 311 — The location hint for IAM's and Operations' D1

**Summary.** `FABRIKA_CLOUDFLARE_LOCATION_HINT` places an application's files bucket and its new Durable Objects
(`FABRIKA_APPLICATION_LOCATION_HINT`). The platform's own D1 databases do not read it. Effort: a day.

## Problem

IAM's and Operations' D1 databases hard-code `locationHint: 'weur'` (`packages/iam/fabrika.config.ts`,
`packages/operations/fabrika.config.ts`), which is wrong for an installation outside Europe.

## Approach / acceptance

The D1 databases read the installation's hint, falling back to `weur` when it is unset so an existing installation's
configs do not change. The hint applies at creation only; an existing database stays where it is, and moving one is a
backup and restore that this item does not cover.

## Touch points

`packages/iam/fabrika.config.ts`, `packages/operations/fabrika.config.ts`.

---
id: 335
title: Set Hyperdrive's origin connection limit per environment
blocked-by: []
---

# 335 — Set Hyperdrive's origin connection limit per environment

**Summary.** The deploy writes a Hyperdrive config with Cloudflare's default `origin_connection_limit`. That is more than a
small server has, and an operator who lowers it too far makes jobs stall. Nothing checks either side. Medium.

## Problem

`writeHyperdriveConfig` (`packages/provider-cloudflare/src/database.ts`) does not send `origin_connection_limit`, so a new
config takes the account's default (60 in the live run). On a server with 25 slots the environment can then use up every
slot, its own deploy's included (SQLSTATE 53300). The operator lowers the limit with Cloudflare's tools, and a deploy keeps
it. Below 15 a job run, which uses up to three connections at once, can wait 15 s for a slot it holds itself and fail
(SQLSTATE 58000). `cloudflare-platform.md`, "Hyperdrive", has the measurements.

## Approach / acceptance

A setting of the environment in Control, beside its database secret, of at least 15. Empty means the deploy sends nothing,
as today. The deploy writes it, reads the config back, and names both numbers when the server's `max_connections` cannot
hold it. An unset limit above the server's free slots is a warning on the run, not a refusal. Acceptance: a value under 15 is
refused in Control; a deploy with a value shows it in the config's read-back; a deploy without one sends no limit.

## Touch points

`packages/provider-cloudflare/src/database.ts`, `provision-database.ts`, `packages/control` (the environment's settings and
its migration), `packages/dashboard`, `docs/reference/cloudflare-platform.md`.

<!-- Origin: sprint-2026-12-23-cloudflare-hyperdrive, the live run. -->

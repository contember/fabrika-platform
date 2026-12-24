---
id: 332
title: Verify the origin's certificate on Hyperdrive's leg to Postgres
blocked-by: []
---

# 332 — Verify the origin's certificate on Hyperdrive's leg to Postgres

**Summary.** The deploy writes a Hyperdrive config with no origin TLS setting, so Hyperdrive reaches the operator's
Postgres with Cloudflare's default, which as far as this repository knows encrypts but does not check the server's
certificate. Whoever can answer for the database's host on that path gets the runtime role's password. Medium.

## Problem

`writeHyperdriveConfig` (`packages/provider-cloudflare/src/database.ts`) sends `name`, `origin` (scheme, host, port,
database, user, password) and `caching`, nothing about TLS. The deployer's own connections refuse a provisioning URL
without `sslmode=require`, `verify-ca` or `verify-full` (`provisioningTls`, `packages/platform-node`), but that covers
only the leg from the runner. What the config reads back with is printed by the live suite (`hyperdrive.live.test.ts`,
"the origin TLS the config reads back with"): `mtls: {}` in the live run of 2026-12-24.

## Approach / acceptance

Ground the REST shape first: run the live suite and record what a config reads back with, then check Cloudflare's API
reference for the origin TLS fields (a CA certificate uploaded to the account, referenced by id, and a mode). Then let
the operator name the database's CA per environment (beside `database.provisioningSecret`, or a Control setting), have
the deploy upload it, write the config with `verify-full`, and refuse a config that does not read back with it.
Acceptance: the live suite deploys with `verify-full` against a server whose certificate the uploaded CA signed, and a
config over a CA that did not sign it fails to connect; `cloudflare-platform.md` drops "not verified".

## Touch points

`packages/provider-cloudflare/src/database.ts` (`writeHyperdriveConfig`), `provision-database.ts`, `authoring.ts`
(`configDatabase`), `packages/provider-cloudflare/src/__tests__/hyperdrive.live.test.ts`,
`docs/reference/cloudflare-platform.md`.

<!-- Origin: sprint-2026-12-23-cloudflare-hyperdrive, review round 5. -->

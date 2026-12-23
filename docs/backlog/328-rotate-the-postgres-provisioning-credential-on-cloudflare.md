---
id: 328
title: Rotate the provisioning credential of a Postgres environment on Cloudflare
blocked-by: []
---

# 328 — Rotate the provisioning credential of a Postgres environment on Cloudflare

**Summary.** The runtime role's password derives from the provisioning credential, so changing the credential in the
environment's secret makes every deploy fail until the previous one is put back. Medium.

## Problem

`provision-database` (`packages/provider-cloudflare/src/provision-database.ts`) refuses a deploy whose
`runtimePasswordCurrent` is false. With a config already in place it provisions in `keep` mode, which checks the runtime
role's login before any migration or password write, so a refused deploy leaves the database, both roles and the
config as they were. It refuses because neither order of "set the role's password" and "PUT the Hyperdrive config"
keeps the running Worker connected: the first leaves the live config with a
dead password until the PUT lands, the second may be refused if Hyperdrive checks the origin on PUT. So an operator who
must rotate the credential (a leak, a policy) cannot.

Until then the only way to a new credential has downtime: delete the environment's Hyperdrive config and deploy, which
provisions as the first time and resets both roles' passwords (`cloudflare-platform.md`, "When the runtime role no
longer logs in").

## Approach / acceptance

A rotation that never leaves the live config without a working password, for example a second runtime role of
the environment (a second `dml_…` role beside `dml_<id>_<hash>`, `environmentDatabaseRoles`) that the new config logs in
as, granted like the first, with the old role dropped on the next deploy.
Whether Hyperdrive validates the origin on PUT decides the order (`hyperdrive.live.test.ts` prints it). Acceptance: a
test against real Postgres changes the provisioning credential between two deploys, both succeed, and a request in
between still reads.

## Touch points

`packages/platform-node/src/application-postgres-{roles,provisioning}.ts`,
`packages/provider-cloudflare/src/provision-database.ts`, `docs/reference/cloudflare-platform.md`.

<!-- Origin: sprint-2026-12-23-cloudflare-hyperdrive, out of scope. -->

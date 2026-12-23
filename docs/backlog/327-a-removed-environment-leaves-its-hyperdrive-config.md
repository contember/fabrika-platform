---
id: 327
title: A removed Postgres environment leaves its Hyperdrive config on the account
blocked-by: []
---

# 327 — A removed Postgres environment leaves its Hyperdrive config on the account

**Summary.** Nothing deletes the Hyperdrive config `<prefix><env>-<app>-database` of a removed Cloudflare environment
on Postgres, and the config keeps the runtime role's credential. Small.

## Problem

`environment-remains` (`packages/provider-cloudflare/src/environment-remains.ts`) lists the config, so a removal
reports it as left over, and the operator deletes it with Cloudflare's own tools. A config left behind holds the
runtime role's password, and a later environment of the same name adopts it: `provision-database` finds it by name,
treats the deploy as a later one (no first-provisioning check of the schema) and rewrites it.

## Approach / acceptance

The environment's removal deletes the config by id once its Worker is gone (`DELETE
/accounts/{id}/hyperdrive/configs/{id}`, `redirect: 'manual'`, errors as status and codes only). The database, its
schema and its roles stay the operator's. A test with the fake Cloudflare API removes a Postgres environment and finds
no config; `environment-remains` then lists none.

## Touch points

`packages/provider-cloudflare/src/{database,environment-remains,control}.ts`, the removal path in `packages/control`.

<!-- Origin: sprint-2026-12-23-cloudflare-hyperdrive, out of scope. -->

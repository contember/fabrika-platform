---
id: 329
title: Platform backups and restore for Postgres environments on Cloudflare
blocked-by: []
---

# 329 — Platform backups and restore for Postgres environments on Cloudflare

**Summary.** An environment on Postgres through Hyperdrive has no ops channel, so Control takes no backup before a
destructive migration, runs no daily backup, and offers no restore, export, import or Data Studio for it. Large.

## Problem

ADR-0070's data protection reaches an object's SQLite over the ops channel. A Postgres environment's data is in the
operator's cluster, and Control answers every data operation `OPERATOR_DATABASE`
(`packages/control/src/api/data-operation-result.ts`); the approval page says backups are the operator's. An operator
without point-in-time recovery at their Postgres provider loses the data a bad migration deletes.

## Approach / acceptance

Decide first whether the platform should own this at all (an ADR), or only check that the operator's cluster keeps
backups. If it should: a `pg_dump` of the environment's schema from the runner before a data-changing migration,
stored like the SQLite backups, and a restore that replays it into a fresh schema behind the marker. Acceptance: a
destructive migration on a protected Postgres environment produces a restorable backup, and a restore test round-trips
it against real Postgres.

## Touch points

`packages/control/src/{data-operations,run-lifecycle}.ts`, `packages/provider-cloudflare/src/provision-database.ts`,
`packages/platform-node`, ADR-0065 §10 and ADR-0070.

<!-- Origin: sprint-2026-12-23-cloudflare-hyperdrive, out of scope (decision D5). -->

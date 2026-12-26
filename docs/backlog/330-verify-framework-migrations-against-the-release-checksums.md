---
id: 330
title: Verify framework migrations against the release's known checksums
blocked-by: []
---

# 330 — Verify framework migrations against the release's known checksums

**Summary.** The framework's own migrations (the bundle `fabrika`, `fabrika_*` tables) come from the `@fabrika/db` in
the application's `node_modules`, which the checkout controls, and Control's approval does not classify them. Small to
medium.

## Problem

On Zerops the application's `fabrika db migrate` applies them from its own dependencies. On Cloudflare over Postgres
the isolated build copies them from the `@fabrika/db` that the application's `@fabrika/app` resolves
(`packages/provider-cloudflare/src/postgres-bundle.ts`), and the deploy applies them as data before the application's
migrations. In both cases a checkout that patches `node_modules` (a lockfile pointing at a fork, a postinstall script)
ships framework migrations that no approver saw: Control's snapshot classifies only `db/migrations/` of the commit, so
a `DROP` or an `UPDATE` there is not shown as a data change, and the migration role runs it.

## Approach / acceptance

Each release records the names and SHA-256 checksums of its framework migrations in a table the platform ships (the
same data `@fabrika/db/migrations` exports, frozen per release). The deploy compares the bundle's framework migrations
with the table for the application's pinned release (`RunnerApprovedAccess.framework`) and refuses any file that is
not there or differs, before it connects; Zerops' build check does the same before `fabrika db migrate`. A release
unknown to the table is refused. Tests: an altered framework migration and an extra one are refused on both providers,
the release's own pass.

## Touch points

`packages/db/src/migrations*.ts`, `packages/provider-cloudflare/src/{postgres-bundle,provision-database}.ts`,
`packages/app/src/build-recipe.ts`, `scripts/release.ts` (recording the table at the tag).

<!-- Origin: sprint-2026-12-23-cloudflare-hyperdrive, review round 1. -->

---
id: 331
title: Drop the per-connection type query on Hyperdrive once porsager/postgres#1219 is fixed or worked around
blocked-by: []
---

# 331 — Drop the per-connection type query on Hyperdrive once porsager/postgres#1219 is fixed or worked around

**Summary.** Every new connection of a Cloudflare application on Postgres sends postgres.js's catalog query for the
array types before its first statement. Each event opens its own client, so each event that reaches the database pays
one extra round trip per connection. Small, blocked on upstream.

## Problem

The runtime keeps postgres.js's `fetch_types` on (`HYPERDRIVE_CLIENT_OPTIONS`, `packages/db/src/hyperdrive.ts`): with it
off, postgres.js 3.4.11 never resolves `reserve()` on a pool without an open connection (porsager/postgres#1219, closed
upstream, yet the pinned release still hangs), and Kysely reserves every connection. The query
(`select b.oid, b.typarray from pg_catalog.pg_type a left join pg_catalog.pg_type b on b.oid = a.typelem where
a.typcategory = 'A' group by b.oid, b.typarray order by b.oid`) reads the catalog on every connection of every event:
a request, an alarm, a repair tick. Hyperdrive pools the server connections but not this query's result. The live
suite prints its cost (`hyperdrive.live.test.ts`, "the per-connection type query"); `cloudflare-platform.md` records
the numbers.

The engine needs nothing from the answer: it keeps the built-in arrays as text through `arrayText`, and since review
round 4 it replaces the parsers the query adds for user-defined arrays with text too (`keepArraysText`).

## Approach / acceptance

Do not patch postgres.js. Either a postgres.js release resolves `reserve()` with `fetch_types: false` (bump the exact
pin in `packages/app` and `packages/db`, after checking the release), or the engine stops needing `reserve()` on a
fresh client. Then `fetch_types: false` goes into `HYPERDRIVE_CLIENT_OPTIONS`, `keepArraysText` has nothing left to
replace and can go, and a user-defined array still reads as its text. Acceptance: `bun run test:postgres-js`,
`test:pooler` and `test:lopata` pass with the option off; a suite pins that a fresh client's first reservation
resolves; the live suite shows no type query on a fresh connection.

## Touch points

`packages/db/src/hyperdrive.ts`, `packages/app/package.json` and `packages/db/package.json` (the postgres pin),
`packages/provider-cloudflare/src/__tests__/helpers/hyperdrive-probe.ts`.

<!-- Origin: sprint-2026-12-23-cloudflare-hyperdrive, review round 4. -->

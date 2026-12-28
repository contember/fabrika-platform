---
id: 349
title: A rate-limited read is refused while an environment is read-only
blocked-by: []
---

# 349 — A rate-limited read is refused while an environment is read-only

**Summary.** ADR-0069 §3 says `read-only` admits reads, but a query with an `admission.rate` answers 503 then, so a page
built on public queries is down for the whole read-only part of a restore or a move.

## Problem

Each call takes from its rate buckets before the handler runs (`#admit` in `packages/app/src/implement/dispatch.ts`). The
buckets are rows of the application's own object, so the take is a write, and the write fence refuses it as any other
(`MaintenanceFenceError`). Seen on a live move: a public query with a rate limit answered 503 for all of the read-only
time, and the same query without one answered 200 until the environment closed.

## Approach / acceptance

In `read-only` the buckets are counted in memory: the object is one instance, and a count that starts again when it is
replaced is enough for minutes. The limit itself must keep holding. A test puts an object `read-only` and reads through a
limited public query up to its limit and past it: 200, then 429.

## Touch points

`packages/app/src/implement/dispatch.ts`, `packages/app/src/cloudflare/`, ADR-0069 §3.

---
id: 336
title: The push inbox checks access on a second connection
blocked-by: []
---

# 336 — The push inbox checks access on a second connection

**Summary.** A read of the push inbox (ADR-0088) keeps its transaction open while it checks each notification's object
on another connection. As many reads at once as the pool has connections wait for each other. Effort: S.

## Problem

`#pushInbox` (`packages/app/src/implement/dispatch.ts`) locks the subscription, reads the notifications after its cursor
and asks `#mayRead` about each one. The check runs outside the transaction on purpose: the transaction may have waited
for the lock, and in it Postgres answers `now()` with the time before the wait. An access view that compares a grant's end
with `now()` would then still admit a grant that ended meanwhile, and the answer would carry the notification's text.

So one read holds two connections. With a pool of N, N reads at once each hold one and wait for a second, until Postgres
ends their idle transactions or the requests run out of time. A small connection limit reaches this sooner.

## Approach / acceptance

Decide the access on one connection, at a time after the wait for the lock. Two ways to weigh: begin the transaction again
once the lock was not free at once, or check before the transaction and again only what the wait may have changed.

- One read finishes on a pool of a single connection, and twenty at once on two.
- A grant that ends while the read waits for the subscription shows no text. The test for it exists:
  `request-connection.test.ts`.
- An access check that fails keeps the cursor where it was, as now.

## Touch points

`packages/app/src/implement/dispatch.ts`, `packages/db/src/push-subscriptions.ts`,
`packages/app/src/__tests__/request-connection.test.ts`.

<!-- Origin: review of the change that decided the access form before the caller's row. -->

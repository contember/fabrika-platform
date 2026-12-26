---
id: 347
title: Removing a push subscription can deadlock with a prune of notifications
blocked-by: []
---

# 347 — Removing a push subscription can deadlock with a prune of notifications

**Summary.** On Postgres, deleting a subscription that read many expired notifications can deadlock with a transaction
that writes several notifications. Postgres ends one of the two. Effort: S.

## Problem

Each `ctx.notify` first prunes at most 32 notifications past the seven days (`packages/db/src/notifications.ts`), and the
delete cascades to their rows in `fabrika_notification_reads`. Deleting a subscription cascades to the same rows from the
other side (`remove`, the trim past ten, another principal's row). When one transaction notifies twice while more than 32
notifications are expired, the delete can hold reads of the second batch and wait for the first, and the second `notify`
then waits for the delete. The transaction Postgres ends may be the application's own.

It was reproduced only with reads recorded in an unusual order. A replacement is not affected: it locks the notifications
first (`SQL_KEEP_READS`).

## Approach / acceptance

Before each delete of a subscription, lock the notifications it read with `for key share … skip locked`, as the
replacement does.

- A test on Postgres with two prunes in one transaction and a removal between them ends without `40P01`.

## Touch points

`packages/db/src/push-subscriptions.ts`, `packages/db/src/__tests__/push-subscriptions.test.ts`.

<!-- Origin: review of the change that records each notification the push inbox read. -->

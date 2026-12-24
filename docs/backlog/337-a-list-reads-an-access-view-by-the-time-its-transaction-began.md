---
id: 337
title: A list reads an access view by the time its transaction began
blocked-by: []
---

# 337 — A list reads an access view by the time its transaction began

**Summary.** In a transaction Postgres answers `now()` with the time the transaction began. A list whose rows an access
view admits, and whose statement waited for a lock, still answers rows of a grant that ended during the wait. Effort: M.

## Problem

An access view (ADR-0076) may compare a grant's end with `now()`. A handler's statements run in the invocation's
transaction, so the view sees the time of the first of them, however long that one or a later one waited. Measured on
PostgreSQL 18: a query with `over` lists its rows, another session holds `ACCESS EXCLUSIVE` on the table (a migration
does), the grant ends meanwhile, and the list answers the row. The same request sent after the grant ended answers none.

The access form of an `on` or `in` endpoint is less exposed: it reads before the transaction, one statement after the
other, so only the wait of the statement that reads the view counts.

The window is as long as the transaction, which ends with the request or the job attempt.

## Approach / acceptance

Choose between a documented rule for access views and a check. PostgreSQL's `statement_timestamp()` moves with each
statement, but a statement that waits keeps the time it began with, so it narrows the window and does not close it.
`clock_timestamp()` is read when the rows are, but it is volatile and cannot bound an index scan, so its cost on a large
grants table needs a measurement. SQLite has neither function.

- The rule states which clock an access view uses, on Postgres and on SQLite, and what a wait can still admit.
- If a view that uses `now()` is wrong under the rule, the build or `migrate` says so.
- A test holds the measured case above.

## Touch points

`docs/decisions/0076-an-access-view-decides-the-rows-a-relation-reaches.md`, `docs/reference/application-runtime.md`,
`packages/db/src/store.ts`, `packages/db/src/__tests__/access-views.test.ts`.

<!-- Origin: review of the change that decided the access form before the caller's row. -->

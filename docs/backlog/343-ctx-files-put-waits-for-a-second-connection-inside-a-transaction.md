---
id: 343
title: ctx.files.put waits for a second connection while the request holds one
blocked-by: []
---

# 343 — `ctx.files.put` waits for a second connection while the request holds one

**Summary.** `ctx.files.put` commits the new file's `pending` row on a connection of its own, while the handler's
transaction holds another. On Postgres, as many such requests at once as the pool has connections wait for each other,
for longer than any request lives. Effort: M.

## Problem

`#stage` (`packages/app/src/files/kinds.ts`) writes the row before the object and its size and digest after it, both
outside the transaction, because the row is the cleanup intent: it has to survive a rollback, or nothing would find the
object.

Measured on PostgreSQL 18 with a pool of two connections, twenty mutations at once:

| Handler                                                | Result                          |
| ------------------------------------------------------ | ------------------------------- |
| inserts a row, opens its file                          | all twenty answer within 104 ms |
| the same, then `put`s a copy and updates the row to it | none has answered after 60 s    |
| the same with `put`, one request alone                 | answers                         |

While they wait, every other request of the process that needs the database waits too. A handler that `put`s before its first statement is not
affected, unless the endpoint declares a `caller`, whose row opens the transaction. An incoming file is not affected
either: it is staged before the transaction opens. A job avoids it with a `put` before its `ctx.transaction`.

## Approach / acceptance

Two ways hold the rule that the row survives the rollback, and neither writes anything after the commit. They differ in
where they work:

- **A connection for staging, outside the pool.** One more connection per process, opened at the first `put` and closed
  when idle, runs the two short statements of `#stage` and nothing else. Neither statement waits for a lock another
  transaction holds, so whoever holds this connection always finishes, and whoever waits for it is served in turn. No
  application changes. It is enough for a server process with a pool of its own. **It does not help on Cloudflare
  Hyperdrive**: the limit is outside the process there, so the staging connection competes with the transactions that
  wait for it.
- **Rows reserved before the transaction.** The endpoint declares how many files of which kind it `put`s, and the
  framework commits that many rows before the transaction opens. `put` then takes one, and its size and digest are
  written in the transaction. No request holds one connection and asks for a second, so this is the one that works on
  Hyperdrive too. It changes the contract, and an unused row waits for the sweep.

Until one of them is there, an endpoint under load leaves the `put` to a job, before the job's transaction.

Writing the row in the transaction alone is not enough: after a crash nothing would name the object, and the store port
cannot list objects (`packages/platform/src/ports.ts`).

- Twenty handlers that insert and then `put` succeed on a pool of two connections and on one of a single connection.
- After a rollback, a lost commit answer and a crash between the object and the commit, the row is there and the sweep
  deletes the object, as now.
- The mark of [backlog 339](339-a-replaced-file-is-marked-on-a-second-connection-beside-the-request.md) does not go on
  the staging connection as it is: it can wait for a lock of the request that asked for it.

## Touch points

`packages/app/src/files/kinds.ts` (`#stage`, `#abandon`), `packages/db/src/stored-files.ts` (`stage`, `written`), the
place where a server process opens its database, `docs/reference/application-runtime.md` ("Staging"),
`docs/decisions/0061-a-file-is-a-value-in-a-table-column.md`.

<!-- Origin: a load test of an endpoint that stores a rewritten copy of an uploaded file. -->

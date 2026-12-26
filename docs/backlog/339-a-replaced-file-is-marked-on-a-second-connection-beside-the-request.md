---
id: 339
title: A replaced file is marked on a second connection beside the request's transaction
blocked-by: []
---

# 339 — A replaced file is marked on a second connection beside the request's transaction

**Summary.** A request that opens a scanned file whose stored object was replaced sends it back to the scan on a
connection of its own, while its transaction holds one. On Postgres enough such requests at once wait for each other,
and one that wrote a reference to the file waits for itself. A replaced object is rare, except after a kind that has
files starts to scan: every file stored before then takes this path at its first read. Effort: M.

## Problem

`#object` (`packages/app/src/files/kinds.ts`) refuses a live file whose object no longer has the scanned version, and
`requarantine` marks it `quarantined`. The mark is written on a second connection on purpose: the refusal is a 409, which
usually rolls the request's transaction back.

- **The pool.** With a pool of N connections, N requests that each hold one and meet a replaced file wait for a second.
- **The request's own lock.** A transaction that wrote a reference to the file holds a share lock on the file's row, and
  the mark waits for that lock, which only the waiting request can release. Measured on PostgreSQL 18: 30 seconds, then
  a 500.
- **A kind that starts to scan.** Its live files have no scanned version, so each is refused and marked like a replaced
  one the first time somebody opens it. Measured: ten concurrent downloads of such files were answered 409 only after 30
  seconds, and an unrelated request got no answer meanwhile.

## Approach / acceptance

A mark in the request's transaction is lost with its rollback, and one written later has to hold in each of these cases:

- a job the request or the run kicks starts before the mark and reads the file as `live`;
- a job tries again inline before the mark, so a restored object is never scanned in between;
- the mark's time counts against a job's limit and turns a lost mail answer, which forbids another attempt (ADR-0019),
  into a timeout, which allows one; a mail that certainly did not go out must not delay it;
- another transaction holds the file's row, so a mark that skips a locked row is missing when the commit is seen;
- the mark itself fails, in the transaction or after it, and the work remembers the file as refused;
- the same bytes passed another scan meanwhile, under the same object version.

A way to weigh that avoids all of them: record the replaced object at once in a table of its own, on the separate
connection. An insert there waits for no lock on the file's row and survives the rollback; a reader and the scan treat a
file with such a record as quarantined. It still takes a second connection, but only for a replaced object, and it needs
a framework migration.

For a kind that starts to scan, move its old files into quarantine in bulk, so that no request has to: at the start of
its pass the scan job marks the live files of every scanning kind that have no scanned version, some hundreds in a
statement, and skips rows another transaction holds. A request that comes before the job still takes today's path. The
files are unserved until their scan, as they are now from their first read on, and a pass scans at most 20 of them, so
decide whether they may be served until their turn, and say in the reference how long a large kind takes.

- A request that wrote a reference to a replaced file is refused at once.
- Old files of a kind that starts to scan are quarantined by the job; once it has run, downloading them takes no second
  connection.
- Each case of the list above has a test.
- No replaced object is ever served, as now.

## Touch points

`packages/app/src/files/kinds.ts`, `packages/app/src/implement/dispatch.ts`, `packages/app/src/jobs/runner.ts`,
`packages/db/src/stored-files.ts`, `docs/decisions/0061-a-file-is-a-value-in-a-table-column.md`.

<!-- Origin: review of the change that reads a stored file's state in the request's transaction. -->

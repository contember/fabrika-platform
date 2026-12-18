---
id: 325
title: Switching back and forth between two histories sweeps stored files a kept state names
blocked-by: []
---

# 325 — Switching back and forth between two histories sweeps stored files a kept state names

**Summary.** After `fabrika env restore --backup` is undone by serving the other history again, the serving clone sweeps
the bytes of files the kept state's rows still name, once the file retention after their removal passed. Rows are kept;
files only for that window. Cloudflare only; found in review, not observed on an installation.

## Problem

The sweep runs in the object that serves, over the tombstones of its own history (ADR-0070 §5). A restore of a
recorded backup B (§9) keeps the previous history A frozen `inspect`. Serving A's freeze backup again, to undo it,
serves A's tombstones: the files A removed after B was taken, which the B state, now kept `inspect`, still names. The
new clone sweeps them once the file retention after their removal has passed, which may be soon after the restore,
since the removals predate it. A backup itself stays covered for its 30 days (the retention is at least 30 and the
removal is after the backup), but the kept object is not, and "nothing is lost" holds only for its rows.
The tombstone queue and its sweep are in `packages/db/src/stored-files.ts`; nothing in Control or the import knows which keys another kept state names.

## Approach / acceptance

Keep a removed key's bytes while any kept state of the environment names it: for example, have the import of a backup
cancel or postpone the tombstones whose keys the frozen original's rows name, or have the sweep skip keys a kept object
names. A side-restore test serves B, then A's freeze backup, advances past the retention and sees the bytes B's rows
name still in the bucket.

## Touch points

The tombstone queue and its sweep in `packages/db/src/stored-files.ts`, the import's `begin`, the side restore in
`packages/control/src/data-operations.ts`, ADR-0070 §5 and §9, `docs/reference/returning-rows-from-a-past-time.md`.

<!-- Origin: review round 1 of the restore of a recorded backup (ADR-0070 §9). -->

---
id: 318
title: No verb retries the backup of a rewound original
blocked-by: []
---

# 318 — No verb retries the backup of a rewound original

**Summary.** When a side restore fails `export_failed`, the original keeps the rows at the target time, but no Control
verb takes its backup again, so those rows are unreachable through Control. P3, size S.

## Problem

A side restore's `check` backs the rewound original up and rehearses it (ADR-0070 §9 step 7,
`packages/control/src/data-operations.ts`). When that export or rehearsal fails, the restore fails `export_failed`:
the clone serves, and the original stays `inspect`, holding the rows at T. A recovery resumes only a running operation,
`data.start` kind `backup` answers 501 and would back up the serving object, so nothing takes the backup again.

Two smaller gaps sit beside it. A recovery that retires a restore during that export (`retireChain`) leaves the
rewound backup `running` in the listing for good, as it does for any backup a retired operation started. And while
`check` exports, the restore is running, so every deploy of the environment is refused for about one backup's length.

## Approach / acceptance

A `data.start` kind (or a recovery resolution of a failed restore) that backs up a listed, non-serving `inspect`
object under `data.manage`, recorded as a `rewound` backup of the restore. Acceptance: a restore failed `export_failed`
gets a succeeded, rehearsed rewound backup with the target time's row counts, in a test of `data-operations.ts`.
A retired operation's running backup settles `failed`.

## Touch points

`packages/control/src/data-operations.ts`, `packages/control-contract/src/rpc.ts`, `packages/cli/src/data.ts`.

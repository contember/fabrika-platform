---
id: 350
title: A request step checks its lease but does not fence its writes
---

# 350 — A request step checks its lease but does not fence its writes

**Summary.** An approved request asserts its `<app>:<env>` lease before each registry or vault write, not in the write
itself, so a process that stalls past the lease can still land one late write. Low severity, about a day of agent work.

## Problem

`packages/control/src/approval/requests/execute.ts` holds the environment's lease while a request executes, and each kind
calls `execution.lease.assertHeld()` before it writes. A process that stalls between that check and the write, for longer
than the 90 s lease, writes after another holder took over: a deploy, another request, or the sweep that already
settled this one. A run's writes do not have this gap, because they carry the lease's fence in their own batch
(`LeaseFence`, ADR-0044). It holds for every request kind, the multi-step `setup` included.

## Approach / acceptance

Take the fence in the registry and vault writes a request executes, as `setAppEnvSuspension` does under
`writeUnderLease`. A test loses the lease between the check and the write of each such kind and finds nothing written.

## Touch points

`packages/control/src/approval/requests/kinds/`, `packages/control/src/api/registry/`, `packages/control/src/api/vault.ts`,
the repositories behind them.

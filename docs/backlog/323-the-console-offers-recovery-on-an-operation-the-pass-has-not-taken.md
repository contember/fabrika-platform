---
id: 323
title: The console offers recovery on an operation the pass has not taken
blocked-by: []
---

# 323 — The console offers recovery on an operation the pass has not taken

**Summary.** A backup a person started, a restore, a relocation, an import, and a recovery that resumes one of them are only recorded by the
request and wait for the next maintenance pass; the console shows each as stuck, with both recovery buttons, from the
moment it starts. An operator who believes it can cancel the operation they asked for. P2, size S.

## Problem

`recoveryTarget` (`packages/control/src/data-operations.ts`, which the console reads through
`data.operations.recovery`) offers `resume` and `open` on any running newest operation, and `StuckOperation` frames it
as stuck. A restore is only recorded at `list` (`startRestore`), and the
Cloudflare cron runs the pass every 5 minutes, after the rest of the maintenance (`packages/control/src/cron.ts`), so
minutes at `list` are normal. Since a recovery that resumes a restore or a relocation is also only recorded
(`startRecovery`), the recovery the console just created is shown as stuck too, across every pass the restore spans.
**Recover and open** on either retires the restore as `recovered_open`, which ends it with nothing restored; another
**resume** only adds a recovery to the chain.

## Approach / acceptance

Tell an operation waiting for, or driven by, the pass from one that is stuck: for instance its `updatedAt` against the
pass interval and the pass's budget, or a field Control fills when a pass last drove it. While it is waiting, show the
step and that the maintenance pass carries it on, and keep the recovery buttons behind a disclosure with that warning.
Acceptance: a `data-view` test where a restore just started at `list`, and a recovery at `reconcile` over it, show no
recovery button at once; one untouched past the threshold shows both.

## Touch points

`packages/dashboard/src/routes/apps/data.tsx`, `packages/dashboard/src/__tests__/data-view.test.tsx`, possibly
`packages/control-contract/src/rpc.ts` and `packages/control/src/data-operations.ts` (`recoveryTarget`, `toDataOperationDto`).

<!-- Origin: review round 1 of the PR that moved a resumed restore into the maintenance pass. -->

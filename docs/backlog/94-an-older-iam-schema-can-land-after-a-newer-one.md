---
id: 94
title: An older IAM schema can land after a newer one
blocked-by: []
---

# 94 — An older IAM schema can land after a newer one

**Summary.** The Cloudflare IAM reconcile checks for a newer applied run only when it claims a run.
Two applies of the same app in flight at once can finish out of order, and the older schema stays.
Effort S–M.

## Problem

Since backlog 88, a run's reconcile is stored on the run row and applied at least once, from the
deploy's RPC return or from the maintenance sweep (`packages/control/src/run-lifecycle.ts`
`applyPendingIamReconciles`). The supersede check (`PENDING_IAM_RECONCILE` in
`packages/control/src/db/runs.ts`) runs at claim time. A sweep that claims an older run A while a
newer run B (another environment of the same app) is applied on its RPC path can put A's schema
last. Both rows read applied, so nothing repairs it. Within one environment the deploy lock
serializes the RPC paths; the race needs two environments of one app, or the sweep plus an RPC
path. The code before backlog 88 had the same cross-environment race on the RPC path.

## Approach / acceptance

Either re-check after the apply (if a later applied run exists, clear its `applied_at` so the next
sweep re-asserts the newest schema), or send IAM a generation (the run's `finished_at` plus id) and
let IAM refuse an older one. Acceptance: a test where A applies after B ends with B's schema in IAM.

## Touch points

`packages/control/src/db/runs.ts`, `packages/control/src/run-lifecycle.ts`, possibly
`packages/iam/src/admin/app-schema.ts`.

<!-- Origin: sprint-2026-09-28-local-hardening, WU4 (backlog 88) re-review. -->

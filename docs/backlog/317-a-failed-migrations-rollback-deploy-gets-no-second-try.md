---
id: 317
title: A failed migration's rollback deploy gets no second try
blocked-by: []
---

# 317 — A failed migration's rollback deploy gets no second try

**Summary.** When a migration fails and its automatic rollback deploy fails before uploading anything, the environment
stays `closed` until an operator recovers it. One automatic retry of that rollback would cover a transient build or
check failure. Effort: hours.

## Problem

A bookmark migration that fails gets the rollback deploy of the last succeeded commit (`revert`). If that rollback
does not answer, the operation goes to `restrict`, which publishes `closed` and fails as `migration_failed` for an
operator (`packages/control/src/data-operations.ts`, `bookmarkMigrateStep`, the `revert` and `restrict` steps).

`revertDeploy` names one rollback run per operation (`revert_run_id`) and answers `failed` for any failed run whose
provider took it (`external_run_id` set). On Cloudflare a rollback rebuilds the commit and runs its checks, the
application's tests among them. A failure there changed nothing (the runner marks it `untouched`), yet it ends the
rollback the same way as a deploy that uploaded and broke.

Seen live on the Cloudflare test installation:

- The migration failed by design. The failed version could not boot against the unmigrated schema.
- The rollback run failed in the build's checks: one application test took 5081 ms against bun's 5000 ms limit.
- The environment stayed `closed` until a person ran Recover → Rollback. That redeployed the same commit and succeeded
  on the first try.

`closed` is right when no rollback is deployed: the failed version serves nothing usable, and `closed` makes that state
explicit. What is missing is a second try when the first one provably changed nothing.

## Approach / acceptance

- In `revertDeploy`, a rollback run that failed `untouched` (nothing uploaded: a refused job, a failed build, failed
  checks) gets one more rollback run of the same commit. A second failure, or any failure after an upload, keeps today's
  path to `restrict` and `closed`.
- The retry's id replaces `revert_run_id`, written under the lease fence and only while the column still holds the first
  run's id. That column is how a rollback run is recognized (`revertedBy`): it exempts the run from a protected
  environment's approval and passes `rollback: true` to the provider. A retry recorded elsewhere would lose both.
- The retry is bounded at one and survives a Control restart: a `revert_attempts` count on the operation's record, so a
  resumed operation never starts a third.
- Left out on purpose: a rollback run that failed before the provider accepted it, or that waits for approval
  (`not_started`). Control's own refusals are mostly deterministic.
- Some `untouched` failures repeat exactly (a lockfile the build base cannot read, a checker that refuses the old commit).
  There the retry costs one more build while the failed version stays published; one retry keeps that bounded.
- Acceptance: data-operations tests in which
  - the first rollback run fails `untouched` and the second succeeds: the operation ends `migration_reverted` with the
    environment open;
  - both fail: it ends `migration_failed` and `closed`;
  - the first fails after an upload: no retry;
  - the retry on a protected environment is not parked for approval.

Cheaper alternative, not chosen: raising the test limit of a rollback build. It is the application's setting, not the
platform's, and covers only a slow test, not a refused job or another transient build failure.

Larger alternative, not chosen here: a Cloudflare rollback that re-points the Worker to the last succeeded version
without rebuilding. That removes the build from the rollback path entirely, but it must also restore what the version
binds (resources, secrets, Durable Object migrations), which is a design of its own.

## Touch points

- `packages/control/src/data-operations.ts` — `revertDeploy` and the `revert` step of `bookmarkMigrateStep`.
- `packages/control/src/db/data-operations.ts` (`nameRevertRun`, `revertedBy`) and a Control migration —
  `revert_attempts`, and replacing `revert_run_id` once.
- `packages/control/src/run-lifecycle.ts` — the callers of `revertedBy`, which must see the retry as a rollback run.
- `packages/control/src/__tests__/` — the data-operations tests above.

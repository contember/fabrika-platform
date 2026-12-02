---
id: 315
title: Gaps left in importing a GitHub review as plan evidence
blocked-by: []
---

# 315 — Gaps left in importing a GitHub review as plan evidence

**Summary.** Minor gaps in the import of a GitHub review as an approved plan (ADR-0083 §3). None lets a review
approve a line its reviewer was not shown. Each is about hours of work.

## Problem

- **The evidence points to a row that a re-run rewrites.** `approval_plan_github_reviews.check_id` names the
  `pull_request_access_checks` row whose plan the review approved, and a re-run of the check rewrites that row's result
  in place. The plan's own `changes_json` keeps the approved lines, but the evidence no longer shows which result the
  reviewer saw.
- **The import runs while the publication holds the namespace lease.** It makes GitHub calls and up to 30 commit reads
  (`MAX_PULL_REQUESTS` × `MAX_REVIEW_ATTEMPTS`, each bounded at 60 s), so a slow GitHub holds up the other deploys of
  the namespace (`packages/control/src/approval/publish.ts`, `approval/plans/github.ts`).
- **Who counts is judged at the deploy, and only the pull request's author is the requester.** A reviewer granted
  `access.approve` after the review counts. Under `requesterMayApprove: false`, a reviewer who pushed the reviewed head,
  but did not open the pull request, approves code they wrote.
- **A re-post ends a check's earlier interval.** A row keeps one interval of being shown, so a re-run, or the re-post
  after a return to an earlier publication, makes a review from the row's first interval count for nothing, although it
  saw the same plan. It fails closed; keeping one interval per post would count it.
- **The binding is to when the review was submitted, not when it was read.** A publication between reading the check
  and submitting the review binds the review to the newer check.
- **`<` inside a code span shows as `&lt;`** in the check run, which escapes it so a name cannot open HTML.
- **Unverified: which of two runs of one name GitHub shows.** A post updates the head's newest run Control posted for
  its application. If another application of the repository created a newer run of the same name, GitHub may keep
  showing that one. The record is safe while the other application exists (the import refuses), but not after it is
  removed. If GitHub shows the newest created run, a post that records `shown` creates a run instead of updating one.
- **A re-run's deferral posts its environments again.** A deferred `rerequested` job is queued whole, so each requeue
  re-posts the environments it already posted and ends their earlier shown interval. It fails closed.
- **A stale copy may post after the current one.** What a job posts is computed before it takes the post lease, so a
  copy that read an earlier baseline can post last, and the pull request shows a stale check until the next event. The
  record stays consistent with it.

## Approach / acceptance

- Store the digest of the shown result in the evidence row (an additive column), and show it on the plan's page.
- Bound the import's total time, or run it before the namespace lease is taken. Test: a GitHub that answers slowly
  leaves the run parked within the bound.
- Keep the intervals of a check per post (a row per post, or an intervals table).
- Check on a real pull request which run GitHub shows for a repeated name; create rather than update if it is the newest.
- Drop `rerequested` from a deferred copy for environments already posted; skip a post whose baseline is no longer the
  environment's current one, inside the lease.
- Decide whether to judge the reviewer's permission at the review's time, and whether the reviewed head's committers
  count as requesters. Record the decision in ADR-0083 §3, and test it.

## Touch points

`packages/control/src/approval/plans/github.ts`, `approval/publish.ts`, `db/approval-plans.ts`, a new migration, the
plan detail page in `packages/dashboard/src/routes/approvals/plans/detail.tsx`.

<!-- Origin: review rounds 6 (findings 6–8), 7 (P3s) and 8 (F3, F6, F7) of contember/fabrika-platform#595. -->

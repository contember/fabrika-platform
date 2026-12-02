---
id: 315
title: Gaps left in importing a GitHub review as plan evidence
blocked-by: []
---

# 315 — Gaps left in importing a GitHub review as plan evidence

**Summary.** Three minor gaps in the import of a GitHub review as an approved plan (ADR-0083 §3). None lets a review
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

## Approach / acceptance

- Store the digest of the shown result in the evidence row (an additive column), and show it on the plan's page.
- Bound the import's total time, or run it before the namespace lease is taken. Test: a GitHub that answers slowly
  leaves the run parked within the bound.
- Decide whether to judge the reviewer's permission at the review's time, and whether the reviewed head's committers
  count as requesters. Record the decision in ADR-0083 §3, and test it.

## Touch points

`packages/control/src/approval/plans/github.ts`, `approval/publish.ts`, `db/approval-plans.ts`, a new migration, the
plan detail page in `packages/dashboard/src/routes/approvals/plans/detail.tsx`.

<!-- Origin: review round 6 of contember/fabrika-platform#595, findings 6–8. -->

---
id: 351
title: The page does not name the earlier holders of a role
---

# 351 — The page does not name the earlier holders of a role

**Summary.** Grants an earlier application of the same name left take effect again once its role comes back, and a setup
request's page says so without naming anyone. Low severity, about half a day of agent work.

## Problem

Deleting an application leaves its IAM grants, and a schema write that brings a role back makes them count again. This is so
with every first deploy. A person who approves a `setup` request reads on the page that it may happen, not for whom: IAM's
administration has no read of the grants an application's id holds, only of one principal's
(`packages/control/src/approval/requests/iam.ts`).

## Approach / acceptance

An IAM read of the live grants at an application, for its administrators, whether the application has a schema or not. The
page names the people a role of the commit reaches again, and the request's before-state binds them. A test re-registers a
name with one earlier holder, finds them on the page, and finds the request closed when another appears before the approval.

## Touch points

`packages/iam-contract/`, `packages/iam/src/admin/`, `packages/control/src/approval/requests/kinds/access.ts`.

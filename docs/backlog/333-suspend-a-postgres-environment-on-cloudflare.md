---
id: 333
title: Suspend a Postgres environment on Cloudflare
blocked-by: []
---

# 333 — Suspend a Postgres environment on Cloudflare

**Summary.** Control cannot take an application environment on Postgres through Hyperdrive offline: "Take offline"
(`apps.environments.suspend`) is refused with the operator's own steps instead. An incident switch that only works
for SQLite environments leaves the Postgres ones to manual steps in Cloudflare and the cluster. Medium.

## Problem

On Cloudflare, suspension closes the environment's object through its ops channel and waits for the object to
acknowledge `closed` (ADR-0069 §3, `suspendObject` in `packages/control/src/api/registry/suspension.ts`). A Postgres
environment's Worker has no ops channel and no maintenance barrier, so Control refuses the suspension up front
(`OPERATOR_DATABASE_SUSPENSION`, `api/data-operation-result.ts`) and the operator removes the Worker's route or custom
domain, or disables the runtime role's login in the cluster.

The Worker does have the environment's R2 bucket (`FABRIKA_FILES`), and Control can write to it with the account
token's S3 credentials (`createR2S3Client`, `packages/provider-cloudflare/src/files-relocation.ts`). So a switch is
possible without new credentials, but not as a small change:

- the Worker and its job object would read a record per request or alarm, cached per isolate with a TTL, so "offline"
  takes effect only within that TTL and Control cannot see when every isolate has;
- the choice between failing open and failing closed when R2 does not answer has to be made for an incident switch,
  and tested;
- an older framework release reads no such record, so the switch must say which releases honour it (a release gate,
  as the Postgres gate).

## Approach / acceptance

Decide between that record (Control writes `suspended` with the generation it recorded, the Worker answers 503 to
every application request and the job object runs nothing while it holds; fail closed on a definite record, open on
an R2 error, with the TTL in the refusal's wording) and a route removal driven by the deploy's own Cloudflare calls.
Acceptance: suspend and resume of a Postgres environment through Control on the live suite, the 503 seen within the
stated bound, and the refusal gone for releases at or above the gate.

## Touch points

`packages/control/src/api/registry/suspension.ts`, `packages/control/src/api/data-operation-result.ts`,
`packages/app/src/cloudflare/` (the `cloudflare-postgres` entry and its job object),
`packages/provider-cloudflare/src/files-relocation.ts`, `docs/reference/cloudflare-platform.md`.

<!-- Origin: sprint-2026-12-23-cloudflare-hyperdrive, review round 6. -->

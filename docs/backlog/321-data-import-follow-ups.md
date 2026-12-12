---
id: 321
title: Data import follow-ups
blocked-by: []
---

# 321 — Data import follow-ups

**Summary.** Four findings of the data import's first review (ADR-0099) that block nothing: uploads are never
deleted, the import carries the developer's framework bookkeeping, a link may outlive its window by seconds, and no
test drives an import's approval request to its execution.

## Problem

- **Uploads stay.** `data.imports.upload` writes under `__fabrika/backups/import/<dump>/` in the environment's files
  bucket, and nothing deletes it: not a finished import, not a refused one, not an upload nobody imported. Each
  hand-out is audited (`data.imports.upload`), so the writes are attributable, but the bucket grows.
- **Bookkeeping comes from the developer's file (hypothesis, unverified).** The dump is a whole object, so the import
  replaces the framework's own tables too: `fabrika_job_schedule`, which the next deploy's `keepSchedule` reads, and
  the list-cursor key, which becomes one the developer knows. `rowsBeyondMigrations` skips
  `OPS_IMPORT_BOOKKEEPING_TABLES` when it compares, which is right for the guard; what the clone keeps of them is not
  decided.
- **The link's clock.** The presigned `PUT` is signed after the credentials are derived, with its own `new Date()`,
  while the window is computed earlier (`api/data-import.ts`). A link can accept a write a few seconds after
  `expiresAt`. Since every importer step names the approved digest and every part is checked against the manifest's
  SHA-256, such a write fails the import (`import_mismatch`, original reopened); it cannot load another dump.
- **Test gap.** `side-restore.test.ts` covers the request's creation and `refuseApprover`, and the import's steps
  from a started operation, but no test approves an import request and follows its execution to `list`.

## Approach / acceptance

- Delete an import's upload when the import ends (either way) and sweep uploads whose window closed without an
  import, in the maintenance pass, under the environment's lease. A test: an upload nobody imports is gone after
  the pass that follows its window.
- Decide what the clone keeps of each bookkeeping table (the serving object's rows, or none), apply it in the
  importer's `begin`, and test it against the cursor key and a job schedule.
- Sign the link at the instant the window was computed from (`dumpUploads.uploadUrl` takes an absolute expiry).
- An end-to-end test: a key's import becomes a request, a person holding `data.content.write` approves it, and the
  operation starts at `list`.

## Touch points

`packages/control/src/api/data-import.ts`, `packages/control/src/data-operations.ts` (`import` step, maintenance),
`packages/provider-cloudflare/src/files-relocation.ts` (`uploadUrl`), `packages/app/src/cloudflare/import.ts`,
`packages/control/src/__tests__/side-restore.test.ts`.

<!-- Origin: review round 1 of the data import pull request. -->

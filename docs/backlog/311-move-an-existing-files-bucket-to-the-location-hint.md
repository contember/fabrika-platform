---
id: 311
title: Move an existing files bucket to the installation's location hint
blocked-by: []
---

# 311 — Move an existing files bucket to the installation's location hint

**Summary.** `FABRIKA_CLOUDFLARE_LOCATION_HINT` places only a bucket a deploy creates; an environment created before it
keeps a bucket that may sit on another continent than its object. Moving one is an operator-started Control data
operation that copies, verifies and switches the binding behind the maintenance barrier. Also owed: the same hint for
the Durable Object, and for IAM's and Operations' D1 databases. Effort: days. The design was agreed; the decision to
build it is open.

## Problem

Measured with Workers traces on a production installation: the application Worker, its object and IAM run in
Frankfurt (EEUR), and the environment's files bucket was created in WNAM, because the provider passed no hint. Every
boot of the object reads two small ops records from that bucket (ADR-0069 §3), 185–314 ms each; every file read pays
the same round trip. oblaka's `R2Bucket` sends the hint only when it creates a bucket and adopts an existing one by
name wherever it is, and R2 cannot change a bucket's location: a move is a new bucket and a copy.

The bucket holds the application's files and the ops objects under `__fabrika/ops/` (maintenance state, migration
record, frozen records, dumps). They are in R2 because point-in-time recovery rewinds SQLite and KV; losing or
rewinding them is data loss, so a moved bucket must hold an exact copy (keys, bodies, HTTP and custom metadata).
No code compares a stored etag across a move: `files.object_version` is read only for kinds that scan, which Cloudflare
refuses; the state and migration record condition their puts on an etag read at a cold start; a dump's part etags
live in Control's record only while an export runs.

## Approach / acceptance

**A `relocate` data operation** (ADR-0069 §2, beside `restore`), started by a person with `data.manage`:
`fabrika env relocate-files <app> <env> [--wait]`. CLI only; never a side effect of `platform upgrade`. It holds the
deploy lease, allocates generations, resumes from its recorded step and is recoverable like every data operation.

**The pointer lives in Control**: a nullable `files_location` beside the object pointer (`app_env_application_objects`).
Null binds `<env>-<app>-files`; a hint `h` binds `<env>-<app>-files-<h>`. It travels as the object pointer does: job →
runner → executor → `R2Bucket` and `assertApplicationRuntime`. Rejected: keeping the name (two copies, a window where
only a scratch bucket holds the data, the original deleted); oblaka's state as the pointer (lost state silently adopts
the stale bucket); choosing the bucket by which one exists (binds a half-copied one).

**Steps:**

1. **start** refuses an environment without the barrier (release or domain), a running operation, an unset hint, a
   bucket already at the hint (GET bucket `location`), an existing target, a target name over 63 characters, and,
   until the live probes below have run, any object above the `CopyObject` limit Cloudflare documents.
2. **create** the target with the hint; a reported `location` other than the hint fails before anything is frozen.
3. **freeze**: publish `closed` on every listed object; require an acknowledgement with nothing still running. In
   `closed` the application never boots, so nothing but Control's own transitions writes the bucket.
4. **copy** the source listing page by page with S3 `CopyObject` (`MetadataDirective: COPY`), the cursor recorded per
   page. S3 credentials come from the account token Control holds (token id, SHA-256 of the value), signed by
   `@fabrika/aws-signing`; no redirect is followed.
5. **verify**: identical key sets; per key the size, the etag where the source is single-part (its MD5), HTTP and custom
   metadata by `HEAD`, and for a multipart source a streamed SHA-256 of both bodies. A mismatch copies the key again
   once; a second fails the operation and reopens on the source.
6. **point**: move the pointer in the same write as the step, then the operation's own deploy with an immediate code
   update. A deploy no provider accepted moves the pointer back and reopens on the source.
7. **confirm**: read the application Worker's settings and require `FABRIKA_FILES` on the target (an older runner drops
   the field and fails here: pointer back, reopen on the source); then wait until no instance of the old version runs
   (`REPLACED_VERSION_DEADLINE_S`, or `NEW_VERSION_DEADLINE_S` when the code update was not confirmed).
8. **seal**: write `inspect` at a fresh generation into each object's state in the source bucket, so a later deploy that
   binds it (a downgrade, an older runner) serves nothing instead of diverging.
9. **open** at a new generation. The source bucket stays until a person deletes it.

A fresh environment is created with the hint and never moves.

**Live probes** (a suite gated by `FABRIKA_LIVE_CF_R2_*`: an account id, a token, a throwaway source and target
bucket; it skips cleanly and prints what to set): cross-location `CopyObject`, the etag of a copied multipart object
(if R2 keeps the source's, the SHA-256 step can go), S3 credentials derived from the installation's token type, and
GET bucket `location`. The `CopyObject` size refusal is lifted, or replaced by `UploadPartCopy`, only once they ran.

**Also owed, not part of the move:**

- **The object's location hint.** `@fabrika/app` creates the object with `get(idFromName(name))`, so a new
  environment's object lands near its first caller and "next to the bucket" holds by chance. Passing the hint on
  `get(id, { locationHint })` is framework code read from a new `FABRIKA_*` variable, gated by release (ADR-0062), and
  places only objects created after it (new environments, a rehearsal, a side restore's clone).
- **IAM's and Operations' D1 databases** hard-code `locationHint: 'weur'` (`packages/iam/fabrika.config.ts`,
  `packages/operations/fabrika.config.ts`); they should read the same variable. The hint applies at creation only, so
  an existing database stays where it is.

Done when an operator moves a bucket with one command, a test drives each step's crash and resume, the copy
mismatch, a refused deploy and an older runner, the seal refuses a deploy bound to the source, and the live probes have
run once.

## Touch points

`packages/control/` (migrations for D1 and Postgres, `data-operations.ts`, `control-rpc`), `packages/control-contract/`,
`packages/cli/src/data.ts`, `packages/provider-contract/src/control.ts`, `packages/provider-cloudflare/src/`
(`provider.ts`, `bounds.ts`, `command.ts`, a new R2 relocation module), `packages/runner-container/src/runner.ts`,
`packages/app/src/cloudflare.ts` (object hint), `packages/iam/fabrika.config.ts`, `packages/operations/fabrika.config.ts`,
ADR-0070, `docs/reference/provider-bundles.md`.

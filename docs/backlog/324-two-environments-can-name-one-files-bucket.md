---
id: 324
title: Two environments of different applications can name one files bucket
blocked-by: []
---

# 324 — Two environments of different applications can name one files bucket

**Summary.** On Cloudflare an environment's files bucket is `<env>-<app>-files`, so `prod` of `eu-notes` and `prod-eu`
of `notes` both name `prod-eu-notes-files`. Neither application's isolation holds then; the import's copy refuses only
the case where the source's bucket is the target's own. Platform-wide; not measured on a real installation.

## Problem

`filesBucketRemote` in `packages/provider-cloudflare/src/files-bucket.ts` joins the environment and the application
with a hyphen, and both may hold hyphens (`isAppEnvironmentPart` refuses only `@`; no registry check that refuses the
pair was found, though none was tried on a registry write). The second environment's deploy would bind the first one's
bucket: its application reads and writes the other's stored files, a relocation moves both, and an
import's `copy` from one of them may read another application's objects (`files_same_bucket` catches only the same
bucket as the target).

## Approach / acceptance

Refuse, when an environment is created, a name whose files bucket (and its relocated names) another application's
environment already resolves to, or change the bucket name to an unambiguous form with an upgrade step for existing
buckets. A registry test creates the colliding pair and sees the second refused.

## Touch points

`packages/provider-cloudflare/src/files-bucket.ts`, the registry's environment write in `packages/control`, the
relocation and import copy in `packages/control/src/data-operations.ts`.

<!-- Origin: review round 1 of the import's copy of stored files (ADR-0099 rule 6). -->

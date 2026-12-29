---
id: 348
title: Loose ends of the data jurisdiction
blocked-by: []
---

# 348 — Loose ends of the data jurisdiction

**Summary.** Small gaps the review of [ADR-0113](../decisions/0113-an-installation-holds-every-application-to-its-data-jurisdiction.md)
found in the code and in texts. Effort: S.

## Problem

- `isExceptionResource` (`packages/provider-cloudflare/src/data-jurisdiction.ts`) accepts an exception for one object by its
  id, `durable_object:<app>@<env>/<id>`. No check uses it, so an operator can write one that does nothing.
- The console lists what the setting does not promise (`NotPromised` in
  `packages/dashboard/src/routes/settings/jurisdiction.tsx`) without the gap the reference names: an application whose code
  goes around the framework can open an object outside.
- The help of `fabrika control` (`packages/cli/src/control.ts`, `--installation-id=none`) and the console's forms for a new
  application (`routes/apps/new.tsx`, `BuilderApplicationSelection.tsx`) offer a public repository without a GitHub App.
  They do not say that an installation on Cloudflare refuses it.
- A green run of the platform's workflow shows the notice of an ending or ended exception only inside a step's log
  (`printDeployResult` in `packages/provider-cloudflare/src/deploy-result.ts`). For `workers-logs`, whose end refuses
  nothing, an operator who opens neither the log nor the console does not learn of it.
- A move whose deploy back used up its passes stays `running` at `revert`, and `revert_failed` is on the recovery above it, so
  whoever follows the move's own id sees no end.
- A person's `resume` of a move whose deploy back then succeeds opens the environment where it was, but the recovery ends
  `resume_failed`, and ordinary deploys are refused until a second recovery with `open`.
- `fabrika env recover … open` runs the whole recovery inside one request, so past about two minutes the CLI reports a network
  failure while the recovery goes on. `fabrika env operations` shows how it ends.

## Approach / acceptance

- The settings file refuses the form with an id, and a test shows it. An installation whose file holds one gets an error
  that says to delete it.
- The console's list and the reference name the same gaps.
- The three texts name Cloudflare as the exception.
- The workflow run itself shows the notice, as a `::warning::` or in its summary.
- The move's record ends with its recovery, a `resume` that opened the environment counts as settled, and a recovery of a
  move is started and followed, as the move itself is.

## Touch points

The files above.

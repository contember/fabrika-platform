---
id: 93
title: A stuck Cloudflare run stays running forever
blocked-by: []
---

# 93 — A stuck Cloudflare run stays running forever

**Summary.** `sweepStaleRuns` skips every run with an `external_run_id`, and every Cloudflare run
has one. A run whose runner backstop never writes a terminal status stays `running` until an
operator cancels it. Effort S.

## Problem

- `packages/control/src/db/runs.ts` `sweepStaleRuns` filters on `external_run_id IS NULL`.
- The Cloudflare deploy records its external id first (`packages/provider-cloudflare/src/control.ts`,
  `input.events.externalId(input.runId)`), and the Cloudflare composition injects no provider
  reconcile. Only the runner backstop finishes such a run.
- A backstop that never fires, or whose write fails, leaves the run `running`. The deploy lock and
  the dashboard both show it as active. One known trigger is the upgrade that ships migration 0024
  (`docs/reference/release-process.md`).

## Approach / acceptance

Give the Cloudflare composition a provider reconcile that asks the runner for the run's state, or
let the stale sweep fail a Cloudflare run past a deadline longer than the runner's own backstop.
Acceptance: a Cloudflare run with no terminal write is closed by maintenance without an operator.

## Touch points

`packages/control/src/db/runs.ts`, `packages/control/src/platform-cf.ts`,
`packages/runner-cloudflare/src/worker.ts`.

<!-- Origin: sprint-2026-09-28-local-hardening, WU4 (backlog 88) review. -->

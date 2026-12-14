---
id: 322
title: The run-log relay has no size cap
blocked-by: []
---

# 322 — The run-log relay has no size cap

**Summary.** The runner Worker keeps a run's whole log in memory and rewrites all of it to R2 every flush, with no
bound; a build whose tests print tens of megabytes could push the Worker toward its memory limit. Small; a guess, not
measured.

## Problem

`relayRun` in `packages/runner-cloudflare/src/relay.ts` pushes every NDJSON line into `accumulated` and puts
`accumulated.join('\n')` to `runs/<id>/logs` on each flush (every 2 s). The container bounds only its replay buffer
(`MAX_BUFFER_LINES` in `packages/runner-container/src/runner.ts`). Since the isolated build streams the output of
`pipeline.build` and of the checks (the application's tests, `tsc`, the checker), a chatty suite reaches the relay
line by line, where before only its last 2,000 characters did.

## Approach / acceptance

Cap the relayed log in bytes: past the cap keep the head and a rolling tail, with one marker line saying how many lines
were left out, so the run's first lines and its terminal lines both survive. A relay test feeds more than the cap and
asserts the head, the marker and the tail in the stored object.

## Touch points

`packages/runner-cloudflare/src/relay.ts`, its tests.

<!-- Origin: review round 1 of the runner build-output streaming change. -->

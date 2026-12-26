---
id: 344
title: The unit suite does not get through in one process
blocked-by: []
---

# 344 — The unit suite does not get through in one process

**Summary.** `bun run test:unit` without `--shard` runs every file in one process, and what one file leaves behind
breaks a later one: a clock that ran ahead fails the import cases of `side-restore.test.ts`, and a forgotten signal
listener ends the run in the middle with exit code 0. In the four shards CI runs, neither happens today. Effort: S.

## Problem

**The clock.** `uuidv7` (`packages/platform/src/uuid.ts`) never goes back: an id made while a test has set the system
time ahead keeps every later id of the process at that time. The upload window of an import is counted from the time in
the dump's id (`packages/control/src/data-import.ts`), while the import cases of `side-restore.test.ts` set their clock
from `Date.now()`. The window then has not passed, and the import does not go on. Either of these files before
`packages/control/src/__tests__/side-restore.test.ts` fails 22 of its cases on SQLite alone:

- `packages/app/src/__tests__/test-kit-terminal.test.ts`, which sets the time past an identification's two minutes;
- `packages/iam/src/__tests__/oauth.test.ts`, which sets it ten minutes ahead.

**The signal.** `serveContract` (`packages/app/src/bun.ts`) listens for `SIGTERM` and exits with code 0 once it has
stopped; its `stop` leaves the listener. `packages/provider-cloudflare/src/__tests__/throwaway-postgres.test.ts`, which
comes with #882, emits `SIGTERM` in its own process. After a test that served an application there, `bun test` ends at
that point: exit code 0, no summary, and the failures so far and the files not yet run go unnoticed.

The shards are cut by measured time, so new timings can bring such files together. The second case would then be green.

## Approach / acceptance

- A shard that does not end with the summary line of `bun test` (`Ran <n> tests across <m> files`) fails, in `ci.yml`
  and in `bun scripts/check-ci.ts`. This is the cheap part, and it holds for any cause; do it first.
- `stop` of `serveContract` removes its listener.
- The import cases take their clock from the dump's id.
- `bun test packages/app/src/__tests__/test-kit-terminal.test.ts packages/control/src/__tests__/side-restore.test.ts`
  passes, and so does the pair with `oauth.test.ts`.

`--isolate` for the whole suite is the thorough answer to both; measure what it costs before choosing it.

## Touch points

`.github/workflows/ci.yml`, `scripts/check-ci.ts`, `packages/app/src/bun.ts`,
`packages/control/src/__tests__/side-restore.test.ts`.

<!-- Origin: full local runs of the unit suite without shards. -->

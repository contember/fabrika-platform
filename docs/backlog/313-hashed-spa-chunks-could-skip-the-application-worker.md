---
id: 313
title: An SPA's hashed chunks could skip the application Worker on Cloudflare
blocked-by: []
---

# 313 — An SPA's hashed chunks could skip the application Worker on Cloudflare

**Summary.** On Cloudflare every SPA request starts the application Worker, and a new isolate costs about 315 ms before
its handler runs; Workers Assets could answer hashed chunks without the Worker. It drops the application's own endpoint
check and authorization for those files, so it needs a decision first. Effort: a day.

## Problem

The application Worker's generated config sets `run_worker_first: true` (`SPA_ASSETS` in
`packages/provider-cloudflare/src/spa-assets.ts`), so the Worker answers every file itself (`answerStatic`,
ADR-0065 §9). Measured with Workers traces on a production installation, a cold first load's small static requests
(the browser config, an icon) took about 410 ms, mostly a ~315 ms gap before the Worker's handler started in new
isolates. Control's own console avoids it: Workers Assets answers every file that exists, and the Worker the rest (`packages/control/fabrika.config.ts`).

## Approach / acceptance

Write `run_worker_first: ['/*', '!<prefix>/assets/*']` per SPA mount, so Workers Assets answers a mount's hashed
chunks before the Worker runs. What it gives up, to be decided first: those answers skip the application's repeated
endpoint check and authorization (the proxy still enforces the mount's access, rule 1 of ADR-0022) and the framework's
header policy (the proxy applies it again); and it depends on a build writing its hashed files under `assets/`, which
the contract does not declare. It is a provider change: an existing installation converges on the application's next
deploy after the platform upgrade, which rewrites the generated `wrangler.jsonc`. Done when a hashed chunk's answer
starts no Worker invocation and its headers equal the Worker's, with a test of the generated config.

## Touch points

`packages/provider-cloudflare/src/spa-assets.ts`, `docs/decisions/0022-the-proxy-is-the-only-enforcement-point.md`,
`docs/decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md`.

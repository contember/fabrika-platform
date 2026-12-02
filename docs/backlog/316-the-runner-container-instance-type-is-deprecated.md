---
id: 316
title: The runner's container instance type is deprecated
blocked-by: []
---

# 316 — The runner's container instance type is deprecated

**Summary.** The runner's production container uses the instance type `standard`, which wrangler 4.170 warns is
deprecated in favour of `standard-1`; a later wrangler will remove it and refuse the runner's config. Small.

## Problem

`instanceTypeFor` in `packages/runner-cloudflare/fabrika-runner.config.ts` returns `standard` for `prod` (and `dev`
for `local`, which wrangler 4.170 also names a deprecated alias, of `lite`). oblaka's `Container` types
`instanceType` as `'dev' | 'basic' | 'standard'`, so the newer names cannot be written without an oblaka release.

## Approach / acceptance

Map the stages to the current names (`standard-1`, `lite`) once oblaka accepts them, after checking that each names
the same size as the old alias. Raise the oblaka pin per the root `CLAUDE.md`, regenerate the committed
`wrangler.jsonc` of `runner-cloudflare` with `bun run oblaka`, and confirm a dry run of wrangler prints no
deprecation warning for the runner.

## Touch points

`packages/runner-cloudflare/fabrika-runner.config.ts`, `packages/runner-cloudflare/wrangler.jsonc`, the oblaka pin.

<!-- Origin: review round 1 of the wrangler 4.170 bump (pinned Durable Object code update). -->

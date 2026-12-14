---
id: 316
title: The runner's container instance type is deprecated
blocked-by: []
---

# 316 — The runner's container instance type is deprecated

**Summary.** The runner's local container uses the instance type `dev`, which wrangler 4.170 warns is a deprecated
alias of `lite`; a later wrangler will remove it and refuse the runner's config. Small.

## Problem

`instanceTypeFor` in `packages/runner-cloudflare/fabrika-runner.config.ts` returns `dev` for `local`. oblaka's
`Container` types `instanceType` as `'dev' | 'basic' | 'standard'`; production's `standard-4` is written over oblaka's
entry by `RunnerContainerResource` in the same file until oblaka accepts the named types.

## Approach / acceptance

Map `local` to `lite` once oblaka accepts the named types, after checking that it names the same size as `dev`, and
drop `RunnerContainerResource` for oblaka's own `Container`. Raise the oblaka pin per the root `CLAUDE.md`, regenerate the committed
`wrangler.jsonc` of `runner-cloudflare` with `bun run oblaka`, and confirm a dry run of wrangler prints no
deprecation warning for the runner.

## Touch points

`packages/runner-cloudflare/fabrika-runner.config.ts`, `packages/runner-cloudflare/wrangler.jsonc`, the oblaka pin.

<!-- Origin: review round 1 of the wrangler 4.170 bump (pinned Durable Object code update). -->

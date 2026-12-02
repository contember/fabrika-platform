---
id: 312
title: An SPA's hashed chunks are downloaded again on every load
blocked-by: []
---

# 312 — An SPA's hashed chunks are downloaded again on every load

**Summary.** Every answer of an SPA mount carries `Cache-Control: no-store`, so a browser downloads a content-hashed
chunk again on every load: a 1 MB chunk on each visit of an application's console. Needs an ADR-0022 decision first;
effort: a few days with the proxy and manifest change.

## Problem

Workers Assets answers a file with `Cache-Control: public, max-age=0, must-revalidate` and an `ETag`. The framework's
header policy (`withHeaderPolicy`, `@fabrika/proxy-core/headers`) and the proxy then replace it with `no-store`, which
ADR-0022 ("Response headers") prescribes for static assets too, so the browser neither caches nor revalidates. Measured
with Workers traces on a production Cloudflare installation, a 1 MB chunk took about 1 s at the proxy on a cold load,
and a repeat load pays the download again. Revalidation alone (an `ETag` under `no-cache`) would save the
bytes but not the round trip.

## Approach / acceptance

Decide in ADR-0022 which answers of an SPA mount may be cached: files under a build's hashed directory, as
`private, max-age=31536000, immutable` (private, because a credentialed mount's files are served only under its
access; a revoked person's cached script holds no data). The proxy decides headers by the row it selected, never by a
path of its own, so the cacheable part needs a row (or a row field) the contract compiles, the manifest carries and
the row digest covers: a protocol change, made additively under ADR-0062. Done when a repeat load of a hashed chunk is
answered from the browser cache, with a test of the header on both the framework's and the proxy's answers, and
`no-store` stays on the HTML shell, the browser config and the caller document.

## Touch points

`docs/decisions/0022-the-proxy-is-the-only-enforcement-point.md`, `packages/proxy-core/src/headers.ts`,
`packages/app/src/contract/build.ts` (SPA rows), `packages/app/src/implement/statics.ts`, the manifest parser.

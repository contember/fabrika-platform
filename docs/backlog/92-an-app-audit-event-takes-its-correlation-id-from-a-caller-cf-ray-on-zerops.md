---
id: 92
title: An app's audit event takes its correlation id from a caller's cf-ray on Zerops
blocked-by: []
---

# 92 — An app's audit event takes its correlation id from a caller's cf-ray on Zerops

**Summary.** `@fabrika/auth` reads the audit correlation id from `cf-ray` on every composition. On
Zerops no edge writes that header and the proxy does not strip it, so a caller chooses the id of an
application's audit event. Same class as backlog 57, in the app-facing SDK. Effort S.

## Problem

- `packages/auth/src/request.ts` `readRequestId` returns `cf-ray`, else a fresh UUID. `IamAuth`
  forwards it to `IamRpc` (`authenticate`, `audit`, `issueKey`, `listPrincipals`, …).
- On Cloudflare the edge writes `cf-ray`. On Zerops the Caddy route deletes only
  `UNTRUSTED_FORWARD_HEADERS` (`packages/auth-core/src/wire.ts:30`: `X-Forwarded-For`,
  `CF-Connecting-IP`), so a caller's `cf-ray` reaches the app. The proxy's own `X-Request-Id` is
  ignored by the SDK.
- Since the local-hardening sprint (WU2), `IamRpc` replaces a malformed `requestId`, so the value is
  bounded. A well-formed forged id is still accepted.

## Approach / acceptance

The SDK takes the trusted correlation header from its composition, as IAM does since backlog 57:
`cf-ray` on Cloudflare, the proxy-written `X-Request-Id` on Zerops. Alternatively the proxy strips
`cf-ray` on Zerops and the SDK falls back to `X-Request-Id`. Acceptance: on the Zerops composition a
caller-supplied `cf-ray` does not become the `request_id` of an app's audit event.

## Touch points

`packages/auth/src/request.ts`, `packages/auth/src/iam.ts`, possibly `packages/auth-core/src/wire.ts`
and `packages/proxy/src/caddy.ts`, the app runtime adapters in `packages/app/`.

<!-- Origin: sprint-2026-09-28-local-hardening, WU2 review of other services. -->

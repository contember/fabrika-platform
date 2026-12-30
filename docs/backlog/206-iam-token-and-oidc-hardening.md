---
id: 206
title: IAM token hardening
blocked-by: []
---

# 206: IAM token hardening

**Summary.** The shared token verifier accepts any algorithm its key set allows. Not exploitable today. P3, size S.

## Problem

**The verifier pins no algorithm.** `verifyWith` (`packages/jwks/src/verifier.ts:135-145`) calls
`jwtVerify(token, keys, { issuer, audience })` without `algorithms`. jose then takes the algorithm from the token
header, limited only by the JWKS key's type. IAM's keys are EC P-256 and IAM signs ES256 (`TOKEN_ALG`,
`packages/auth-core/src/token.ts:60`), so no other algorithm verifies today; a key of another type in the set
would widen it. IAM's own verifier already pins `[TOKEN_ALG]` (`packages/iam/src/signing.ts:158`).

## Approach / acceptance

Pass `algorithms: ['ES256', 'ES384', 'ES512']` in `verifyWith`. Not ES256 alone: `@fabrika/jwks` ships inside
each application's framework release, and a platform that later signs with another EC curve must still be read
by the older releases of the support window (ADR-0062). Witness: a `packages/jwks` test that an HS256 token and an
`alg: none` token are refused and an ES384 token over a P-384 key verifies.

No migration, no protocol change.

## Touch points

`packages/jwks/src/verifier.ts`, `packages/jwks/src/__tests__/`.

<!-- Origin: a platform review. -->

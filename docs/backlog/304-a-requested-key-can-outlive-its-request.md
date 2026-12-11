---
id: 304
title: A requested key can outlive its request, and its tests miss four paths
blocked-by: []
---

# 304 — A requested key can outlive its request, and its tests miss four paths

**Summary.** These are the minor findings of the step 7b review (ADR-0083 §8) still open. They cover two ways a key
nobody holds stays valid until its expiry (at most 30 days), and test gaps. None of them discloses a key. Low severity,
about 2 agent hours. IAM's encrypted copy is cleared, and a key is fetched only from an executed request, since #713.

## Problem

- **A lease that expires mid-call.** The IAM call in `packages/control/src/approval/requests/kinds/keys.ts` does not
  take `execution.signal`.
  - If the lease expires during a slow IAM call, the sweep marks the request `unknown`. IAM has no row yet, so the
    request closes `failed`, and then the late call commits a key.
  - If the executor survives, it writes the delivery row and the deadline sweep revokes the key.
  - If it crashes in between, the key stays valid until it expires.
- **A delivery used up by another credential.** A request made with a key has no OAuth client. Another clientless
  credential of the same principal can fetch the delivery first. The key then counts as fetched and is never revoked.
  This is documented as a known gap. Binding the delivery to the requesting key needs that key's id in the token Control
  verifies, a protocol change that waits for a decision.
- **Test gaps** (`packages/control/src/__tests__/approval-agent-keys.test.ts`, `packages/iam/src/__tests__/requested-api-keys.test.ts`):
  - the issued key is not shown to be authorized by Control at `app:<id>`; the test checks the token's claims only;
  - no test encrypts to an X25519 key;
  - IAM's concurrent repeat is not tested (the catch in `admin/api-keys.ts`);
  - a `px_` key with `iam.admin` is not tested against `provisionRequested`, only the provisioning key.

## Approach / acceptance

- The IAM call takes the execution's signal. As well, the sweep revokes, by request id, a key that IAM issued for a
  request closed `failed`. A test commits the key after the request closed and sees it revoked.
- The four tests above.

## Touch points

- `packages/control/src/approval/requests/kinds/keys.ts`
- `packages/control/src/approval/requests/deliveries.ts`
- `packages/iam/src/admin/api-keys.ts`
- the two test files

<!-- Origin: the review of step 7b of ../ideas/agent-requested-approvals.md (PR #440, round 1). -->

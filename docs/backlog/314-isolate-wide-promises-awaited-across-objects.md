---
id: 314
title: Isolate-wide promises are awaited across Durable Object instances
blocked-by: []
---

# 314 — Isolate-wide promises are awaited across Durable Object instances

**Summary.** Two promises of the application object's runtime belong to the isolate, not to one object. Another
object's event awaits them. In workerd, a promise whose I/O context ended may never settle, so that event can hang.
This is the same hazard class as round 1 of #590. Small effort; correctness under load.

## Problem

workerd ties I/O to the context of the event that started it. A promise that waits on I/O started by another object's
event, or by a request that has ended, may never settle for a waiter in a different context. #590 moved IAM's key set
calls to one key source per object instance for this reason (`instanceKeySource`, `ObjectScope.keys`). Two other
promises still cross instances:

- **`setup.booted`** (`packages/app/src/cloudflare/application.ts`, `attachOnce` and `projectWakes`). The isolate's
  boot is started by one object's event. Every other object of the isolate awaits the same promise, both in its own
  boot and in `projectWakes` inside each write transaction.
  - Today `bootApplication` awaits only the module load and runs `boot()`. A boot step that does I/O would make a
    second object's boot wait on the first object's context.
  - The boot's failure path also uses that context: the crash report goes through `state.waitUntil` of the booting
    object.
- **`WorkloadCredential.#pending`** (`packages/app/src/implement/workload.ts`). It is one credential per workload per
  boot, so it is isolate-wide. A token exchange in flight, an IAM binding call started by one object's job, webhook or
  public procedure, is joined by every other caller in the isolate until it settles.
  - `abandon` clears it only when the caller that timed out was the one waiting on it.
  - A joiner in another object, or in a request whose context ended, waits for its own deadline instead of exchanging
    afresh.

## Approach / acceptance

Pick one per site, whichever is simpler there:

- **Per-instance dedupe.** Key the shared promise by the object whose event runs. `objectScope` already carries the
  instance, and `ObjectScope.keys` is the precedent. One object's events still share one call; no other object joins
  it.
- **Bounded joins.** Keep the isolate-wide value, but join a promise only within the current event's context, or race
  it against a bound and start afresh past it. Only a settled value, never an in-flight promise, crosses instances.

Acceptance:

- A test with two objects in one isolate where the first object's exchange or boot step never settles, and the second
  object's event still answers. `cloudflare-runtime-adapter.test.ts` has the pattern for the key set.
- Where a real workerd is available, a repro with a disconnected first request.

## Touch points

`packages/app/src/cloudflare/application.ts` (`attachOnce`, `projectWakes`, `ObjectScope`),
`packages/app/src/implement/workload.ts` (`WorkloadCredential`), and their tests in `packages/app/src/__tests__/`.

<!-- Origin: review round 2 of #590 (the Cloudflare cold start's parallel reads). -->

---
id: 309
title: The page's side of Web Push is tested over stubs of the browser
blocked-by: []
---

# 309 — The page's side of Web Push is tested over stubs of the browser

**Summary.** `@fabrika/app/client`'s push functions (`client/push.ts`, ADR-0088 §10) are covered only by the toggle's
DOM test over a stub of them and by the device check. Their own decisions have no test. Small effort.

## Problem

Nothing tests these decisions:

- `pushState`'s mapping to `unsupported`, `install-first`, `denied`, `off`, `on` and `other`;
- `enablePush`: a fresh subscription in place of another person's, and an older key's replaced with `replace`;
- `enablePush`'s rollback when the record is refused;
- `refreshPush`: a pending replacement gets its key, is dropped on a final 4xx, and is kept on 401, 429, 5xx and a
  network failure;
- `refreshPush`: a subscription that reports no key is left alone.

Bun has no IndexedDB, so the tests need a fake of it beside stubs of `navigator.serviceWorker`, `PushManager`,
`Notification` and `fetch`.

## Approach / acceptance

A test file over those stubs, one case per decision above, in `packages/app/src/__tests__/`.

## Touch points

`packages/app/src/client/push.ts`, a new test file.

<!-- Origin: the review of the notifications control (ADR-0088 §10). -->

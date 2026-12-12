---
id: 308
title: Control's environment keys get lifecycle tests, and an environment's deletion removes their vault rows
blocked-by: []
---

# 308 — Control's environment keys get lifecycle tests, and an environment's deletion removes their vault rows

**Summary.** The keys a deploy hands an environment (token keys, push keys, ops keys) are tested only through their ports,
never through a deploy; and deleting an environment leaves their vault rows behind. Small effort, no user-facing change.

## Problem

- `run-lifecycle.test.ts` deploys only the fixed commit fixture's contract (`contractCommits('app')`), which declares no
  token purpose and no notifications. So no test shows that a deploy hands `FABRIKA_TOKEN_KEYS` or `FABRIKA_PUSH_KEYS`
  for a contract that needs them, that a deploy without a vault refuses such a contract (`reconcileTokenKeys`,
  `reconcilePushKeys` in `run-lifecycle.ts`), or that the run log redacts the handed values (`runLogs.redact`).
- `app_env_token_keys`, `app_env_push_keys` and the ops keys' rows go with their environment (`ON DELETE CASCADE`), but
  the vault rows their `value_ref` points at stay.

## Approach / acceptance

- A notifying contract with a token purpose in the lifecycle test's commit fixtures. One deploy hands both variables
  (the push keys as `<public>:<private>` pairs), and a deploy without `FABRIKA_CONTROL_VAULT_KEY` fails naming the
  vault. The run's log doesn't contain the handed private key or token secret.
- Deleting an environment deletes the vault rows of its keys, in the same operation that deletes the environment;
  a test reads the vault table empty of their labels afterwards.

## Touch points

`packages/control/src/__tests__/run-lifecycle.test.ts` and its commit fixtures; the environment deletion in
`packages/control/src/api/registry/`; `token-keys.ts`, `push-keys.ts`, `ops-key.ts`.

<!-- Origin: the review of the Web Push key slice (ADR-0088 §9). -->

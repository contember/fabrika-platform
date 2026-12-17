---
id: 252
title: A bind can race the deletion of its dev environment
blocked-by: []
---

# 252 — A bind can race the deletion of its dev environment

**Summary.** Deleting a `dev` environment, or its app, is refused while it has a sandbox row. A delete that releases
namespace claims checks that in its own batch, and `insertCreating` takes the coordinate locks of both environments,
so that delete and a bind serialize. A delete of an environment that holds no claim still checks first and deletes in a
separate batch, so a `bind_dev` between them leaves a Box sandbox and a proxy secret that no record names. Small.

## Problem

`deleteAppEnvUseCase` and `deleteAppUseCase` call `assertNoDevSandboxes` (`packages/control/src/api/registry/apps.ts`).
When the environment holds claims, the delete's batch (`deleteAppEnvReleasingClaims` / `deleteAppReleasingClaims` in
`packages/control/src/db/registry.ts`) checks again under the coordinate lock, which `insertCreating` also takes. When
it holds none (`deleteAppEnv` / `deleteApp` without a fence), the batch does not check. `dev_sandboxes` references
`app_envs` with `ON DELETE CASCADE` (`migrations*/0025_dev_sandboxes.sql`). A `bind_dev` whose `creating` row commits
after the check and before that delete takes its lock is deleted by the cascade; its Box sandbox, created next, and its
proxy secret's vault row are then named by nothing, and no maintenance pass finds them. A row that outlived its
environment some other way fails `removeDevSandbox` on every pass, because the removal reaches the Box host through the
environment (`packages/control/src/dev/service.ts`). A Zerops environment acquires claims on registration, so this path
is reached only after its claims were released alone (`namespaces.releaseClaims`).

## Approach / acceptance

Make the check part of the unfenced delete's batch too: delete the environment only where no `dev_sandboxes` row
exists, after the coordinate lock, and answer the sandbox refusal when it does not apply. Test: a bind that inserts a
row between the check and the delete makes the delete fail with the sandbox refusal, and leaves the row
(`postgres-schema.test.ts` has the interleaving for the fenced delete).

The same gap exists for the environment the workspaces belong to: a bind between the check and the delete makes the
delete fail on the `dev_sandboxes` foreign key to `workspaces` instead of the refusal. Nothing is orphaned there; the
batch check covers it too.

## Touch points

- `packages/control/src/api/registry/apps.ts`
- `packages/control/src/api/registry/environments.ts`
- `packages/control/src/db/registry.ts`

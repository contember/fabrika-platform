# Sprint — Git-first hosted Builder (2026-10-05)

**Goal.** Edit an ordinary application through authenticated MCP, deploy two Git
commits into one stable private Zerops preview, and explicitly open a pull request.

**Decision.** [ADR-0052](../decisions/0052-use-git-first-zerops-workspaces.md).
The user approved implementation, independent review, local verification and
coherent commits including related existing work. No push or live deployment.

## Facts re-verified in the working tree

- ✔ `packages/builder-hosted-spike/src/server.ts` unconditionally constructs an
  execution runtime; the Git-first composition must avoid that prerequisite.
- ✔ `packages/builder-hosted-spike/src/bindings.ts` requires data definitions and
  execution coordinates; the new contract must not ask the model for them.
- ✔ `packages/control-contract/src/delivery-publication.ts` requires model files
  and a trusted compiled bundle; normal file authoring needs a distinct contract.
- ✔ `packages/source-zerops/src/mutation-store.ts` already supplies durable
  per-resource exclusion and unknown-effect states; retain that ownership.
- ⚠ Ordinary provider registration/deployment can reapply provisioning documents;
  ready flags alone do not prove an external service has never carried code.
- ⚠ The working tree contains extensive prior uncommitted implementation. Preserve
  historical migrations and unknown effects; include related files deliberately.

## Work units

| Unit                           | Territory                             | Acceptance                                                                              |
| ------------------------------ | ------------------------------------- | --------------------------------------------------------------------------------------- |
| WU0: shared contract           | `control-contract`                    | Strict public/private boundaries, bounded edits and exact SHA identities                |
| WU1: source workspace          | `github-app`, `source-zerops`         | Batched commits, stale-head refusal, durable unknown effect reconciliation, explicit PR |
| WU2: stable provider lifecycle | `provider-zerops`                     | Repeated deployment cannot overwrite a live service with an empty version               |
| WU3: authorized orchestration  | `control`                             | Actor/workspace isolation, ordinary deployment serialization and accurate status        |
| WU4: MCP composition           | `builder-hosted-spike`                | Authenticated create/read/edit/preview/PR flow without compiler or CHECK prerequisites  |
| WU5: ordinary starter          | `examples/git-first-app`              | Runnable Bun/Postgres application with app-owned row authorization                      |
| WU6: integration               | composition, docs and connected tests | Two commits, two deployments to the same preview, explicit PR, failure/restart coverage |

## Sequencing

Freeze WU0 before WU1/WU3/WU4. WU2 and WU5 are independent. Keep write
territories disjoint, then run independent reviews, fix findings and verify the
integrated result. Commit only verified coherent units with explicit paths.

## Verification

Use package typechecks, targeted `bun test --isolate`, dprint and Biome. CPU-heavy
work runs under `cpu-lease`. Local transport doubles must not be described as
live provider or ChatGPT acceptance. Real database checks use actual Postgres.
Historical global baseline includes unavailable-backend failures and unfinished
full test/typecheck runs; record actual new outcomes rather than inheriting claims.

## Scope boundaries

Cloudflare support for the new flow, automatic merge, a custom data language and
live deployment are outside this first variant. Existing installations and
unresolved records remain readable. Retire old code only after replacement and
caller evidence; never erase old migration identities to simplify the new path.

## Run log

- 2026-10-05: architecture and decomposition approved. Baseline patch/status and
  initial Control typecheck captured under `/tmp/opencode/git-first-baseline`.
  Contract, non-destructive provider lifecycle and ordinary template dispatched
  with disjoint write territories.
- 2026-10-05: initial Control and hosted Builder package typechecks passed.
  Source mutation tests passed against an isolated local PostgreSQL container;
  the existing shared test container did not accept the documented test login.
  SQL driver tests passed against the isolated database too.

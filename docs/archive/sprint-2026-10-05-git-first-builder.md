# Sprint — Git-first hosted Builder (2026-10-05)

## OUTCOME — implemented and locally verified

The approved ordinary-application variant is implemented. Independent reviews and
the connected local acceptance witness passed. No push, live deployment or live
ChatGPT acceptance was performed. The starter intentionally uses the monorepo
archive layout, with a clean frozen install and reproducible Bun bundle.

### Commit map

- `b66e4d4`: accepted Git-first architecture.
- `8da8c29`, `167e141`, `cb58e65`: workspace contracts, live heads and bounded PR inputs.
- `09963f8` through `4fbd370`: bounded GitHub reads/writes, base-branch creation,
  monorepo traversal, rename support and preservation of legacy 256-file publication.
- `cdb6b48`, `877fe66`, `f5d2669`: public-JWKS SDK, managed public origin and ordinary application starter.
- `188cafe`, `b4b8cfa`: non-destructive Zerops lifecycle, live evidence and runner fence recovery.
- `b12dea9`, `8fb5e56`, `3dd3893`: Source custody, Control orchestration and standalone MCP Builder.
- `e8e3387`, `572af71`, `a661631`: related existing compatibility dependencies,
  included deliberately so the shared compositions and imports remain complete.

### Verification results

These counts are separate commands, not a deduplicated total:

| Check                                                             | Result                             |
| ----------------------------------------------------------------- | ---------------------------------- |
| Connected MCP → IAM → Control → Source → GitHub → native provider | 1 passed, 619 assertions           |
| GitHub App package                                                | 156 passed                         |
| Source package with PostgreSQL                                    | 528 passed                         |
| Zerops provider package                                           | 624 passed, 37 live-platform skips |
| Targeted Control lifecycle/workspace/registry tests               | 123 passed, 2,899 assertions       |
| Git-first Builder handler and PostgreSQL startup                  | 2 passed, 156 assertions           |
| Application including PostgreSQL ownership/migrations/seed        | 6 passed, 60 assertions            |
| Runner suites                                                     | 81 passed                          |
| Related native runtime/frontdoor checks                           | 200 passed                         |
| Workspace typecheck, root lint and affected-file formatting       | Passed                             |

A fresh archive of committed `a661631` installed successfully with
`bun install --frozen-lockfile`, passed the full workspace typecheck, and passed
the connected workflow, Git-first Builder and PostgreSQL application tests:
**9 tests, 835 assertions**. That check did not depend on untracked working-tree files.

The connected witness uses real application components and SQL, but simulated
external GitHub/Zerops HTTP responses. Service reconstruction retains SQLite;
it does not simulate an operating-system restart. It does not execute the uploaded
application on Zerops or establish live network isolation.

### Remaining repository-wide limitations

- The broad root test run timed out after 240 seconds without a complete result.
  Baseline evidence confirms asynchronous signing-fixture initialization failures
  and missing S3 configuration. These are not a green full-repository gate.
- The full Control run reported 983 passes, 89 failures and two errors, including
  `testIamEnv` initialization and two historical runtime-placement failures.
  The new targeted workspace and recovery tests pass independently.
- Legacy hosted-flow tests still have four failures matching the saved baseline.
  Related production-root tests also retain an unresolved delegation-count
  assertion; running native after Node exposes order-dependent `Bun.build`
  “Unseekable reading file” errors. Those failures were not weakened or hidden.
- The existing Worker boundary assertion still matches `Bun.file` inside generated
  Zerops source text. This was reproduced in the earlier baseline and is not proof
  of an executable Bun dependency in the Worker.

These legacy test concerns remain with the earlier hosted work. They do not replace
the local acceptance scope above. Operational setup and the verification boundary
are documented in [Git-first Builder](../reference/git-first-builder.md).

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

### Connected acceptance scenario

1. Authenticate a real signed OAuth resource token; discover an authorized binding
   and its base SHA before any workspace exists.
2. Create a workspace using a stable operation ID. Repeating the same request
   returns the same workspace; a different input under that ID conflicts.
3. Discover files and read selected bytes from an exact commit, including the
   immutable deployment recipe. Reject foreign workspace access and recipe edits.
4. Apply two successive edit batches, each naming its expected parent. Reject a
   stale sibling edit. Confirm both resulting commits belong to the same branch.
5. Request preview after each commit through ordinary Control runs. Confirm the
   same app/environment/namespace and registered service identity are reused.
   Requested and actually active SHA are distinct observations.
6. A failed or ambiguous remote operation must not create a second remote effect.
   Verify durable replay/reconciliation after reconstructing service instances.
7. Open the PR only by its explicit operation, with the selected head. Repeating
   that operation returns the recorded PR, not a second one.
8. Separately run the actual application with Postgres and signed identity. Verify
   public HTTPS mutation origins over an HTTP upstream, cross-user isolation,
   migration restart/concurrency and seed persistence. Parse the browser script.

External GitHub/Zerops transports can be simulated for local acceptance, but the
MCP, Control, Source, persistence and ordinary provider path must be production
implementations. Unit doubles alone do not satisfy this connected scenario.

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
- 2026-10-05: WU0 gained binding/base-SHA inspection and bounded file discovery
  after independent review identified bootstrap gaps. Protected recipes are
  readable but not writable. Contract witnesses: 14 tests / 539 assertions.
- 2026-10-05: public-JWKS SDK verification and bounded GitHub repository reads
  committed after independent review. Directory traversal supports large
  monorepos without downloading their full recursive tree.
- 2026-10-05: provider recovery review repaired trusted registration updates and
  checkpoint-before-poll ordering. Broad provider tests exposed a pre-existing
  top-level-await fixture initialization failure; synchronous exact descriptor
  initialization restored the full isolated suite (599 pass, 37 live skips).
- 2026-10-05: the starter passed a clean frozen installation and Bun bundle from
  a copied source tree without existing node_modules. Its actual Postgres tests
  and browser-script parsing witness cover app behavior independently of native
  provider transport simulation.
- 2026-10-05: full workspace typecheck and root lint passed after initial
  integration. Source review added real GitHub-client HTTP witnesses for no-op
  edits, renames, moving PR bases, live branch heads and historical reads.
  Distinct-content legacy publication coverage then exposed a bounded-request
  regression at 256 changed files; the GitHub owner is repairing that contract.
- 2026-10-05: the connected MCP/IAM/Control/Source/provider witness reached two
  ordinary preview deployments. Subsequent live-head integration exposed an
  extra read-grant requirement during narrow write delegation. Control recovery,
  separate namespace enforcement and the final connected rerun remain in progress.
- 2026-10-05: final GitHub suite passed 156 tests, including distinct-content
  256-file publication. The full Source suite passed 528 tests with PostgreSQL;
  both packages passed typecheck, formatting and lint. The provider suite passed
  624 tests with 37 explicitly skipped live-platform tests.
- 2026-10-05: the broad root test command reached its 240-second timeout without
  a final suite result. Triage confirmed baseline signing-fixture initialization
  and missing-S3 failures, plus new non-recursive GitHub fixture incompatibilities.
  The repaired legacy Builder source-transport tests passed for both providers;
  four historical hosted-flow failures remain consistent with the saved baseline.
- 2026-10-05: final connected acceptance passed 619 assertions after explicit
  duplicate-delivery coverage. Control passed 123 targeted tests with both SQL
  backends. Runner-owned late terminal evidence now resolves its matching fence
  without rewriting an earlier inferred failure; independent review accepted it.
- 2026-10-05: committed-source archive verification passed frozen installation,
  full typecheck and all nine new-variant/application acceptance tests. Implementation
  work is closed locally; live acceptance and the broader legacy test limitations
  remain explicitly outside this result.

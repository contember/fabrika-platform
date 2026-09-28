> **OUTCOME — shipped 2026-09-28 on branch `sprint/local-hardening`, not yet merged.** All seven work
> units landed, each after an independent review and a leader-run gate. Commit map: WU2 → 4179dbe,
> WU3 → 6312e80 (+ bf9a9cf test isolation fix), WU1 → 3eac6ad, WU6 → 2c0e694, WU4/88 → 04d01cd,
> WU4/89 → cc22f19, WU7 → 817669d, WU5 → aa1c63d. Verification: `bun run typecheck`, `bun run lint`,
> `bun run format:check`, and `bun run test` with `FABRIKA_TEST_POSTGRES_URL` set (3385 + 310 + 164
> pass, 0 fail, 46 skip for S3 and live Zerops); `bun run local:reset && bun run local:smoke` passed
> with a webhook-triggered keyed run on the fixture commit. Backlog closed: 57, 78, 79, 80, 81, 82, 84,
> 88. Rescoped: 89 (keyed container name shipped; residual recorded). New: 92, 93, 94. Deferred: see the
> run log.

# Sprint — Close the locally testable backlog (2026-09-28)

**Goal.** Close nine backlog items whose witness runs entirely on this machine: unit tests, the fake
Zerops API and the local Docker stack.

**Theme.** Each item is a small defect or missing seam with a known fix. None needs a live account.
The sprint runs on branch `sprint/local-hardening` in its own worktree. It must not touch the files
of the in-flight [Zerops production readiness](sprint-2026-09-23-zerops-production-readiness.md)
sprint: `provider-zerops/src/{control,manifest,compile,descriptor,provider}.ts` and
`operations/src/{health.ts,node/}`.

## Refs re-verified at HEAD (2026-09-28)

Baseline: `4bb81292780b36115e5e6352b53be250de2d7a99`.

- ✔ IAM takes `X-Request-Id`, then `cf-ray`, with no bound — `packages/iam/src/request-id.ts:10`.
  Callers: `app.ts:54`, `auth/password.ts:160`, `auth/sessions.ts:65`, `admin/router.ts:59`.
- ✔ `PrincipalIdInput` keys on `id`; `CreateGrantRequest`, `ApiKeyIdInput` and `ListSessionsInput`
  key on `principalId` — `packages/iam-contract/src/index.ts:338`.
- ✔ The catalog lock takes a 5-minute TTL — `packages/control/src/operations-catalog.ts:17`. SIGTERM
  is handled in `packages/control/src/node/server.ts`.
- ✔ `RunnerContainer.armBackstop` and `backstopCheck` take their arguments unchecked —
  `packages/runner-cloudflare/src/RunnerContainer.ts:64,69`.
- ✔ The namespace RPC has no update verb — `packages/control-contract/src/rpc.ts`.
- ⚠ The local stack has a fixed compose project name (`fabrika-local`) and fixed ports —
  `packages/local-stack/src/compose.ts:14`. A stack from this worktree replaces the main worktree's
  stack. Only the leader runs it, after confirmation.

## Work units

### WU1 — One principal key and an idempotent grant (S; backlog 80, 82)

- **Problem.** See backlog 80 and 82.
- **Scope.** Every admin-RPC procedure that names a principal takes `principalId`. Change
  `PrincipalIdInput` and move every caller in the same change. Remove the hiding comment in
  `installation-init/src/admin.ts`. A duplicate cross-app grant answers 409, not 500.
- **Acceptance / witness.** A test asserts the key across the whole contract, not per procedure. An
  IAM test creates the same grant twice and asserts 409. The admin contract test asserts the new
  status. The version note is a changeset or CHANGELOG entry, whichever the repo uses.
- **Touch points.** `packages/iam-contract/`, `packages/iam/src/admin/`, `packages/iam-ui/`,
  `packages/installation-init/src/admin.ts`,
  `packages/installation-zerops/src/__tests__/admin-contract.test.ts`, and their tests.

### WU2 — IAM chooses its own correlation id (S; backlog 57)

- **Problem.** See backlog 57.
- **Scope.** The composition root names the trusted correlation header, the same pattern as
  `client-address.ts`. Cloudflare trusts `cf-ray`, never `X-Request-Id`. Node trusts the header the
  proxy overwrites. Any accepted value has a length cap and a character allowlist. Anything else is
  replaced by a generated id. Check control and operations for the same pattern and report it; do
  not change them.
- **Acceptance / witness.** Tests on both compositions: a caller-supplied `X-Request-Id` on Cloudflare
  does not reach the audit record; an overlong or disallowed value on Node is replaced.
- **Touch points.** `packages/iam/src/request-id.ts`, its callers in `packages/iam/src/{app.ts,auth/,admin/router.ts}`,
  the two roots `packages/iam/src/index.ts` and `packages/iam/src/node/server.ts`, and their tests.

### WU3 — A dead flush holder does not block the catalog (S; backlog 84)

- **Decision.** Release the lease on SIGTERM, and shorten the catalog lock TTL to the upper bound of
  one flush. No change to the `deploy_locks` port.
- **Verify first.** What bounds one flush today (request timeout, handoff passes). The TTL must stay
  above that bound, or a live holder loses the lease.
- **Acceptance / witness.** Extend `operations-catalog-window.test.ts`: the replay after a dead holder
  delivers the pending revision within the new TTL. A test that a SIGTERM during a flush releases
  the lease.
- **Touch points.** `packages/control/src/operations-catalog.ts`, `packages/control/src/node/server.ts`,
  their tests.

### WU4 — The Cloudflare runner hand-off survives a self-deploy (M; backlog 88, 89)

- **Decisions.** 88: persist the reconcile on the `runs` row (a column, both migration dialects).
  Control applies it on the RPC return and from the maintenance sweep, and marks it applied. 89:
  every externally callable `RunnerContainer` method takes a handle `HMAC(runId, FABRIKA_RUNNER_KEY)`
  and verifies it before any container work.
- **Acceptance / witness.** 88: a run that finishes with a reconcile while no `deploy` awaits it is
  reconciled by the next sweep, exactly once. 89: calls to `armBackstop`, `backstopCheck` and
  `containerFetch` without a valid handle are refused before any container work.
- **Touch points.** `packages/runner-cloudflare/`, `packages/runner-contract/`,
  `packages/control/src/{platform-cf.ts,run-lifecycle.ts}`, the runs table code under
  `packages/control/src/db/`, `packages/control/migrations*/`,
  `packages/provider-cloudflare/src/control.ts`, and their tests.

### WU5 — A namespace's profile can change (M; backlog 79)

- **Decision.** The PostgreSQL profile is mutable; the type is not. A new `namespaces.update` verb
  changes the profile through the Zerops autoscaling endpoint, because Zerops ignores a changed
  profile on re-import. A type change is refused with an error that names the supported path.
- **Acceptance / witness.** Through the public RPC alone, a namespace created on the ADR-0038 defaults
  moves to `oltp-production`, and a type change is refused. A test drives this end to end against the
  fake Zerops API. `validateService` distinguishes a disagreeing live service from the change in
  progress.
- **Touch points.** `packages/control-contract/src/rpc.ts`, `packages/control/src/{api/namespaces.ts,control-rpc.ts,db/registry*.ts}`,
  `packages/provider-contract/`, `packages/provider-zerops/src/namespace.ts`, the fake Zerops API,
  `packages/dashboard/`. No CLI verb in this sprint (WU6 owns `packages/cli/`).

### WU6 — Register a Zerops app in one command (S–M; backlog 78)

- **Scope.** As backlog 78. The command reuses the provider compiler and the existing Control
  registration request. No new Control endpoint and no intermediate file.
- **Acceptance / witness.** As backlog 78, including byte-for-byte request equality with registering
  the same manifest from disk.
- **Touch points.** `packages/cli/src/`, `packages/provider-zerops/src/cli.ts`, their tests, CLI usage
  docs. It must not edit the files the other sprint owns; if the compiler needs a change there, the
  unit reports blocked.

### WU7 — A private keyed deploy in the local stack (M; backlog 81)

- **Decision.** Option 1: a GitHub API double in `compose.yaml` and a composition-only seam in
  `createSourceRuntime`. `source-zerops/src/__tests__/config.test.ts` keeps asserting that no
  environment variable moves the production origins.
- **Acceptance / witness.** Unit and integration tests of the double and the seam. The leader then
  runs `bun run local:smoke`: `notes` registers against a fixture connection, a signed push to the
  scoped route answers 200 with exactly one triggered run, and the run succeeds through the keyed
  resolve. `docs/reference/local-development.md` states what the stack covers.
- **Touch points.** `packages/local-stack/`, `packages/source-zerops/src/{config.ts,runtime seam}`,
  a new double under `packages/local-stack/`, `docs/reference/local-development.md`.

## Out of scope (explicit)

- A CLI verb for `namespaces.update` (WU5). The CLI belongs to WU6 in this sprint.
- Backlog 87 (claim release policy), 85 (cron log collection), 22, 71, 91 — they need a decision or
  are too large.
- A configurable compose project name for the local stack.

## Decisions

Made by the user on 2026-09-28: 80 → `principalId`; 89 → HMAC handle; 84 → SIGTERM release plus a
shorter TTL; 79 → profile mutable, type immutable. 81 → the GitHub double, because the sprint's theme
is a local witness.

## Sequencing

All territories are disjoint. Wave 1: WU1, WU2, WU3, WU4. Wave 2: WU5, WU6, WU7. Each unit gets an
independent review, then a leader-verified commit on `sprint/local-hardening`. Merging into `main` is
a separate decision.

## Run log

- 2026-09-28: Worktree `../fabrika-platform-local-hardening` created at the baseline.
- 2026-09-28: Decisions made during the run: 89 cannot gate every DO method on `@cloudflare/containers`'
  `Container` (RPC reaches TypeScript-private methods; the base class calls its own public ones), so the
  user chose option (b), a keyed instance name, plus an instance check in the backstop methods → backlog
  89 residual. 88 moved from at-most-once to at-least-once (IAM `putAppSchema` is a full-state PUT). 79
  runs synchronously in the request, claims the row with the namespace lease and a `failed` marker
  (a new state would need a D1 table rebuild behind the CHECK constraint), and treats the marker as
  usable for deploys and proxy republish. `ZeropsApi` gained a required `configureAutoscaling`.
- 2026-09-28: `local:smoke` was already broken at the baseline in three places: it called control REST
  routes removed by the typed-RPC move, the Zerops emulator had no app-version upload lifecycle, and the
  cheap `notes` app no longer compiled against `examples/zerops-app/zerops.yaml`. WU7 fixed all three.
- 2026-09-28: Found and recorded: backlog 92 (`@fabrika/auth` trusts a caller's `cf-ray` on Zerops),
  93 (stuck Cloudflare runs are never swept), 94 (two IAM reconciles of one app can land out of order).
- 2026-09-28: Deferred, not recorded as items (small): the Node IAM root spells `X-Request-Id` instead of
  sharing proxy-core's constant; `HttpOperationsService` drops the caller's `Request.signal`; the three
  smaller findings in the former backlog 84 text (no final `getState` after the last handoff pass, the
  relay-log line, a skipped `markApplied` row with no log); the emulator does not model the unpacker's
  `BUILD_FAILED` for an archive without directory entries (the platform-facts row says so); assigning an
  app environment to a namespace under update is refused until the update completes; the Zerops SIGTERM
  grace period and the autoscaling read-back timing are unverified live.
- 2026-09-28: Merge note: the main worktree's other sprint is changing `deploy_locks` and
  `control/src/__tests__/operations-catalog.test.ts`; expect conflicts around WU3 and in
  `docs/INDEX.md`, `docs/backlog/README.md` and `provider-zerops` test fakes when rebasing.

# Git-first workspaces

The Node composition enables Git workspaces when
`FABRIKA_CONTROL_GIT_WORKSPACE_NAMESPACES` contains a nonempty JSON string array of
approved namespace IDs. Each workspace gets its own existing, ready Zerops
namespace/project/network with app, database and proxy. Each namespace must be
exclusive to that binding's app and can be claimed by only one workspace. Configure
`FABRIKA_ZEROPS_SOURCE_URL` and `FABRIKA_ZEROPS_SOURCE_RPC_KEY` for the private Source
service. `src/node/source-connection.ts` instantiates
`HttpGitWorkspaceSourceClient({ baseUrl, rpcKey })` and attaches it to
`sourceConnection.gitWorkspaces`; the public RPC never receives these credentials.

Apply all three new migrations for the selected backend before starting Control:

- SQLite: `0029_run_effect_fences.sql`, `0030_git_workspaces.sql`, `0031_workspace_recovery.sql`.
- Postgres: `0025_run_effect_fences.sql`, `0026_git_workspaces.sql`, `0027_workspace_recovery.sql`.

Each approved builder connection receipt allocates at most one workspace. Its
registered app/environment must be in an allowlisted exclusive namespace and have an
explicit HTTPS public origin. Different workspaces require different approved
bindings, app/environment coordinates, and dedicated namespaces. The registry registration digest pins
the recipe, target, source, namespace and public origin. Registry drift is a
conflict, not permission to silently move an existing workspace.

The authenticated user must own the receipt. Each operation requires its
coordinate-scoped IAM action: `source.workspace.read` for reads,
`source.workspace.write` for workspace creation and edits, `deploy.trigger` for
previews, or `source.pull-request.create` for an explicitly requested PR. Internal
live-head preconditions use that mutation's authority without requiring a read grant.
OAuth/delegation attribution is recorded with every operation. Preview admission
requires a refreshable downstream delegation, not a direct OAuth grant. Production queued
previews also use the existing `DELIVERY_ACTOR_AUTHORIZER` refresh port before
provider effects; configure the existing Delivery actor-refresh composition.

## Public contract

The router implements `GitWorkspaceControlRpcContract` from
`@fabrika/control-contract`, including `binding`, `list`, `create`, `get`,
`listFiles`, `readFiles`, `edit`, `preview`, `pullRequest`, and `operation`.
`binding` discovers the base SHA before `create`. Control derives
`refs/heads/workspaces/<workspaceId>`; clients cannot select infrastructure or
working branches. Source owns all Git reads and mutations through the shared
`GitWorkspaceSourcePort`. Public `get` observes the live Git head. Historical file
reads use Source's ancestry check; the cached SQL head is not a read allowlist.

Control stores workspace metadata, registration digests, operation input hashes,
immutable actor/binding authority, and receipts. It stores no source tree or edit
contents. Source completion and the cached head update share one atomic terminal
compare-and-swap. Late observers cannot downgrade a receipt or overwrite a later
head. An unresolved Source operation blocks successor mutations. Polling
`operation` asks Source to reconcile the original receipt; repeating a mutation
never blindly repeats an unknown effect.

A fresh read-only observer delegation may inspect an older operation when its
principal, calling application and approved coordinates still match. Control
checks the observer's current read grant, then supplies Source with the original
saved mutation authority for status reconciliation. The observer cannot submit
edits or replace the operation's immutable actor identity.

Preview reserves the immutable SHA, original authority and generated run ID before
creating and enqueuing an ordinary exact-SHA run. Status recovery uses those
original values after a crash at reservation, run creation, receipt persistence
or queue delivery. Re-enqueueing a still-pending run is safe. Existing `runs.get`,
`runs.log`, and `runs.tail` expose its status and logs. A repeated preview operation
can safely re-enqueue a still-pending run. A different operation creates another
run in the same stable environment. Status calls the provider's read-only
`observeDeployment({ app, environment, signal })` capability. Control matches its
live external version ID to a pinned run with the same app, environment, working
branch and registration digest. Only that match supplies `activeSha` and
`versionId`; an ordinary succeeded run alone does not prove what is active. An
older known version can remain active when a replacement fails. Unknown versions
and unavailable provider observations produce no asserted active SHA/version.

`FABRIKA_APP_ORIGIN` is injected from the stored `app_envs.public_origin` as a
platform-managed variable, or removed when absent. Application variables and
secrets cannot override it.

## Unknown deployment effects

Before any ordinary provider deploy, Control inserts a durable per-app/environment
effect fence. A thrown transport error, missing remote operation ID, expired
lease, stale-run sweep, or process restart does not discharge it. Successor runs
remain pending/deferred. A provider terminal response or terminal reconciliation
discharges the fence atomically with the terminal transition. When mutation
authority expires, reconciliation calls only the provider's read-only `observeRun`
capability. Affirmative terminal evidence permits a failed `authority-expired`
outcome and fence discharge; it never claims incomplete schema work succeeded.
Cloudflare runner-owned confirmed completion atomically writes terminal status
and clears its matching fence. Control does not infer quiescence from a local
terminal status. Terminal rows still holding fences require affirmative observation before
recovery. An unknown operation without an external ID requires
operator investigation; there is no timeout-based automatic retry or public
force-unlock operation.

## Verification

`src/__tests__/git-workspaces.test.ts` runs the same metadata, immutable-operation,
uncertain-source and unknown-deploy witnesses against real SQLite and, with
`FABRIKA_TEST_POSTGRES_URL`, real Postgres. Run with `bun test --isolate` under a CPU
lease. Source HTTP/GitHub and real remote deployment connectivity require the
corresponding Source/provider integration tests; these repository tests do not
claim a live cloud deployment.

# Deployment gates: how a change reaches production

What a deploy of an application must pass before it serves traffic, and who or what approves it. Each gate says what it
checks, where, and what happens on failure. The runtime side is in [`security-runtime.md`](security-runtime.md); the
deploy flow itself is in [`overview.md`](overview.md#how-a-deploy-works). What follows from both for an organization
that runs its applications on fabrika is in [`security-guarantees.md`](security-guarantees.md).

Markers: **Built**: the code does it at this commit. **Decided, not built**: an ADR, spec or backlog item decides it,
and the code does not do it yet. **Known gap**: a backlog item names a hole in what is built.

Every gate below runs in Control or in the provider's deploy. None of them is a setting of the repository host.

## The deploy path

```mermaid
flowchart TD
    T[Trigger: signed push webhook, public-repo poll, or manual deploy] --> R[Run recorded as pending]
    R --> L[Lease on the app environment, then the namespace]
    L --> S[Resolve the ref to one exact commit]
    S --> A[Read the access snapshot statically:<br/>contract, tables, migrations]
    A -->|refused| F[Run fails, nothing deployed]
    A --> C{Change needs closer review<br/>and environment is protected?}
    C -->|yes| W[awaiting_approval] -->|a person with access.approve| C2[Classify again]
    C2 --> P
    C -->|no| P[Publish the snapshot: compare-and-swap]
    P --> D[Provider deploy: exposure check, backup before a data-changing migration,<br/>build with tests, tsc, fabrika-check]
    D -->|a step fails| G[Run fails; what earlier steps changed stays, nothing rolls back]
    D --> H[Zerops readiness check] --> I[IAM schema written from the approved snapshot] --> OK[succeeded]
    I -->|IAM refuses or fails| G
```

## Gates, in order

| #  | Gate                                              | Checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Where                                                                                                                                                                                                                                                                                                 | On failure                                                                     | Status                              |
| -- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------- |
| 1  | Push webhook                                      | HMAC `X-Hub-Signature-256` with that GitHub connection's own secret, constant time; installation and repository owner match; only `push`, never a deletion                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | [`push-event.ts`](../../packages/control/src/github/triggers/push-event.ts), [`webhook.ts`](../../packages/control/src/github/triggers/webhook.ts)                                                                                                                                                    | 401, no run                                                                    | Built                               |
| 2  | Trigger ref                                       | Exact full ref or a `*` glob; a ref under `refs/heads/fabrika/` (MCP workspaces) is refused and never matched                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | [`ref-match.ts`](../../packages/control/src/ref-match.ts)                                                                                                                                                                                                                                             | 400 on write; no run                                                           | Built                               |
| 3  | Manual deploy                                     | `deploy.trigger` at the coordinates (roles `deployer`, `operator`, `admin`). On a protected environment a person in the console (a user principal on a request without `Authorization`) names a full ref or a 40-hex commit. Any bearer, a person's own `px_` key included, asks under `deploy-request`: `person` takes a 40-hex commit, merged into the trigger ref by default, and parks the run for a person; `off` deploys it; `refuse` answers 403. A workspace ref is refused to everyone                                                                                                                                                              | [`api/runs.ts`](../../packages/control/src/api/runs.ts), [`approval/human.ts`](../../packages/control/src/approval/human.ts), [`fabrika.schema.ts`](../../packages/control/fabrika.schema.ts)                                                                                                         | 404 without the action; 403/400; re-checked at start, run fails                | Built                               |
| 4  | Writes of a protected environment by a non-person | A bearer's secret, variable, data and registry write (every field of `apps.update` and `apps.environments.put`) meets the environment's mode for its category: `off` applies it, `person` stores it as an approval request and does not apply it, `refuse` refuses it. On an environment that starts protected but does not exist yet (`prod`, or one deleted while protected) its creation waits as a request judged by the protection it starts with; any other bearer's write there is refused. A registration whose environment starts protected always waits as a request, and every registration of a bearer that may only ask (`access.request`) does | [`approval/requests/route.ts`](../../packages/control/src/approval/requests/route.ts) (`gateDirectWrite`), [`approval/human.ts`](../../packages/control/src/approval/human.ts) (`requirePersonTo*`)                                                                                                   | 409 `approval_requested` with the link; 403                                    | Built                               |
| 5  | Lease and supersede                               | One run per app environment at a time; a run older than one that already succeeded never starts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | [`lease.ts`](../../packages/control/src/lease.ts), [`run-lifecycle.ts`](../../packages/control/src/run-lifecycle.ts)                                                                                                                                                                                  | Deferred and re-queued; superseded runs fail                                   | Built                               |
| 6  | Preconditions                                     | Environment open (no data operation running), namespace resource claims held, every declared secret has a value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | [`run-lifecycle.ts`](../../packages/control/src/run-lifecycle.ts) (`assertDeclaredSecretsSet`)                                                                                                                                                                                                        | Run fails                                                                      | Built                               |
| 7  | Exact commit                                      | The ref resolves to one commit. On Cloudflare the runner fetches that commit, detaches HEAD and compares before any install, with no mutable-ref fallback; a pushed branch that moved on is refused. On Zerops Control streams that commit's archive and re-checks the `zerops.yaml` digest                                                                                                                                                                                                                                                                                                                                                                  | [`run-lifecycle.ts`](../../packages/control/src/run-lifecycle.ts), [`runner.ts`](../../packages/runner-container/src/runner.ts), [ADR-0048](../decisions/0048-bind-cloudflare-delivery-to-the-recorded-commit.md), [ADR-0043](../decisions/0043-validate-and-render-one-zerops-descriptor-meaning.md) | Run fails                                                                      | Built                               |
| 8  | Source archive (Zerops)                           | Regular files only: symlinks, `.gitmodules` and other entries refused; at most 50,000 entries and 512 MiB. Control executes no repository code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | [`source/archive.ts`](../../packages/control/src/github/source/archive.ts)                                                                                                                                                                                                                            | `archive_rejected`, run fails                                                  | Built                               |
| 9  | Contract required                                 | A commit without `fabrika.contract.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | [`approval/read.ts`](../../packages/control/src/approval/read.ts), [`approval/publish.ts`](../../packages/control/src/approval/publish.ts)                                                                                                                                                            | `ContractMissing`, run fails before any provider call                          | Built                               |
| 10 | Framework window                                  | The `@fabrika/app` release pinned in the application's `bun.lock` is one this platform release serves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | [`approval/readers.ts`](../../packages/control/src/approval/readers.ts), [ADR-0062](../decisions/0062-a-platform-release-serves-older-framework-releases.md)                                                                                                                                          | `FrameworkReleaseRefused`, run fails                                           | Built                               |
| 11 | Static snapshot and migrations                    | The contract is read by the static reader, which executes nothing. A migration file an earlier succeeded run applied must not change; a statement the runner's classifier refuses fails                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | [`approval/read.ts`](../../packages/control/src/approval/read.ts)                                                                                                                                                                                                                                     | `AppliedMigrationsChanged` or `migrations-refused`, run fails before the build | Built                               |
| 12 | Refusals no approval overrides                    | Connector edges that would break a consumer, mounts promised `backward` compatibility, relation fields an older framework would ignore, the provider's placement check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | [`approval/publish.ts`](../../packages/control/src/approval/publish.ts), [`approval/enforcement.ts`](../../packages/control/src/approval/enforcement.ts)                                                                                                                                              | Run fails                                                                      | Built                               |
| 13 | Access approval                                   | See [below](#who-approves)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | [`approval/`](../../packages/control/src/approval/)                                                                                                                                                                                                                                                   | `awaiting_approval`, nothing published                                         | Built                               |
| 14 | Publication                                       | Compare-and-swap on the environment's generation and protection revision, under the lease; a lost swap classifies again (3 attempts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | [`approval/publish.ts`](../../packages/control/src/approval/publish.ts)                                                                                                                                                                                                                               | Run fails                                                                      | Built                               |
| 15 | Reserved names                                    | An authored variable or secret under, or referencing, a framework variable name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | [`run-lifecycle.ts`](../../packages/control/src/run-lifecycle.ts), [`managed-env.ts`](../../packages/provider-zerops/src/managed-env.ts)                                                                                                                                                              | Run fails                                                                      | Built                               |
| 16 | Exposure (Zerops)                                 | Every service reads back without subdomain access; every bucket is one the platform created. Refused at deploy; between deploys Control's maintenance pass reads the same back and alerts on a change                                                                                                                                                                                                                                                                                                                                                                                                                                                        | [`provider-zerops/src/exposure.ts`](../../packages/provider-zerops/src/exposure.ts) (`readExposure`), [`control/src/exposure-watch.ts`](../../packages/control/src/exposure-watch.ts)                                                                                                                 | Operations alert, run fails; between deploys an Operations alert only          | Built                               |
| 17 | Backup before data-changing migrations            | A migration that deletes, overwrites or may change stored data runs only after a backup is stored. Zerops: a `backup-database` step. Cloudflare: a `migrate` data operation (restrict, backup, verify, deploy, migrate, open); without the barrier the run is refused, unless no deploy of the environment succeeded and the provider confirms that it holds nothing of it                                                                                                                                                                                                                                                                                   | [`provider-zerops/src/plan.ts`](../../packages/provider-zerops/src/plan.ts), [`run-lifecycle.ts`](../../packages/control/src/run-lifecycle.ts), [ADR-0050](../decisions/0050-approved-access.md), [ADR-0070](../decisions/0070-data-protection-of-an-application-environment-on-cloudflare.md)        | Run fails, nothing deployed                                                    | Built (not for `dev`)               |
| 18 | Build checks                                      | The application's own tests, then a clean reinstall, `tsc`, `fabrika-check` at the approved checker release, and the schema check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | [`build-recipe.ts`](../../packages/app/src/build-recipe.ts), [`provider-zerops/src/execution.ts`](../../packages/provider-zerops/src/execution.ts), [`provider-cloudflare/src/plan.ts`](../../packages/provider-cloudflare/src/plan.ts)                                                               | Build fails, run fails                                                         | Built                               |
| 19 | Readiness (Zerops)                                | The contract's health endpoint answers within 180 s before Zerops activates the version                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | [`provider-zerops/src/execution.ts`](../../packages/provider-zerops/src/execution.ts)                                                                                                                                                                                                                 | Version not activated, run fails                                               | Built; Cloudflare has no equivalent |
| 20 | IAM schema                                        | Written from the approved snapshot, never from the build artifact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | [`run-lifecycle.ts`](../../packages/control/src/run-lifecycle.ts) (`applyApprovedSchema`)                                                                                                                                                                                                             | Run fails; the new version is already live                                     | Built                               |

A Cloudflare service container is written by the platform alone, from the approved contract: its image pinned by
digest from Docker Hub, a private ECR or Artifact Registry, its name `<prefix><env>-<app>-service`. Control refuses a
contract that declares one for a provider that runs none, or on a pin below the services gate, before the clone; the
deployer refuses it again, and its bounds admit only the containers entry the contract derives. Before any upload
`provision-resources` refuses a container application of that name that another Durable Object namespace holds, and a
pin below the gate over a Worker that already carries the service's migration. After the Workers deploy, a contract
that declares no service deletes its own container application
([`service-ownership.ts`](../../packages/provider-cloudflare/src/service-ownership.ts),
[ADR-0097](../decisions/0097-an-application-calls-a-private-service-container-the-platform-owns.md)).

**Gate 17 on a new environment: an empty one deploys at once, any other takes two steps.** On Cloudflare Control backs
up an environment before a migration that may change stored data only through the version running, once that version
holds the backup barrier. A first deploy has no such version. Right before Control would refuse it, under the run's
lease, Control checks that no deploy of the environment succeeded before and asks the provider what it still holds of
the environment. Only the answer that nothing exists lets the migration run without a restore point, and the run log says
so. A new registration proves nothing by itself: deleting an application deletes its runs in Control and leaves its
Worker and its data at the provider.

What the Cloudflare check reads
([`environment-remains.ts`](../../packages/provider-cloudflare/src/environment-remains.ts)), with the name prefix of the
installation:

| What an environment can have                              | How it is found                                                                                                |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| The application Worker and its proxy                      | `<env>-<app>` and `<env>-<app>-proxy`, read by name, whoever owns them                                         |
| The application's database (its Durable Object)           | Every Durable Object namespace of a Worker named `<env>-<app>` or `<env>-<app>-…`                              |
| The files bucket, a relocated one included                | Every R2 bucket under the same names                                                                           |
| D1 databases, KV namespaces, queues the application added | Every one under the same names                                                                                 |
| An application database it could take over                | Every `FabrikaApplication` namespace of a Worker `<env>-…` that no other registered application is named after |
| Any of these, or a Worker, under a name outside its own   | The environment's record in the deploy state (`<app>-state` and a custom one), which outlives them             |

A name that belongs to another registered application (`<env>-<app>-api` of `<app>-api`) does not count; the deploy
refuses to touch it. An application's config may author its Worker's name, which Control does not know. A deploy refuses
a Worker of that name that belongs to another application, but takes over one that a deleted environment of the same
application left, and one that carries no application id yet
([provider-bundles.md](./provider-bundles.md)). So an application database counts for every new
application of the environment when no other registered application is named after its Worker: one a deleted application
left, one a registered application holds under an authored name, or, in an account shared without a name prefix, another
installation's. Such a Worker may be in use, so deploy in two steps; delete it only after confirming that no application
runs on it. A private service's container is not looked for: it stores nothing, and the deploy refuses one that another
Worker left.

The run is refused, as before, when any of these exists, when a read fails, is refused, does not parse or takes over 60
seconds in all, and on a provider without the check. The refusal names what was found, or why the provider could not
tell. A first deploy that failed after it provisioned leaves a Worker and a deploy state, so its retry is refused too.
The same refusal meets the first deploy of an existing environment that installs the barrier: after its pin is raised to a release that
holds it, or after it gets a domain. Deploy a version without that migration first, which installs the barrier; then
deploy the version with it, which Control migrates behind a restore point: the bookmark the new version records, or a
backup on a release that records none. A restore's and a relocation's deploys never ask the provider: they are refused
with a message of their own.

Gate 18 guards against mistakes, not a hostile build: the authored `pipeline.build` and the application's tests run
before it in the same build. On Cloudflare that build runs in the runner's build sandbox, as its own user with no
credential, no secret and no network after the install, and the deploy that holds the account token runs none of its
code ([ADR-0086](../decisions/0086-a-cloudflare-deploy-builds-without-credentials-and-deploys-without-repository-code.md)).
The build has no database, so a Postgres-backed application test skips there
([backlog 232](../backlog/232-the-platform-build-runs-no-postgres-backed-test.md)).

## Who approves

Control reads each run's access snapshot and classifies it against the environment's published one
([ADR-0050](../decisions/0050-approved-access.md), [`approval/diff.ts`](../../packages/control/src/approval/diff.ts)). A
line **needs closer review** when the change steps off the paved road, for example: a new or widened `sql`, `unscoped`,
`connect` or link-issuing site, a contract that leaves the staged kit, an added or changed access view, database code
in a migration, or a migration statement not known to keep every stored value. A new service container, a changed
service image digest, size or instance cap is a line of the `service` reason, whose only mode on a protected
environment is `person`; a new service egress origin and a site that newly calls a service are `off-road` lines
([ADR-0097](../decisions/0097-an-application-calls-a-private-service-container-the-platform-owns.md)).

- **Only a protected environment waits.** `prod` is protected by default; staging and `dev` are not, and `dev` cannot
  be. By default a closer-review line, a role opened to externals, an endpoint anyone opens, a new CSP origin or a page
  capability (the camera, WebAssembly) on a protected environment parks the run in `awaiting_approval` (the
  environment can choose otherwise, [ADR-0083](../decisions/0083-an-environment-chooses-what-waits-for-approval.md)).
  Any other change, a plain widening included, publishes at once.
- **Only a person approves.** `approvals.complete` needs `access.approve` at the coordinates, which lies outside
  `deploy.*`, so of the built-in roles only `admin` holds it. The caller must be a user principal on a console session:
  a key, a service principal, an OAuth or MCP token, a share link and a request with `Authorization` are refused
  ([`approval/human.ts`](../../packages/control/src/approval/human.ts) `requireHumanApprover`,
  [`approval/api.ts`](../../packages/control/src/approval/api.ts)). The proxy's `Sec-Fetch-Site` check admits the
  request from the console itself.
- **An approval is bound to one change.** It records the candidate's and the baseline's digests, so a different
  candidate or a moved baseline needs a new one. The approver sees the change, the endpoint surface and the access by
  role ([`approval/surface.ts`](../../packages/control/src/approval/surface.ts),
  [`approval/access-map.ts`](../../packages/control/src/approval/access-map.ts)).
- **Turning approval off** is `apps.environments.protect` under the same rule, in the console only, and approves no
  parked run.
- **A rollback is a new deploy** of an older commit, classified like any other
  ([ADR-0050 §6](../decisions/0050-approved-access.md#6-a-rollback-is-a-new-deploy)).

What approval does not cover:

- **A widening on the paved road.** A role that gains a declared action, a role opened to external people, a CSP
  that allows another origin, or a signed-in SPA that becomes public is a widening without closer review, and publishes
  at once even on a protected environment ([`approval/diff.ts`](../../packages/control/src/approval/diff.ts)). A
  procedure that becomes public does need closer review.
- **Configuration.** Variables (`app.manage`), secrets (`secret.manage`), an environment's domain and its cross-origin
  list are not access changes: whoever holds the action writes them without approval, at the application's scope (not
  per environment), except that a bearer's write on a protected environment meets the environment's mode for its
  category (gate 4). A Zerops secret is written to the live service at once; the rest reaches the environment at its
  next deploy; on Zerops a domain or cross-origin change also republishes the namespace proxy at once. Of the built-in
  roles only `admin` holds these actions, and a builder key may hold `app.manage`
  ([`control-rpc.ts`](../../packages/control/src/control-rpc.ts),
  [`fabrika.schema.ts`](../../packages/control/fabrika.schema.ts)). On a protected environment a bearer's write of a
  domain, as of a trigger ref, waits in a request under `registry: person`, clearing it included
  ([`approval/requests/route.ts`](../../packages/control/src/approval/requests/route.ts)). Control presents an
  environment's ops key only at the domain a provider deployed it to, so a domain no deploy reached receives none
  ([`ops-key.ts`](../../packages/control/src/ops-key.ts)).
- **What reaches a model.** Whether an environment serves its MCP tools is no access change either: a person signed in to
  the console sets it with a global `access.approve`, or confirms an agent's request for it
  ([`kinds/tools.ts`](../../packages/control/src/approval/requests/kinds/tools.ts)), whose page names each tool, and no key
  or agent can
  ([`api/registry/mcp.ts`](../../packages/control/src/api/registry/mcp.ts),
  [ADR-0109](../decisions/0109-declared-procedures-are-mcp-tools-the-proxy-serves.md)).
- **Which commit.** A manual deploy of a protected environment, a person's included, deploys only a commit reachable
  from the trigger branch or tag, or from the default branch when the trigger ref is a pattern or absent. Once the
  provider resolved the commit, and before anything publishes, Control asks GitHub's compare through the connection's
  token where one reads the repository, and fails the run when it cannot show it, a source error included
  ([`approval/request.ts`](../../packages/control/src/approval/request.ts) `assertManualCommitReachable`, on every
  provider). A request (a non-person's run that parks for a person) under `deployRequestCommits: any` is the one
  exception; a non-person's run under `deploy-request: off` parks for nobody, so it is checked. A restore's own deploy
  is exempt, as it redeploys what the environment ran. A provider that resolves no commit cannot deploy a protected
  environment by hand. Approval judges the access the commit declares, not how the commit was reviewed.

A non-person's manual deploy of a protected environment is its own approval request
([ADR-0050 §4](../decisions/0050-approved-access.md), [`approval/request.ts`](../../packages/control/src/approval/request.ts)):

- **Every bearer is a non-person.** A person is a user principal on a console request, one without `Authorization`
  ([`approval/human.ts`](../../packages/control/src/approval/human.ts) `isConsolePerson`). The run records it in
  `runs.by_person`; a run created before the column reads as its actor did (`user:` is a person).
- **The mode is the environment's `deploy-request`.** Under `person` (the default) the request names a 40-hex commit
  and parks in `awaiting_approval` whatever its lines, with nothing to compare when its contract is unchanged. Under
  `off` it deploys as a person's would; under `refuse` it answers 403. Push and poll runs never ask.
- **The commit must be merged by default.** Under `deployRequestCommits: merged` Control asks GitHub's compare whether
  the commit is reachable from the trigger branch or tag, or from the default branch when the trigger ref is a
  pattern or absent, and answers 400 when it cannot show it, a source error included. `any` admits any commit.
  The compare names the ref in full (`refs/heads/<branch>`, or the trigger's `refs/tags/<tag>`): GitHub resolves a
  short name to a branch or a same-named tag by an order it does not document, so whoever may push a tag or branch of
  that name could otherwise pass the check. Control compares the branch with the commit, so for a commit the branch holds GitHub lists no files, however far
  behind it is. A diverged commit brings its own changed files with their patches (up to 300), of which Control reads
  at most 7 MiB; past that it is refused as a source that did not answer (`archive_rejected`), as it would be anyway.
- **It expires.** The run's `approval_deadline` is its park time plus `requestTtlHours` (1–168, 24 by default), and
  every park sets a fresh one. A decision past it answers 410; the maintenance sweep fails the run with
  `failure_cause = 'expired'` and deploys nothing. A run parked before the column gets its deadline at the first
  sweep. An approval itself does not expire.
- **One or two people decide.** `approvers` (1 or 2 per category) applies the strictest of the run's waiting
  categories, `deploy-request` included for a request. With 2, the first approval is partial, a different person
  completes it, either may reject, and the same person twice changes nothing.
- **The restart check applies the same rule** when the run starts, under the mode then in force; a restore's own deploy
  is exempt.
- **The requester's person may approve by default.** `requesterMayApprove: false` (per category, the strictest of the
  waiting categories winning) makes someone other than the requester's person decide: the person behind an OAuth
  token or a person's own key cannot approve, only refuse. A service key has no person behind it that Control can
  name, since no token carries its issuer, so under `false` nobody approves its request and anyone may refuse it.

Any other action of a non-person that waits for a person is an **approval request**
([ADR-0083 §8](../decisions/0083-an-environment-chooses-what-waits-for-approval.md#8-an-approval-request-is-the-pending-registry-write),
[`approval/requests/`](../../packages/control/src/approval/requests/)). **Built:** the store, its decision, its
execution, and a kind for every write a protected environment's `secrets`, `variables`, `data` and `registry` modes
judge ([`production.ts`](../../packages/control/src/approval/requests/production.ts)): `apps.secrets.put/delete` and
`vault.set/rotate/delete`, in Control's vault or kept by the provider, `apps.environments.rotateTokenKey`,
`apps.variables.put/delete`, `apps.environments.put` with its whole body, `apps.update`, suspend and resume,
`data.backups.setSchedule`, `data.start` and `data.recover`. The procedures no request may ever name are refused with
their reason. Beside them, an agent's grant and a key an agent asks for, which IAM makes (`iam.grants.create`, category
`agent-grants`, and `iam.apiKeys.provision`, category `credentials`, below).

- **A write that reaches outside Control** is followed by what the provider or the environment's object holds, since
  an interrupted one may have applied or not:
  - **A secret the provider keeps** ([`kinds/secrets.ts`](../../packages/control/src/approval/requests/kinds/secrets.ts))
    is unsealed at execution and put; the provider takes no idempotency key, and the operation id recorded on the row
    before the put only marks that an execution started. The provider cannot read a sensitive value back,
    so the request binds the provider's own version of it (`ProviderManagedSecrets.version`, never the value; Zerops
    answers its env record's id and `lastUpdate`), and a provider without one refuses the request with a 400. A request
    is for one environment: the all-environments layer is refused when it is asked for. A version that moved since the
    request closes it `stale`. `follow` settles an interrupted put `failed` when the version did not move (the value did
    not land), and `executed` when it moved and Control's row exists; it never puts again. A version that moved without
    Control's row (the provider took the value, Control's write after it was lost) settles `failed` and the agent asks
    again; so does a delete the provider applied while Control still lists the secret. A version names no writer, so
    the follow can misread a concurrent write or a put in the same second (known limits, below). The sweep needs the
    provider for this: without it a provider-kept request stays `unknown`.
  - **`apps.environments.put`** ([`kinds/registry.ts`](../../packages/control/src/approval/requests/kinds/registry.ts))
    takes the procedure's whole body, target, artifact and namespace included, and runs `putAppEnvUseCase` as the
    approver, through the provider's `prepareRegistration`. It binds the environment's `generation` and the fields it
    writes (the target and artifact as digests); the page shows only the fields that change, before → after. An absent
    domain or trigger ref clears it, as the direct put does. A put that creates an environment is asked for only where
    the environment starts protected (any other absent one answers 404: a bearer creates it directly). It binds that the
    environment is still absent, the protection it starts with and the provider's `describeArtifact` and declared
    secret and variable names; the page shows those as a summary (domain, trigger ref, services created, secret and
    variable names, the target, that nothing deploys), and `approvals.requests.raw` answers the target and manifest to a
    person in the console who may decide and carry it out. It is refused when asked for wherever the put would refuse
    it before the provider. The environment appearing, or its tombstone changing, closes the request `stale`, and the
    put runs bound to the absence it judged.
  - **`apps.update` of `repoUrl` or the GitHub binding** needs global `app.manage` of the requester (403 when it is
    held only at the application) and of the approver, as the procedure does. The request binds the repository and the
    binding with the build fields it names. The application's owner (`ownerId`), a name to ask that grants nothing and
    changes no deploy, waits the same way, and its request says so; its change is audited as `app.owner.set`.
  - **Suspend, resume, `data.start` and `data.recover`**
    ([`kinds/data.ts`](../../packages/control/src/approval/requests/kinds/data.ts)) run their use case under the
    request's deployment lease, and an operation of the environment's object takes the request's operation id
    (`HeldOperation` in [`data-operations.ts`](../../packages/control/src/data-operations.ts)), so `follow` reads the
    outcome from the operation's own record: running waits, failed fails, absent means nothing reached the object.
    Behind a namespace proxy a suspension is the registry's record, which `follow` reads. One by the provider's switch
    (Postgres through Hyperdrive) is what the provider reads of it beside the record, and `follow` sets the switch again
    before it settles a suspension: an execution cut after writing the switch may have left the environment's jobs on
    the earlier version. A data operation binds the
    environment's serving object and object list, a recovery the state of the operation it recovers, and a change of
    either closes the request `stale`.

- **A direct write meets the gate (D8).** A bearer's `apps.secrets.put/delete`, `vault.set/rotate/delete`,
  `apps.environments.rotateTokenKey`, `apps.variables.put/delete`, `apps.environments.put` (every field),
  `apps.update`, suspend and resume, `data.backups.setSchedule`, `data.start` and `data.recover` on a protected
  environment, or on the all-environments layer when any environment is protected, is judged by the environment's mode
  for its category before it runs ([`route.ts`](../../packages/control/src/approval/requests/route.ts)
  `gateDirectWrite`). `off` applies it with the bearer's own authority, except a resume, which only a person makes
  (403), and on a suspended environment `data.start` and `data.recover`, but maintenance `closed`; `refuse` answers
  403 naming the category;
  `person` creates the request exactly as `approvals.requests.create` would and answers 409 of type
  `approval_requested`, whose message names the link and whose data is `{ id, url, state }` and a secret's fingerprint.
  Nothing applies, and no write that did not apply answers 200. An environment that starts protected but does not
  exist yet (`prod`, or one deleted while protected) is judged by the protection it starts with: a bearer's
  `apps.environments.put` creating it is stored as a request (409 `approval_requested`, or 403 under `registry:
  refuse`), and any other bearer's write there answers 403 and writes nothing. `register` of an application whose
  environment starts protected is stored as a request the same way, and under a kept `off` too; its approver needs
  global `app.manage`, with which the approval carries it out. A write that would wait but changes
  nothing applies as under `off`, so a builder's put before each deploy still reaches the deploy: an
  `apps.environments.put` whose every field equals what the environment holds (the comparison the request page uses
  for "Changes: none", the target and artifact by digest against the stored ones, which the provider prepared), an
  `apps.update` naming the values held, and a variable set to its value. A secret is never judged unchanged: telling
  its value from the stored one would take reading a plaintext. A person in the console writes directly. The CLI prints the request and exits 75, or follows it with
  `--wait`; MCP's `request_change` asks for one. The mode is read when the write arrives: `apps.environments.put` and
  `apps.update` also bind it to the environment's `generation`, so a stricter mode saved in between refuses them; a
  secret, variable or data write under `off` that races a stricter mode applies under `off`.
  [`approval-gate-coverage.test.ts`](../../packages/control/src/__tests__/approval-gate-coverage.test.ts) lists every
  mutation of Control's router with its category or the reason it is exempt.

- **A secret value** is sealed in the vault under the request's own purpose and never stored in the row; the row holds
  the name, a reference to the sealed value, its length and its fingerprint (the first 8 hex characters of its SHA-256),
  which creating answers and the page shows. On execution the value moves to the secret's own purpose; once the request
  is closed (refused, expired, stale, failed or executed) the sealed copy is deleted. A copy left behind (a crash between sealing
  and the row, or between closing and the deletion, or a release without request kinds that closed it) is deleted by
  the maintenance sweep once it is older than the longest wait plus an hour and its request is closed or absent.
- **A deploy closes a pending request `stale`.** A secret, variable, token-key or backup-schedule request binds its
  environment's `generation` beside the stored value, because only the generation tells a recreated environment from
  the one asked about (`app_envs` has no row id). Every publication bumps it, so a deploy of that environment before
  the decision closes the request `stale`, and the agent asks again.
- **The all-environments layer** (`env: null`) is a request at the coordinates `<app>@*`, a name no new environment may take. Its decision and the sweep
  hold the deployment lease of every environment it reaches and `<app>:*`, which fences the row, taken in sorted order
  and all or none, so a deploy of any of them makes deciding answer 409. Its before-state binds every environment's `generation`, so a new or changed environment closes it
  `stale`. The strictest of the protected environments decides: any `refuse` refuses it, the most approvers, the
  shortest deadline, `requesterMayApprove` only where every one allows it, and a passkey on deciding (`stepUp`) where
  any asks for one. Deciding needs `access.approve` at every protected environment (at the application when none is),
  and the page names them all. An `apps.update` patch acts on the same coordinates.
- **Only a non-person asks.** `approvals.requests.create` takes a bearer (an agent's OAuth token or a key); a person in
  the console gets 409 and makes the change directly. The requester must hold the kind's action where its procedure
  takes it (at the application for secrets, variables and registry writes), or `access.request` where the kind is
  one the requester cannot execute itself (only `admin` holds it, and no command-line preset carries it). The
  environment's mode for the kind's category is checked when the request is created: `refuse` answers 403.
- **Inert and exact.** The row holds the kind, the canonical input and its SHA-256, the coordinates, the requester
  (principal, credential, OAuth client and grant id from the verified token), the before-state the action depends on
  with its digest, and an absolute deadline `requestTtlHours` after creation. Nothing reads a pending row as authority.
- **The decision** (`approvals.requests.decide`) is a person's in the console with `access.approve` at the
  coordinates (or the IAM administration the kind names), posting the input digest the page showed (409 when it is
  not the stored one, 410 past the deadline). It is one conditional update on `pending`, so a second tap changes
  nothing. `requesterMayApprove` and `approvers` apply as they do to a parked deploy request. Approving also needs
  the kind's own action where it acts, since the change executes as the approver (403 otherwise); refusing does not.
- **Execution** follows the final approval in the same call, under the environment's deployment lease (409 while
  it is busy), with the approver's authority and the requester recorded beside them. Control judges the policy as it
  stands now and the before-state again; a stricter policy or a changed before-state closes the request `stale` and
  nothing runs, and a before-state Control cannot read (IAM not answering) closes it `failed`, saying so. The
  operation id is recorded before the kind's first external effect; an execution that throws leaves the request
  `unknown`. A Control whose kind reads the stored input back to another digest (a release rolled back
  under the request, which drops a key it does not know) shows the request as one it cannot describe and closes an
  approved one `failed`: it never executes less than the person approved. A request whose kind or input this Control
  cannot describe can only be refused: the page offers no Approve, and an approval answers 409 and changes nothing.
- **The lifecycle** is `pending → approved | rejected | expired`, then `executing → executed | failed | unknown`, and
  `stale`. The maintenance sweep expires a pending request past its deadline, closes an approved one whose execution
  never started `failed` (nothing changed; the agent asks again), and follows an `unknown` one through its kind until
  it settles. It decides and executes nothing anew.
- **Audit.** A decision writes `auth.audit` (`access.approve` on the request, with the decision) under the person;
  an execution writes the kind's action with its outcome, the operation id and the requester.
- **An agent's grant** (`iam.grants.create`, `fabrika control access request-grant`) asks for one role at one
  application environment, for the agent's own principal or another: a role its approved contract declares (never
  IAM's `admin` or a custom policy, 400), application-wide or in a value of the role's dimension, ending at most 30
  days ahead. The requester holds `access.request` at the application. Creating needs Control to reach IAM with the
  provisioning key (503 otherwise), which reads the principal and its grants. A principal IAM does not know is not
  refused, which would tell it from a known one: the person deciding sees that IAM knows no such principal, and IAM
  refuses the grant if it is approved anyway. The requester sees none of what Control read from IAM: the principal's
  label and grants, and the role as bound, are shown only to an IAM administrator who may decide it. An
  environment whose `agent-grants` is `off`, or that is not protected, refuses it (409): there is nothing to approve,
  since an agent's own credential grants nothing in IAM. The request binds the principal's label and grants at the
  application and the role as the approved contract declares it; a change of any of them before the execution, a
  deploy that changes the role included, closes it `stale`. It is decided by an IAM administrator of the application (`iam.admin`, or
  `iam.users.manage` there, read from IAM's `me` with the person's console token), not by `access.approve`. When IAM
  cannot be asked, reading or deciding it answers 503, and the list of requests leaves it out and says IAM could not
  be reached (`iamUnreachable`). The page shows the role as the access map summarizes it and what the principal holds now. Approving makes the grant as the
  approver's console grant through `IAM_ADMIN` with their console token, so IAM checks them as for the console and
  writes `iam.grant.create` under them, naming the request and its requester; an IAM refusal closes the request
  `failed` with IAM's reason. Where the application's grants wait (`grants: person`), IAM opens its own grant request
  instead (`iam.grant.request`, naming the Control request): the Control request is `executed` with a link to it, and
  nothing is granted until a second IAM administrator approves it on the Approvals page. An `unknown` execution is
  settled by the sweep from IAM's grants and open grant requests, read with the provisioning key.
- **The people of an environment** (`people`, `fabrika control access request-people`,
  [`kinds/people.ts`](../../packages/control/src/approval/requests/kinds/people.ts)) invites people, changes their accounts, gives, changes
  and removes roles and mails people a link to set a first password or to sign in with, at one application environment, in one request that always waits. The requester holds `access.request`
  at the application, and reads back only what it sent, the state and which entries were done. People are named by their
  address. The page lists for each person who they are in IAM, what they hold there now and what it becomes, and what each
  role may do and which roles its holder may give others; only a person who may approve sees what IAM holds. An IAM administrator of the application decides it. One who
  does not administer the installation cannot approve a role that gives an action they do not hold in that place, nor any change of an
  account. The request binds each person's account and grants and each role as the approved contract declares it: a change of
  any closes it `stale`. A role IAM holds otherwise than that contract (a deploy IAM refused, a named policy of the same key) is
  not given. The page warns of an invited or enabled address that `IAM_BOOTSTRAP_ADMINS` makes an installation administrator, and
  says where keys and share links that a person who gains access issued for others gain with them, and which open invitations
  of theirs can be accepted again. Before each write that gives something the person is read again, and anything the page did
  not show stops the request. Each change is made with the approver's console token, and IAM's record
  (`iam.grant.create`, `iam.grant.update`, `iam.grant.revoke`, `iam.principal.invite`, `.enable`, `.disable`, `.promote`,
  `iam.password.enrollment.issue`, `iam.email_sign_in.send`) names the request and its requester. The first failure
  stops the rest, and what was done stays. One request carries at most 8 entries, or 5 removals: on Cloudflare a request runs at
  most 32 Workers, and each call to IAM is one (`MAX_IAM_CALLS`). Each finished entry is recorded, so an interrupted execution is settled by that
  record and by reading IAM of the next entry, and nothing is written again. A mail cannot be read back: one that was not confirmed is reported so
  and not sent again. The link is in the mail alone. An agent never reads what IAM holds, even one that could carry the change out.
- **A named policy** (`policy`, `fabrika control access request-policy`,
  [`kinds/policies.ts`](../../packages/control/src/approval/requests/kinds/policies.ts)) creates one of IAM's own policies at an
  application environment or replaces it, in a request that always waits and only an installation administrator sees and
  decides. It names exact actions of the approved contract. The page lists what the policy gains and loses, everyone who holds
  it and what each may newly give others with all else they hold there; the request binds all of it, and IAM refuses the write
  over a policy changed since. It is written with the approver's console token, and IAM's
  record (`iam.policy.create`, `iam.policy.update`) names the request and its requester. An interrupted execution is settled by reading
  the policy, and nothing is written again. Asking never
  tells whether the policy was there or who holds it; how an approved request ended may.
- **A deletion** (`apps.environments.delete`, `apps.delete`, `policy.delete`; `fabrika control apps environments delete
  --request`, `apps delete --request`, `access request-policy-deletion`;
  [`kinds/deletions.ts`](../../packages/control/src/approval/requests/kinds/deletions.ts),
  [`kinds/policy-deletion.ts`](../../packages/control/src/approval/requests/kinds/policy-deletion.ts)) is always decided with a
  passkey, also on an unprotected environment; an approval that carries none executes nothing. A bearer's direct delete of
  a protected environment is still 403. The environment's or application's runs the console's delete as the approver, who
  needs `app.manage`, under the leases the execution holds, and only on the application, environments and generations the page
  showed. The page names the resource names that go, that an environment's secrets and variables stay and an application's
  go, that the provider's resources and IAM's grants stay, that no backup can be restored afterwards, and the originals a
  move into a data jurisdiction left outside, which no command can erase once the environment is gone. A reserved resource
  name that still exists at the provider, a run that has not ended while any of the environments holds one, and a Worker of a
  Cloudflare environment on Postgres refuse the request when asked, as does a registration of the last 10 seconds; another
  Worker is not looked for and keeps running.
  Whoever holds only `access.request` reads its state, never the result or the application's environments. A policy's is
  seen and decided by an installation administrator only; its write, like a replaced policy's, is an IAM procedure of its
  own (`policies.deleteRequested`, `policies.updateRequested`), which refuses it when the policy changed since (409) and
  which an IAM that does not know it refuses whole.
- **A deployment namespace** (`namespaces.create`, `namespaces.adopt`, `namespaces.update`; `fabrika control access
  request-namespace` and `request-namespace-update`,
  [`kinds/namespaces.ts`](../../packages/control/src/approval/requests/kinds/namespaces.ts)) is asked with `access.request`
  at one application and decided by a person who holds `access.approve` there and a global `namespace.manage`. The input is a plan's options; a raw target
  or another proxy source is 400. A new one is judged by the environment it is for, at its starting protection while it does
  not exist. An update is judged by every environment in the namespace: one of another application that refuses registry
  changes is 403 without its name. Whoever may only ask reads the request and its state, never the other applications; the number of approvers and the deadline it reads are the strictest of theirs. An
  interrupted creation is settled by whether the namespace exists as asked, an update by whether the change holds.
- **The mail gate** (`mail.rules.set`, `mail.rules.remove`, `mail.messages.release`, `mail.messages.requeue`; `fabrika control
  access request-mail-rule` and `request-mail`, [`kinds/mail.ts`](../../packages/control/src/approval/requests/kinds/mail.ts))
  is asked with `access.request` at one application and decided by a person who holds `access.approve` there and a global
  `mail.manage`, and for a message `mail.read` at the application. A rule of every application takes a global
  `access.request` or `mail.manage` and is judged by every environment of the installation, a deleted one that left its protection on
  included. Without a mail transport a request about a message is 409. A message of another sender, an installation service included, is 404. Neither the page nor the requester is
  given a recipient, a subject or a text. A rule is written only while the ones around it are as the page said. Without a mail relay both are 503.
- **Alerts and health checks** (`operations.alerts.set`, `operations.channels.set`, `operations.channels.remove`,
  `operations.healthChecks.set`, `operations.healthChecks.remove`; `fabrika control access request-alert`, `request-webhook` and
  `request-health-check`, [`kinds/operations.ts`](../../packages/control/src/approval/requests/kinds/operations.ts)) are asked
  with `access.request` at the application and decided by a person who holds `access.approve` and `operations.manage` there.
  Control reads Operations under the sync key and never receives a webhook's address, only its host and SHA-256. The
  change is made with the approver's console token, which Operations verifies as for the console, and only over what the page
  showed (409 otherwise). A webhook's address is a secret of the request: sealed, released only to make the change, shown as host, length
  and fingerprint. Whoever holds `access.request` alone reads back the id and the fields they
  named, never another setting; after an interruption also that the fate of waiting messages is not known. A refusal tells them little more: that the setting is so already, which confirms a value they
  guessed, that the id names nothing, or that a webhook has a delivery history. Every
  message goes to a host the approver saw, and Fabrika does not check whose it is. An interrupted change is settled by what
  Operations holds, and is `failed` once Operations no longer knows the environment. A webhook whose address or alert changes never sends what was queued before. Operations unreachable is 503; one older than these requests is 409, before anything is stored.
- **A key an agent asks for** (`iam.apiKeys.provision`, `fabrika control access request-key`,
  [`kinds/keys.ts`](../../packages/control/src/approval/requests/kinds/keys.ts)) is a key for someone else holding exact
  Control actions at one application (`app:<app>` at Control's IAM application, no wildcard), expiring at most 30 days
  ahead. It never holds `access.approve` or an action Control checks only as a global grant (`CONTROL_GLOBAL_ACTIONS`):
  either is 400, naming the action. Its coordinates are `<app>@*`, so the strictest protected environment judges it; where none gates `credentials`
  it is refused (409). The agent sends a public P-256 or X25519 JWK with it; a private JWK, another curve, a point no
  key agreement works with (off the P-256 curve, or of low order on X25519) or a later expiry is 400. The row stores the key's RFC 7638 thumbprint, which the page shows and the CLI prints, and the actions
  the requester's token lacked at the application: `credentialCeiling: requester` (the default) refuses those when the
  request is created (403); `approver` admits them, and the page warns of each. A ceiling turned back to `requester`
  before the decision closes such a request `stale`. Only an IAM installation administrator (`iam.admin`) decides it,
  holding every action of the key in Control (403 otherwise), and with a passkey by default. Approving calls IAM's
  `apiKeys.provisionRequested` with the approver's console token, keyed by the request id: IAM issues a service key as
  the approver (`iam.apikey.create`, naming the request and the requester), refuses an expiry past 30 days, and answers
  it only as a compact JWE (`ECDH-ES`, `A256GCM`) to the agent's key. The sweep follows an `unknown` execution by asking
  IAM's `apiKeys.requested` for the key under the request id with the provisioning key, so no retry issues a second.
  The JWE waits in `approval_request_deliveries`; `approvals.requests.fetchKey` hands it to the requester once (the same
  principal and OAuth client) and deletes Control's copy, only while the request is `executed`: 409 before the key is
  issued, 404 for a request that closed otherwise (its next sweep revokes any key an interrupted execution left, one
  IAM issued after a failed execution gave up included, found by the request id), 410 once
  fetched or past the deadline, and for an executed request whose key IAM had already dropped when Control followed it
  (Control then revokes that key), 404 to anyone else. IAM keeps its own copy in `requested_api_keys`, which
  `apiKeys.requested` answers to any `iam.admin` caller and which is useless without the private key, until Control
  reports the key fetched or IAM's maintenance finds it expired or revoked; then it clears the JWE. The deadline is the request's own, or an hour after
  issuance when later; the sweep then drops an unfetched JWE and revokes the key in IAM (`iam.apikey.revoke`), retrying
  on a later pass when IAM does not answer.
  `ApprovalRequestDto.delivery` says whether the key waits, was fetched, or was dropped and revoked; no DTO, audit row
  or log line carries the JWE, and the plaintext never reaches Control. Accepted by decision (ADR-0083 §8): a key
  requester has no OAuth client, so any key of the same principal fetches its request's JWE, which only the private key
  in the requesting process opens. Such a fetch also uses up the delivery: the requester's own fetch then answers 410,
  and since the key counts as fetched, the sweep never revokes it, so it stays valid until its expiry (at most 30 days).
  No one gains access outside the principal; the worst case is a swap between its own keys.
- **IAM's direct path meets the same mode**
  ([`credentials-gate.ts`](../../packages/iam/src/credentials-gate.ts), ADR-0083 §8). Control writes each
  environment's `credentials` mode (`off` when unprotected) to IAM beside its grant gate, in the same
  `grantApproval.set` call with the provisioning key, under the protection revision and the stricter side first; the
  maintenance pass ([`iam-mirror.ts`](../../packages/control/src/approval/iam-mirror.ts)) writes every environment IAM
  has not taken at its current revision. IAM reads an environment it holds no mode for as `person`. A caller that is not
  a person in a signed-in session, a `px_` key holding `iam.admin` included, issues no key where the strictest
  environment the key acts in is `person` (403 naming `approvals.requests.create` of kind `iam.apiKeys.provision` and
  `fabrika control access request-key`) or `refuse` (403). That covers `apiKeys.provision`, `POST /admin/api-keys`,
  `apiKeys.rotate`, `shareLinks.issue`, `workloads.issueKey`, `membershipKeys.issue` and `issueKey` for someone else. A
  key at an application environment acts there; one at Control's console audience in every environment of the
  application its `app` scope names, or of every application; a cross-app key everywhere. A key at IAM or Operations is
  installation administration and keeps its rule. The provisioning key is exempt, which keeps Control's own workload,
  membership and connector keys and the bootstrap's first machine caller. `apiKeys.provision` refuses a machine caller an
  expiry later than 30 days ahead, or none; a person in a signed-in console session chooses any future expiry or none,
  and so does the provisioning key; a rotation keeps the key's expiry or states a new one, and a machine caller's, kept or stated, is within 30 days. A machine caller's
  grant to a key (`grants.create`, `grants.update` to a service principal) meets the mode with the grant's reach, before
  it applies or waits; `policies.update` and `PUT /admin/apps/:app/schema` refuse a machine caller wherever the
  application's mode is not `off`, without judging whether the change widens a key.
- **An installation with IAM and no Control** has nothing that writes the mode, so IAM reads every application
  environment it knows as `person` and a machine caller issues no key there; a person in the console still does. To let
  a machine caller issue at an environment, the operator writes its gates once with the provisioning key, with a
  revision above any written before (IAM ignores an older one and answers what it holds):

  ```bash
  curl --fail-with-body -X POST "$FABRIKA_IAM_ISSUER/admin/rpc" \
  	-H "authorization: Bearer $FABRIKA_IAM_PROVISIONING_KEY" -H 'content-type: application/json' \
  	--data '{"method":"grantApproval.set","input":{"app":"notes@stage","required":false,"revision":1,"credentials":"off"}}'
  ```

  `credentials` is `off`, `person` or `refuse`; `required: true` makes the environment's console grants wait. A write
  without `credentials` sets it back to `person`. curl follows no redirect by default, which keeps the key from being
  re-sent elsewhere.
- **Reading it.** The agent reads the state with `approvals.requests.get`, `fabrika control requests get <id> [--wait]`
  or the MCP tool `get_approval_request`; the person decides at `<console>/approvals/requests/<id>`, where text the
  agent wrote is escaped and marked. Fabrika sends no notification. The requester reads its request only through the
  credential that asked (the same principal and OAuth client, or no client for a key), so another agent of the same
  person does not; a person who may decide it reads any at those coordinates. What the request acts on now (a
  variable's value, a field before the change), a secret's fingerprint, a variable's new value and the result are shown
  only to a reader who also holds the kind's action where it acts, or for a kind with its own decider (an agent's grant)
  only to that decider, though its requester reads the result; anyone else sees the names and lengths and a line saying
  what is not shown, and may still refuse it.

Known limits of the requests above:

- A write the gate judges unchanged applies with the caller's authority through its use case, which reads the
  environment again. A person's change landing between the two reads is refused there where the use case judges it
  itself (a put's trigger ref, domain and public origin, any field of `apps.update` but the owner), and otherwise overwritten with
  what the write names (a put's target, artifact, namespace, cross-origin list or authoring flag, a variable's value),
  as a write under `off` racing a stricter mode is. An `apps.environments.put` judged unchanged still runs the
  provider's preparation, which may rewrite the target the provider discovers (on Zerops the deploy service's id);
  that is the provider's own record, not a value the caller names.
- `follow` of a secret the provider keeps reads the provider's version, which names no writer. A concurrent write to
  the same name between the execution and the follow (another request, a person, the provider's console) reads as the
  request's put and settles it `executed`. Zerops' version carries `lastUpdate` at one-second resolution, so a put that
  lands in the same second as the value's previous update leaves the version unchanged and settles `failed` although
  the value landed; the agent asks again, which writes the same value.

Known gap: an edited statement inside an already-declared `sql` site produces no closer-review line, so it publishes on
a protected environment without approval
([backlog 239](../backlog/239-a-changed-sql-statement-shows-no-closer-review-line.md)).

### A passkey on deciding

`stepUp` (`none` or `webauthn`, per category but `grants`, which IAM decides) makes deciding a pending item take a
passkey assertion bound to the decision, given on IAM's step-up page ([ADR-0050 §5](../decisions/0050-approved-access.md),
[`approval/step-up.ts`](../../packages/control/src/approval/step-up.ts)). It is `webauthn` for `credentials` by default
and `none` elsewhere; the permissive preset sets `none` everywhere. A parked run or a request takes it when any category
it waits in says `webauthn` (`requiredStepUp`, beside `requiredApprovers`); a request of a category this Control does not
know takes it. `ApprovalDto.stepUp` and `ApprovalRequestDto.stepUp` say which applies.

- **The challenge.** The approval page asks `approvals.challenge` (a run: its id, the decision and both digests) or
  `approvals.requests.challenge` (a request: its id, the decision and its input digest). The same person, right and
  checks as the decision apply, so nobody is asked for a passkey for a decision Control would refuse; an item that
  takes none answers 409. Control builds the binding from the stored item,
  `control:approval:["run",<id>,<decision>,<candidate digest>,<baseline digest>]` or
  `control:approval:["request",<id>,<decision>,<input digest>]`, and asks IAM's `passkeys.challenge` with the
  approver's console token, over IAM's admin transport (`IAM_ADMIN`, the console's IAM gateway's). The page gets IAM's
  `{ challengeId, expiresAt, url }`, links IAM's step-up page at `url` (a new tab, where the person confirms with a
  passkey; [human-authentication.md](./human-authentication.md#passkeys)), and posts the decision when the person
  continues. A person with no passkey gets `{ kind: 'no-passkey' }`, and the page links their IAM account page. IAM's
  other refusals reach the page with their own status and words: 429 for too many open challenges.
- **The check.** `approvals.complete` and `approvals.requests.decide` take the answered challenge as `stepUp`
  (`{ challengeId }`). Before anything is written, Control rebuilds the binding from the item it decides and asks IAM's
  `passkeys.verify` with the approver's token, then checks that the verified person is the approver. A missing
  `stepUp` answers 403 ("this decision takes a passkey"); a challenge not answered yet, a refusal by IAM, IAM out of
  reach, or another person's answer answers 403 ("the passkey check failed"). Approving and refusing both take it: the
  binding names the decision, so an answer for one never makes the other, nor decides another item. IAM spends an
  answered challenge on its first verification, so an answer decides once; a decision that then fails (the lease busy,
  another decision first) takes a new one.
- **Weakening it.** On a protected environment, `apps.environments.protect` takes a passkey too when the change weakens
  what deciding takes in a category that says `webauthn` under the held settings (`weakensStepUp` in
  `@fabrika/control-contract`, which the console shares): protection off, that category's `stepUp` to `none`, a lower
  mode, fewer `approvers`, `requesterMayApprove` from `false` to `true`, or for `deploy-request` `deployRequestCommits`
  from `merged` to `any`. The console asks `apps.environments.protectChallenge` with the change as it will post it;
  Control answers 409 to one that takes none, and binds the challenge to
  `control:protect:["env",<app>,<env>,<sha256 of the canonical {protected, policy, settings}>]`, a part left out as
  null. `protect` carries the answered challenge as `stepUp`, and Control judges and verifies it under the environment's lease,
  against the row read there, before IAM's grant gate or the row is written; a missing assertion and a failed check
  answer the decisions' 403. A tightening and a change to categories without `webauthn` take none. An unprotected
  environment's requests are decided under the defaults, so a change that keeps it unprotected takes none, and
  protecting it with less than the defaults' passkey takes one. The `access.protect` audit row carries `stepUp: { credentialId, at }`.
- **The record.** An approval of a run keeps `stepUp: { credentialId, at }` in its approval JSON (the partial one too);
  a request keeps `decided_step_up_credential_id`/`_at` and `partial_step_up_credential_id`/`_at`. The audit row of
  every decision carries the same. A passkey removed later does not touch a decided item. A request approved by its
  first approver before `stepUp` became `webauthn` closes `stale` at execution, as any stricter policy does.

## What is not a gate

- **The repository host's checks.** Control reads no CI status, check run or branch protection before it deploys. A
  team that relies on reviewed merges sets that up on GitHub, outside fabrika.
- **Anything after activation.** No health verdict follows a deploy, and nothing rolls back by itself; a cancellation
  never rolls back ([ADR-0044](../decisions/0044-zerops-delivery-ownership-and-recovery.md)). What the approved schema
  takes away from the running version's roles and actions (read from the snapshot of the environment's last succeeded
  run) goes to IAM before the new version is published, and a failure there fails the run while the old version serves
  (`applyNarrowing`, `packages/control/src/run-lifecycle.ts`). The full schema follows once the version is live. While
  that write fails, IAM holds the running schema, narrowed where the write ahead applied: what the new version adds is
  not in force, and neither is a narrowing the write ahead leaves out. Those are a removed workload, link mount,
  delegation, member declaration or terminal page; a narrowing that does not form a valid schema on its own; and every
  narrowing of a dev bootstrap or of an environment without a readable last succeeded run.

## The platform's own releases

A platform release is a `v*` tag of this repository. `.github/workflows/release.yml` runs the full CI workflow
(`ci.yml`: quality, sharded backend tests on PostgreSQL 18, deployable builds, release artifacts) and publishes only when
it passes. `release:validate` requires the tag to equal the source version and to clear the relation-field floors, and
npm trusted publishing with provenance is bound to that workflow
([`release-process.md`](release-process.md)). An installation upgrades by moving the `fabrika.ref` of its own platform
repository, whose workflow deploys IAM and Operations, then the proxy, then Control; whoever may push that repository
approves an upgrade.

The release workflow's assurance covers the npm packages. An installation runs the git checkout its `fabrika.ref`
names, not those tarballs, so it relies on that ref (a tag of this repository) and on whoever may push the sidecar
repository, not on npm provenance. On Cloudflare the installation builds its runner image itself; no CI job builds it
([backlog 99](../backlog/99-no-check-builds-the-runner-image.md)). A platform upgrade does not upgrade applications:
each keeps the `@fabrika/*` release it pins until it raises the pin and deploys
([ADR-0062](../decisions/0062-a-platform-release-serves-older-framework-releases.md),
[backlog 266](../backlog/266-fleet-wide-framework-upgrades.md)).

## Decided, not built

| What                                                                                 | Where it is decided                                                                                    |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| A release watch window after a deploy, with a manual rollback                        | [spec](../specs/release-watch-window-and-rollback.md)                                                  |
| Automatic rollback of a suspect release                                              | [backlog 273](../backlog/273-automatic-rollback-of-a-suspect-release.md)                               |
| Browser journeys as a stage gate and production checks                               | [backlog 268](../backlog/268-opice-journeys-as-a-stage-gate-and-production-checks.md)                  |
| Destructive-change rules for application migrations                                  | [backlog 98](../backlog/98-application-migrations-have-no-destructive-change-rules.md)                 |
| A Cloudflare app that owns its resource names, and a token narrower than the account | [backlog 86](../backlog/86-a-cloudflare-deploy-holds-the-account-token-beside-the-repositorys-code.md) |
| A redelivered push webhook that does not create a second run                         | [backlog 204](../backlog/204-a-redelivered-push-webhook-creates-a-second-run.md)                       |
| An environment's default branch checked like a trigger ref                           | [backlog 297](../backlog/297-control-accepts-any-default-branch.md)                                    |

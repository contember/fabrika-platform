# @fabrika/provider-azure

The Azure provider bundle, on Container Apps, under construction ([the Azure idea](../../docs/ideas/azure-provider.md),
"The checklist"). Assumes the root CLAUDE.md. **Private until it can deploy**: no release publishes it, and nothing an
installation runs imports it yet. `packages/provider-aws` is the shape it follows; where the AWS provider learned
something the Azure idea did not know, the AWS code wins.

```bash
bun run typecheck
bun test
```

## Modules

- **`codecs.ts`**: `AZURE_PROVIDER` and what Control persists. The app target (subscription, resource group, location,
  registry, all installation-wide; nothing of one environment's own, which is derived from its ids, and not the
  Container Apps environment, which is its namespace's), the artifact (the contract's digest and health path), the
  namespace target (its Container Apps environment and sizing), the run checkpoint (`buildToken`, `runId`,
  `migrationRequested`, `jobExecution`, `appUpdateRequested`: a marker recorded before each submitting call, the id
  Azure answers after it; the revision's suffix is derived from `buildToken`).
- **`authoring.ts`**: `defineApp({ id })` and `isAzureAppConfig`: the config `authoredAppProvider` reads as `azure`,
  under the contract's app id rule.
- **`resources.ts`**: `azureEnvironmentResources(appId, env)`: the names of one environment's own resources (the
  container app `e<length of app>-<app>-<env>`, its job `j…`, its repository `fabrika/apps/<app>/<env>`, its identity),
  never shortened or hashed, so a pair past a container app's 32 characters is refused; `azureRevisionSuffix(runToken)`
  and `azureImageReference(registry, repository, digest)`.
- **`proxy-manifest.ts`**: `azureNamespaceProxyManifest(id, members)`: the manifest a namespace's proxy is built with, each
  member dialled at `<container app>:3000`, and `azureNamespaceMemberHosts`.
- **`proxy-build.ts`**: `azureNamespaceProxyBuildRun(input)`: the registry's run that builds a namespace proxy's image by
  the pinned commit's recipe, into `fabrika/apps/namespace_proxy/…`, where Control may push and no application's name reaches.
- **`proxy-attempt.ts`**: `startAzureProxyBuild(input)` and `followAzureProxyBuild(input)`: that build started over the
  namespace's pinned commit and followed to the digest in its own run's output, each step recorded in the namespace's
  target. Never take the proxy's image by a tag: every application's build may push into its repository.
- **`namespace-update.ts`**: `azureNamespaceUpdates(installation, source)`: the operator's move of a namespace's proxy pin
  to the installation's own commit (ADR-0045), stored alone; a reconcile builds it. **Every move of a pin goes through
  `withAzureProxyPin`**, which drops the old commit's image and build: both are matched by their manifest alone.
- **`proxy-app.ts`**: `azureProxyApp(input)`, pure, and `ensureAzureProxyApp(input)`: the proxy's container app, the
  namespace's only one with external ingress. Its revision is named by a token recorded before the PUT, so a repeated
  PUT is the same revision; the verdict is that revision's own.
- **`proxy-republish.ts`**: `withAzureProxyRepublish(capabilities, context)`: `republish`, `memberHosts` and a `reconcile`
  that builds and runs the proxy for the current members, resumable from the target, and then settles its hosts.
- **`proxy-hosts.ts`**: `recordAzureProxyRecords(input)` and `settleAzureProxyHosts(input)`: the members' hosts on that
  app, each unbound first, then bound with its managed certificate, by what the live app says and one change per PUT.
  **A host never fails a pass**, and **every PUT of the proxy's app repeats its live hosts**, or Azure takes them off.
  `proxy-hosts-presentation.ts` is what the operator reads of them; `host-records.ts` is a host's two DNS records and
  their lookup, for the platform's hosts too.
- **`namespace-database.ts`**: `startAzureDatabase(input)` and `followAzureDatabase(input)`: the namespace's one
  PostgreSQL server (`azure/postgres.ts`), made when a member's contract first needs a database (`contractHasDatabase`), recorded before its PUT.
  **Never put a server where one has served**: it would be empty under the old one's name. The administrator's password
  is derived from Control's `databaseKey`; it goes into the PUT and nowhere else.
- **`workloads.ts`**: `azureWorkloads(input)`: the container app (the server alone on port 3000, internal TCP ingress,
  startup, readiness and liveness probes on the contract's health endpoint) and the job with one execution per init
  command of `containerImage`, pure. A variable is a plain value or names a secret (`azureSecretName`); a framework
  credential among the plain values, a `PORT`, and the provisioning credential among the server's secrets are refused.
  **The job gets its own secrets and no variable of the application's**: `BUN_OPTIONS` alone runs code beside them.
- **`build.ts`**: `azureBuildRun(input)`: the registry run of one build, a multi-step task (one of two constant YAMLs)
  that writes the rendered `Dockerfile` beside an ignore file of its own, builds with BuildKit and pushes
  `<repository>:run-<buildToken>`. The source-map bearer is a secret value of the run and a BuildKit secret of the
  build, never a build argument. The registry renders values into the YAML as text, so each is held to a form that
  cannot leave its quotes. Unverified against a registry (the list is at the head of the file).
- **`run-attempt.ts`**: `azureRunAttempt(input)`: the Azure candidate of the shared deploy run (ADR-0044). The external
  id is `buildToken`; the run is submitted once `appUpdateRequested` is recorded; its verdict is its own revision's
  (`<app>--<suffix derived from the token>`), read by name, and a revision Azure does not show is waited for until
  the deadline, never read as absent. `discard` and `stop` cancel the registry run and nothing else: an init
  execution is never stopped, and a revision is never rolled back.
- **`deploy.ts`**: `azureDeploy(input)`: the steps `token`, `upload`, `build`, `init`, `update`, `rollout` over
  `runDeploy`. Neither `scheduleRun` nor a job's `start` is repeated blindly (only a refusal for rate is sent again):
  a schedule that named no run fails the run, and so does a start that named no execution (neither can be told from
  others afterwards). The app's PUT names its revision, so it is repeatable, and one whose answer is unknown is left to
  the rollout. The registry run's log is relayed into the run log, and never fails the deploy.
- **`control.ts`**: `createAzureControlProvider(options)`: the `ControlProvider`. The target is the installation's
  (Control's composition), never a registrant's; the Container Apps environment comes from the environment's
  namespace (`checkAzureNamespaceTarget`); secrets are the container app's own, carried by the revision's PUT. It
  deploys a contract application; its jobs run in the serving process (ADR-0080), the framework's own for files among
  them, so **an application with a job or files never scales to zero and no older revision is ever reactivated**.
  `packages/control/src/azure/` composes it into Control; no installation runs that yet. An application's own variable or
  secret may take no framework name, none of the identity endpoint's, and none the runtime reads
  (`isRuntimeVariableName`, `@fabrika/provider-contract`): `BUN_OPTIONS=--eval=…` runs code from the value alone.
- **`application-files.ts`** and its client **`azure/blob-containers.ts`**: the container and the identity of an
  environment with files, made by its deploy before the build. **The role's scope is that one container**: Azure would
  accept the whole account from Control, so nothing but this client and its test holds it. The app alone runs as the
  identity, never the migration job. A file kind with `scan: true` is scanned in the app's
  process by the ClamAV `containerImage` puts into the image, in a container of `AZURE_SCAN_CPU`.
- **`application-database.ts`**: what a deploy takes of its namespace's server. **The provisioning URL goes into the
  migration job's secrets alone**; the app gets the runtime role's. A deploy whose server does not serve is refused
  before it builds, by what Azure answers, because the placement it is given predates Control's republish.
- **`namespace.ts`**: `azureNamespaceCapabilities(options)`: a namespace is a managed environment in its own subnet of
  the installation's network, both named from its id and environment (`azureNamespaceResources`), the subnet's prefix
  the one thing its operator chooses. `provision` and `reconcile` are one pass that makes what is absent, writes
  nothing that exists and refuses what exists otherwise; an environment still being set up is `azureEnvironmentPending`
  (retryable). `prepareRegistration` makes an environment's pull identity and its right to read its own repository.
  A pass also makes the proxy's pull identity, and `plan` pins the proxy to the installation's commit (ADR-0045).
  The proxy itself is `proxy-republish.ts`'s. **`azure/placement.ts`** is its client: subnets, managed environments,
  identities and the conditioned role assignment, each provisioning state an open word.
- **`installation/`** (`@fabrika/provider-azure/installation`): `installationCli`, whose `plan` and `guide` call
  nothing. `model.ts` checks an operator's choices, `template.ts` renders the foundation's Resource
  Manager template from them, deployed at the subscription into two resource groups: the platform's
  (`platform-template.ts`: the platform services' network, managed environment and logs; `platform-database.ts`: their
  PostgreSQL server, whose administrator's password is a secure parameter and never in an output or the coordinates;
  `platform-storage.ts`: one identity per service, and the storage account, which takes no key, with a container per
  service that keeps objects; `platform-vaults.ts`: a key vault for each identity, which it alone reads, for the
  services' passwords and keys) and the applications' (network, registry, the account of the
  applications' files, Control's custom role and four role assignments: the role, the conditioned rights to assign the
  repository reader on the registry and the blob contributor on that account, and the repository writer on
  `fabrika/apps/` that a build pushes with; and each platform service's right to read `fabrika/platform/`).
  **A platform resource goes into the platform's group, never the applications'**: Control's role covers every app, job
  and identity of the latter. `guide.md` is the operator's procedure and says plainly what is not built. A new command goes into `COMMANDS` and the usage
  together. **A new Resource Manager call of any client adds its action to `CONTROL_ACTIONS` in `template.ts`**, or
  Azure refuses it on an installation: the role holds no wildcard on purpose. `coordinates.ts` is the
  `fabrika_coordinates` envelope (ADR-0092 §3) that both the template's deployment and the OpenTofu module answer,
  and its strict reader. `images.ts` is the registry runs that build the services' image and the proxy's;
  `images-build.ts` archives the release's commit, uploads it, runs both and answers their digests.
  `platform-model.ts` is the installation model (ADR-0092) with Azure's entry points and variables, and
  `platform-services.ts` renders it: the setup's job in a template of its own, then IAM, Control and Operations with
  their scheduled jobs. **A credential is never a value there**: it is a versioned reference to
  the service's vault, and the renderer refuses it any other way. `platform-proxy.ts` renders the proxy, the one app
  with external ingress, its hosts' certificates and the manifest its image is built with, from
  `installation/generated/platform-proxy-manifest.ts` (written by `@fabrika/platform-artifacts`, never by hand).
  **The operator's command acts as the operator, never as Control**: `operator-tokens.ts` takes their tokens from the
  Azure CLI, and `azure/deployments.ts` (a template deployed and waited for) and `azure/key-vault.ts` (a vault's secrets)
  are its clients alone, so their calls are not in `CONTROL_ACTIONS`. `platform-secrets.ts` settles what every service
  reads and writes the vaults: a generated secret is never replaced, and once `record.ts`'s record exists a lost one stops
  the run. The record, in the setup's vault, holds the install's choices for every upgrade.
  `apply.ts` is the order of an install and an upgrade: the hosts' DNS records checked first (`../host-records.ts`, with
  `azure/platform-edge.ts`), then the vaults, the images, the database setup, the services, the proxy and its
  certificates. `options.ts`, `release.ts` and `run.ts` are the commands over it: **the release is the clean checkout the
  command runs from**, so the templates and the images are one commit and no option names another. `admin.ts` registers
  the console and IAM with IAM, at the end of every install and upgrade and in `admin`, which then admits the first
  administrator. `deployer.ts` is the sidecar workflow's identity: **a new Azure call of an upgrade, or a new resource type
  in a template it deploys, adds its action to `DEPLOYER_ACTIONS`**, and never one that deletes, assigns a role or adds a
  federated credential. `init.ts` and `sidecar.ts` make the sidecar repository over `installation-init`'s
  `runSidecarInit`; its files are in `templates/`, and `platform.yml` there keeps AWS's steps but the sign-in: a change to
  one workflow's shared steps goes into both. The console's schema is `installation/generated/platform-console-schema.ts`, generated as the manifest is.
- **`platform.Dockerfile`**: the services' image, step for step AWS's with `database-ca.pem` added; a test holds the two
  recipes together, so a change to one goes into both. `bun run platform-image:check` builds it from the commit and
  checks what it holds (needs docker; CI runs it).
- **The OpenTofu module (`tofu/installation/`) holds what the template holds, and changes with it.** Its role actions,
  conditions and registry settings are `tofu/installation/generated/foundation.json`, generated from the rendered
  template (`src/tofu/foundation.ts`, `bun run tofu:foundation`): a change to the template's rights regenerates it in
  the same commit, and `foundation.test.ts` fails while it is stale. `tofu.live.test.ts` plans the module against a mock
  provider and compares it with the template; it runs only with `FABRIKA_TEST_TOFU_BIN`, and the module has no lock
  file and no CI job yet (`tofu/README.md`).
- **The token source is not here**: `managedIdentityTokens` is `@fabrika/platform-node/azure-identity`, shared with the
  object store (ADR-0096). The clients take an `AzureTokenSource`; Control's composition makes the one for
  `ARM_TOKEN_RESOURCE`.
- **`azure/arm.ts`**: `armClient(options)`: the one transport to Azure Resource Manager. A request is a method, a path
  `armResourcePath` built (every name checked as one path segment), its provider's `api-version` and a JSON body; the
  answer is read with the caller's schema, within a bound and one deadline, and no redirect is followed. `AzureError`
  carries Resource Manager's error code, the status, the request id, whether a repeat may succeed and the `Retry-After`
  wait, never a message, the input or a token. A long-running operation's status URL is never fetched: the caller reads
  the resource instead (ADR-0096).
- **`azure/blob-upload.ts`**: `blobBlockWriter(uploadUrl)`: one blob in 4 MiB blocks in the shape of Control's
  `SourcePartWriter` (`Put Block` per part with its MD5, then `Put Block List`; an archive that fits one part is a single
  `Put Blob`; a retryable answer sent again). The upload URL is a signed URL, a credential: checked by
  `isBlobUploadUrl` (`https:`, a storage account's blob host, a signature), never in an error, no redirect followed. It
  sends no service version of its own, so it stays within what the oldest one allows. `abort` sends nothing: the URL
  only writes.
- **`azure/run-log.ts`**: `runLogReader(acr, runId)`: a registry run's log in whole lines, a page at a time, from the
  signed URL of its blob. The URL is a credential: it stays in the reader. A page that cannot be read has no lines.
- **`azure/acr.ts`**: `acrClient(options, scope, registry)`: `sourceUploadUrl` (the signed upload URL and the relative
  path a run builds from), `scheduleRun` (a Docker build, or a task whose YAML travels encoded; always Linux on amd64;
  run as its caller, Control, which the ABAC registry requires for a push, and so the one call at the preview API
  version `ACR_RUN_API_VERSION`; `null` when the answer named no run), `getRun`, `listRuns` (bounded, no next page), `cancelRun` (`false` for an
  unknown run) and `runLogUrl`. `scheduleRun` takes no idempotency token: its caller records `buildToken` first, and
  a run whose answer was lost is not looked for: the deploy fails. A run state the reference does not list is `invalid_answer`. A service client
  builds its own Resource Manager client, so it reaches no other resource provider.
- **`azure/container-apps.ts`**: `containerAppsClient(options, scope)`: `putContainerApp` (single revision mode, the
  Consumption profile, a user-assigned identity that pulls the image and is kept from the containers, beside it the
  one the application itself may be, images by digest only, secrets in the
  resource and named by a variable's `secret`, HTTP probes, the revision's suffix), `getContainerApp`, `getRevision`
  (by suffix: provisioning, running and health state, traffic), `putJob` (manual, one replica, no retry), `getJob`,
  `startJob` (as the job is defined, or the same job under another command and only the secrets it already holds;
  `null` when the answer named no execution), `listJobExecutions` (a look at recent ones, nothing a deploy decides
  by), `getJobExecution` and `stopJobExecution`. A PUT's status URL is never followed: the caller reads the
  revision or the execution until it ends. A provisioning state and an execution's status are
  ones the reference lists, or `invalid_answer`; a revision's running and health state are open words in lower case,
  and may be absent (`unreported`, `none`).

## Invariants

- **No Azure SDK** ([ADR-0096](../../docs/decisions/0096-the-azure-provider-calls-azure-without-the-sdk.md)). The
  clients are ours: a small Resource Manager client and the source upload over REST here, the managed identity's token
  source and the object store in `@fabrika/platform-node`. Never add an `@azure/*` dependency.
- **Every codec is strict and bounded.** A payload with a field this release does not know is refused, not dropped; a
  refusal names fields, never a value; every identifier has a bounded form, so no state nears Control's 16 KiB
  (`MAX_PROVIDER_STATE_BYTES`). Persisted state holds coordinates only, never a credential.
- **A name is a path segment.** Resource Manager addresses a resource by a path built from names, so every name is
  checked against its form before it is put into one; a form never admits `/`, `?`, `#` or `%`.
- **Unverified facts stay marked `UNVERIFIED:`.** The identifier forms and API shapes follow Microsoft's published
  references; none was checked against a subscription. Promote one only after a live check.
- **The bearer goes to Resource Manager's origin only.** No client fetches a URL an answer named (a status URL, a
  `nextLink`) with the token; a service client that needs the next page asks for it by a parameter of its own.
- **No real subscription, resource or spend in tests**: fakes at the HTTP level (`__tests__/helpers/fake-arm.ts` checks
  every request's origin, bearer, `api-version` and redirect mode).

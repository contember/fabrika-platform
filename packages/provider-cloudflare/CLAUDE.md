# @fabrika/provider-cloudflare

The Cloudflare provider bundle: app authoring (`defineApp`), the deploy plan and its executor, the
control-side provider, and the proxy topology. Assumes the root CLAUDE.md. Implements the open
contracts in `@fabrika/provider-contract`; `createCloudflareDeployer` runs the plan through the
contract's `runSteps`.

It re-exports `oblaka-iac` wholesale, so an app's `fabrika.config.ts` gets its resource types from
this one import.

## Invariants

- **A runner deploys an application in two halves (ADR-0086).** `fabrika-cloudflare-executor build` runs in the
  runner's build sandbox (its own user, no credential, no secret): the config, `pipeline.build`, the checks, wrangler's
  bundle (`deploy --dry-run --outdir`), and copies of the assets, the D1 migrations and the source maps, described by
  `fabrika-build.json` (`src/isolated-build.ts`, `src/build-manifest.ts`). `fabrika-cloudflare-executor deploy
  --bundle=<the runner's copy>` holds the credential and runs NO checkout code (`src/isolated-deploy.ts`): it checks the
  layout (`assertBuildLayout`: nothing in the application directory that wrangler or a runtime reads on its own), parses
  the manifest as JSON against `buildManifestSchema` (a `__proto__` key anywhere is refused), and rebuilds the config
  out of this package's classes: a resource from its kind and exactly its class's options, a D1 database's migrations
  only from `migrations/<binding>`, any other binding as the config entries its `configureBinding` wrote
  (`RecordedBinding`), which must be exactly its own `services` entry or its own `ai` binding (merged after oblaka wrote
  the Worker, any other key would replace `main`, `name` or a D1 entry), the Worker's options only from `WORKER_OPTIONS`
  (oblaka spreads every option into the config, so a resource key there would bind by literal name or id), and the
  bundle as `main`. Its secrets and vars come only from the values file and it runs without approved access only as a
  dry run (`deployCloudflareBundle`). The deployer then
  runs as for any deploy with `prebuilt`: no build or check step, no SPA staging (the build staged the files), `wrangler
  deploy --no-bundle` for the application Worker, the platform proxy bundled from this package; before the first upload
  every generated config must be either the application running the copied bundle or that proxy. The application id must be the approved contract's `app`. Never import,
  evaluate or bundle a file of the build's output in the deploy, and never let the deploy run with its working
  directory inside that output. `build` refuses a container binding, a second Worker and an option that is not plain
  data. `deploy --config` (a local deploy, the installation's own components) keeps the single process.
- **Every job's approved access carries `isolatedBuild: true`.** The approved access is strict, so a runner older than
  ADR-0086 refuses the job instead of importing the config beside the token. The job's top level is not strict; never
  move the marker there.
- **Every job's approved access names Control's release** (`platformRelease`, `PLATFORM_RELEASE` in
  `src/platform-release.ts`: this package's own version, which the runner's image carries too). A container of an older
  release refuses the job (`olderRunnerRefusal`), one older than the field refuses it as an unknown one, and the runner
  Worker repeats the run on either answer (`runnerReleaseRefusal`). Released containers answer both texts, so never
  change them. A newer runner takes the job, and so is one without the field taken: the runner deploys before Control.
- **This package OWNS `CloudflareRunnerJob` and its validator.** The Worker↔container transport
  schemas, types and endpoint constants live in `src/runner-protocol.ts`, re-exported from the oblaka-free
  `./runner` entry; `@fabrika/runner-container` owns the Bun process and
  image; `@fabrika/runner-cloudflare` owns the executor Worker. Provider job semantics stay here.
- **Installation credentials never enter a persisted envelope.** `CloudflareStoredTarget` holds
  coordinates only; the account credentials go to `createCloudflareDeployer` when it is constructed,
  and never into a `CloudflareDeployRun`.
- **The container gets the Cloudflare account credential and NOTHING else.** `job.credentials` is
  exactly `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`, `cloudflareRunnerJobSchema` refuses any other
  key, and only the deploy half ever holds them: the build sandbox never does, and its `pipeline.build` child also has
  those names removed (`CommandSpec.omitEnv`). IAM's provisioning key never leaves the control plane.
- **Neither the executor nor this provider calls IAM for an application (ADR-0011).** The executor writes
  `RunnerOutcomeFile` (`$FABRIKA_RUNNER_OUTCOME_FILE`); the control-side `deploy` and `reconcile` only validate its
  report: a report without Control's approved access, or from a dry run, fails the run. Control writes the approved
  contract's `access.schema` (ADR-0050) and the return origins itself once the run succeeds, whatever the runner reported.
- **A platform deploy (`allow`) registers its component's schema with IAM ITSELF** (ADR-0058). The installation's own
  deploy runs fabrika's code and holds IAM's provisioning key, so `reconcile-schema` calls IAM at
  `CloudflareDeployerOptions.platformIam` (`FABRIKA_IAM_ISSUER` + `FABRIKA_IAM_PROVISIONING_KEY`, read by
  `installation.ts`) with the run's return origins, and fails naming them when they are absent. There is no outcome
  file outside the runner. IAM's own config declares no schema: its keys sync after its Worker deploys, so the pair
  form (executor + control plane) reconciles IAM's vocabulary (`IAM_APP_SCHEMA`, ADR-0058) after the console's.
- **An application deploys only with a contract.** With `platformResources: 'refuse'` the deployer refuses a
  checkout without `fabrika.contract.ts` before anything runs, and always builds the proxy Worker from the
  contract's endpoint table. `platformResources: 'allow'` (fabrika deploying its own components) needs none.
  `configSchema` refuses a config that declares `gates` on either path, and reads the IAM `schema` ONCE, before
  `resources()` runs the checkout's code (parsed with `appSchemaSchema`, deep-frozen); never read `config.schema`
  after it. An application (`refuse`) may declare no schema: the plan then has no `reconcile-schema`, nothing is
  reported, and Control writes the approved contract's schema as it always does. A platform deploy (`allow`) that
  serves a contract registers the schema itself, so it must declare one. A declared one must say `contract: true`
  (`assertContractSchema`). `createCloudflareProxyWorker` takes an endpoint table or an installation table, and refuses `gates`.
- **The job carries Control's approved access** (`CloudflareRunnerJob.approvedAccess`: the contract and its
  digest, the framework release the application pins and the `@fabrika/check` release Control read it with). Control refuses a non-dry deploy without it, the job schema refuses one too, and it parses the contract and
  checks its digest. The runner writes it to `<workspace>/<runId>.access.json` beside the checkout and names it in
  `FABRIKA_APPROVED_ACCESS_FILE`, set after every job-supplied name; the executor reads it (`readApprovedAccess`)
  before the config runs. Unset outside a runner (a local deploy).
- **Application-authored names never enter the executor's environment.** The runner writes the job's secrets, vars
  and managed values to `<workspace>/<runId>.values.json` and names it in `FABRIKA_DEPLOY_VALUES_FILE`; the executor
  then reads every declared secret, var and `--managed-var` from that file alone (`readDeployValues`), never from
  `process.env`, so a name such as `BUN_OPTIONS`, `PATH` or `CLOUDFLARE_API_TOKEN` is only ever the deployed Worker's
  own value. Outside a runner they come from the environment. In a runner the checkout's `pipeline.build` runs in the
  build and gets the declared vars and the managed values that are not credentials (`buildValuesOf`), never a secret,
  never a managed credential, never an undeclared var. A local deploy's `pipeline.build` still gets the declared secrets
  and vars and the managed values (`buildEnvironment`), never under a platform credential name or the name of a Postgres
  environment's provisioning secret, which it does not inherit either (`withheldFromBuild`).
- **A contract application from framework 0.9 runs in its Durable Object; an older one keeps its stateless Worker**
  (ADR-0065, ADR-0062). The release gate is `runsInObject` (`src/contract-support.ts`), read from the release the
  application pins: `applicationRelease(ProviderEnvironment.access)` in `control.ts`, which also fills
  `CloudflareRunnerJob.approvedAccess.framework`, the release the deployer reads. Before 0.9, `control.ts` refuses a job's, a webhook's
  or a public procedure's key, installation mail and token purposes (`assertStatelessEnvironment`) before the runner is
  asked, and sends no `FABRIKA_PROXY_SECRET`; the deployer gives that Worker no object, bucket or tick. An approved
  access that names no release (a Control older than the runner) deploys the stateless shape; a run without approved
  access (a local deploy) deploys the object.
- **What an application on Cloudflare cannot run is refused twice** (`assertCloudflareContract`): in `control.ts`
  before the clone, and in the deployer from the contract it serves. A file kind or collection with `scan: true` (no
  scanner runs there), and a procedure's or a webhook's `timeoutMs` above `CLOUDFLARE_MAX_HANDLER_MS` (25 s): the
  handler holds the object's transaction, and workerd resets an object whose transaction runs about 30 s. By the release
  it runs as (`CloudflareContractGates`): from `capsJobSegments` (`0.9.0-dev.5`, see below), a job's `timeoutMs` above
  `CLOUDFLARE_MAX_JOB_SEGMENT_MS` (14 min) too, while an older pin and a Control that names no release are not capped;
  below `servesRawSql` (`0.9.0-dev.5`), a site that declares `sql`, whose boot that release refuses on SQLite, and a
  Control that names no release refuses it too. A local deploy runs the object as this release (ADR-0062).
- **The platform writes the application Worker's runtime** (`withApplicationRuntime` in `src/provider.ts`, from 0.9):
  `FABRIKA_APPLICATION` bound first to its own `FabrikaApplication` (`new_sqlite_classes`, so oblaka numbers its one
  migration `v0001` whatever else the application binds, and the tag never moves), `FABRIKA_FILES` to the environment's
  bucket `<env>-<app>-files`, and `triggers.crons` always written when the contract has a job or a file kind: from
  `servesAlarms`, for a release Control names, the hourly repair tick `<m> * * * *` at a minute derived from
  `<env>-<app>` (stable across deploys; the object's alarm runs the jobs); otherwise, for a local deploy or a 0.9.0
  prerelease before the alarm, `* * * * *`.
  Without a job or a file kind it is `[]`, which clears an older tick (wrangler leaves schedules alone when `triggers`
  is absent). From `recordsMigrationBookmark` it also binds the Worker's version metadata as `FABRIKA_VERSION`, which
  names the version in the object's migration record (ADR-0069 §3). The names are
  `@fabrika/app/build`'s. `assertNoFrameworkVariables` refuses an authored binding of any of those names, authored
  version metadata under any name, and authored `triggers` before anything is generated; `assertVersionMetadata`
  (`src/bounds.ts`) refuses a generated `version_metadata` other than the platform's, and any on an older release; `assertApplicationRuntime` (`src/bounds.ts`) refuses any other object binding of that name or
  class, a `script_name` on it, a migration history that does not open with that `v0001` or names the class again
  (a committed `wrangler.jsonc` with a history of its own), another `FABRIKA_FILES` bucket, and triggers the platform
  did not write.
- **The platform writes and owns a contract's private service** (ADR-0097). From `servesServices`, for a release
  Control names, `withApplicationRuntime` binds `FABRIKA_SERVICE` to `FabrikaService` right after `FABRIKA_APPLICATION`
  (oblaka numbers its migration `v0002`), adds `enable_ctx_exports` below compatibility date 2025-11-17 (the default
  from it, where workerd refuses the flag; `ctxExportsByDate`), and, only when the approved contract declares a
  service, one `containers` entry (`src/service-container.ts`: class `FabrikaService`, name `<app>-service`, the
  approved image, the smallest named instance type that covers the declared vCPU and memory, `max_instances`).
  `assertServiceRuntime` (`src/bounds.ts`) refuses any other binding, migration, flag or containers entry, and every one
  of them below the gate. In `provision-resources` (`src/service-ownership.ts`, application deploys, never a dry run): a
  container application of that name linked to another namespace than the script's own `FabrikaService` refuses the
  deploy and names the operator step that deletes it; a pin below the gate on a Worker that already carries `v0002` or
  later is refused (the one-way door, read from the script's `migration_tag`). After the Worker deploys, a contract
  without a service deletes the container application linked to its own namespace. A local deploy refuses a service
  (`servesServices: false`); the local composition always binds the object and says once that the service does not
  start locally: `FabrikaService` starts a container only where the intercepts exist, and Lopata's ignores
  `enableInternet`.
- **Every application's Worker binds the hub of its live connections** (ADR-0105). From `servesLive` (`LIVE_SINCE` in the
  import-free `src/live-gate.ts`) `withApplicationRuntime` binds `FABRIKA_LIVE` to `FabrikaLiveObject` third, so its
  migration is `v0003`, whether or not the contract declares `realtime`: a class that came and went with the contract
  would renumber the ones after it. `assertLiveRuntime` (`src/bounds.ts`) refuses any other binding or migration of the
  class, and both below the gate. A hub nobody calls is never created and costs nothing. `liveHub` on the control
  provider answers `servesLive`, and only then does Control hand over `FABRIKA_LIVE_KEYS`. The door is one-way like the
  services' one, and `assertClassesKept` (`src/service-ownership.ts`) reads both from the script's `migration_tag`.
- **Two kinds of release gate** (`src/contract-support.ts`). `releaseAtLeast` counts a prerelease as its minor:
  `runsInObject`, `pinsGeneratedEntry` and `servesOps` hold from every 0.9.0 prerelease. `releaseFrom` compares the whole
  version in semver precedence: `servesDataOperations` (the barrier's `state` and `migrate`, the backups, the migration
  phase, the side restore), `servesAlarms`, `capsJobSegments` and `servesRawSql` hold from `0.9.0-dev.5`, because the prereleases on
  npm before it (`dev.0`–`dev.4`, `cloudflare.1`–`cloudflare.2`) run in the object without any of them, and a platform
  upgrade keeps deploying them as they ran (ADR-0062). Every `cloudflare.<n>` sorts below `dev.5`. `0.9.0-cloudflare.3`
  was cut from `main` at `dev.8`, so the three gates on `OBJECT_OPERATIONS_SINCE` read it as `dev.8`
  (`CHANNEL_OBJECT_RELEASES`). `servesRawSql` and `checksSqliteSchema` still read it as older: its deploy still refuses
  `sql` and still skips the SQLite schema check, though its CLI could run it (backlog 240). The first deploy after
  `servesDataOperations` turns on records the barrier, so a migration that may change stored data is refused on that
  deploy and passes on the next. A new gate on something those prereleases lack uses `releaseFrom`; `published-prereleases.ts` lists them
  for the tests. Every gate reads the application's pin (`applicationRelease`: `ProviderApprovedAccess.framework`),
  never `checker`, which is this platform's patch of the pin's minor and would pass every `releaseFrom` gate for a
  prerelease pin. An access approved before Control recorded the pin reads as `<major>.<minor>.0-0` of its reader:
  the minor gates hold, every `releaseFrom` gate fails closed. An older Control still sends `checker` as the job's
  `framework`, so its runs keep that error until Control is upgraded; an older runner reads the pin as it read
  `checker`. `dataOperations` on the control provider answers `servesOps && servesDataOperations`.
  `recordsMigrationBookmark` holds from `MIGRATION_BOOKMARK_SINCE` (`0.9.0-dev.49`, in the import-free
  `src/migration-bookmark-gate.ts` the release script reads), the first release whose object records a bookmark and
  migrates in one transaction; `migrationBookmark` on the control provider answers
  `servesOps && recordsMigrationBookmark`, and Control then migrates without a read-only window (ADR-0069 §3).
  `release:validate` refuses a release at or above that gate whose framework source lacks that boot.
  `servesServices` holds from `SERVICES_SINCE` (`0.9.0-dev.91`, in the import-free `src/service-gate.ts`), and
  `release:validate` likewise refuses a release at or above it whose framework source lacks the service classes.
  `servesLive` holds from `LIVE_SINCE` under the same rule, for `FabrikaLiveObject`.
- **An application may keep its data in Postgres through Hyperdrive instead of its Durable Object's SQLite**
  (`database: { kind: 'postgres', provisioningSecret }` in `defineApp`, `configDatabase` in `src/authoring.ts`; the
  provisioning secret is the deploy's alone and is refused in `pipeline.secrets` or `pipeline.vars`). Control records
  `storage: 'postgres'` in the access snapshot from the static read of the root `fabrika.config.ts`, and
  `ProviderApprovedAccess.storage` carries it. `servesPostgresDatabase` holds from `POSTGRES_DATABASE_SINCE` (in the
  import-free `src/postgres-gate.ts`). `validateAccess` (`validateStorage` in `src/control.ts`) refuses a Postgres access
  below that gate, one whose environment deploys a config other than the root `fabrika.config.ts`, a storage other than
  the published access's once a run deployed (Control's `storageChangeRefusal`), and a contract that owns its database on either
  storage (ADR-0098 rule 8). On Postgres `opsChannel`, `dataOperations` and `migrationBookmark` answer false: the
  environment has no ops channel, and its backups are its operator's.
- **The deploy of a Postgres environment** (`src/provider.ts`, `src/database.ts`, `src/provision-database.ts`,
  `src/postgres-bundle.ts`). `deploymentDatabase` reads the loaded config's `database` with `configDatabase` and refuses
  one that disagrees with the approved `storage` in either direction, or below `servesPostgresDatabase`. An authored
  application Worker named outside `<app>` or `<app>-…` is refused (`assertSwitchableName`): Control finds the Worker it
  switches off through the proxy and writes only to that name (`applicationScript`). The build copies
  `db/migrations/*.sql` to `postgres/app/` and the framework's migrations at the application's release to
  `postgres/framework/` and asks the CLI with `appBuildDatabaseArgument('postgres')`. `provision-database` (between
  `provision-resources` and `deploy-worker`) runs `provisionApplicationDatabase` from the runner's own code over the
  provisioning URL (`CloudflareDeployRun.databaseProvisioningUrl`, read by the secret's name from the run's values),
  with the live triggers of the approved contract (ADR-0106; `contractEnvironment` names the same ones to the application in
  `FABRIKA_LIVE_TRIGGERS`, whose own release may make others of that contract),
  with the marker `<IAM issuer host>/<app>@<env>` and the roles named after `<prefix><env>` (`roleScope`), then POSTs
  or PUTs `<prefix><env>-<app>-database` over the runtime slot it chose (`dml_…` or `dm2_…`) with caching disabled and
  reads it back. It first reads the slot the config holds from the config's `origin.user` (`slotOfUser`, the one place
  that maps a login user to a role) and hands it on as `pooledRole`; a config that names none falls back to the records
  in the database, and the log says so. A rotated credential moves the config to the other slot; `retire-database-role`, right after
  `provision-database`, ends the login of the slot the config left only in a later deploy, once the database records
  that the config has held the new slot for 15 minutes and no session of the old one started since. It never fails the
  run (a warning, retried by the next deploy). A password changed in the database, a disabled login or an unfinished or overtaken
  rotation is refused before any migration or write (`slotRefusal`). The secret's name is the one Control approved
  (`RunnerApprovedAccess.provisioningSecret`; `deploySource` refuses another): the runner refuses a job with a variable of
  that name or one that holds the URL or its password (`provisioningSecretRefusal`; a first preview names no secret, so
  it compares every one that may be such a URL) and `buildValuesOf` never hands one to the build. `withApplicationRuntime` binds `FABRIKA_DATABASE` (`CLOUDFLARE_DATABASE_BINDING` of `@fabrika/app/build`) at
  `PENDING_HYPERDRIVE_ID` and Smart Placement; the step writes the real id, and `deploy-worker` refuses a config still
  pending. `assertProvisioningCredentialKept` refuses the URL or its password by value under another name; a private
  service beside Postgres is refused (ADR-0065 §10). `assertNoAccountToken` refuses `CLOUDFLARE_API_TOKEN` in `pipeline.secrets` or
  `pipeline.vars` on a local deploy only, which reads them from the operator's environment; an approved run keeps deploying (ADR-0062). `hyperdrive.live.test.ts` probes all of it on a real
  account and cluster.
- **From `servesOps` the platform composes Control's ops channel** (ADR-0069, `src/provider.ts`): `platformProxied`
  builds the proxy's table with `contractProxyTable(…, { ops: true })`, which adds the canonical ops row, and
  `withApplicationRuntime` writes `FABRIKA_APPLICATION_OBJECT` and `FABRIKA_APPLICATION_OBJECTS` as plain vars from the
  pointer Control records (`ProviderDeployInput.applicationObjects`, which the runner forwards as
  `FABRIKA_RUNNER_APPLICATION_OBJECTS`), by default `application` and `application,rehearsal` (the ops channel also
  reaches the object a backup is rehearsed in, ADR-0070); a side restore moves it (ADR-0070 §9). Only for a release Control names; an environment without a domain gets no row (no Custom Domain carries it). An
  older pin, a Control that names no release and a local deploy get neither, and a later deploy without them drops
  them with the version's vars. The proxy Worker forwards the row's request to `APP` with `Authorization` and no token,
  as the decision marks every `protocol` row; authored copies of the variables are refused by the framework-variable
  rules below.
- **From `pinsGeneratedEntry` the application Worker runs only the entry the deploy regenerates** (`src/contract-support.ts`).
  For a release Control names at or above that gate, `assertGeneratedEntry` (`src/bounds.ts`) requires the Worker's
  `main` to resolve to `fabrika/entry.generated.ts` beside the config, and refuses `workflows`, `containers` and any
  Durable Object binding but `FABRIKA_APPLICATION` (and, from `servesServices`, `FABRIKA_SERVICE` and the one
  containers entry the platform derives, checked by `assertServiceRuntime`): the generated entry exports no other class. The `check` step (below)
  then runs the application's own `fabrika app build --provider=cloudflare --config=<config>` in the config's
  directory after the tests, so the entry and the inlined migrations come from the pinned commit, not the committed
  copies. The CLI is the first `node_modules/.bin/fabrika` from the config's directory up to the executor's working
  directory (where the runner installed), never above. It is checkout code whose failed output is logged, so it
  inherits nothing of the executor's environment or the run's values: it gets `PATH`, `HOME` and `TMPDIR` only. An
  older release and a Control that names no release keep their authored `main` (ADR-0062); a local deploy keeps it
  too, and has no `check` step.
- **No secret reaches `process.env` or the importable `env`.** workerd fills `process.env` at module evaluation under
  `nodejs_compat` from compatibility date 2025-04-01 (or with `POPULATE_PROCESS_ENV_FLAG`), and the `env` any module
  imports from `cloudflare:workers` is every binding unless `NO_IMPORTABLE_ENV_FLAG` is set. `CLOSED_ENVIRONMENT_FLAGS`
  (`src/proxy.ts`) pairs each opt-out with its opt-in. `withoutProcessEnvironment` (`src/provider.ts`) adds both
  opt-outs to every application Worker it deploys and refuses an authored opt-in; the proxy Worker carries them from
  `createCloudflareProxyWorker`; and `assertProcessEnvironmentClosed` (`src/bounds.ts`) refuses a generated config of
  either without them. The platform's own Workers set both in their configs.
- **Every managed credential is a Worker secret, uploaded with the version** (`src/managed-secrets.ts`): token keys,
  workload keys, mail, the platform transport, the Operations DSN, the IAM RPC key and the proxy secret. The executor
  parses what its job carries with `parseManagedEnvironment` (`@fabrika/auth-core`, in `command.ts`), and an entry is a
  secret exactly when it is a `credential` (`isManagedCredential`, fail closed); the identities, origins and the release
  are plain vars. `wrangler deploy --secrets-file` (wrangler 4.74 or newer) reads them, as JSON, which wrangler never
  expands (from 4.153 it expands `$VAR` in a dotenv file, process values first), from a 0600 file in a
  directory of its own, removed however the deploy ends; never write one into a generated config. After the deploy,
  `deleteStaleSecrets` deletes each framework secret the Worker still holds that this deploy no longer writes.
- **Control writes a re-issued workload key without a deploy** (`managedCredentials`, `src/worker-secrets.ts`): it reads
  the platform proxy's settings (`<env>-<app>-proxy`), writes only to the Worker that proxy binds as `APP` and only when
  that name is `<env>-<app>` or below it (not the proxy), and `PATCH`es its settings as `wrangler secret bulk` does: one
  new version with the named secrets replaced and every other binding inherited by type and name. Cloudflare deploys it
  at once; the object takes the values up when it restarts on the new version, minutes later, which Control's overlap
  covers. The account token goes only to Cloudflare's API, with no redirect followed, and no value reaches an error.
- **A rollback deploy resets the application's objects at once** (`ProviderDeployInput.rollback`, `src/code-update.ts`,
  ADR-0069 §3). Once the runner reports success, the control-side `deploy` finds the application Worker through its
  proxy's `APP` binding, as the secret write does, and deploys the version its serving deployment runs at 100% again
  with `code_update_strategy: immediate`; `reconcile` does the same for a rollback run a successor settles
  (`ProviderReconcileInput.rollback`). A split is refused. The call is bounded at 30 s (`CODE_UPDATE_TIMEOUT_MS`); a
  failure or a timeout is one run-log line and the run still succeeds: the rollback is deployed, and the deferred update
  reaches the objects within the delay the runner reported (300 s). Only an accepted update returns `replacedRunning: true` from `deploy`, which lets
  Control open a rewound object after 30 s instead of 360 s; `reconcile` never returns it. Every other deploy keeps the
  deferred default.
- **Every application deploy pins its objects' code update** (`wranglerDeploy`, `src/code-update.ts`): the application
  Worker's `wrangler deploy` passes `--durable-objects-code-update-mode deferred 300s` (`APPLICATION_CODE_UPDATE_DELAY_S`
  of `@fabrika/provider-contract`, which Control's waits derive from), its proxy and every other Worker pass none. The
  strategy belongs to one deployment: a `wrangler deploy` without the flag gets wrangler's own default (deferred 300 s in
  4.170, which a wrangler release may change), and a deployment the API creates without one (a secret write, Control's
  settings `PATCH`) gets Cloudflare's and replaces the delay of the deploy before it (probed live). So a deploy creates
  no deployment after its pinned one: `pipeline.secrets` ride in the upload (`versionSecrets`), and a stale-secret sweep
  that deletes anything deploys the application once more. The runner reports the delay in its status (`codeUpdateDelaySeconds`). A platform component names its
  own only through `codeUpdateDelay` (the runner: `RUNNER_ROLLOUT_GRACE_S`, its container's rollout grace); an
  application config that sets `durable_objects.code_update_strategy`, or any `durable_objects` key but `bindings`, is
  refused (`src/bounds.ts`). It needs wrangler 4.141 or newer; an older one refuses the flag and fails the deploy. Every
  deploy also passes `--no-upload-source-maps`: wrangler 4.150 started uploading source maps by default, and the
  platform's uploads stay as they were (Operations holds the application's source maps).
- **Control issues a proxy secret per environment** because the provider declares `applicationHopSecret`
  (`createCloudflareControlProvider`): the application Worker forwards every request it does not serve itself (the SPA
  and link mounts' static requests, ADR-0065 §9) to its object with it, and the object refuses a request without it.
- **Every framework variable of each generated config is the platform's** (`assertFrameworkVariables` in
  `src/bounds.ts`, before provisioning and before each deploy): a binding's `configureBinding` writes the config
  after the deployer injected its values, so the config is where `FABRIKA_CONTRACT_DIGEST` is checked.
- **`checkoutRelativeDirectory` is the one application-root normalization.** The runner resolves `workerDir`
  with it, and `applicationRoot` hands it to Control, which reads the run's snapshot there. Never add a second.
- **`cloudflareRunnerJobSchema` validates VALUES.** UUID run id, `https:` repo URL, a ref with no leading
  `-` and no whitespace, `[a-z0-9-]` env, contained relative `workerDir`/`configPath`, literal
  `domain`. Every field becomes an argv element, a path or a hostname inside the container. `crossOrigins` passes
  `isCrossOrigin`, at most `MAX_CROSS_ORIGINS`, each once, never `domain`'s host.
- **The environment's cross-origin list reaches the proxy Worker it builds** (ADR-0022 "Cross-origin endpoints"):
  `ProviderEnvironment.crossOrigins` → `CloudflareRunnerJob.crossOrigins` → `FABRIKA_CROSS_ORIGINS` (a JSON array the
  runner sets last, like `FABRIKA_INSTALLATION_APPS`) → `CloudflareDeployRun.crossOrigins` → `createCloudflareProxyWorker`.
  There is no namespace proxy to republish: an operator's change applies on the environment's next deploy.
- **So does whether it serves MCP tools** (ADR-0109): `ProviderEnvironment.mcp` → `CloudflareRunnerJob.mcp` →
  `FABRIKA_MCP_CLIENTS` → `CloudflareDeployRun.mcp`. The proxy Worker gets the contract's tools, or an empty list without
  the setting, as the environment's row says it after the run's access is approved (`withPublishedSettings`); an older runner reads no such field and serves none.
- **The generated wrangler configs are the one thing checked** (`src/bounds.ts`), never the objects that
  emitted them: a checkout's own `Bindable`, a `ServiceReference` subclass or a raw option writes whatever it
  likes into a config. `generateWranglerConfigs` runs oblaka's own `ResourceProcessor` (a deep import of
  `oblaka-iac/src/commands/…`, so a pin bump re-checks it) with every resource applied in dry-run mode and a
  client that refuses to authenticate, before provisioning; `assertGeneration` checks those configs, every
  resource the run applies by the remote name it adopts (a KV namespace's config holds only its id), and that
  every D1 `database_id` and KV `id` is one this run handed out. `assertGeneratedConfigs` runs again in
  `deploy-worker` on the configs oblaka really wrote, before the first `wrangler deploy`, because a stateful
  binding can emit differently the second time. `platformResources: 'allow'` exists for fabrika deploying its
  OWN components (the installation CLI and `dryrun-verify`); it keeps only the route bound. A checkout is
  never opened with it.
- **What a generated config may carry:**
  - keys only from `CONFIG_KEYS`; anything else (`build`, `site`, `tail_consumers`, an unreviewed binding
    kind) is refused. Adding a key is a security decision: it must not be able to name a resource, run a
    command, or publish a directory. The platform proxy's config alone may also carry `define`, exactly the one
    `PROXY_MANIFEST_DEFINE` literal the deployer baked (`assertBakedManifest`);
  - exactly one application config beside the platform proxy's: "only the application Worker and its proxy
    are deployable";
  - on every name it binds — the Worker's own name, `services`, D1, R2, queues, containers, workflows, a
    Durable Object's `script_name`, a migration's `transferred_classes[].from_script` — no `PLATFORM_RESOURCE_NAMES` name (both schemes of `src/platform-names.ts`,
    whatever the installation uses) and no other application's name. The bound is on the REMOTE name: an env name
    may contain `-`, so env `prod-propustka` + Worker `worker` lands on IAM's `prod-propustka-worker`; a remote name
    that equals or ends with `-<platform name>` is refused. The state namespace is matched exactly, because
    `KVStateStorage` uses it verbatim. No name may be an application's oblaka state namespace either: the run's own
    (`DeploymentBounds.stateNamespace`), `<prefix><app>-state` of any application of the installation, or a custom
    one Control records for any Cloudflare deployment (`CloudflareRunnerJob.stateNamespaces` →
    `DeploymentBounds.stateNamespaces`), because the state is the ownership record the guards below read. A deployment
    keeps its state only in its own application's: `stateNamespaceRefusal` (`src/control.ts`) answers Control's save
    (`targetRefusal`) and each deploy before the clone; environments of one application may share one. No KV
    namespace an application applies has a title ending in `-state` (`STATE_NAMESPACE_SUFFIX`): it would be the default
    state namespace of an application id not registered yet, whose first deploy would trust its records;
  - an application config has no `routes`, and `workers_dev` and `preview_urls` are `false`. Cloudflare turns
    both URLs on by default. Only the proxy the deployer built is routed, and only on the run's own domain.
    A runner deploy runs no repository code beside the account token (ADR-0086), so this holds against the checkout.
- **An application binds IAM's Worker by the remote name Control names** (`CloudflareRunnerJob.iamService` →
  `FABRIKA_IAM_SERVICE` → `CloudflareDeployRun.iamService`), which `IamApplicationReference` writes over the
  `${env}-propustka-worker` the application's own `iamServiceReference()` emits, in the application Worker and its
  proxy, and the bounds check. IAM deploys in the installation's env (`prod`), an application in its own, so the
  env-prefixed name is a Worker that does not exist outside `prod`. Control's Worker carries the name as its
  `FABRIKA_IAM_SERVICE` var. A job without it (an older Control, a local deploy) keeps `${env}-propustka-worker`.
- **An app binds IAM only at its `PropustkaApplication` entrypoint** (`iamServiceReference()`,
  `IAM_APPLICATION_ENTRYPOINT` in `src/proxy.ts`), and so does the proxy Worker the deployer builds. IAM's
  default export also issues and revokes keys and approves devices, which only platform components
  (`platformResources: 'allow'`) may bind. The entrypoint name is pinned against IAM's exports by
  `packages/iam/src/__tests__/index.test.ts`.
- **Every IAM binding names its own application in `props`** (ADR-0067 §3). The deployer wraps the application Worker's
  `IAM` binding in `IamApplicationReference`, which stamps `props: { app: '<app>@<env>', worker: 'application' }` on the
  generated entry; the proxy Worker's binding carries `{ app }` only (`iamBindingProps`). IAM reads `ctx.props.app` as
  the caller's transport identity and refuses `requestDelegation` over a binding marked `application` (ADR-0022 rule 6),
  so the bounds refuse an IAM binding under any name whose `props` are not exactly its Worker's. The proxy's stays
  unmarked so that a proxy deployed by an older release keeps obtaining grants.
- **A checkout's Worker graph is rebuilt from this package's `Worker` class** (`runnerWorkerGraph`,
  `src/checkout.ts`). The checkout installs its own `oblaka-iac`, so this package's own `instanceof Worker` checks
  fail on its objects (oblaka's processor recognises them by resource kind since 0.0.23). A Worker is recognised by
  `getId().resource === 'worker'`; its options are carried over as they are, and other bindings stay the
  checkout's objects. `isolated-checkout.test.ts` deploys a config with a second copy of `oblaka-iac`.
- **`assets` is ALLOWED but BOUNDED** (on the generated config). Its `directory` is resolved against the
  generated `wrangler.jsonc`'s own directory and uploaded publicly, and wrangler's walk ignores only
  `.assetsignore`/`_redirects`/`_headers` — no dotfile or `.git` skip — so `.` on a root `workerDir` would
  publish the checkout's `.git/config` and the clone token in it. It must be a relative path with no `..`,
  no `.git` segment, and at least one real segment; sub-keys are their own allowlist (`ASSETS_KEYS`).
- **A contained `assets.directory` is then WALKED on disk** (`src/assets.ts`). wrangler `stat`s each asset
  instead of `lstat`ing it, so a committed symlink to `/proc/self/environ` or to `.git/config` would upload
  publicly; the walk uses `lstat` and refuses the first link, or anything that is neither a regular file nor
  a directory, bounded at 50 000 entries. A missing directory is wrangler's own error and is left to it.
  `platformResources: 'allow'` skips the walk.
- **The platform stages a contract application's SPA files** (`src/spa-assets.ts`, ADR-0065 §9). On the object runtime,
  an application Worker that declares no `assets` and whose contract has an SPA or link mount gets
  `assets: { directory: 'fabrika/assets', binding: 'ASSETS', run_worker_first: true }`, and the `deploy-worker` step,
  after `pipeline.build` and right before the walk below, empties that directory and copies each mount's build
  directory (from the application root) into it at the mount's prefix: the most specific mount owns a path, a `.map`
  and Workers Assets' own `_headers`, `_redirects` and `.assetsignore` at the root are left out, and so are what the
  mount's own `.assetsignore` excludes (the `ignore` package, wrangler's matcher, relative to the mount's directory;
  a directory is tested with its trailing `/`) and `.git`, `.hg`, `.svn`, `.bzr` at any depth (`VCS_NAMES`, outside
  the ignore rules so a `!` cannot bring them back); a symbolic link
  anywhere on a mount's path (`x/etc` with `x -> /`: `resolve` reads only text, so every segment is `lstat`ed), on the
  way to `fabrika/assets`, or in the tree, and a special file, are refused, and a missing directory fails the step
  naming the mount. A page route that names no file gets the mount's `index.html`; a missing asset stays 404.
  `bindingAssets` of `@fabrika/app` reads the request path from it as it is, with the mount's `index.html` for a path
  that names no file. An authored `assets` is kept as it is (a committed config of an application that needed it
  before the platform derived it); never merge the two.
- **That walk runs in the `deploy-worker` step, immediately before each `wrangler deploy` spawn** — NOT in
  the deployer's checks before the first step, which stay pure of it. The checkout's own `pipeline.build` runs between the two, so a build
  line `ln -s /proc/self/environ public/x` would defeat a check made any earlier. One check, at the only
  moment the tree wrangler reads is final; never add an early duplicate, which would imply a guarantee
  those checks cannot give.
- **Codecs validate on the way in.** A module default imported from a runner checkout is untrusted —
  narrow it with `isCloudflareAppConfig`, never assume the shape.
- **`defineApp` without `resources` builds the application Worker itself** (`src/authoring.ts`), from the values the
  bounds require: name `<app>` (remote `<env>-<app>`, the deployment's own prefix), `main`
  `./fabrika/entry.generated.ts`, `routes: []`, `workers_dev` and `preview_urls` off, `IAM` as
  `iamServiceReference()` after the author's `worker.bindings`; only `worker.bindings`, `compatibility_date` and
  `compatibility_flags` are the author's, the last but for the `process.env` and importable `env` flags the deployer owns
  (see "No secret reaches `process.env` or the importable `env`"). It does so inside the checkout's own package, and the config it returns
  always carries `resources`, so `isCloudflareAppConfig` reads it as before. Never move the default into the
  deployer. An executor older than this release still refuses a schema-less contract config (`assertContractSchema`);
  it never meets one, because such an application pins a framework release Control refuses until the platform is at
  least as new (`readerFor`, ADR-0062), and an installation deploys its runner with its Control from one `fabrika.ref`
  (the pair form: the runner first, then Control).
- **The local run is composed by the deploy's code** (`composeLocalApplication`, `src/provider.ts`): the platform proxy,
  the IAM identity, the connector bindings, the object, the files bucket and the repair tick of a release that serves
  alarms, with the framework values and a fresh proxy secret written as plain vars into the ignored `wrangler.jsonc`.
  The composition helpers take an `ApplicationTarget`, the part of a run they read, so both paths share them. No deploy
  calls it. Its SPA files are staged by `stageLocalAssets`, the deploy's `stageSpaAssets` over the application root,
  awaited at the top of `oblaka.ts` (oblaka imports the module before it calls the synchronous `define` callback);
  `composeLocalApplication` binds `ASSETS` as a deploy does and refuses a contract with an SPA or link mount without
  what was staged for exactly those mounts, or with it beside an authored `assets`. The local proxy carries its manifest
  as the `FABRIKA_PROXY_MANIFEST_JSON` variable, not the deploy's `define`, which Lopata does not apply; `proxy-worker.ts`
  reads the variable only when its bundle has no baked manifest, so a deployed proxy never does. `workloadKeys` (exactly
  the contract's `FABRIKA_<KIND>_<NAME>_KEY` variables, each a `px_` key) are written like the other framework values;
  `issueLocalWorkloadKeys` (`src/local-workload-keys.ts`) issues them through IAM's `workloads.issueKey` with the
  provisioning key, as Control does, over `createIamAdminClient` (no redirect followed).
- **The proxy Worker sends a tool's call through the application's own binding** (`forward`, ADR-0109): `/mcp` of an entry
  with `mcp` goes to the service with its method and body, and `mcp.test.ts` compares the call with the same request sent
  directly, header by header.
- **This package is one of the four that relax two strict flags for oblaka** — see the root
  CLAUDE.md. Keep our own code strict; never work around oblaka with a cast.
- **A failed deploy reports whether it changed nothing** (`untouched`, `ProviderTerminalOutcome`). The executor writes its
  verdict to the outcome file on every failed, non-dry deploy (`failedDeployOutcome`, `src/cli.ts`): untouched when it failed
  before its first step, or when only `build`, `check` and `provision-resources` ran (`changedNothing`, `src/plan.ts`, an
  allowlist). The runner sets it itself for a refused job,
  a failed clone, install or build (the build holds no credential), and keeps the executor's only on a failed run. Control then reopens an object a migration
  deploy restricted. Absent means "may have changed something". Repository code cannot forge the report: the build
  has exited and been reaped before the runner clears the file, and the deploy runs none of its code (ADR-0086).
- **The plan is ordered step kinds**, not free-form work: `build` → `check` → `provision-resources` →
  `migrate` → `deploy-worker` → `reconcile-schema`. `build` is present exactly when the config sets
  `pipeline.build`, and `check` exactly when Control approved the run (`run.approved`, `platformResources: 'refuse'`):
  a local deploy and fabrika's own components (`allow`) are not checked. `runSteps` executes them in the order supplied
  and never interprets a step's `kind`.
- **`provision-resources` ends by waiting until `GET /queues?name=` finds every queue oblaka provisioned** (`src/queue-visibility.ts`,
  at most 120 s a queue, requests included, every real deploy). wrangler provisions a queue binding that lookup misses and
  fails with 11009 on the taken name; the lookup lags behind a queue oblaka just created. A queue bound only by its raw
  name is left to wrangler. The lookup reads one page: its `result_info` counts the whole account, not the answer.
- **`check` refuses what the Zerops build refuses, in its order, before any resource is touched** (`runChecks`,
  `src/provider.ts`). Every command gets only `PATH`, `HOME` and `TMPDIR`, the schema check on Postgres two variables
  more (below). The application's tests run first (`contractChecks` of `@fabrika/app/build`). For a release that pins the
  generated entry, what they may have left behind is then redone: every `node_modules` from where the runner installed down to the application directory (each
  one the CLI is looked for in) is emptied, `bun install --frozen-lockfile` runs where the runner installed, the entry is
  regenerated, the platform tsconfig is written afresh (never through a file or link the tests left), then `tsc` at the
  platform TypeScript, `fabrika-check` at the checker release, and the application CLI's `SCHEMA_TYPES_CHECK` (only when
  the contract declares a table). On Postgres that check needs a live database: `withThrowawayPostgres`
  (`src/throwaway-postgres.ts`) creates a PostgreSQL 18 cluster on a unix socket in a private temporary directory, the
  CLI's `db migrate` migrates it from scratch, and it is stopped and removed whatever happens (ADR-0065 §10). Only those
  `fabrika db …` commands get a database, as `FABRIKA_APP_ID` and `FABRIKA_APP_DATABASE_URL`, and it is the throwaway one:
  never give a command of the build the environment's URL, and never skip the check where the server binaries are
  missing. An older release keeps its authored `main`, and runs only the tests and the checker, which reads no generated
  entry.
  This guards against accidental leftovers, not a hostile test: Bun hardlinks installed files to its cache, so a test
  that edits an installed dependency in place edits the cache, and the frozen reinstall brings the edit back. In a
  runner the step runs in the build sandbox (ADR-0086), so a hostile test can defeat a check but reaches no credential.
  The sandbox may have no network: `build --fetch-tools` fetches TypeScript and the checker at their pinned releases
  into the build user's `bun x` cache while it still has network.
  The error names the check (`tests`, `tsc`, `fabrika-check`, `fabrika db migrate`, `schema types are stale`) and keeps
  the last 2,000 characters of its output. A stale schema first runs the CLI's `SCHEMA_TYPES_WRITE` and logs the file it
  wrote as `printedSchemaTypes` (`printRegeneratedSchemaTypes`: the file removed before, read without following a link,
  at most 1 MiB), so an MCP author commits it
  from the run log; the run still fails. A contract without a table runs the check whenever `db/migrations` holds a
  `.sql` file, and prints a stale file without failing. The checker release is `approvedAccess.checker`: a Control older than the
  runner sends none, and the step then fails saying to upgrade Control; it never skips the checker. A release before
  `checksSqliteSchema` (`0.9.0-dev.5`; every `cloudflare.<n>`) has a CLI that checks no SQLite schema, so that check is
  left out and the log says so (ADR-0062). The schema check gets `--config=<config>` only for a config of another name,
  and only from `SCHEMA_CHECK_CONFIG_SINCE` (`namesSchemaCheckConfig`): an older CLI refuses any argument, so for such a
  config it is left out the same way, and the log says why.
- **Only declared application secrets reach the Worker.** Control hands the deploy every secret stored for the
  environment; `deploy-worker` uploads those `pipeline.secrets` names with the config's own Worker's version (one
  `--secrets-file` with the managed credentials; a value loses its trailing whitespace, as `wrangler secret put` trimmed
  it, and a deploy whose generated configs hold no such Worker is refused), and logs every other one by name
  (`undeclaredSecrets`), never its value, so a secret set in the console but not declared does not vanish silently. A
  declared one without a value fails the deploy before any step (`assertDeclaredSecrets`), naming every missing name and
  the environment, never a value, before any resource is provisioned or migrated.
- **The proxy topology is: public Worker owns the route, private application Worker is bound to it.**
  IAM remains a global service binding, at its application entrypoint. See ADR-0022.
- **`deploy-worker` deploys the generated configs in dependency order** (`src/deploy-order.ts`), not oblaka's,
  which lists the proxy first. wrangler refuses a service binding to a script with no deployment yet (code 10145),
  so on a first deploy every Worker another generated config binds as a service goes before its binder: the
  application Worker, then `<app>-proxy` (Control's Worker, then its proxy). A cycle among them is refused.
  The application's stale secrets are swept only after every Worker is deployed, so a failed sweep fails the run
  without leaving the new application behind the old proxy. Each `wrangler secret delete` is a deployment without the
  code update delay, so a sweep that deleted any deploys the application Worker again, pinned.
- **Every application's proxy Worker is the platform's (ADR-0048).** The config's `resources` returns the
  application Worker; a Worker that binds `APP` (a proxy of its own) is refused. The deployer wraps it in
  `createCloudflareProxyWorker`, named `<app>-proxy`, from this package's own entrypoint and directory — the
  runner image's copy, never a checkout's `node_modules` copy. The proxy enforces the contract application's
  endpoint table (`contractProxyTable(artifact)`). The contract is the one Control approved
  (`CloudflareDeployRun.contract`). Only outside Control is it read from the config's directory by
  `@fabrika/check/contract`'s static reader (`readContract` collaborator) — never evaluated. The deployer writes
  `FABRIKA_CONTRACT_DIGEST` into the application Worker. The proxy's manifest is baked into its bundle through
  wrangler's `define` (`PROXY_MANIFEST_DEFINE`, read by `proxy-worker.ts` as `__FABRIKA_PROXY_MANIFEST__`), not a
  Worker variable, which Cloudflare caps at 5,120 bytes; the wire format is unchanged. An IAM schema whose `contract: true` disagrees with the
  contract is refused. The manifest entry carries the contract's CSP origins and the origin of the run's
  Operations ingest (`operationsOrigin`, never the key): Control names it (`ProviderEnvironment.operationsOrigin`, the
  job's `operationsOrigin`, `FABRIKA_OPERATIONS_ORIGIN` set last by the runner); a job from an older Control names none,
  and the executor derives it from `FABRIKA_OPERATIONS_DSN`. The Worker replaces every header of the policy on
  the application's answer, or applies the file treatment for a download endpoint or a `response: 'file'` row, sets a cacheable row's lifetime
  on its 200 (`applyAnswerCache`), deletes the reporting
  headers, and answers a throwing `APP` binding with a fixed 502 and a missing one with a 503 under the same
  treatment (to a navigation that selects no download, the status's page from `@fabrika/proxy-core`); on an `https` entry both carry HSTS, and on `http` the application's own is dropped. A Worker that
  cannot initialize (no `IAM`, no issuer) answers its fixed 503 with the treatment of the host the manifest names
  (ADR-0022).
  `createCloudflareProxyWorker` takes exactly one of `endpoints` or `installation`. `installation`
  (an installation service's `serviceProxyTable`) is the trusted marker of ADR-0022 "Installation
  entries": only the platform's own service configs pass it, and the deployer never builds it from an
  application's config. Its `IAM` binding is also the delegation issuer the proxy asks for grants. An authored variable under a `FRAMEWORK_VARIABLE_NAMES` name is refused.
- **Another application's names are refused** (ADR-0048). Control sends `<app>@<env>` of every Cloudflare
  deployment in its registry (`CloudflareRunnerJob.installationApps` → `FABRIKA_INSTALLATION_APPS` →
  `CloudflareDeployRun.installationApps`). A remote name belongs to the deployment with the longest
  `${env}-${app}` prefix (exact, or followed by `-`); one that belongs to another application is refused on
  every name the generated configs and the applied resources carry. It is a naming rule, not an ownership
  record (backlog 86). The one exception is the deployer's own: each import of the served contract gets a
  `FABRIKA_CONNECT_<IMPORT>` service binding to the owner's proxy Worker (`<env>-<owner>-proxy`), and
  `DeploymentBounds.connectors` admits exactly that binding, by name and remote, on the application Worker. An
  authored binding under a framework name is refused like an authored variable. Control writes the import's
  `_KEY` (a Worker secret) and `_URL` as managed values.
- **An application's deploy takes over no Custom Domain or DNS record it does not own** (`src/custom-domains.ts`).
  wrangler without a terminal publishes Custom Domains with `override_existing_origin` and
  `override_existing_dns_record` set and has no flag to turn them off, so `provision-resources`, before any resource,
  migration or Worker of the run, reads who holds the run's domain (`platformResources: 'refuse'` only, never on a dry
  run): a Custom Domain attached to another Worker than `<env>-<app>-proxy`, an A, AAAA or CNAME record where no Custom
  Domain holds the hostname yet, or a hostname in no zone of the account fails the step. MX, TXT, CAA and the like stay
  beside a Custom Domain. A hostname the proxy already holds costs one read; a new one also needs Zone Read and DNS Read
  on the account token. The reads go through the `cloudflareApi` collaborator, no redirect followed. This stops a
  takeover through the registry; in a runner deploy a hostile checkout never holds the account token to publish one
  itself (ADR-0086).
  A change of the hostname between the read and wrangler's write is not caught either;
  Control's registry is what keeps two environments off one domain.
- **An installation's resource-name prefix is part of every remote name** (`FABRIKA_CLOUDFLARE_NAME_PREFIX`,
  `parseNamePrefix` and `remoteEnvironment` in `src/platform-names.ts`). It is applied as oblaka's env
  (`<prefix><env>`, never for `local`) and to the state namespace, never to the application id or environment, which
  IAM and Control keep. It travels as the trace rate does: Control's var, `CloudflareRunnerJob.namePrefix`, the
  runner's `--name-prefix=` to both halves of the executor (the build serializes bindings with it), then
  `CloudflareDeployRun.namePrefix`; Control's own API calls (`WorkerSecretsOptions.namePrefix`) use it too. With a
  prefix the bounds refuse any bound or adopted remote name without it. Empty is no prefix, and every name stays as an
  installation without one had it.
- **An application deploy takes over no Worker the installation does not own** (`src/worker-ownership.ts`). In
  `provision-resources`, before the Custom Domain check and any resource (`platformResources: 'refuse'` only, never on a
  dry run), it reads the settings of the application Worker and its proxy: one that exists is owned when its plain
  `FABRIKA_IAM_ISSUER` binding is the run's managed issuer (a run without an issuer owns no mark), or, when it carries
  no binding of that name at all, when the run's oblaka state (its state namespace, keyed by the remote env) records a `worker:` resource of that name whose id the
  Workers API still answers under that name. oblaka creates a missing Worker with a placeholder version before any
  upload, so a first deploy that failed after `provision-resources` leaves a Worker only the state proves. A 404 is
  free. A Worker that carries another issuer is refused whatever the state says: installations without a prefix share
  one state namespace. Both marks are the installation's own records, never the name.
  - A Worker of the installation is refused when its plain `FABRIKA_IAM_APP_ID` names another application, or another
    registered environment of this one (`anotherApplication`). One without the id deploys and gets it.
  - `assertApplicationWorkerKept` refuses a renamed application Worker while the Worker the deployed proxy fronts (`APP`)
    holds the environment's data in its object: a namespace belongs to its script, so the new Worker would start empty.
- **An application deploy binds no Worker or queue of another installation by name** (`src/foreign-references.ts`).
  With an empty prefix the bounds pass every name, so the deploy checks what its configs name without deploying it
  (`nameReferences` in `src/bounds.ts`; the run's own Workers and the installation's IAM left out), twice: on the
  open-time generation between the Worker check and the resource check, and on the configs oblaka wrote, in
  `deploy-worker` before any upload, with the same memoized reads (`foreignReferenceReads`). Application deploys only,
  never on a dry run.
  - A Worker named by `services[].service`, a Durable Object's or workflow's `script_name`, or
    `migrations[].transferred_classes[].from_script` is refused when it carries another installation's
    `FABRIKA_IAM_ISSUER` (`readWorker`, the Worker check's reader).
  - A queue named by `queues.producers[].queue`, `queues.consumers[].queue` or a consumer's `dead_letter_queue` is
    refused when a Worker carrying such a mark consumes it, produces to it, or names it as its own dead-letter queue.
    The queue list is read page by page (`cloudflareList`); one whose end it cannot tell fails.
  - Unmarked Workers and the installation's own stay bindable; a read that fails with anything but a 404 fails the
    deploy. The refusal never prints an issuer.
  - Without a prefix, a missing Worker is refused, whatever its name. Two may be missing: a connector's own service binding
    to its producer's proxy (`NameReference.service` against `bounds.connectors`), and a migration's transfer source
    (`NameReference.transfer`). A missing Worker is not memoized, so the upload check reads it again.
  - A raw `r2_buckets[].bucket_name` must be an R2 resource of the run's generation (`assertDeclaredBuckets`), on the
    generation and again in `deploy-worker`: no API answers which Workers bind a bucket.
  - Not covered: an unmarked Worker of another installation (oblaka's placeholder after a failed first deploy), and a
    connector's producer proxy while it is missing.
- **An application deploy adopts no D1 database, KV namespace, R2 bucket or queue the installation does not own**
  (`src/resource-ownership.ts`, right after the Worker check, same conditions). oblaka adopts one by name when the
  run's state has no record of it, so for each such resource the run applies (from the open-time generation,
  `StepEnv.resources`) that the state does not record under `<kind>:<declared name>`, the deploy looks the remote name up
  in the account; one that exists is owned only when a Worker the Worker check found carrying the mark binds it (D1 by
  id, KV by namespace id, R2 by bucket name, a queue as a binding or as its consumer or producer script). The files
  bucket the platform gives a contract application (`r2_bucket:<filesBucketName>`, only when the run has an application
  runtime) is exempt: Control's pointer is its record. A marked binding passes a KV namespace, but oblaka creates rather
  than adopts one, so a lost state still fails there, safely. The state reader is
  `src/oblaka-state.ts`; never trust a resource by its name alone.
- **`environmentRemains` answers null only after every read succeeded** (`src/environment-remains.ts`): Control then lets a
  first deploy change stored data without a restore point (ADR-0050, gate 17 in `docs/reference/security-deployment.md`).
  It reads the Worker and its proxy, the oblaka state, and the Durable Object namespaces, R2 buckets, D1 databases, KV
  namespaces and queues under `<prefix><env>-<app>`, less another registered deployment's (`foreignApplication`, the
  bounds' own rule), and every `FabrikaApplication` namespace of the env that no other registered deployment is named
  after, because the config may author the Worker's name and the deploy adopts any marked Worker of it. A new kind of resource that stores data and outlives its Worker is added there.
- **`removeEnvironment` deletes one thing: a Postgres environment's Hyperdrive config** (`src/environment-removal.ts`), once
  neither the Worker nor its proxy exists, nor another Worker that binds the config (a config's own `resources` name it;
  found through `objectHolders`, which `environmentRemains` shares) (`running` otherwise, which Control answers 409), never for an environment on
  SQLite, never under another registered deployment's prefix. A 404 is no error and a 403 is a `kept` line, not a
  refusal. The database's schema and roles are only named, with the statements that drop them (ADR-0065 §10).
- **Proxy invocation logs stay disabled.** The reserved handoff callback carries a one-time code in
  its query string, and Cloudflare's automatic invocation metadata is outside the proxy's redaction
  layer. Structured application logs remain enabled and redact request queries.
- **Traces are the installation's choice, written by the platform** (`FABRIKA_CLOUDFLARE_TRACE_SAMPLING`,
  `parseTraceSampling` and `workerTraces` in `src/runner-protocol.ts`). Control sends the rate as
  `CloudflareRunnerJob.traceSampling`, the runner hands it to the executor under the same name, and the deployer writes
  `observability.traces` on the proxy (`createCloudflareProxyWorker`'s `traceSampling`) and on the application Worker
  (`withObservability`), replacing an authored `traces`. Without a rate the platform writes none: the proxy carries no `traces`
  (Cloudflare reads that as off) and the application Worker keeps what it authored; `0` turns them off. A trace records `url.full`, so an installation that turns traces on stores the callback's code there: it is
  single-use and redeemed only with the browser's verifier cookie. It also stores every object SQL statement's bound
  values; `docs/reference/provider-bundles.md` lists what an operator accepts. The proxy Worker records the
  `X-Request-Id` of a request it forwards on its root span (`recordRequestId`, attribute `fabrika.request_id`), as the application
  Worker does, because its service binding `fetch` carries no trace context: the attribute is what joins the two traces.
- **An application Worker's logs are sampled at `DEFAULT_LOG_SAMPLING` (0.1)** unless its config names a rate
  (`observability.head_sampling_rate` or `observability.logs.head_sampling_rate`); `withObservability` writes
  `logs.head_sampling_rate` and leaves `logs.enabled` to inherit `observability.enabled`. A Worker that authors no
  `observability` gets none. Sampling drops whole invocations, `console.error` lines included; errors reach Operations
  through the framework, so the sampled logs are for diagnosis only. The proxy and platform components are not sampled;
  the proxy and IAM (`packages/iam/fabrika.config.ts`) write no invocation logs instead.
- **The files bucket is created near the installation's location hint** (`FABRIKA_CLOUDFLARE_LOCATION_HINT`,
  `parseLocationHint` in `src/runner-protocol.ts`), plumbed as the trace rate is: Control's var,
  `CloudflareRunnerJob.locationHint`, the executor's copy, then `withApplicationRuntime` passes it to the bucket's
  `R2Bucket`. oblaka sends it only when it creates the bucket and adopts an existing one by name wherever it is, so
  the hint never moves a bucket or changes its name or binding. Unset, or a local run, creates without one. The
  bucket's location (`filesLocation`, else the hint) goes on the application Worker as the plain var
  `FABRIKA_APPLICATION_LOCATION_HINT` on every object-runtime release (an older framework ignores it), and `@fabrika/app` passes it on `get(id, { locationHint })`; a deploy
  without it drops the var with the version's vars.
- **Control's side of the data jurisdiction** is `CloudflareControlOptions.dataJurisdiction`: absent, no request and no job
  changes; `jurisdiction: null` is an ended setting, whose stores stay inside and are still looked for there. `buildJob`
  sends a deployment only its own exceptions (`exceptionsFor`) and refuses before the clone what the deployer would
  (`assertObjectJurisdiction`, shared through the oblaka-free `src/jurisdiction-guard.ts`). `src/object-jurisdiction.ts`
  answers where an unrecorded environment's objects are, and throws when it cannot tell. R2 shows a bucket only to a
  request that names its jurisdiction: code that finds one by name asks each of `WorkerSecretsOptions.bucketJurisdictions`.
- **An application deploy is held to the installation's data jurisdiction** (ADR-0113, `src/application-jurisdiction.ts`).
  Control sends it in the strict approved access (`dataJurisdiction`, and `objectJurisdiction` as it recorded it), never
  at the job's top level, which an older runner reads loosely. `heldWorker` asks for every store inside unless an exception
  in force names it, `assertHeldGeneration` checks the generated configs like the bounds do, twice, and
  `assertHeldResources` reads where every existing store lies, those the state records and the files bucket included, which
  `assertResourcesOwned` skips. A new kind of storage is added to all three. A bucket of one name is looked for outside
  first: one inside would hide it. `assertObjectJurisdiction` refuses a release below `OBJECT_JURISDICTION_SINCE`
  (`src/jurisdiction-gate.ts`) for objects recorded in a jurisdiction, whatever the setting says now. The build sandbox
  never gets the exceptions: they name people and stores. `assertObjectsKept` (`src/bound-objects.ts`), setting or not,
  refuses to replace a Worker whose objects lie elsewhere than the job says.
- **Fabrika's own components are held by the same checks** (ADR-0113, `CloudflareDeployerOptions.dataJurisdiction`, `allow`
  only). `installationDataJurisdiction` reads `data-jurisdiction.json` once per stage, from the root of the workflow's
  checkout (`GITHUB_WORKSPACE`) or `FABRIKA_DATA_JURISDICTION_FILE`; never name a jurisdiction in a component's config.
  `src/platform-jurisdiction.ts` adds what an application does not have: the plain variable `FABRIKA_DATA_JURISDICTION` on
  every Worker (`none` once the file ends the setting), by which a later stage without the file refuses to replace it
  (`assertSettingKept`), and the exception
  `email:<provider>` for a configured transport. Without the file that one read of each Worker is all that is new. A
  provider that cannot hold the setting leaves `holdsDataJurisdiction` out of its `installationCli`, and the CLI refuses it.
- **`jurisdictionReport` (`src/jurisdiction-report.ts`) says where the data lies** (`ControlProvider.dataJurisdiction`): the
  account's lists by the installation's names, then each application's bindings. It reads through `storeLocator`, as the
  deploy's check does, and a read that fails is `unreadable`. A new kind of storage goes into both.
- **The file retention takes the same path** (`FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS`, `parseFileRetention`): whole
  days from 30 to 365, unset the default 60, anything else fails the Control stage. Control always sends it
  (`CloudflareRunnerJob.fileRetentionDays`), and `withApplicationRuntime` writes it as the plain var
  `FABRIKA_FILE_RETENTION_DAYS` on every object-runtime release; the object sweeps a removed file's bytes by it
  (ADR-0070 §5). An older runner strips the field, and its deploy writes no var: the object then reads 60. The 365-day
  cap is the platform's own: the object accepts any whole number of at least 30, so a later release may widen it.
- **Control moves a files bucket through `filesRelocation`** (`src/files-relocation.ts`, ADR-0070 §12): R2's REST API
  locates and creates buckets (`<env>-<app>-files-<hint>`, `src/files-bucket.ts`); its S3 API (path-style, region
  `auto`) lists, copies (`CopyObject`, metadata `COPY`), heads, digests ranges and seals, signed by
  `@fabrika/aws-signing` with credentials derived from the account token (its id from `tokens/verify`, the account's
  then the user's; the secret the SHA-256 of its value), never with a key of its own. The signer takes only paths of
  unreserved characters, so a key outside them is refused before any request; every key the framework writes fits
  (`<kind>/<uuid>`, `__fabrika/...`). `bound` reads `FABRIKA_FILES` of the Worker the proxy binds as `APP`, as
  `managedCredentials` finds it. No request follows a redirect; an error names an S3 code, never a message or a body. An
  S3 or REST 4xx other than 408 and 429 throws `ProviderFilesRefusedError` (status, and the S3 code; REST names none;
  `WorkerSecretsOptions.refusesForGood`), which Control does not retry; `create`'s 409 and `location`'s 404 stay answers.
  `refusal` answers `too_large` above R2's single-upload limit, since `CopyObject`'s own is undocumented and
  `files-relocation.live.test.ts` (`FABRIKA_LIVE_CF_R2_*`, run 2026-12-02) did not reach it, and `unaddressable` for a
  key the signer refuses.
- **`eraseOutside` is the only code that deletes a files bucket** (ADR-0113 §5), one bounded step a call: exactly
  the keys Control names, never a listing of its own; without keys, a page of unfinished uploads, which R2 refuses to
  delete a bucket over, or else the bucket, which R2 refuses while it holds an object. Only a 404 reads as gone. It takes only a name
  `filesBucketRemote` gives the environment outside every jurisdiction, reads what the Worker binds before each step and
  refuses that bucket, and signs for the plain R2 host alone, which serves no bucket of a jurisdiction. Never let it
  follow `bucketJurisdictions`.
- **An import's dump reaches the files bucket through `dumpUploads`** (`src/dump-uploads.ts`, ADR-0099): a presigned
  `PUT` of one key (`R2S3Client.presignPut`, `@fabrika/aws-signing`'s `presignPut`, with the credentials derived from
  the account token, valid as long as Control asks) and a read of it bounded in bytes (`ProviderDumpUploads.read`), no
  redirect followed. The URL is a credential: Control hands it to the caller who asked and puts it nowhere else.
- **A relocated files bucket is bound by Control's pointer alone** (ADR-0070 §12): `ProviderDeployInput.filesLocation`,
  `CloudflareRunnerJob.filesLocation`, `FABRIKA_RUNNER_FILES_LOCATION`, then `withApplicationRuntime` binds
  `<env>-<app>-files-<location>` (`src/files-bucket.ts`) and the bounds refuse any other `FABRIKA_FILES` bucket. Absent,
  the bucket the environment was created with; a job-supplied secret or var never plants it.
- **Only a restore's deploy raises the Worker's CPU limit** (ADR-0070 §6): `ProviderDeployInput.verifiesDump`,
  `CloudflareRunnerJob.verifiesDump`, `FABRIKA_RUNNER_VERIFIES_DUMP`, then `limits.cpu_ms` for a release without
  `sizesVerifySteps`. `assertLimits` (`src/bounds.ts`) refuses any other `limits`, an application's own included, so the
  next deploy, which writes none, returns the Worker to Cloudflare's default.
- **Never log credentials or secret values** — including an error object from a failed `wrangler`
  invocation, whose output can quote a clone URL with an embedded token.

## Application CLI (`./cli`, `src/cli.ts`)

`appCli` (`@fabrika/provider-contract/app-cli`) is what `fabrika app build` and `app deploy` run: the Cloudflare entry
runtime, `build` (nothing beyond the generated entry, and refused without a contract) and `deploy`. `runCloudflareCli`
stays the runner container's `fabrika-cloudflare-executor`.

## Platform installation (`./installation`, `src/installation/`)

The Cloudflare implementation of `@fabrika/provider-contract/installation`; `@fabrika/cli` loads it.

**An installation's resource names are fixed at its creation** (ADR-0024). `src/platform-names.ts` holds both sets:
`legacy` (`vozka`, `propustka-worker`, `operations`, …) and `fabrika` (`fabrika-control`, `fabrika-iam`,
`fabrika-operations`, …), with one oblaka state namespace per component. `FABRIKA_CLOUDFLARE_NAMES`, a variable of the
installation's GitHub Environment that the workflow passes to every stage, selects one; unset is `legacy`. Init records
`fabrika` for a new installation and keeps what an existing Environment or the env file says (`ensurePlatformNames`),
and refuses when the two disagree. Every component config (control, IAM, Operations, the runner) reads its names from
`platformNames(process.env)`, and `platform deploy` passes the scheme's state namespace per component (an explicit
`CLOUDFLARE_STATE_NAMESPACE` wins, as an older workflow sets one for IAM). Never rename a legacy name: it is the live
name of an existing installation's data.
`fabrika platform init --provider=cloudflare <account>` stands up an account's platform base and
scaffolds a workflow that deploys IAM, Operations, then the runner/control pair — every stage through
`platform deploy`, because each names a platform resource. `plan` and `deploy` take either the
runner/control pair (`--runner-config` + `--worker-config`) or one component (`--component-config`);
the two forms are mutually exclusive. Each component deploys through `deployCloudflareConfig`.

- `installation.ts` — `installationCli`: init, plan, deploy and admin dispatch. `index.ts` — the subpath surface.
- `admin.ts` — `platform admin <account>`: the cross-app IAM `admin` grant (`ensureFirstAdministrator`, as on Zerops),
  with the provisioning key from the account's installer env file. `init` admits `--admins` through the bootstrap hatch
  alone, so its closing notes name this command before the hatch closes (Control's and IAM's lists).
- `init-options.ts` — `parseInitArgs`: every init input is a flag or the variable beside it (flag first; the
  variables are the Environment's own names), credentials from the environment only, `--yes` for unattended.
- `init.ts` — the orchestrator: keys in use → CF token → account/zones → IAM and email config → scaffold repo →
  generated keys → GitHub Environment → trigger. It creates no GitHub App: the operator
  connects GitHub from the console at **Settings → Source** after install (ADR-0029), as on Zerops.
- `scaffold.ts` — which files `<org>/fabrika-platform` carries (`templates/`: `platform.yml`, `fabrika.ref`,
  `README.md`, `gitignore`), `data-jurisdiction.json` for a repository without `fabrika.ref` or when asked for (ADR-0113), and the legacy two-ref migration that must stop a refresh.
- `cloudflare.ts` — CF API helpers and response schemas. `envfile.ts` — env-file resume.
- Confirmations, console formatting, child processes, `gh`, the GitHub Environment write and the repository
  mechanics live in `@fabrika/installation-init`. This code decides only the Cloudflare-specific flow. The
  Cloudflare and Zerops inits are not mirror images (ADR-0027).

Invariants:

- **NEVER print a secret VALUE.** The single intentional exception is the vault KEK, printed ONCE (the
  operator must capture it — unrecoverable if lost). Secret values flow only into the env file, `gh`
  over stdin, and the GitHub Environment.
- **The env file lives at `$XDG_CONFIG_HOME/fabrika/cloudflare/<account>/.env`** (0700 directory, 0600
  file), never in the cwd — it holds the account API token, the vault KEK and IAM's signing key, and the
  cwd is routinely an unrelated repository. `envPath()` is the single source of that path and
  `openEnvFile(account)` binds it, loads it into `process.env` (Bun no longer auto-loads it) and must run
  before any `persistEnv`. Never claim the file is gitignored. A `$PWD/.env` is warned about, because Bun
  loaded it first and its values outrank the per-account file.
- **`init` prompts for nothing.** A missing value is an error naming its flag and variable; the only
  questions are the confirmations (`Confirmations`), which `--yes` answers. The env file is opened BEFORE
  the arguments are parsed, so a resumed run reads its earlier answers as environment variables. It saves
  `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, the two `FABRIKA_IAM_*_ENABLED` switches,
  `FABRIKA_IAM_OIDC_ISSUER`/`_CLIENT_ID`/`_CLIENT_SECRET`, `FABRIKA_IAM_OIDC_REQUIRED_CLAIMS` where given, every `FABRIKA_EMAIL_*` the mail transport collected
  (`readInstallationEmail`: the provider, the sender and the provider's own variables) and the generated keys. The hosts, the repository, the checkout and the admins are NOT saved; a re-run
  names them again (the rerun command init prints on a declined step carries them).
- **Idempotent + resumable.** Every captured value persists to that file; a re-run reuses generated
  values (vault key, provisioning, runner and signing keys) instead of rolling them.
- **`init` generates no key the Environment already holds.** `refuseToReplaceKeys` runs first, before any write, the env
  file included: a key of `GENERATED_KEYS` that the Environment holds and the run does not name stops it, and so does a
  secret list it cannot read. It compares names, since GitHub gives no value back: an env file with another key passes.
  A new generated key joins that list. The generated keys are saved only after the scaffold, because a `gh` login that
  cannot see the repository reads its Environment as missing; everything the operator gave is saved before it.
- **No GitHub credential in the Environment.** Every GitHub App key lives in Control's vault; the
  Environment and the Worker secrets carry none.
- **The provisioning key is a SEEDED `px_` key:** the CLI generates one opaque `px_` bearer
  (`FABRIKA_IAM_PROVISIONING_KEY`, `@fabrika/installation-init`'s `randomPxKey`: 256 bits, as on Zerops; a 160-bit key
  an earlier release generated is resumed unchanged, and IAM checks no length); IAM admits a bearer matching it as a
  synthetic admin (`resolveCaller`), and fabrika reconciles its schema with it. No local IAM mint. Stage 1 deploys IAM from the shared
  `contember/fabrika-platform` checkout and needs its OIDC and signing config in the Environment.
- **Operations deploys between IAM and control.** Init records `OPERATIONS_HOSTNAME`, creates
  `OPERATIONS_SYNC_KEY`, and supplies the public IAM issuer. The Operations hostname exposes only ingest
  and source-map upload; control reaches catalog and operator surfaces through a private service binding.
- **`platform init` triggers the scaffolded GitHub Actions pipeline; it does not deploy from the laptop.**
  `platform plan` and `platform deploy` execute the runner and control configs and remain distinct from
  app deployment.
- **Runner images are account-owned.** Every scaffolded workflow run builds the image from the exact
  `fabrika.ref` checkout into the target account. Upstream CI never publishes a shared runner image.
- **IAM's registry holds the OAuth clients; `FABRIKA_PLATFORM_MCP_AUTHORING` turns MCP authoring on** (ADR-0049,
  ADR-0084, ADR-0089, `mcp-authoring.ts`). `FABRIKA_PLATFORM_MCP_CLIENTS_JSON`, the former client list, is no longer
  passed by the generated workflow; IAM's stage and the control-plane stage still refuse a value set in their
  environment with `@fabrika/installation-init`'s `refuseMcpClientsVariable` before they deploy anything. Both stages read the switch with `cloudflareMcpAuthoring`
  (`on` or `off`, unset is off, anything else refuses the stage before it deploys). While it is on, IAM's
  `fabrika.config.ts` adds the console's `/mcp` (`CONTROL_MCP_RESOURCE` of `@fabrika/control-contract`) to `OAUTH_CONFIG`
  beside the command-line client's resources, and control's publishes and serves the MCP table. `OAUTH_CONFIG` also lists
  the console's, IAM's and Operations' hostnames as `hosts`, and no client. No deploy writes an OAuth client or an
  external application's roles.
- **`deploy_stage` goes through the isolated build** (`src/workspace-authoring.ts`). The control provider declares
  `authoring` (protected files `wrangler.json`, `wrangler.jsonc`, `wrangler.toml`). `CLOUDFLARE_ISOLATED_BUILD` is
  `true`, verified by a live Cloudflare deploy; set to `false`, the provider adds `stageDeployRefusal` and an agent's
  unreviewed workspace commit reaches no runner. The isolated build (ADR-0086) is the boundary it relies on.
- **Scaffold pushes never deploy.** Both initial and refresh commits use `[skip ci]`; init dispatches the
  workflow explicitly only after it writes the target GitHub Environment.

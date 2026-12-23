# Azure: the platform facts the provider depends on

What `@fabrika/provider-azure` assumes of Azure, by the client that assumes it. **No fact on this page has been
checked against a subscription.** Every one comes from Microsoft's published documentation, and the provider was
built and tested against fakes written from the same documentation. A fake proves that the code does what the
documentation describes; it proves nothing about Azure.

The package is private and nothing composes it yet. The first installation in a real subscription settles this page:
each line then moves to a `Verified live` section with the date and what was observed, as
[`zerops-platform.md`](zerops-platform.md) does, and a line that turns out wrong is corrected here and in the file
that names it. Each source file repeats its own lines at its head under `UNVERIFIED`.

The design this page serves is [ADR-0096](../decisions/0096-the-azure-provider-calls-azure-without-the-sdk.md)
(no SDK, an operation followed by reading its resource) and
[the Azure idea](../ideas/azure-provider.md) (the service choices and the checklist).

## What is built

- `codecs.ts`: the target, the artifact, a namespace's target and a run's checkpoint, as Control stores them.
- `@fabrika/platform-node/azure-identity`: bearer tokens of the managed identity the container runs as, for the provider
  and the object store.
- `blob-azure.ts` in `@fabrika/platform-node`: Control's run logs and Operations' payloads in Blob Storage.
- `azure/arm.ts`: one JSON call to Resource Manager: the path, the bearer, the error, no redirect followed.
- `azure/acr.ts`: the registry's source upload location, a run's schedule, its state and its cancel.
- `azure/blob-upload.ts`: the commit's archive as blocks of one blob under the upload's signed URL.
- `azure/run-log.ts`: the log of a registry run, relayed into the run log of an application's deploy while the build
  runs. For a namespace's proxy and for `install`, `az acr task logs --registry <registry> --run-id <run>` prints it.
- `azure/container-apps.ts`: an app, a revision, a manual job and its executions.
- `resources.ts`: an environment's app, job, repository and identity, derived from its id and environment.
- `workloads.ts`: the app's and the job's bodies: image by digest, probes, secrets, internal ingress.
- `build.ts`: the registry run that builds the rendered `Dockerfile` with BuildKit.
- `deploy.ts` and `run-attempt.ts`: the run's steps over the shared deploy run (ADR-0044).
- `control.ts`: the `ControlProvider`: registration, source, deploy, cancel, reconcile.

- `azure/placement.ts` and `namespace.ts`: the namespace capability. A namespace is a managed environment in a subnet
  of its own in the installation's network, whose address prefix its operator names at the plan (`subnetPrefix`, /23
  to /27; Azure refuses an overlap). A pass makes what is absent, writes nothing that exists, and refuses what exists
  with another prefix, subnet or location. Registering an environment makes its pull identity and lets it read its own
  repository alone, by a role assignment under a condition, which only a registry in the `rbac-abac` role assignment
  mode honours. A pass over a namespace makes the same for its proxy. A new namespace's proxy is pinned to the
  installation's own platform commit (ADR-0045), and an upgrade does not move it. An operator does
  (`namespace-update.ts`, `fabrika control namespaces update --proxy-source=current`), to the installation's current
  commit alone: the stored pin moves, the image of the old commit is forgotten, and the reconcile Control queues builds
  the new one while the old revision serves. No other field of a namespace changes in place.
- `proxy-manifest.ts`, `proxy-build.ts` and `proxy-attempt.ts`: the build of a namespace's proxy from its pin and its
  members' approved contracts, recorded in the namespace's target and followed to the digest its own run answered.
- `proxy-app.ts` and `proxy-republish.ts`: that image run as the namespace's one app with external ingress, `p…`, and
  the two steps driven to the current members by Control's `republish` and by every reconcile. The proxy holds the IAM
  key and each member's proxy secret as secrets of its app, at most 100 of them, so a namespace routes 99 members. A
  new manifest, key or secret is a new revision, and the old one serves until its probes pass.
- `proxy-hosts.ts`: the members' hosts on that app, once it serves, each with a certificate Azure manages. A host needs
  the two DNS records the namespace shows in the console. With both in place a reconcile puts it on the app, asks for
  its certificate and binds it, without a new revision. A host whose records are missing, or one Azure refuses, holds
  up no other and fails no reconcile. The operator makes the records and then reconciles the namespace.
- `azure/postgres.ts` and `namespace-database.ts`: a namespace's one PostgreSQL 18 Flexible Server, shared by its
  applications ([ADR-0014](../decisions/0014-provider-owned-deployment-namespaces.md)) and made by the pass that first
  meets an approved contract that needs a database (`contractHasDatabase`: a table, or a job, webhook, relay, rate
  bucket or notifications, which the framework keeps in its own tables), `Standard_B1ms` unless the plan's `databaseSku` names another size. It is
  asked for before the proxy's work and followed after it, so a server Azure refuses keeps no application off the proxy.
  Control derives its administrator's password from `FABRIKA_AZURE_DATABASE_KEY`, stores it nowhere, never changes or
  deletes a server, and puts no empty one in place of one that served. At list prices for Germany West Central (an estimate to check against the current price list), the
  default size with its 32 GiB costs about 19 USD a month per namespace with a database, and a namespace without one
  pays nothing.
- `application-database.ts`: a deploy of an application that needs a database. It is refused before the build unless Azure
  answers that the server serves. The init job runs the application's image with the administrator's credential
  (`FABRIKA_APP_DATABASE_URL`), makes the application's schema and two roles (ADR-0017), migrates it and checks the
  committed schema types. That credential opens every application's data on the server, so the job is given it and
  nothing else: no variable or secret of the application, one of which (`BUN_OPTIONS`) could run code beside it. The app
  gets the runtime role's URL alone and opens at most 5 connections. The image carries
  `/etc/fabrika/database-ca.pem`, which both URLs check the server by. Before migrations that may
  change stored data (ADR-0050) the deploy reads, right before the first one, that the server can be restored back from
  that moment, waits at most 15 minutes for the first backup of a new server, and writes the moment into the run log.
  It takes no backup of its own: the server's own is continuous, and an on-demand one is not offered at the burstable
  sizes ([backup and restore](https://learn.microsoft.com/en-us/azure/postgresql/backup-restore/concepts-backup-restore)).
  A restore makes a new server with every application of the namespace as it was, and one application's schema is copied
  back from it ([restoring-on-azure.md](restoring-on-azure.md)).
- **Jobs** run in the application's serving process, which keeps their schedule in the application's database
  ([ADR-0080](../decisions/0080-the-serving-process-keeps-the-job-schedule-where-no-crontab-runs.md)): the deploy writes
  `FABRIKA_JOBS_SCHEDULE=process` and its run's id as the generation, and one replica always runs. A framework release
  before 0.9.0-dev.34, which would ignore both, is refused at publication and at the deploy. ADR-0080's deploy of the
  previous release after a rollout that failed is not built: the operator deploys again. Until then a revision
  that booted and failed its health check gets no traffic but may run due jobs with its own code, in turns with the
  previous one (the provider stops no revision), and a job only the previous version declares may miss its runs.
- `application-files.ts` and `azure/blob-containers.ts`: a deploy of an application with files. Before the build it makes
  the environment's container in the installation's account for files and an identity whose one right,
  `Storage Blob Data Contributor`, has that container as its scope. The assigner role's condition would let Control name
  the whole account, so the scope is held by the code and its test alone. The app runs as that identity beside its pull
  identity (`lifecycle: 'Main'`, so the app's container gets its tokens), and the migration job does not. The process
  also keeps the schedule of the framework's own job, which deletes the objects of removed files. A framework release
  before 0.9.0-dev.110, which cannot open Blob Storage, is refused at publication and at the deploy. Nothing deletes a
  container or an identity, so both names carry the namespace (`azureEnvironmentFiles`): one account serves them all, and
  an application of a removed one's id in another namespace must not find its files.
- **The virus scan** of a file kind with `scan: true` runs in the same process. The image carries `clamscan` and
  `freshclam` with the signatures of its build; its start script refreshes them in the background at start, then twice a
  day, after a failure in an hour, with `PATH` as the only variable. The container needs `database.clamav.net`. Signatures
  older than three days fail the scan, and the files stay quarantined. One scan loads about 1 GB (measured with the
  signatures of December 2026), so such an application gets 1 vCPU and 2 GiB (`AZURE_SCAN_CPU`), twice another's.
- An application's own variables and secrets (`azureAppValues` in `control.ts`) may take no name the runtime reads itself
  (`isRuntimeVariableName` in `@fabrika/provider-contract`, the list Zerops refuses for secrets, with
  `NODE_TLS_REJECT_UNAUTHORIZED` and `NODE_EXTRA_CA_CERTS`). Both are kept in Control and not in the repository, and `BUN_OPTIONS=--eval=…` alone
  would run code in the application's process. The deploy refuses them before any call.
- `packages/control/src/azure/`: Control's composition for Azure, its variables listed at the top of `provider.ts`.
- `installation/`: the foundation's template (`fabrika platform plan --provider=azure` prints it and calls nothing)
  and the operator's guide (`fabrika platform guide --provider=azure`). The template is deployed at the subscription
  (`az deployment sub create`) and makes **two resource groups**, each filled by a nested deployment of its own:
  - the platform's group (`<resourceGroup>-platform` unless named, `installation/platform-template.ts`) holds Control's
    identity and what the platform's own services will run in: a virtual network of its own, not peered with the
    applications' and on a range that does not overlap it (`10.81.0.0/16` unless named), a managed environment in the
    network's first /24, and a Log Analytics workspace that a diagnostic setting sends the environment's console and
    system logs to for 30 days. No workspace key is used, and the workspace takes none.
    In the network's second /24 is the database the services will share (`installation/platform-database.ts`): one
    PostgreSQL 17 Flexible Server (`<registry>-platform` unless named) with a private DNS zone linked to that network
    alone, no public endpoint, 7 days of backups in the region (and in its paired region with `--database-geo-backup`,
    which Azure takes only when it makes the server), and a delete lock on the server, because Azure deletes
    the backups with it. The deployment asks for its administrator's password as a secure
    parameter; no template, output or coordinate holds it. `installation/database-setup-main.ts` makes a user and a
    database in it for IAM, Control and Operations, each closed to the others, with the setup AWS runs too
    (`@fabrika/platform-node/database-setup`). Every connection checks the server's certificate and name against
    `/etc/fabrika/database-ca.pem`, which the services' image carries; without it the connection fails.
    Beside Control's identity are IAM's, Operations' and the proxy's (`installation/platform-storage.ts`), and one
    storage account (the registry's name unless named) with a container for Control's run logs and one for Operations'
    objects, each reached by its service's identity alone. The account takes no key and has a public endpoint; a deleted
    or overwritten blob is kept for 7 days.
    A fifth identity is the database setup's, so that no service can read the administrator's password. Each of the five
    has a **key vault** of its own (`installation/platform-vaults.ts`), named after the registry unless
    `--key-vault-prefix` says otherwise, which it alone reads. An install and an upgrade write them
    (`installation/platform-secrets.ts`): a run makes each generated secret once, never replaces one, and stops
    where one is lost (but for a service's database password, which the setup's job sets anew). It keeps the install's
    choices as a record in the setup's vault (`installation/record.ts`), which an upgrade reads. An operator
    changes a sign-in method or the mail by a new version there; a variable changed on a container app itself is
    overwritten by the next upgrade. The services' passwords and keys go there and not into the container apps' own secrets, because a value in an app is gone with the app and
    every change of an app sends all its secrets again. There is a vault for each reader because a vault is the unit
    Microsoft advises to assign roles on. Roles alone open one, its endpoint is public, and what is deleted from it, or
    the vault itself, can be brought back for 90 days and purged by nobody before;
  - the applications' group holds the virtual network, in its first /24 the subnet of the namespaces' database servers
    (`databases`) with their private DNS zone, the registry in the `AbacRepositoryPermissions` mode, a custom
    role of the group with the actions Control's clients call and no other (`CONTROL_ACTIONS` in
    `installation/template.ts`), the right to assign one role, the repository reader, on the registry and never to a
    platform service's identity (so Control cannot take a service's right to pull its image), and the
    repository writer role on the applications' repositories (`fabrika/apps/`) alone, which a build's run pushes with.
    Each of the five platform identities also reads the platform's repositories (`fabrika/platform/`), which Control
    cannot write. A second storage account (`<registry>files` unless named) is for the applications' files, with the
    settings of the platform's. Control may assign one role on it and in it, `Storage Blob Data Contributor`, and never to
    a platform service's identity, so it cannot read a file by its own. The deploys fill it (`application-files.ts`).

  Control's role covers the applications' group alone, so it never reaches its own identity or a platform service's.
  The outputs are Control's `FABRIKA_AZURE_*` variables and `fabrika_coordinates`, the envelope of ADR-0092 §3 that
  `installation/coordinates.ts` reads strictly; it names both groups and refuses an identity outside the platform's.
- `tofu/installation/`: the same foundation as an OpenTofu root module, both resource groups included, its rights and
  registry settings generated from the template (`tofu/README.md`). Never applied, without a lock file, and its parity
  test (`tofu.live.test.ts`, gated on `FABRIKA_TEST_TOFU_BIN`) is in no CI job yet: the lock file and a green
  `tofu test` come before the first live installation.
- `platform.Dockerfile` and `installation/images.ts`: one image for IAM, Control with the console, Operations and the
  database setup, and the registry run that builds it from the operator's upload of the release's commit into
  `fabrika/platform/services`. It is AWS's image with `database-ca.pem` added: the two roots Microsoft names for
  Azure Database for PostgreSQL, DigiCert Global Root G2 (valid until 2038) and Microsoft RSA Root Certificate
  Authority 2017 (until 2042), and no intermediate, because Microsoft changes those unannounced. It says it announces
  a change of root ahead; the file then changes in a release, before Azure's servers do. CI builds the image and checks
  what it holds. `installation/images-build.ts` archives the commit with the operator's git (2.38 or newer), uploads it
  and builds this image and the proxy's at once, on every run anew.

- `installation/platform-services.ts`, over the installation model in `installation/platform-model.ts`: two templates for
  the platform's group. The first is the manual job that sets the database up, run before the second on install and on
  every upgrade. The second is IAM, Control and Operations, each a container app
  that migrates and then serves, and a scheduled job for its maintenance.
  - Each app has internal **TCP** ingress on port 3000, so the others dial `http://iam:3000` as on every cloud. HTTP
    ingress would cut a request after 240 seconds and pick the app by the `Host` header, which the proxy passes on from
    the browser. Any app of the platform's environment can reach any of the three; each checks its caller's key.
  - A credential is named by its vault's address **with the secret's version**, so a value changed in the vault takes
    effect with a deploy, not on its own. Azure makes no new revision for a changed secret alone, so each server carries
    a digest of the versions it reads (`FABRIKA_AZURE_SECRET_VERSIONS`). The renderer refuses a credential given as a
    plain value, and a variable the model does not know unless it goes through the vault.
  - Control's and Operations' identities are available to their code, which asks for tokens; IAM's and the setup's are not.

- `installation/platform-proxy.ts`: the platform's proxy, the one public app, in templates of its own. Its
  image is built by a registry run too (`images.ts`), from the release's commit with the
  installation's manifest beside it as `proxy.manifest.json`, so other hosts are another image.
  - Its ingress is external HTTP: it ends TLS, redirects plain HTTP to HTTPS and ends a request after 240 seconds. The
    proxy answers 404 on Azure's generated name.
  - The proxy trusts no `X-Forwarded-For`. Microsoft says only that the rightmost address in it is Azure's, not which
    address the ingress calls from. So IAM records no address of a visitor, and its limits per client are off for
    sign-in, recovery and workload keys; the limits per account and for the whole installation remain.
  - A host needs a CNAME straight to the app's generated name and a TXT `asuid.<host>` with Azure's verification code.
    Both values are the environment's (`proxy.<defaultDomain>` and `customDomainVerificationId`), because the records
    come before the app. A host cannot be the apex of its zone, and a CAA record, if the zone has any, must allow
    `digicert.com`. The renewals need the records too, and an app that DigiCert's addresses can reach: do not restrict
    its ingress by address. Its managed certificate takes three deployments: the app with the host unbound, the certificate,
    and the app with the host bound.

- `platform install` and `platform upgrade` (`installation/run.ts` over `installation/apply.ts`), never run against a
  subscription. Both act with the operator's Azure CLI sign-in over the deployed foundation, whose outputs name
  everything, and bring the platform to the commit of the clean checkout they run from: the templates come from that code
  and the images from that commit. In this order:
  1. A token for Resource Manager and one for the vaults, then the checks that stop a run before it changes anything,
     the hosts' DNS records among them: Azure takes a host on an app only once its records are there. Where a host's
     certificate is issued, a missing record is a warning, since only the renewal needs it. Then one question.
  2. The vaults and the record, then the images.
  3. The database setup's job, run to its end.
  4. The services, until the newest revision of each is ready. The old one serves until then.
  5. The proxy. A host without an issued certificate is deployed unbound, then the certificates, then the proxy again
     with every host bound. A host the proxy serves with its certificate now stays bound whatever state Azure shows for
     the certificate, and one served with another certificate stops the run.

  An installation is known by its record and its services: an install that stopped once its services exist is finished
  by an upgrade, and services without a record stop every run.
- **The console and IAM's own vocabulary are registered at the end of every install and upgrade**, through IAM's public
  host, which has its certificate by then. An IAM that gives no answer is reported with the command that registers them
  (`platform admin`), and one that refuses fails the run. `admin` registers them too, then admits the first
  administrator. It takes the hosts from the record and the provisioning key from IAM's vault, with the operator's
  sign-in, and never logs the key or the enrollment URL.

- **The sidecar repository** ([ADR-0025](../decisions/0025-the-operator-installs-the-platform-fabrika-deploys-apps.md)),
  made by `platform init` for an installation that exists: a workflow that upgrades it at the tag `fabrika.ref` pins, a
  README and the foundation's coordinates, with no secret. `init` asks before each step: the repository, the deployer
  below, four variables of the GitHub Environment named after the installation's, and the first run. Run again, it
  refreshes the workflow and the deployer's rights and keeps the pin. The order is `installation-init`'s, the same as on AWS.
- The sidecar workflow's identity (`installation/deployer.ts`), deployed by `platform init` with the operator's sign-in. A
  user-assigned identity in the platform's group whose federated credential lets in one GitHub Actions job alone, by
  GitHub's ids of the repository and by its Environment. It holds what an upgrade calls: a custom role on the platform's
  group without a delete, a wildcard, a role assignment or a setting of the network, the database, the storage or a
  vault, which reads and sets a secret of that group's vaults but deletes and backs up none; and in the registry a build
  and the `fabrika/platform/` repositories. It attaches the identities of the platform's five services to an app, by a
  role assigned on each of them, and never its own. It can still run code as any of those five, because it writes the
  platform's apps. So a person has to approve each run in GitHub's Environment.

Not built, and refused: a contract's private services (ADR-0097) and a database the application owns (ADR-0098). What is left, in order, is
[backlog item 326](../backlog/326-the-azure-provider-to-a-first-real-installation.md).

**The build's push runs as Control.** By Microsoft's page "Azure ABAC repository permissions in Azure Container
Registry", a registry in the `AbacRepositoryPermissions` mode gives a quick run no data plane access to its own
registry by default, and `Owner`, `Contributor` and `Reader` grant the control plane only. So `scheduleRun` names the
caller's identity for the source registry (`credentials.sourceRegistry.identity: '[caller]'`, what
`az acr build --source-acr-auth-id [caller]` sends), and the template gives Control's identity
`Container Registry Repository Writer` on the registry under a condition that holds its two reads and two writes to
repositories starting `fabrika/apps/`. The field exists only at the API version `2025-03-01-preview` (the stable
`2019-04-01` has `loginMode` alone), so `scheduleRun` is the one call at a preview version
([ADR-0096](../decisions/0096-the-azure-provider-calls-azure-without-the-sdk.md)); every other registry call stays at
`2019-04-01`.

Open points of the foundation:

- **The platform's own services live in the platform's group, never in the applications'.** Control's role covers
  every container app, job and identity of the applications' group, so a platform service there would let Control read
  its app (its secrets among it) and attach its identity to a workload of Control's own, which would end the separation
  between Control and the Access plane. For the same reason Control's own identity is in the platform's group.
- Each action's name in the custom role is from Microsoft's documentation. A wrong or missing one refuses a call of
  Control's; it grants nothing more. A new call of a client adds its action to `CONTROL_ACTIONS`.
- What keeps a namespace closed is not the network: every subnet is in one virtual network with no network security
  group, and each managed environment is external. It rests on every rendered app but the namespace's proxy having
  internal ingress, which Container Apps limits to the app's own environment. Outbound traffic of an application is not
  restricted. Live check 11 settles the first; a deny rule between namespace subnets is the fix if it fails.
- The namespaces' database servers share one subnet, and any application in the network can open a connection to any of
  them. What keeps a namespace's data closed is the server's own password, unlike for each server.
- Whether a second deployment of the template leaves the subnets Control made (a virtual network sent without its
  subnets has removed them in older API versions), which is why the guide says to deploy it once.
- **An application's logs** go to one Log Analytics workspace of the applications' group (`fabrika-applications`, 30 days),
  which the foundation makes. Control writes the diagnostic setting that sends a namespace's console and system logs
  there on every pass over the namespace. By reports of others, not by Microsoft's page on the setting, Azure asks
  whoever names a workspace in one for `workspaces/sharedKeys/action`, so Control's role holds it: it reads the
  workspace's keys, and the workspace takes no key. The role is assigned on the group, so **put no other Log Analytics
  workspace into the applications' group**: Azure lets a new one take keys, and Control could read them. Every
  namespace's logs are in that one workspace, for whoever may read the group; Fabrika shows none of them itself.
  Unverified until a live installation (check 12).
- Each managed environment in a network of one's own gets one more resource group that Azure manages (`ME_…`), outside
  the installation's two groups and outside Control's role.

## The managed identity endpoint

- The container reads `IDENTITY_ENDPOINT` and `IDENTITY_HEADER` from its environment, and the platform may rotate
  the header while the container runs.
- A `GET` with `api-version=2019-08-01`, `resource` and the header `X-IDENTITY-HEADER` answers `access_token` and
  `expires_on`. `client_id` names a user-assigned identity.
- `expires_on` is **epoch seconds**, as a number or as digits. The provider refuses an expiry more than three days
  ahead, so an answer in another unit fails at the first read.
- The endpoint is plain `http:` on the loopback (Container Apps) or a link-local address (App Service).
- The endpoint caches: it may answer the token it already handed out until shortly before that token expires. How
  shortly is not documented. The provider stops using a token 10 s before its expiry and then asks again.

## Resource Manager

- An error answer is `{ "error": { "code" } }`, and some services write `code` at the top level.
- The request id is in `x-ms-request-id` or `x-ms-correlation-request-id`.
- `408`, `429`, `500`, `502`, `503` and `504` may succeed when repeated; `429` carries `Retry-After` in seconds.
- A `PUT` that starts a long-running operation answers `201` or `202` with the resource, whose `provisioningState`
  moves to a terminal state. The provider never fetches the operation's status URL; it reads the resource.
- A `202` or a `204` may have no body. A `200` to a `GET` or a `PUT` always has one.

## Container Registry tasks (`2019-04-01`, `scheduleRun` at `2025-03-01-preview`)

- A run scheduled with `credentials.sourceRegistry.identity: '[caller]'` reaches its own registry as the identity whose
  token scheduled it, and pushes with that identity's repository roles. From the preview specification's field
  description and the Azure CLI's `--source-acr-auth-id [caller]`; no reference page describes the effect.
- `Container Registry Repository Writer` is `2a1e307c-b015-4ebd-883e-5b7698a07328`, its data actions
  `repositories/{content,metadata}/{read,write}`. Microsoft's ABAC page lists it among the "ABAC-enabled built-in
  roles" whose assignment a condition on `@Request[…repositories:name]` scopes to repositories, and its portal steps
  "select all actions to limit all actions performed by identities with this role to the repository scope": the
  template's condition names all four.
- **The run's registry login is Control's, so it reaches every repository under `fabrika/apps/`.** A `RUN` step of an
  application's build executes the application's code, and if that code can reach the login it can push to another
  application's repository. A registry outside the ABAC mode gives a run a token for the whole registry, so this is no
  wider than the default. Every deploy takes the image by the digest in its own run's `outputImages`, never by a tag,
  so a tag pushed into another application's repository is not deployed. A namespace proxy's image is in the same place
  (`fabrika/apps/namespace_proxy/`) and is deployed by the same rule. Live check 3 settles whether a `RUN` step can reach
  the login at all: that is the boundary between two applications here, and between an application and the proxy.

- `listBuildSourceUploadUrl` answers a signed blob URL and a relative path that `scheduleRun` takes as its source.
- The upload URL's host is `<account>.blob.core.windows.net` and its signature allows writing blocks and committing
  them. This comes from a sample, not from a reference.
- `scheduleRun` takes **no idempotency token**. Whether its `202` always carries the run is not stated; an answer
  without a run id fails the deploy.
- A run's states are `Queued`, `Started`, `Running`, `Succeeded`, `Failed`, `Canceled`, `Error` and `Timeout`, and a
  succeeded run lists its `outputImages` with repository, tag and digest.
- A cancelled run stops building and pushes nothing.
- **The multi-step task**, the part most likely to change at the first live registry: that steps share the source
  as their working directory; that the `bash` image carries `base64`; that a `build` step passes `--secret` and
  `--file` through and honours `DOCKER_BUILDKIT=1` from its `env`; that a secret value in a step's `env` stays out of
  the run's log; that a `cmd` step leaves `$NAME` to its shell; and the `{{.Values.…}}` and `$Registry` forms.
- A step runs for at most 600 seconds unless the task sets `stepTimeout`, and the run's own `timeout` wins when it is
  smaller (Microsoft's YAML reference). Both tasks set `stepTimeout` to the run's limit.

## Blob Storage (the upload)

- `Put Block` and `Put Block List` with their query parameters, the statuses `201`, the error code in
  `x-ms-error-code`, a block of at most 4 MiB on every service version, and at most 50 000 blocks per blob.
- The provider sends no `x-ms-version`, so the service version is the one the signature names.

## Blob Storage (objects and files)

A service opens its store from its own prefix, `FABRIKA_CONTROL_RUN_LOGS` or `FABRIKA_OPERATIONS_BLOB`
(`openBlobStore` in `@fabrika/platform-node`), and an application's runtime opens its files' store from
`FABRIKA_APP_STORAGE` (`openFileObjectStore`), which its deploy writes. On Azure they are:

| Variable               | Value                                                                    |
| ---------------------- | ------------------------------------------------------------------------ |
| `<prefix>_CREDENTIALS` | `managed-identity`; without it the connection is an S3 one               |
| `<prefix>_ENDPOINT`    | `https://<account>.blob.core.windows.net`, and no other host is accepted |
| `<prefix>_BUCKET`      | the container                                                            |
| `<prefix>_CLIENT_ID`   | the service identity's client id: a name, not a credential               |

A region, an addressing style or a key pair beside them is refused. `IDENTITY_ENDPOINT` and `IDENTITY_HEADER` come from
the platform, which may set the older `MSI_ENDPOINT` and `MSI_SECRET` beside them. No application may name a variable or
a secret of its own by any of the four, because the framework would send its request for a token there.

- The bearer is for the resource `https://storage.azure.com/`, and the requests are at `x-ms-version` `2026-04-06`.
- A value of known length is one `Put Blob`. A stream is blocks of 4 MiB and one `Put Block List`, so a write that
  stops half way changes nothing a reader sees; Azure drops the uncommitted blocks after a week.
- Block ids are unique per write and the list names them as `Latest`, so two writers of one key cannot mix their blocks.
- Only a `404` with the code `BlobNotFound` means an absent object. A missing container is an error: read as absent, a
  misconfigured service would look like one with no logs.
- `408`, `429`, `5xx` and a request without an answer are sent again, three attempts in all.
- **An application's file is written once.** The last request of `write` carries `If-None-Match: *`, so Azure refuses a
  key that is taken (`BlobAlreadyExists`), also when two writers race. The object's metadata (`fabrikawrite`) names the
  write that stored it: when an answer was lost, the store reads it and knows its own object. A read of one version is
  an `If-Match` on the blob's `ETag`.
- The identity's right is on its own container alone, so a service cannot read another's objects.

Checked against Microsoft's references and the storage emulator (`blob-azure.live.test.ts`), whose tokens are not
verified: whether Azure accepts the identity's token for the container is a live check.

## Container Apps (`2026-07-01`)

- The paths and bodies of a container app, a revision, a job and a job's `start`. The reference has no page for
  reading or stopping one execution: both paths follow the form of an execution's `id`.
- A job's `start` takes **no idempotency token**, and an execution names nothing that ties it to one start. An
  answer without the execution's name fails the deploy; the execution is never guessed from the job's list.
- `configuration.identitySettings` with `lifecycle: 'None'` keeps an identity from the workload's containers while
  the platform still pulls the image with it. The provider relies on this for isolation: the pull identity can read
  the shared registry, so an application's code must not be able to ask for its token.
- An execution's override replaces the template's containers for that execution only.
- A revision is named `<app>--<suffix>`, and a `PUT` with the same suffix and the same template makes no new
  revision. The provider derives the suffix from the run's token, so a repeated `PUT` is safe.
- Whether a revision's name of up to 32 + 2 + 24 characters passes the revision name's own length limit is open: a
  combined limit below that may exist.
- An application's internal ingress is plain TCP on port 3000, as the platform's services have it, and its namespace's
  proxy dials `<container app>:3000`. The HTTP ingress would pick the app by the `Host` header, which the proxy passes on
  from the browser, and may answer plain HTTP with a redirect.
- A revision's `provisioningState`, `runningState` and `healthState`, and which of them mean "serving" or "failed". The running state is
  read as an open set: a word the reference does not list never hides a revision that is provisioned, active and holds
  all the traffic, and the run log carries the word while a deploy waits. The health state is read the same way
  (only `unhealthy` holds a revision back), and an answer that leaves either state out is still read.
- In single revision mode a failed revision leaves the previous one serving, with the app's secrets as the failed
  deploy wrote them (see the secrets line below). The provider never rolls back.
- An app with internal ingress is reachable from every app of its environment and from nothing outside it.
- A probe reaches the health endpoint from the replica's own network, without the proxy's headers, and a startup
  probe may hold a revision back for as long as its thresholds allow.
- Secrets of a container app belong to the app, not to a revision: a `PUT` replaces the whole set, it makes no
  revision by itself, and a revision that already runs reads a changed value when its replicas restart. A deploy
  therefore changes what the old revision may read while it still serves, and a deploy that failed leaves its secrets
  behind. The decision: a secret keeps one stable name across deploys, and nothing is named per run. What that means
  for a revision that serves again after a failed or reverted deploy is unverified; live checks 6 and 7 settle it, and
  the naming is revisited only if they show the old revision reading values it must not.
- The naming rules: an app's and a job's name of at most 32 lowercase letters, digits and single hyphens; a
  registry's of 5 to 50; a resource group's of at most 90.

## What the first live installation should check first

1. From inside an application's container, that the identity endpoint answers **no** token for the pull identity.
   Until this is seen, do not put two applications of different owners into one installation.
2. A token from Control's identity endpoint, and `expires_on`'s form.
3. One `scheduleRun` of the multi-step task with a secret, and the run's log for the secret's value. That the run,
   scheduled as its caller, pushes to `fabrika/apps/…`, and that a push to a repository outside that prefix is refused.
   That a `RUN` step of the build cannot reach the run's registry login (no credential in the build's environment, its
   files or the Docker configuration it can read). That the run's log grows while it runs, that its signed URL reads a
   range of it, and that its last lines are there once the run says it ended.
4. A job's `start` with an override, and that its answer names the execution.
5. A container app's `PUT` twice with one suffix, and the revision's states through a failed start.
6. A `PUT` that changes a secret's value while the old revision serves: what the old revision reads before and after
   a restart of its replicas. Then a deploy that fails after writing its secrets: which values the previous revision,
   still serving, reads after a restart. This is what the stable secret names rest on.
7. A `PUT` that drops a secret the old revision still references: whether Azure refuses it, and what the old
   revision does if not.
8. A pull by an environment's identity from a registry in the `AbacRepositoryPermissions` mode: that its own repository is read, and
   that another environment's is refused.
9. A managed environment's `PUT` in a delegated /27 subnet, its provisioning states on the way, and a second
   environment's subnet with an overlapping prefix.
   Also a subnet's `PUT`: its provisioning state in the answer, and the code and status of a second subnet written
   into the network at the same moment (read as `AnotherOperationInProgress`, retried).
10. The foundation's template. First, and before anything else of it, that a role definition deploys in a resource
    group deployment nested in a subscription deployment and is assigned by the id the template names: this is its
    least certain part. Then that the top-level outputs read the platform deployment's outputs by its resource id, that
    a role assignment in the applications' group names an identity of the platform's group by its principal id alone,
    that the custom role admits every call
    Control makes (a deploy and a namespace from end to end), that Control can assign the repository reader role and
    no other, that it is refused when it deletes or rewrites a platform service's reader assignment, and what a second
    deployment does to existing subnets.
    In the platform's group: that the managed environment comes up in its subnet, that a container's output arrives in
    the workspace through the diagnostic setting while local authentication is off, that the environment reaches the
    internet, and that a second deployment leaves the platform's subnets, which the template does write, in place.
    That the database comes up in its delegated subnet, that a container of the environment reaches it by
    `<server>.postgres.database.azure.com` over TLS with `sslmode=verify-full`, and that the applications' network
    neither resolves nor reaches it. That the database setup runs as `fabrika_admin`, twice, and that each service's
    user then logs in with its password (the setup sends a SCRAM verifier) to its own database and to no other's.
    What a second deployment does once Azure has grown the server's storage past the template's 32 GiB.
    That the server's lock refuses a deletion of the server and of its group, and lets a second deployment through.
    That a role assignment scoped to a container deploys in the template's relative form, that Control's identity reads
    and writes `run-logs` and is refused `operations`, that a request signed with an account key is refused, and that a
    platform service's identity pulls from `fabrika/platform/` and not from `fabrika/apps/`.
    That a role assignment on a key vault deploys in the relative form, that a container app of the platform's reads a
    secret of its own vault through its identity, and that the same app is refused another service's vault.
    That a service answers another one on `http://<name>:3000` over its internal TCP ingress and not from outside the
    environment, how long an idle connection is kept, and that a deploy with a new version of a secret starts a
    revision that reads it.
    That the proxy's build receives the session's owner from its step's `env` (it fails if not), that the app is
    accepted with hosts that have no certificate yet, that each certificate is then issued and bound, that a second
    deployment keeps the binding, and that the proxy sees the visitor's `Host`. Which address the ingress calls the
    proxy from: only a documented or fixed range could be trusted for `X-Forwarded-For`.
11. Isolation: from a container in namespace A, an app of namespace B is unreachable by its internal name and by an
    address of B's subnet; and from the internet, no app of either is reachable through its environment's public
    address.
12. The applications' logs: that Azure accepts Control's diagnostic setting on a namespace's managed environment, and
    the same one again; whether it still does without `workspaces/sharedKeys/action`, which then leaves the role; and
    that a line an application prints arrives in `fabrika-applications`, which takes no key.
13. A deploy of an application under traffic through its namespace's proxy: a TCP ingress routes each connection, not
    each request, so what a connection the proxy keeps open meets when the old revision stops, and whether a request
    is lost.
14. A namespace's proxy: that its app comes up on the image its build pushed, that it reaches IAM at its public host and
    an application at `<container app>:3000`, that a second PUT with the suffix of an existing revision and the same
    template is accepted and changes nothing, what a PUT meets while another one of the same app is still at work (read
    as a 409, waited for), that dropping a departed member's secret is accepted (as in check 7), and that after a move of
    the pin the old revision serves until the new one is ready.
15. A namespace's hosts: that Azure refuses a host in the answer of its own PUT, that a PUT which changes the hosts alone
    makes no revision, that a host is served without a break while its app gets a new revision, that the certificate is
    issued by the CNAME and bound, and that Control's role is enough to request it.
16. The sidecar's workflow: that Azure accepts the customized `sub` of GitHub's token, that the deployer's rights are
    enough for a whole upgrade, and how long the upgrade runs against the life of its one sign-in (about an hour).
17. A namespace's database: that Azure accepts Control's PUT with Control's role alone (the joins of the subnet and the
    zone among it), what a read answers while the server is being made and what a second PUT meets then (read as a 409,
    waited for), that the state of a serving server is the word `Ready`, how long the first one takes against the 15
    minutes a deploy waits, that the subnet takes the servers of several namespaces, and that a server restored under
    the old name is taken as the namespace's. Then a deploy with a table: that the administrator, who is no superuser
    in Azure, may create schemas in the `postgres` database and the two roles from SCRAM verifiers, that nothing Azure
    puts into that database fails the check of the roles' reach (ADR-0017), and that the image's Bun accepts the
    server's certificate. Then a deploy with a migration that empties a table: what `earliestRestoreDate` says from the
    server's first minutes on, and that a restore to the moment the run log names holds the table's rows. Then the
    restore runbook: that Azure lets the only active revision of an app in single revision mode be deactivated, and
    activated again.
18. A deploy with a file kind: that Control's role is enough to make the container, a second time as well, and its
    assigner role to give the identity its right on it, how long that right takes against the build's minutes, that the
    app gets a token of this identity while it still gets none of its pull identity (check 1, now with both on one app),
    that the identity is refused another environment's container, that the migration job gets no token of it, and which of
    `MSI_ENDPOINT` and `MSI_SECRET` Azure still sets. With `scan: true`: that the registry's build and the container reach
    `database.clamav.net`, that a scan of a full batch fits into the 2 GiB beside the application, and whether Azure
    kills `clamscan` alone at that limit or restarts the whole container, which one large file could then repeat.

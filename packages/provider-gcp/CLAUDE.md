# @fabrika/provider-gcp

The Google Cloud provider bundle, on GKE Autopilot, under construction ([the Google Cloud idea](../../docs/ideas/gcp-provider.md),
"The checklist"; [ADR-0101](../../docs/decisions/0101-the-google-cloud-provider-runs-on-gke-autopilot-without-an-sdk.md)).
Assumes the root CLAUDE.md. **Private until it can deploy**: no release publishes it, and nothing an installation runs
imports it yet. `packages/provider-azure` is the shape it follows, and `packages/provider-aws` where Azure has no
counterpart; where they learned something the idea did not know, their code wins. What Kubernetes does (the in-cluster
client, the renderers, the rollout and its revert) is `@fabrika/kubernetes`'s, never this package's.

```bash
bun run typecheck
bun test
```

## Modules

- **`codecs.ts`**: `GCP_PROVIDER` and what Control persists. The app target (project, region, cluster, Artifact
  Registry repository, all installation-wide; nothing of one environment's own, which is derived from its ids, and not
  the Kubernetes namespace, which is its Fabrika namespace's), the artifact (the contract's digest and health path), the
  namespace target (its Kubernetes namespace, sizing, its proxy's pin, build and hosts), the run checkpoint (`buildToken`, `buildId`,
  `migrationRequested`, `rolloutRequested` with `previousRevision`, `generation`: a marker recorded before each
  submitting call, the id or generation answered after it; the migration and the rollout only after `buildId`; the
  migration Job's name is derived from `buildToken`, and a revert needs no marker).
- **`authoring.ts`**: `defineApp({ id })` and `isGcpAppConfig`: the config `authoredAppProvider` reads as `gcp`, under
  the contract's app id rule, with no hyphen last (the id is a label value) and at most `GCP_APP_ID_MAX` characters, so
  every Kubernetes name of its environments fits.
- **`google/forms.ts`**: the forms of Google's identifiers (project, region, cluster, repository, build id), one home
  for the codecs and the clients.
- **The access token** of the service account Control's pod runs as is `metadataTokens` of
  `@fabrika/platform-node/google-identity`, which the platform's services use for Cloud Storage too.
- **`google/rest.ts`**: `googleClient`, the one transport of the service clients, and `GoogleError`. `GOOGLE_SERVICES`
  lists the only origins the bearer is sent to; a service client passes a path in segments, never a URL.
  `google/answer.ts` holds its bounded read. Tests run against `__tests__/helpers/fake-google.ts`.
- **`google/storage.ts`**: `storagePartWriter`, the source archive in 8 MiB chunks through a resumable upload session, in
  the shape of Control's `SourcePartWriter`. It goes on from what the session says it holds, checks the finished object's
  size and MD5, and `stored()` names the generation a build is pinned to. The session's URL is a credential.
  `gcpSourceObject` names one attempt's archive.
- **`google/cloud-build.ts`**: `cloudBuildClient`, one-step builds in the installation's project and region: create, find
  by tag, read, cancel, and the log read by byte ranges from the installation's log bucket. `isUncertainCreate` says
  whether a failed create may have made a build; such a create is never sent twice. The pushed image's digest is in the
  build's results, so there is no Artifact Registry client.
- **`build.ts`**: `gcpBuildRequest`, the build of one deploy: a constant script, every value a variable, the `Dockerfile`
  outside the source, the source-map bearer a Secret Manager version. `startGcpBuild` creates it once and finds a lost
  one by its tag; `gcpBuiltImage` names the pushed image by digest.

- **`resources.ts`**: the names and labels of one environment's objects (`gcpEnvironmentResources`) and of what one run
  makes (`gcpRunResources`), derived from the ids and the run's token alone, never shortened.
- **`workloads.ts`**: `gcpWorkloads`, the objects of one deploy over `@fabrika/kubernetes`' renderers: the Deployment, its
  Service and NetworkPolicy, the migration Job (every init command in order) and the run's own immutable Secrets. The
  provisioning credential is in the migration's Secret only, which belongs to the Job and goes with it.
- **`run-attempt.ts`**: `gcpRunAttempt`, the run's checkpoint, the build a given-up run stops, and the verdict of its
  rollout. Whoever reads the run's own rollout as failed, the live run or a recovery, puts the previous revision back;
  the Deployment's run annotation keeps it from happening twice or to another run's version. A rollout still moving at
  the run's deadline is given up and left as it is; the next deploy goes back to the version that serves, not to it.
- **`deploy.ts`**: `gcpDeploy`, the steps `token`, `upload`, `build`, `migrate`, `update`, `rollout` over the shared
  `runDeploy`. It refuses a namespace whose default-deny policy is missing or edited.
- **`control.ts`**: `createGcpControlProvider`, what Control hands a deploy turned into its inputs, and a cancel or a
  reconcile over the same attempt. It refuses every deploy but a dry run while `GCP_BUILD_ISOLATION_CHECKED` is false, a
  contract with a database of its own, jobs, files or a private service on a framework release that cannot run them here, a target other than the installation's, and a Kubernetes namespace other than
  the one derived from the Fabrika namespace (`gcpKubernetesNamespace`). Control composes it in
  `packages/control/src/gcp/`, which no installation runs yet.
- **`private-service.ts`**: the contract's private service (ADR-0097), up before the server that calls it. Its pods reach
  nothing. Policies add up, so **every policy that opens a namespace's egress leaves them out** (`EXCEPT_PRIVATE_SERVICES`).
- **`application-files.ts`** and **`google/storage-buckets.ts`**: a bucket for each environment with files, and the
  Kubernetes service account its server alone runs as, whose one Google role is on that bucket. **A bucket is taken only
  from the list of this project's own**: names are global, so another project may hold a derived one to receive the files.
  The policy is written whole on every deploy that finds another one.
- **`namespace.ts`**: `gcpNamespaceCapabilities`, a Fabrika namespace as one Kubernetes namespace with its default-deny
  policy and Control's role bound in it. It is created, never applied first, so one somebody else made is refused by its labels; the policy is read back,
  so one edited to admit traffic is refused; a second policy added beside it is not looked for. An environment's claims are
  its Deployment, Service, NetworkPolicy, the Secrets of its runs and the Jobs that still run.
- **`google/cloud-sql.ts`** and **`namespace-database.ts`**: the namespace's one Cloud SQL instance, made when a member's
  contract first has a table, asked for before the proxy's work and followed after it. Never shared between namespaces
  (role names are the server's), never changed, deleted or replaced by an empty one here. A refused instance is recorded and
  shown and fails no pass; one being made is waited for by one pass, and one that has served, was refused or was late by
  none. Its password is derived from the installation's database key, never stored.
- **`application-database.ts`**: what a deploy takes of that instance. **The provisioning URL goes into the migration Job's
  Secret alone**, and that Job gets none of the application's variables, because one (`BUN_OPTIONS`) could run code beside
  it; the server gets the runtime role's. A deploy whose instance does not serve is refused before it builds, by
  what Google answers, because the placement it is given predates Control's republish. Both URLs verify the instance's name
  and certificate by the region's published authorities, which the image carries.
- **`proxy-manifest.ts`** and **`proxy.ts`**: a namespace's proxy, rendered: its manifest
  (each member with approved access, routed on its domain to its own Service) and its Deployment, Service, Secret (named
  after its content, so a changed value rolls the pods) and NetworkPolicy, which admits the balancer's ranges alone.
- **`proxy-build.ts`** and **`proxy-attempt.ts`**: the build of the proxy's image from the namespace's pinned platform
  commit, by that commit's own `packages/proxy/Dockerfile`, with the manifest beside it. `gcpProxyBuildInputs` digests all
  that decides the image (pin, manifest, trusted ranges): the same inputs never build twice, changed ones build anew. The
  token and the inputs are recorded in the namespace's target before the upload, the build's id after its create, the
  image's digest from the build's results.
- **`job-schedule.ts`**: an application's jobs run in its serving process (ADR-0080), and each deploy owns their schedule
  by its run's id. **A version that is put back, and a deploy of a run older than one that deployed, get the generation
  just above the highest kept**; under a lower one it would not keep the schedule. Never write a template without it.
- **`proxy-republish.ts`**: `withGcpProxyRepublish`, the namespace capabilities with the proxy: its image built for the
  current members, its objects applied (the Deployment last) and its rollout followed. The cluster's Deployment is the
  record of the rollout, so a pass that finds nothing changed starts nothing. A failed rollout is reported, not reverted:
  the earlier pods serve on. Once one completes, every earlier Secret of the proxy is deleted. A reconcile republishes too.
- **`google/certificate-manager.ts`** and **`proxy-hosts.ts`**: each host's DNS authorization, managed certificate and
  entry in the installation's certificate map, all under one name derived from the host alone (`gcpHostResource`), which
  is the claim: the first namespace to create them holds the host, told by their labels. Nothing waits for a certificate
  and nothing is deleted: a host that left is shown to the operator. The target's `proxyHosts` is what the last pass read.
  A host no certificate is issued for is `refused` and shown, never a failure; a failed call leaves its host as recorded,
  the other hosts go on, and it is thrown only after the proxy is published.
- **`proxy-routes.ts`**: one HTTPRoute per host on the HTTPS listener of the installation's Gateway, written once the
  proxy's rollout completed and only for a host the namespace holds; every other route of its proxy is deleted. Two
  policies of Google's go with the proxy's Service: the health check on the proxy's health port, and an hour for a whole
  response instead of 30 seconds.
- **`tofu/`** ([its README](tofu/README.md)) and **`installation/coordinates.ts`**: the installation's infrastructure as
  one OpenTofu root module, the only path on Google Cloud, and the strict reader of the one output it answers
  (`readGcpCoordinates`, and `gcpControlVariables` for Control's container). **A client that
  makes a new kind of call needs its permission in `tofu/installation/access.tf`**, and the module's tests list it again.
  `bun run tofu:check` plans the module with a mock provider; it needs `tofu`, so CI's `tofu` job is where it always runs.
- **`installation/cluster.ts`**: what the installation needs inside the cluster (`gcpClusterObjects`): the platform's own
  namespace, Control's rights, and the Gateway with its TLS policy and the redirect of plain HTTP. **A call of a new kind to the API server needs its rule here**: the tests' cluster (`helpers/control-rights.ts`)
  answers 403 to a call without one.
- **`installation/platform-model.ts`** and **`installation/platform-services.ts`**: the installation model (ADR-0092) with
  Control's Google entry points and variables, and IAM, Control and Operations rendered from it (`gcpServiceObjects`): each
  a Deployment, a Service, a CronJob, a Secret named after its content and the NetworkPolicies of its callers. **A new
  variable of `packages/control/src/gcp/provider.ts` needs its entry in `GCP_PROVIDER_VARIABLES`**; a test compares them.
  Control and Operations each keep their objects in a bucket only their account opens; its variables are the renderer's.
- **`installation/platform-proxy.ts`** and **`installation/platform-hosts.ts`**: the platform's own proxy, a namespace's in
  all but its variables and image, with one route a host; and the certificates of the three hosts, which the operator's
  command makes and which are told from a namespace's by their labels.
- **`installation/images.ts`** and **`platform.Dockerfile`**: the platform's two images, built by Cloud Build with the
  operator's credentials from the release's commit and one data file beside it: the region's database authorities for the
  services', the platform's manifest (`gcpPlatformManifest`) for the proxy's. The recipe is Azure's but for the
  authorities; a test compares the two. `installation/generated/` is written by
  `bun run --filter @fabrika/platform-artifacts gen`; never edit it. `bun run platform-image:check` builds the services'
  image (it needs docker; CI runs it).
- **`installation/platform-database.ts`** and **`installation/database-setup-main.ts`**: the URLs the three services reach
  the platform's one Cloud SQL instance by, and the Job that makes each a user and a database there before they start. The
  module makes the instance without a password, so none is in its state; the run sets it (`google/cloud-sql-admin.ts`, a
  client of the operator's alone: never give Control's role that permission).
- **`installation/platform-credentials.ts`** and **`google/secret-manager.ts`**: the installation's choices and everything
  generated for it, one document in Secret Manager written whole, and each service's variables derived from it on every
  run. **What was generated is never made again**: it is taken from the secret's version 1, and an upgrade without one
  stops. Decide nothing by `latest`, which Google lets lag for hours: read a version by its number. Only the operator's command
  reads it; a service gets its own credentials in a Secret of the cluster.
- **`installation/apply.ts`**: the platform's run (`applyGcpPlatform`), an install's and an upgrade's alike: it applies
  all of the above in the order its header gives, and every step may be run again. **It starts no Control before the
  cluster refused Control a namespace that is no application's**: keep that check ahead of the services. The operator is
  asked once, after the checks that change nothing and before the first change: a new step that changes something goes
  after the question.
- **`installation/index.ts`** (`@fabrika/provider-gcp/installation`): the commands `platform install`, `upgrade`, `admin`
  and `guide`. `options.ts` is what they take, `run.ts` the two with the operator's clients, `admin.ts` the registration
  and the first administrator, `guide.md` the operator's procedure, which changes with them.
- **`installation/init.ts`**, **`installation/sidecar.ts`** and **`google/iam.ts`**: `platform init`, the sidecar repository
  whose workflow upgrades from then on. Its account and rights are the module's (`tofu/installation/deployer.tf`); `init`
  only says who may use it, one repository's Environment. **A new Google call of an upgrade needs its permission in
  `deployer.tf`**, and a release that adds one says that the module is applied first. An upgrade writes no choice, so the
  deployer reads the credentials' secret and cannot write it.
- **`installation/operator-access.ts`** and **`google/container.ts`**: the operator's tokens, from their own `gcloud`, and
  the cluster's DNS endpoint, which the same token opens. The endpoint's name is checked before the token goes to it.

## Invariants

- **No Google SDK** (ADR-0101). The clients are this package's own: a token source for the metadata server, a small
  REST transport. Never add `googleapis`, `@google-cloud/*` or `google-auth-library`.
- **No Kubernetes here.** A call to the API server or a Kubernetes object's shape goes through `@fabrika/kubernetes`,
  which knows nothing of Google. The two policies of `proxy-routes.ts` and the Gateway's in `installation/cluster.ts` are
  Google's own kinds, so their shape is here.
- **Control works only in the namespaces it made** (ADR-0101, decision 8). In the whole cluster it creates namespaces and
  binds its role in them, no more: never give its cluster role a right to Secrets or workloads. In a namespace that is
  gone it is answered 403, not 404, so ask for the namespace first.
- **An application's pod reaches one database, its namespace's.** Every database's endpoint, the platform's among them,
  answers in the whole network. `limit-egress`, put on a namespace when it is made and on every pass, keeps its pods out of
  the databases' range; `own-database`, applied by a deploy that has a database, opens one address on one port. Policies
  add up, so a policy with egress that admits more undoes the first: never write one into an application's namespace.
- **Every codec is strict and bounded.** A payload with a field this release does not know is refused, not dropped; a
  refusal names fields, never a value; every identifier has a bounded form, so no state nears Control's 16 KiB
  (`MAX_PROVIDER_STATE_BYTES`). Persisted state holds coordinates only, never a credential.
- **A name is a path segment.** Google's APIs address a resource by a path built from names, so every name is checked
  against its form before it is put into one; a form never admits `/`, `?`, `#` or `%`.
- **What outlives an application is named after its namespace too.** A namespace is the trust boundary (ADR-0014): the
  same application id registered in another one must find nothing of the earlier one's. The database instance carries the
  namespace in its name, and so in every password derived from it; objects in the cluster are in the namespace's own
  Kubernetes namespace. The bucket of an application's files has the namespace in its name's digest and in its labels.
- **An image build never gets `--network=cloudbuild`**, where Google serves the build account's tokens: it runs the
  application's own code. Not yet shown to be enough, so no application is deployed before the live check passes: only a commit
  that names its result sets `GCP_BUILD_ISOLATION_CHECKED`, never an option, a variable or a flag (`gcpControlProviderWith`, which takes it as an argument, is the tests' and not exported)
  ([Before the first deploy](../../docs/ideas/gcp-provider.md#before-the-first-deploy)).
- **A build's log is not public.** It holds what every application's install scripts print. Only the build account writes
  the log bucket and only Control's account reads it. The module writes every bucket's policy whole, because Google lets
  every viewer of the project read a new bucket.
- **Unverified facts stay marked `UNVERIFIED:`**, and those a person must check live are on
  [`gcp-platform.md`](../../docs/reference/gcp-platform.md). The identifier forms and API shapes follow Google's published
  references; none was checked against a project. Promote one only after a live check.
- **No real project, resource or spend in tests**: fakes at the HTTP level. A live suite runs only behind its
  `FABRIKA_LIVE_GCP_*` variables.

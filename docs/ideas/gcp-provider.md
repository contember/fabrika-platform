# A Google Cloud provider

**Status of the idea.** Researched on 2026-11-24 from the code at `11e8da5bf` and Google Cloud's documentation. Nothing
deployed, no Google Cloud project touched. Since then the compute and the way the provider calls Google and Kubernetes
are decided ([ADR-0101](../decisions/0101-the-google-cloud-provider-runs-on-gke-autopilot-without-an-sdk.md): GKE
Autopilot, no SDK), and the provider is being built against fakes ([the checklist](#b-the-google-cloud-package-in-order)
says how far), so "Open questions before any code" now reads as the questions the first test installation settles. Not
decided as a platform target. The prerequisites every cloud shares, and how Google Cloud
compares with AWS and Azure, are in [Fabrika on the big three clouds](cloud-providers.md); what never ran and what the
first installation must check is in [`gcp-platform.md`](../reference/gcp-platform.md); this page holds what is true
of Google Cloud.

## The short answer

The obvious choice, Cloud Run, is the wrong one for Fabrika, and GKE Autopilot is the right one. Cloud Run bills an
always-on instance that does background work (Control, Operations' consumer, every application with jobs) only at 1 vCPU
or more, has no init containers, keeps services private only through IAM invoker tokens, and offers custom domain
mapping only in preview and not in europe-west3. GKE Autopilot runs pods from 0.25 vCPU, enforces NetworkPolicy by
default, has init containers, Jobs and CronJobs, keyless Workload Identity, and its cluster fee is covered by a monthly
free-tier credit for the first cluster of a billing account. The same six containers cost about $70 a month in compute
on Autopilot and about $300 on Cloud Run (US list prices).

That makes the Google Cloud provider a **Kubernetes provider** with Google's managed services around it: Cloud Build and
Artifact Registry for images, Cloud SQL for PostgreSQL, Cloud Storage, a Gateway with Certificate Manager. Written
with the Kubernetes half as a library, it is also the provider an operator who mandates Kubernetes on AWS or Azure
would get ([the comparison](cloud-providers.md#one-kubernetes-provider-instead)).

Effort: the shared prerequisites (about 22–35 person-days, once for every cloud), then about 41 for a first usable
Google Cloud provider and 53–81 for parity. A small installation costs about $150 a month at US list prices; Frankfurt prices
were not readable.

## How Google Cloud maps onto the provider contract

| Fabrika concept                           | Zerops today                                                 | Google Cloud                                                                                            | Rejected                                                                            |
| ----------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Installation (one cloud, ADR-0011)        | One Zerops project for the platform                          | One Google Cloud project and one regional GKE Autopilot cluster in europe-west3                         | A project per namespace                                                             |
| Long-running service                      | Zerops runtime service, `alpine/bun@1.3`                     | A Deployment with explicit requests (0.25 vCPU, 0.5 GiB and up), behind a ClusterIP Service             | Cloud Run, Compute Engine, GKE Standard                                             |
| Build (ADR-0003: no runner)               | Zerops build container, triggered over REST                  | Cloud Build `builds.create` from a Cloud Storage tar.gz; image to Artifact Registry, deployed by digest | Building in the cluster (no privileged pods)                                        |
| Source transport (ADR-0029)               | Control streams the GitHub tarball to the app version upload | The same stream into a Cloud Storage resumable upload session Control opens                             | One signed-URL PUT (chunked is undocumented)                                        |
| Deploy and activation                     | `build-and-deploy`, readiness check gates activation         | Patch the Deployment; a rolling update with `maxUnavailable: 0` and a readiness probe gates it          |                                                                                     |
| Migrations                                | `run.initCommands` on every container start                  | A Kubernetes Job with the new image runs `migrate` once, before the Deployment is patched               | An init container (per pod start)                                                   |
| Run checkpoint and recovery (ADR-0044)    | `{ appVersionId, triggered }`                                | `{ buildId, jobName, generation }`, each recorded before the call that needs it                         |                                                                                     |
| Secrets (ADR-0004)                        | Sensitive service variables                                  | Kubernetes Secrets in the application's namespace, read as environment at pod start                     | Secret Manager with the CSI driver                                                  |
| Managed environment                       | Service variables plus literals in the descriptor            | The container's `env`, literal or `secretKeyRef`, written per run                                       |                                                                                     |
| Deployment namespace (ADR-0014)           | One Zerops project with its own proxy                        | One Kubernetes namespace with its proxy Deployment and a default-deny NetworkPolicy                     | A cluster per namespace                                                             |
| Private network trust (ADR-0022 rule 5)   | Everything in a project reaches every port                   | NetworkPolicy: an application's pods admit traffic only from their namespace proxy's pods               | Cloud Run internal ingress with invoker IAM                                         |
| Public entry and TLS                      | Project L7 balancer, Zerops subdomain or custom domain       | Gateway API `gke-l7-global-external-managed`, Certificate Manager, an HTTPRoute per proxy host          | Ingress `ManagedCertificate`, domain mapping                                        |
| PostgreSQL                                | Managed `postgresql:single@18` / `ha@18` service             | Cloud SQL for PostgreSQL 18, Enterprise edition, `db-custom-1-3840`, private IP, shared CA              | AlloyDB, shared-core tiers, Enterprise Plus (until 35-day PITR is asked for)        |
| Object storage                            | Zerops object storage (MinIO), static keys                   | Cloud Storage through its XML API, a native adapter with the pod's own token                            | Signed-URL uploads from browsers (unused)                                           |
| Outbound email (ADR-0019)                 | An adapter (Postmark, Resend, …) or Control's relay          | The same adapters; Google Cloud has no transactional email service                                      |                                                                                     |
| Cron (`run.crontab`)                      | Zerops crontab in the container                              | The serving process keeps cron wakes (shared prerequisite N7)                                           | A CronJob per cron job (fallback)                                                   |
| Service logs                              | Zerops project log service                                   | Cloud Logging (first 50 GiB a project free, 30 days in `_Default`)                                      |                                                                                     |
| Installation tooling (ADR-0025, ADR-0027) | `platform install/deploy/upgrade --provider=zerops`          | Terraform with the Google provider in the operator's pipeline; Control uses REST and the Kubernetes API | Deployment Manager (shut down 2027-06-30), Infrastructure Manager, Config Connector |
| Sidecar pipeline credential               | A Zerops integration token in a GitHub Environment           | Workload Identity Federation for GitHub Actions                                                         | A service account key                                                               |

## The service choices

### Compute: GKE Autopilot, not Cloud Run

- **Cloud Run (rejected).** Below 1 vCPU an instance is billed per request with concurrency 1, and memory above 512 MiB
  needs 0.5 vCPU ([CPU](https://docs.cloud.google.com/run/docs/configuring/services/cpu)); background work needs
  instance-based billing, so every always-on service with timers is a 1 vCPU instance at $0.000018 a vCPU-second (Tier 1,
  [pricing](https://cloud.google.com/run/pricing)). There is no init container; a migration is a Cloud Run job, which
  takes no image override, so Control would patch the job before each run
  ([execute jobs](https://docs.cloud.google.com/run/docs/execute/jobs)). A private service admits any internal source of
  the project; restricting it to one caller takes `roles/run.invoker` and an ID token per request
  ([service-to-service](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)), a second
  authentication beside the proxy secret. Domain mapping is a preview, not in europe-west3
  ([custom domains](https://docs.cloud.google.com/run/docs/mapping-custom-domains)), so a load balancer is needed anyway.
  Images must be `linux/amd64` ([container contract](https://docs.cloud.google.com/run/docs/container-contract)).
  Newer features were weighed and change none of this: sidecars with a startup order wait for the other container's
  health check, not for it to exit, so they are no run-to-completion init container; volume mounts and Direct VPC
  egress do not narrow who reaches an internal-ingress service.
- **What the Cloud Run figure assumes.** About $300 a month bills all six services instance-based at 1 vCPU. The two
  Caddy proxies keep no timers and could bill request-based at 1 vCPU, which brings it nearer $200 plus their request
  time; the conclusion stands.
- **GKE Autopilot (chosen).** Pods from 50m CPU and 52 MiB with bursting (250m and 512 MiB without), CPU to memory
  between 1:1 and 1:6.5, billed per second on requests
  ([resource requests](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/autopilot-resource-requests)): at
  US list prices $0.0445 a vCPU-hour and $0.0049225 a GiB-hour ([pricing](https://cloud.google.com/kubernetes-engine/pricing)).
  The cluster fee ($0.10 an hour) is covered by a $74.40 monthly credit per billing account, which pays for exactly
  one zonal or Autopilot cluster; a second installation on the same billing account pays it. Dataplane V2 and
  NetworkPolicy enforcement are on by default, Workload Identity Federation is always on
  ([feature comparison](https://docs.cloud.google.com/kubernetes-engine/docs/resources/autopilot-standard-feature-comparison)).
  SLA: 99.95 % for the control plane, 99.9 % for pods spread across zones
  ([SLA](https://cloud.google.com/kubernetes-engine/sla)).
- **What Autopilot costs in operation.** Auto-upgrade is on and cannot be turned off; a maintenance window and
  exclusions of at most 90 days steer it, and an emergency upgrade can come outside the window
  ([maintenance](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/maintenance-windows-and-exclusions)). An
  upgrade evicts pods, so a one-replica service restarts briefly, as a Zerops container does on a platform update.
  Autopilot refuses privileged pods and host paths
  ([security](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/autopilot-security)), which rules out
  building images in the cluster; Cloud Build does it.
- **GKE Standard and Compute Engine (rejected).** Nodes to size and patch, for nothing Fabrika needs.

### Build: Cloud Build and Artifact Registry

`builds.create` with a `storageSource` (a `.zip` or a `.tar.gz` in Cloud Storage, pinned by generation) builds the
rendered `Dockerfile` and returns the image digest
([builds](https://docs.cloud.google.com/build/docs/api/reference/rest/v1/projects.builds)); the default pool's
`e2-standard-2` costs $0.006 a build-minute after 2,500 free minutes a month
([pricing](https://cloud.google.com/build/pricing)). There are no ARM workers on the default pool, and none are needed:
the image is `linux/amd64`. Artifact Registry keeps the images ($0.10 a GiB-month, 0.5 GiB free) with cleanup policies.
"Deploy from source" was rejected because it hides the digest the run checkpoint records.

The source arrives through a **resumable upload session** that Control opens with its own token: chunks of a multiple of
256 KiB (Google recommends at least 8 MiB) with `Content-Range: bytes X-Y/*`, the last one naming the total; a `308`
answer carries the range received, and the next chunk resumes from it
([resumable uploads](https://docs.cloud.google.com/storage/docs/performing-resumable-uploads),
[streaming](https://docs.cloud.google.com/storage/docs/streaming-uploads)). This is shared prerequisite N2's part
writer. A V4 signed URL with chunked transfer encoding is not documented, so it is not used.

### Migrations: a Job before the rollout

Control creates a Job in the application's namespace with the new image and `fabrika/migrate.generated.sh`, the
provisioning credential in a Secret only the Job mounts, waits for it to complete, then patches the Deployment. The Job
runs once per deploy; an init container would run on every pod start and on every eviction an upgrade causes. A failed
Job fails the run before the Deployment changes.

### Deploy and rollback

A rolling update with `maxUnavailable: 0` keeps the old ReplicaSet serving until a new pod passes its readiness probe
(the contract's health endpoint). Control polls the Deployment's `observedGeneration` and conditions; a rollout past its
`progressDeadlineSeconds` fails the run. Kubernetes does not roll back by itself: on a failed rollout Control writes the
previous pod template back, which is the circuit breaker ECS has built in. Cancellation never implies rollback
(ADR-0044).

### PostgreSQL: Cloud SQL Enterprise

- **One instance per namespace, shared by its applications, made when the first of them needs a database (decided).** This
  page first planned one instance for every `cheap` namespace. That does not hold: an application's roles are named by
  its id alone (`app_<id>`, `run_<id>`, ADR-0017) and belong to the whole server, so the same application in two
  namespaces, staging and production say, would contend for one pair. It is ADR-0014's cheap namespace, as on Zerops and
  Azure. The cost: about $51 a month for each namespace with a database, from the US list prices below ($49 for the
  machine, the rest for the first 10 GB of disk), without backups, logs and the endpoint's own fee. **The europe-west3
  price is higher and was not verified.** A namespace whose applications keep nothing pays nothing.

- **Cloud SQL for PostgreSQL 18 (the default version), Enterprise edition, `db-custom-1-3840` (chosen).**
  PostgreSQL 16 and later default to Enterprise Plus in the API, so the edition is set explicitly
  ([instance settings](https://docs.cloud.google.com/sql/docs/postgres/instance-settings)). One vCPU and 3.75 GB
  give 100 connections ([flags](https://docs.cloud.google.com/sql/docs/postgres/flags)); about $49 a month plus
  $0.17 a GB-month of SSD at US prices ([pricing](https://cloud.google.com/sql/pricing)). The `postgres` user is in
  `cloudsqlsuperuser` with `CREATEROLE` and `CREATEDB`
  ([users](https://docs.cloud.google.com/sql/docs/postgres/users)).
- **Backups.** Daily backups kept 1–365 (default 7); point-in-time recovery from the write-ahead log for **up to 7 days
  on Enterprise** and up to 35 on Enterprise Plus
  ([editions](https://docs.cloud.google.com/sql/docs/postgres/editions-intro)). Seven days meets a one-hour recovery point;
  35 days of PITR, as RDS and Azure give on their smallest servers, costs the Enterprise Plus floor (no shared or small
  machines). Say so when an operator asks.
- **TLS.** Set `ENCRYPTED_ONLY`. For `verify-full` the server certificate must name the host: the **shared CA** mode puts
  the instance's DNS name in the certificate's subject alternative names, and the installation resolves that name
  privately ([SSL](https://docs.cloud.google.com/sql/docs/postgres/configure-ssl-instance)). The default per-instance
  CA supports the DNS-name check only for an instance configured with Private Service Connect, which this page chooses;
  the shared CA is kept because it holds on every connectivity type. The Auth Proxy sidecar is not needed once the
  certificate is verified.
- **Private IP** through Private Service Connect (recommended over Private Service Access,
  [private IP](https://docs.cloud.google.com/sql/docs/postgres/private-ip)). Reaching it from Autopilot over private IP
  with `verify-full` was not found documented; first live check.
- **Shared-core tiers (rejected).** `db-g1-small` has no SLA and 50 connections. **AlloyDB (rejected)**: its smallest
  shape is about $110 a month before storage.

### Files: Cloud Storage, a native store

Built: `GoogleBlobStore` (`packages/platform-node/src/blob-google.ts`) over the XML API with the pod's own token. The S3
store with an HMAC key was the first plan. Such a key is a long-lived secret (at most 10 per service account, no expiry,
[HMAC keys](https://docs.cloud.google.com/storage/docs/authentication/hmackeys)), and an organization policy can forbid
it outright. A write that must not replace an object sends `x-goog-if-generation-match: 0`; `If-None-Match: *` and
`If-Match` on a write are not documented
([preconditions](https://docs.cloud.google.com/storage/docs/request-preconditions)), nor is when a resumable upload
checks the condition. Soft delete keeps
deleted objects 7 days by default (billed); object versioning and lifecycle rules give files their backup.

### Secrets: Kubernetes Secrets

Control writes an application's secrets as a Secret in its namespace, and the Deployment reads them as environment, so
a changed secret takes effect with the next rollout, as on Zerops. Secret Manager ($0.06 a version a month) with the CSI
driver adds a second store and a mount Fabrika does not need. The installation's own secrets (written by the operator's
pipeline) may live in Secret Manager.

### Ingress and TLS: a Gateway with Certificate Manager

The single-cluster Gateway controller is on by default; the class `gke-l7-global-external-managed` with Certificate
Manager serves the installation's hosts, including wildcards
([Gateway API](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/gateway-api),
[managed certificates](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/managed-certs)). One forwarding rule
costs $0.025 an hour (up to five) plus $0.008–0.012 a GiB ([pricing](https://cloud.google.com/load-balancing/pricing)).
The balancer appends `CLIENT_IP,LB_IP` to `X-Forwarded-For` without validating earlier entries
([HTTPS load balancing](https://docs.cloud.google.com/load-balancing/docs/https)), so Caddy reads the second entry
from the right.

### Infrastructure, identity, email, cron, logs

- **Infrastructure.** Terraform with the Google provider in the operator's pipeline renders the installation (project
  services, network, cluster, Cloud SQL, buckets, Artifact Registry, identities). Deployment Manager stopped taking new
  users on 2026-06-30 and shuts down on 2027-06-30
  ([deprecation](https://docs.cloud.google.com/deployment-manager/docs/deprecations)); Infrastructure Manager runs an old
  free Terraform or a paid newer one. Control creates a namespace through the Kubernetes API and Cloud SQL's REST API.
- **Identity.** Control's Kubernetes ServiceAccount holds a ClusterRole that creates namespaces, held to the names of
  Fabrika's by an admission policy, and a role bound inside each; its Google Cloud roles (Cloud Build, Artifact Registry, Cloud SQL, Storage) go to the
  ServiceAccount as a Workload Identity principal. IAM conditions on resource names work for Storage, Secret Manager and
  Cloud SQL but not for every service, so the project is the boundary: one project per installation
  ([conditions](https://docs.cloud.google.com/iam/docs/conditions-resource-attributes)). The pipeline signs in through
  Workload Identity Federation for GitHub
  ([deployment pipelines](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines)).
- **Email.** Outbound port 25 is blocked and Google points to third-party providers
  ([sending mail](https://docs.cloud.google.com/compute/docs/tutorials/sending-mail)); the existing adapters work.
- **Cron.** The serving process keeps cron wakes (N7); a CronJob per job is the fallback.
- **Logs.** Cloud Logging, $0.50 a GiB after 50 GiB a project a month, 30 days in `_Default`.

## Backups and point-in-time recovery

| What                           | Google Cloud                                                                       |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| PostgreSQL                     | Daily backups kept 1–365; PITR up to 7 days (Enterprise) or 35 (Enterprise Plus)   |
| A restore                      | A clone or restore into an instance; the same repoint step as on AWS               |
| Before a destructive migration | A wait until the moment before it can be restored to (`gcpRestorePoint`, N11)      |
| Files                          | Object versioning and lifecycle rules; soft delete keeps deleted objects 7–90 days |
| The backup view (`backups`)    | The instance's backup configuration and the list of backup runs                    |

## The checklist

### A. Shared prerequisites

All of [the shared list](cloud-providers.md#the-shared-prerequisites) except N6 in the first version. For Google Cloud
in particular: N2's part writer is a resumable upload session; N3's image is `linux/amd64` and carries the Cloud SQL
authorities of the region; the store is the native one above.

### B. The Google Cloud package, in order

Steps 1 and 2 have their packages (`packages/kubernetes` and `packages/provider-gcp`, both private until the provider
can deploy), steps 3, 4, 6 and 7 are built, of step 5 the token source, the transport, its fake and the Cloud Build
client are, and of step 8 `src/deploy.ts` and a first `src/control.ts`, an application's private service among its objects
(`src/private-service.ts`), and none deployed before the check below. Of step 9 the `cheap` namespace is: the Kubernetes namespace, its policy and the claims (`src/namespace.ts`), the proxy, its hosts' certificates and the balancer's routes (`src/proxy-republish.ts`), and the database instance (`src/namespace-database.ts`), which a deploy connects its application to (`src/application-database.ts`). Of step 10 the infrastructure is, as a written OpenTofu module nobody has applied (`tofu/installation/`), and so are the objects in the cluster, Control's rights and the Gateway among them (`src/installation/cluster.ts`), and IAM, Control and Operations rendered for it (`src/installation/platform-services.ts`), with their buckets and the database they share (`src/installation/platform-database.ts`). The run that applies all of it is written too (`src/installation/apply.ts`), so is the build of its images (`src/installation/images.ts`), and `platform install`, `upgrade` and `admin` run them (`src/installation/index.ts`), with `init` for the sidecar that upgrades from then on (`src/installation/init.ts`), against no project yet. Step 11 is there, and no installation runs it. Step 5 needs no Artifact Registry client: a build's results carry the digest of the image it pushed. Where the
AWS and Azure providers, built since this page was written, learned something this list did not know, their code wins: an environment's own resources are derived from its ids and never registered, and a marker is
recorded before each submitting call.

1. **A Kubernetes library** (`@fabrika/kubernetes`, neutral, so AKS or EKS can reuse it): a small client for the Kubernetes API with
   the in-cluster ServiceAccount token, the Deployment, Service, Job, Secret, NetworkPolicy and HTTPRoute renderers,
   rollout polling and the template-revert rollback, with a fake API server for tests.
2. **`packages/provider-gcp/`**: package, `CLAUDE.md`, `tsconfig` files, root reference; `.`, `/cli`, `/installation`.
3. **`src/codecs.ts`**: target (project, region, cluster, Artifact Registry repository; the environment's own names
   are derived, the Kubernetes namespace is the namespace's), artifact (the contract only), namespace target,
   checkpoint `{ buildToken?, buildId?, migrationRequested?, rolloutRequested?, previousRevision?, generation? }`
   under 16 KiB (the migration Job's name is derived from `buildToken`; a revert needs no marker, the Deployment says it).
4. **`src/authoring.ts`**: `defineApp({ id })` read as `gcp`.
5. **`src/google/`**: REST clients for Cloud Build, Cloud Storage, Cloud SQL and Artifact Registry with the
   metadata-server token (Workload Identity), and fakes.
6. **`src/google/storage.ts`**: the resumable-upload part writer for N2.
7. **`src/build.ts`**: `builds.create`, polling, the build log relay, cancel.
8. **`src/deploy.ts`** and **`src/control.ts`**: migration Job, Deployment patch, rollout wait and revert; the
   `ControlProvider` (`deploy`, `reconcile`, `cancel`, `secrets` writing the namespace's Secret, `declaredVariables`,
   `normalizeRegistration`, `lockfileRefusal`, the `backupBeforeMigrations` backup).
9. **`src/namespace/`**: the namespace with its default-deny NetworkPolicy, the proxy Deployment and Service, the
   HTTPRoute and certificate map entry, the namespace's Cloud SQL instance, shared by its applications (`cheap`), or an
   instance for each (`full`), the proxy manifest in the proxy's build (ADR-0045), `claimedResources`.
10. **`tofu/installation/`** and **`src/installation/`**: the OpenTofu module, `platform install`, `plan`,
    `deploy`, `upgrade`, `admin`, the federation for the pipeline, Control's ClusterRole, the closed bucket of the build logs, the
    guide.
11. **`packages/control/src/gcp/`**: the composition root over the Bun host.
12. **Tests**: conformance over the fake Kubernetes API and fake Google APIs, renderer tests, a live suite gated on
    `FABRIKA_LIVE_GCP_*`.
13. **Docs**: `docs/reference/gcp-platform.md`, an ADR (with the Cloud Run rejection), `installing-on-gcp.md`.

### Before the first deploy

Conditions of deploying any application, checked in a live project. Until then `src/control.ts` refuses every deploy but
a dry run (`GCP_BUILD_ISOLATION_CHECKED`, a constant no configuration changes). A build runs the application's own install scripts,
and one build account serves the whole installation: it reads every application's source archive and pushes every image.

- **The application's code must not get the build account's token.** Build an image whose `Dockerfile` has a `RUN` that
  asks both `169.254.169.254` and `metadata.google.internal` for a token, without `--network=cloudbuild`; both must
  fail. Google's published local builder redirects every connection to that address to its token server, so leaving the
  flag out may not be enough. If either answers, no application is deployed until the build blocks the address in its
  script before `docker build` (and the check passes then), or every environment has a build account of its own that
  reads its own archives and pushes its own images only.
- **The source-map bearer** is passed only after that check, and after its value is found neither in the build's record
  nor in its log.
- **The build log's bucket is closed.** The build account writes it, Control's account reads it, nobody else by default;
  public access is prevented and a lifecycle rule deletes a log after 30 days. The installation's module creates it so
  (step 10).

And before the first application with a database:

- **The `postgres` user is enough, and no more than its instance.** Google makes it no superuser but a member of
  `cloudsqlsuperuser` with `CREATEROLE` and `CREATEDB`. Run `fabrika db migrate` with it on a new instance: it must create
  both roles and the schema, and the check of the role family (ADR-0017) must pass beside what Cloud SQL itself installs
  (its own schemas, its `SECURITY DEFINER` routines, the rights of `PUBLIC`). The roles are created with a ready-made SCRAM
  verifier in place of a password, which Cloud SQL must take. The two roles must not end up members of
  `cloudsqlsuperuser`.
- **The create is accepted as it is sent**: the shared certificate authority, Private Service Connect with an automatic
  endpoint and an automatic DNS record, and the edition, together. Control's account has no right to the network.
- **A missing instance answers 404** to Control's account. If Google answers 403 instead, as for one the caller may not
  see, Control records a refusal and never makes one.
- **`verify-full` holds** from a pod to the instance's DNS name, and the endpoint and that name are there once the instance is
  `RUNNABLE`.
- **The region's file of authorities** (`storage.googleapis.com/cloudsql-ca-bundles/<region>.pem`) verifies the instance, and
  fits an image's recipe, which takes 32 KB in all. An image keeps the file it was built with: Google replaces an instance's
  certificate every year under the same authorities, and a new authority needs the applications deployed again.
- **The recovery times.** Control's right to read an instance must be enough for `getLatestRecoveryTime`: Google's list of
  rights leaves the method out. The latest time must go on on an instance nobody writes to, and pass a given moment within
  15 minutes, or migrations that may change stored data never run. What Google answers before the instance's first backup
  must be an empty window: a refusal (a 4xx) there would fail the first such deploy at once, with a text about rights.
- **A private service reaches nothing.** From its pod the web, the metadata server (`169.254.169.254`), a name server, the
  namespace's database and the application itself must all be out of reach, and from another application's pod the
  service must be. The node's probes must still reach it.
- **How long a new instance takes.** The first deploy that needs it waits 15 minutes, once; after that no deploy waits, and
  the namespace's page says the instance is late.

## Effort

| Part                                                                                     |    Parity | First usable |
| ---------------------------------------------------------------------------------------- | --------: | -----------: |
| Shared prerequisites ([the comparison](cloud-providers.md#effort)), once for every cloud |     22–35 |        20–33 |
| Kubernetes library: client, renderers, rollout and revert, fake API server               |      8–12 |            7 |
| Provider skeleton, codecs, `defineApp`, conformance harness                              |       3–4 |            3 |
| Google REST clients, token source, fakes                                                 |       3–4 |            3 |
| Build: resumable upload, Cloud Build, Artifact Registry, source maps, log relay          |       3–5 |            3 |
| Deploy: migration Job, rollout, revert, checkpoint, reconcile, cancel                    |       4–7 |            4 |
| Secrets and the managed environment                                                      |       1–2 |            1 |
| Cloud SQL: shared CA, roles, connection budget, backup before migration, restore runbook |       3–5 |            3 |
| Namespaces: namespaces, NetworkPolicy, proxy, Gateway routes, certificates, claims       |      6–10 |  4 (`cheap`) |
| Installation: Terraform, install/deploy/upgrade, RBAC and IAM, federation, guide         |     10–14 |            7 |
| Native Cloud Storage adapter (built), backup view, observability                         |       4–6 |            0 |
| Live bring-up, `gcp-platform.md`, ADR                                                    |      8–12 |            6 |
| **Google Cloud package total**                                                           | **53–81** |     **≈ 41** |

## Running cost of one small installation

Read on **2026-11-24**. Google's pricing pages render their tables with JavaScript, and only the default region's (US)
prices could be read; **europe-west3 prices were not verified** and are higher. A month is 730 hours. The workload is
the one of [the comparison](cloud-providers.md#running-cost-of-one-small-installation).

| Item                              | Configuration                                     | Unit price (US)                            |       USD |
| --------------------------------- | ------------------------------------------------- | ------------------------------------------ | --------: |
| GKE Autopilot pods                | 1.75 vCPU, 3.5 GiB requested, always on           | $0.0445/vCPU-h, $0.0049225/GiB-h           |     69.43 |
| GKE cluster fee                   | one Autopilot cluster                             | $0.10/h, covered by the $74.40 credit      |         0 |
| Load balancer                     | one forwarding rule, light traffic                | $0.025/h, $0.008–0.012/GiB                 |     18.50 |
| Cloud SQL                         | Enterprise `db-custom-1-3840`, 30 GB SSD, zonal   | $0.0413/vCPU-h, $0.007/GiB-h, $0.17/GB     |     54.41 |
| Cloud Storage                     | 50 GB Standard, operations                        | from $0.020/GB-month                       |      1.50 |
| Outbound traffic                  | 20 GiB to Europe                                  | first GiB free, then $0.12/GiB             |      2.28 |
| Artifact Registry, Build, Logging | 5 GB of images, a few builds a day, 5 GiB of logs | $0.10/GiB; inside the free minutes and GiB |      0.45 |
| **Total**                         |                                                   |                                            | **≈ 147** |

The Cloud SQL line is the platform's own instance. Each namespace with a database adds one of its own, about $51 at these
US prices.

On Cloud Run the compute line alone would be about $300 for the same services, because each always-on service needs a
full vCPU. A second installation on the same billing account adds the cluster fee, about $73.

## Risks

- **Kubernetes is a surface Fabrika has not driven.** Rollouts without automatic rollback, RBAC, NetworkPolicy and the
  Gateway API are new code paths and new ways to be wrong; the fake API server has to be good.
- **Forced upgrades** restart one-replica services inside the maintenance window, and an emergency upgrade can come
  outside it.
- **Seven days of PITR** on the affordable edition, against 35 on RDS and Azure.
- **Prices in Frankfurt** were not read; the totals here are a floor.
- **The cluster credit** covers one cluster per billing account; a second installation pays the fee.
- The rest is AWS' list: one more provider to keep current, a new security boundary, no faithful local emulator.

## Open questions before any code

- When does a resumable upload check the condition it was opened with? Open two sessions under one key before either
  finishes, against a bucket: the second to finish must be refused. Two writes one after the other do not show it.
- Does a project's list show a bucket right after its create, and does Google take a right for a Kubernetes service
  account that does not exist yet (`google/storage-buckets.ts`, `application-files.ts`)?
- Does `verify-full` hold against Cloud SQL's shared CA over Private Service Connect from Autopilot?
- What are the europe-west3 prices of Autopilot, Cloud SQL and the balancer?
- How does the balancer's `X-Forwarded-For` look at the pod behind a Gateway, and which entry is the client?
- Does an idle Bun pod fit in 0.25 vCPU with bursting, and what does an upgrade's eviction do to a run Control holds
  (the lease survives it; a run in flight is settled by the next owner, ADR-0044)?

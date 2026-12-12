# A Fly.io provider

**Status of the idea.** Researched on 2026-12-12 from the code at `d80021047` and Fly.io's and Tigris' current
documentation, the Machines API's OpenAPI specification and their price pages. Nothing deployed, no Fly.io organization
touched, so every Fly.io fact below is the documentation's until a live check says otherwise. Not decided. It follows
the shape of [the AWS](aws-provider.md) and [the Azure](azure-provider.md) pages and assumes
[the shared prerequisites](cloud-providers.md#the-shared-prerequisites).

## The short answer

Yes, with one hard gap. Fly.io is the cloud closest to Zerops' shape that Fabrika has looked at: an app with Machines
(Firecracker VMs from an image), a private network per organization or per named network, a public proxy with free
certificates, versioned app secrets, and a managed PostgreSQL with high availability and 10 days of point-in-time
recovery. Everything is one REST API (`api.machines.dev`) with a bearer token: no SDK, no request signing, no
long-running operation protocol. Tigris, Fly's object storage, speaks S3 with conditional writes, so no native object
store (N6) is needed.

**The hard gap is PostgreSQL roles.** Fly's Managed Postgres (MPG) gives users one of three fixed roles
(`schema_admin`, `writer`, `reader`), each reaching every database of the cluster, and Fly refuses to grant
`CREATEROLE`. Fabrika's application databases depend on it: the provisioning credential creates each application's
`app_<id>` and `run_<id>` roles and checks their privileges
([ADR-0017](../decisions/0017-service-owned-postgres-migrations.md)). So applications either get a cluster each with a
weaker role model, or Fabrika runs PostgreSQL itself on Fly Machines. That is the first decision below.

**Harder than on Azure:** Fly has no build service with an API (Control would run its own build Machine), no
infrastructure template engine (Fly dropped its Terraform provider on purpose), no IAM beyond organization-wide or
one-app tokens, registry access scoped to the whole organization, and an in-place reboot on a Machine update, so the
activation gate is Control's to build.

Effort, after the shared prerequisites: about 43 person-days for a first usable provider and 50 to 78 for parity if
applications take one MPG cluster each (which needs a framework and protocol change), about 46 and 53 to 87 if Fabrika
runs its own PostgreSQL. That is about Azure's size (39 and 48 to 76). A small installation costs roughly $77 to $114 a month at list prices.

## How Fly.io maps onto the provider contract

| Fabrika concept                           | Zerops today                                                 | Fly.io                                                                                                                           | Rejected                                                               |
| ----------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Installation (one cloud, ADR-0011)        | One Zerops project for the platform                          | One Fly.io organization in one region: the platform's apps on its default network, each namespace on a custom network of its own | A second organization for the namespaces (see Identity)                |
| Long-running service                      | Zerops runtime service, `alpine/bun@1.3`                     | A Fly app per service and environment, one or more Machines with `restart: always` and no autostop                               | Autostop or suspend (a cold start per call)                            |
| Build (ADR-0003: no runner)               | Zerops build container, triggered over REST                  | A one-off build Machine Control creates per run: BuildKit over the rendered `Dockerfile`, push to `registry.fly.io`              | Fly's remote builder or Depot (flyctl only); a build in GitHub Actions |
| Source transport (ADR-0029)               | Control streams the GitHub tarball to the app version upload | The same stream as an S3 multipart upload to a Tigris bucket; the build Machine reads it by a presigned GET                      | One presigned PUT (needs a length)                                     |
| Deploy and activation                     | `build-and-deploy`, readiness check gates activation         | Control's own blue/green: new Machines by digest, readiness checks pass, then the old Machines go                                | Update in place (reboots the only Machine)                             |
| Migrations                                | `run.initCommands` on every container start                  | A one-off Machine (`restart: no`, `auto_destroy`) of the new image in the environment's init app, per command                    | A `depends_on` init container per Machine                              |
| Run checkpoint and recovery (ADR-0044)    | `{ appVersionId, triggered }`                                | `{ buildToken, buildMachineId?, initMachineIds?, machineIds?, secretsVersion? }`, a marker before each call                      |                                                                        |
| Secrets (ADR-0004)                        | Sensitive service variables                                  | App secrets over REST, versioned; a Machine created with `min_secrets_version` sees the run's write                              | Per-Machine `files` of raw values                                      |
| Managed environment                       | Service variables plus literals in the descriptor            | The Machine config's `env`, plus the app secrets the deploy wrote                                                                |                                                                        |
| Deployment namespace (ADR-0014)           | One Zerops project with its own proxy                        | One custom private network (6PN) holding the namespace's proxy app and its applications' apps                                    | Apps on the organization's default network                             |
| Private network trust (ADR-0022 rule 5)   | Everything in a project reaches every port                   | The same: every Machine on one 6PN reaches every port of the others; other 6PNs are unreachable                                  | Flycast between namespaces                                             |
| Public entry and TLS                      | Project L7 balancer, Zerops subdomain or custom domain       | The proxy app's public IPs (shared IPv4, IPv6) and Fly Proxy, ACME certificates through the API                                  | A dedicated IPv4 per namespace (optional)                              |
| PostgreSQL                                | Managed `postgresql:single@18` / `ha@18` service             | Undecided: MPG for the platform; MPG per application environment, or PostgreSQL Fabrika runs on Machines                         | Fly's unmanaged Postgres (`fly pg`)                                    |
| Object storage                            | Zerops object storage (MinIO), static keys                   | Tigris over S3, a bucket per application environment, static keys                                                                | Volumes (one Machine, one host)                                        |
| Outbound email (ADR-0019)                 | An adapter (Postmark, Resend, …) or Control's relay          | The same adapters unchanged                                                                                                      |                                                                        |
| Cron (`run.crontab`)                      | Zerops crontab in the container                              | The serving process keeps cron wakes (N7, built)                                                                                 | Scheduled Machines (hourly to monthly only)                            |
| Service logs                              | Zerops project log service                                   | Fly's log stream inside the organization (no log endpoint in the Machines API); to verify                                        |                                                                        |
| Installation tooling (ADR-0025, ADR-0027) | `platform install/deploy/upgrade --provider=zerops`          | The installation model (N9) applied as idempotent Machines API calls, `plan` as a diff against what exists                       | Terraform (Fly's provider is gone)                                     |
| Sidecar pipeline credential               | A Zerops integration token in a GitHub Environment           | A Fly organization token in a GitHub Environment, as on Zerops                                                                   | GitHub OIDC (Fly does not accept it)                                   |

## The service choices

### Compute: Machines, one Fly app per service and environment

A Machine is created from `config.image` with a guest size (`shared-cpu-1x`, memory in steps of 256 MB), `env`,
`init.cmd`, `services`, `checks` (with a `readiness` kind), `restart`, `files` (a raw value or a secret's name),
`metadata` and `containers` with `depends_on` and health checks
([Machines resource](https://docs.fly.io/machines/api/machines-resource),
[OpenAPI](https://docs.fly.io/api/machines/openapi.json)). The guest is x86-64 as far as this research found (no Arm
size is offered), so the image recipe (N3) builds for `linux/amd64`, as on Azure; confirm on the first Machine.

What the API does not do for Fabrika:

- **An update reboots the Machine in place** ("we don't support partial updates"; a running Machine restarts on
  update). With one Machine per application that is downtime on every deploy, so Control does what flyctl's
  blue/green strategy does: create the new Machines (by digest, `min_secrets_version` of the run's secrets), wait for
  `started` (the wait endpoint holds at most 60 s per call), poll their `readiness` checks until the deadline, then
  stop and destroy the old ones. A failed check destroys the new Machines and leaves the old ones serving: the
  activation gate Container Apps gives Azure for free.
- **No idempotency key on Machine create.** An app create takes `idempotency_key`; a Machine create does not. Each
  create carries a name derived from the run's token and a `metadata` marker, so a create whose answer was lost is found
  by listing, never sent blindly again (the AWS lesson).
- **Leases** (`lease` with a nonce header) keep a second deploy off the same Machine; Control's own run lock does that
  already, so a lease is defence in depth.

### Build: a build Machine of Control's own

Fly has no build API. `fly deploy` builds on a remote builder Machine or on Depot, both driven by flyctl over WireGuard
([builders](https://docs.fly.io/reference/builders), [registry](https://docs.fly.io/blueprints/using-the-fly-docker-registry)).
ADR-0003 rules out a runner and Control must not shell out to flyctl, so the provider builds like CodeBuild's
`NO_SOURCE` on AWS, with a Machine in place of the project:

1. Control uploads the GitHub archive to a Tigris bucket as an S3 multipart upload (N2's part writer; the AWS provider's
   S3 part writer, moved to a neutral place, fits, because Tigris passes multipart and presigned `UploadPart`).
2. It creates a one-off build Machine (`restart: no`, `auto_destroy`, a performance size) from a pinned BuildKit image
   in the namespace's builder app. A Machine is a VM, so `buildkitd` runs there without a privileged container host.
3. The Machine fetches the archive by a presigned GET, writes the rendered `Dockerfile`, builds with the source-map
   bearer as a BuildKit secret, and pushes `registry.fly.io/<app>:run-<buildToken>`.
4. Control reads the digest from the registry by that tag, never from the log, and deploys by digest. Fly's registry
   has no API that lists tags, but a manifest read by tag is the plain registry protocol.
5. The build log goes to a Tigris object the Machine writes, which Control relays; the Machines API has no log
   endpoint.

**The registry is the weak point.** "Registry URLs are structured per app, access is scoped per organization": any
credential that may push for one app may push for every app of the organization. The build runs the application's own
install and test scripts, so a build of one application could replace another's image. BuildKit keeps the push
credential out of the `RUN` steps, which is the first line; the second is that the push token must be held to one
repository. Whether a deploy token of one app (or an attenuated macaroon) may push to `registry.fly.io` and only to its
app is not documented: the first live check.

### Migrations: a one-off Machine in the environment's init app

App secrets belong to the app, and a Machine of the app may read them: the secrets read with `show_secrets` is allowed
only "from within the app's Machines". So the provisioning credential lives in a second app per environment,
`<app>-init`, whose Machines run each init command of `containerImage` once, in order, from the new image, before the
blue/green step. The server's app holds only the runtime credential, as on AWS (one-off `RunTask`) and Azure (a manual
job). A `depends_on: exited_successfully` init container exists, but it runs on every Machine start, which AWS rejected
for the schema check against a newer schema.

### PostgreSQL: the decision

**What MPG gives** ([MPG](https://docs.fly.io/mpg), [product page](https://fly.io/mpg/),
[cluster configuration](https://docs.fly.io/postgres/cluster-configuration)):

- A primary and a replica with automatic failover on every plan, within one region; storage replicated across nodes.
- Backups kept 10 days, with point-in-time restore within that window into a **new cluster** (the Developer plan has
  daily backups and no point-in-time restore). No setting for the retention was found.
- Reachable only from "your organization's private network", PgBouncer on paid plans, PostgreSQL 16, 17, and 18 on v2
  clusters (the API's enum still lists 16 and 17).
- **No network to choose.** The cluster create, fork and restore requests have no network field, and apps on a custom
  6PN "can never communicate unless explicitly configured to do so" with other networks. Whether an application on a
  namespace's custom network reaches an MPG cluster at all is undocumented: the first live check, and the one that
  decides between options A and B below. The platform's apps stay on the organization's default network, which MPG
  does serve.
- A REST API under `/v1/postgres`: clusters, databases, users with a role, their credentials and password rotation,
  backups on demand, restore by backup or `pitr_time`, fork, extensions.
- Plans per month: Developer $4 (256 MB), Basic $38 (shared-2x, 1 GB), Starter $72; storage $0.28 a GB-month.
- Regions include `fra`, `ams` and `lhr`, 13 in total.

**What it does not give:** users are created only through the API, dashboard or flyctl, with one of three
cluster-wide roles; `schema_admin` cannot create databases, and nobody gets `CREATEROLE`. Fly's support answered on
2026-09-24 that it cannot grant `CREATEROLE` because users "might muck up the system roles" it needs
([forum](https://community.fly.io/t/managed-postgres-can-the-admin-user-have-createrole-and-bypassrls-no-superuser/28697)).

So `provisionPostgresRoles` refuses an MPG credential (N12 fails), and two applications in one cluster cannot be kept
apart: a `writer` reaches every database. The options:

| Option                                                  | Isolation between applications                            | Backups                                                                                                          | Cost per application environment                      | Framework change                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. One MPG cluster per application environment**      | A cluster each                                            | MPG's, PITR 10 days (not on Developer)                                                                           | Basic $38, Developer $4                               | A role mode where the provider makes the family (`schema_admin` migrates, `writer` serves), with weaker checks: a `writer` keeps DML on the ledger, which ADR-0017's verification refuses today; MPG generates the passwords, so both credentials reach the application as new `FABRIKA_*` variables (platform protocol); and the cluster must be reachable from the namespace's network (unverified) |
| **B. PostgreSQL Fabrika runs on Machines and a volume** | ADR-0017 unchanged: Fabrika holds the superuser           | Fabrika's: volume snapshots (daily, 5 days by default) and WAL archived to Tigris with a tool such as pgBackRest | One Machine and a volume per namespace, a few dollars | None                                                                                                                                                                                                                                                                                                                                                                                                  |
| **C. A managed PostgreSQL outside Fly**                 | ADR-0017 unchanged where the provider grants `CREATEROLE` | That provider's                                                                                                  | That provider's                                       | None; the database leaves the private network and is reached over TLS on the internet                                                                                                                                                                                                                                                                                                                 |

The platform's own databases are not affected: IAM and Control already share one database and Operations has its own,
so one MPG cluster with its `fly-user` holds them, as one PostgreSQL service does on Zerops.

**Option A is more than a framework mode.** Today the launcher derives `run_<id>`'s URL from the provisioning
credential (`applicationRuntimeUrl`, `packages/app/src/bun.ts`), each role's password being the HMAC of its name under
the provisioning password (ADR-0017). MPG generates its users' passwords, so the migration and the runtime credentials
must come from the platform as new `FABRIKA_*` variables: an additive protocol change under
[ADR-0062](../decisions/0062-a-platform-release-serves-older-framework-releases.md). An application pinned to a framework
release without that mode hands the MPG credential to `provisionPostgresRoles`, which refuses it, so a Fly installation
must refuse every release older than the first one with the mode, as N5 does for the storage region.

**Recommendation:** MPG for the platform. For applications, it hangs on the reachability check above. If an MPG
cluster is reachable from a namespace's network, A, provided the people who decide accept the provider-made role family
(an ADR-0017 change with the ledger's protection argued again, a protocol addition, and a framework floor for Fly). If
it is not, A gives up the network per namespace, and B is the answer: the database inside the namespace's network, at
the price of Fabrika operating a database, which it has avoided on every other cloud. Fly's older unmanaged Postgres (`fly pg`) is B with Fly's scripts; Fly's own page on it is
titled "This Is Not Managed Postgres".

### Files: Tigris

Tigris passes 120 of 130 tests of AWS's Go SDK suite, including multipart uploads, presigned URLs, `If-None-Match: *`
and `If-Match` on `PutObject` and the conditional reads that `FileObjectStore` uses
([S3 compatibility](https://www.tigrisdata.com/docs/api/s3/)). Signing region `auto`, endpoint `https://t3.storage.dev`
(`fly storage create` still writes `fly.storage.tigris.dev`), static keys, billed on the Fly invoice
([Tigris on Fly](https://docs.fly.io/tigris)). N5's static credential source serves it; whether it wants path-style
or virtual-hosted addressing is a first check. Versioning and object lock exist only on buckets created with snapshots
enabled (`X-Tigris-Enable-Snapshot`), so the provider creates every bucket that way.

Not settled: a key per bucket. Fly's page says keys are made in Tigris' console; Tigris also has an IAM endpoint
(`iam.storage.dev`). Without a key held to one bucket, every application could read every other's files. Prices:
$0.02 a GB-month, no egress charge ([pricing](https://www.tigrisdata.com/pricing/)).

### Secrets: versioned app secrets

`POST /v1/apps/{app}/secrets` sets and deletes several at once and answers a `version`; "running Machines don't pick up
the change on their own", and a Machine created or updated with `min_secrets_version` sees that version. That is
ADR-0004's rule (a changed secret takes effect with the next deploy) as the API's own semantics. Unlike AWS, there is
no version per run: a rollback or a restart of an older Machine reads the newest values, as on Zerops. A secret's value
can be read back only from inside the app's Machines, so Control writes and never reads.

### Namespaces and private networking

An app created with `network: <name>` lives in that custom 6PN for good: "You can't add an existing app to a custom
6PN or change an app's 6PN", and apps on separate 6PNs "can never communicate unless explicitly configured to do so"
([custom private networks](https://docs.fly.io/networking/custom-private-networks)). One network per namespace gives
ADR-0022 rule 5 exactly as a Zerops project does: inside, every Machine reaches every port, and the proxy secret
authenticates the hop. Applications get no public IP, so Fly Proxy never routes to them from outside.

Three consequences:

- **Moving an environment to another namespace makes a new Fly app** (its name derived from the namespace), with its
  secrets and Machines; the old app is deleted after.
- **The namespace proxy reaches IAM** (and an application reaches Control and Operations) across networks through a
  Flycast address of the platform service allocated into each namespace's network (`private_v6` with `network`), which
  admits only that network ([Flycast](https://docs.fly.io/networking/flycast)). A `network` names a custom network of
  the app's own organization, and organizations' networks are isolated from each other, so this holds while the
  namespaces share the platform's organization (see Identity).
- **Readiness on the private network.** `<app>.internal` answers every started Machine, healthy or not, and cordoning
  affects only Fly Proxy. A namespace proxy that dials `<app>.internal` could reach a new Machine before its checks
  pass. Either the proxy dials a Flycast address of the application inside the namespace, which goes through Fly Proxy
  and so honours checks and cordons, or Caddy checks its upstreams' health itself. Which one works is a live check.

### Public entry and TLS

The proxy app holds the public addresses (shared IPv4 and IPv6 free, a dedicated IPv4 $2 a month). Certificates are
ACME through the API (`/certificates/acme`), validated by TLS-ALPN, HTTP-01 or a DNS-01 `_acme-challenge` CNAME the
operator adds; the first 10 hostnames are free, then $0.10 a month, wildcards $1
([custom domains](https://docs.fly.io/networking/custom-domain), [pricing](https://docs.fly.io/about/pricing)). Fly
Proxy sets `Fly-Client-IP` and puts the app's own address rightmost in `X-Forwarded-For`
([request headers](https://docs.fly.io/networking/request-headers)). Whether it appends to a client's header or
replaces it is not documented, and that decides what Caddy may trust (the AWS page's lesson): a live check before the
proxy's trusted ranges are set.

### Identity and tokens

Fly's tokens are macaroons scoped to one organization (org tokens) or one app (deploy tokens), 20 years by default
([tokens](https://docs.fly.io/security/tokens)). There is no IAM policy, no permissions boundary and no GitHub OIDC
federation (Fly issues OIDC tokens to its Machines, for other clouds). So:

- **Control's token is an org token.** It must create apps, networks, Machines, certificates, secrets and clusters, so
  it also reaches the installation's own apps. Two ways to bound it, each with a cost:
  - **One organization (proposed).** The namespaces share the platform's organization, so the platform services reach
    them by Flycast inside the private network. Control's token reaches the installation's own apps, and "reconcile
    refuses the installation's own project" is held by Control's code, plus an attenuated token if Fly's macaroons can
    exclude named apps (undocumented).
  - **A second organization for the namespaces.** Control holds a token of that organization alone, which is the
    stronger boundary. But Fly documents a Flycast address for another organization (`--org`) only on that
    organization's default network, not on one of its custom networks, which is where each namespace lives. Unless a
    live check shows otherwise, every call from a namespace to IAM, Control or Operations then goes over the platform's
    public origins, through Fly Proxy and TLS, and those routes must be public.
- **The sidecar pipeline** keeps an org token in a GitHub Environment secret, as with Zerops' integration token.
- **Attenuation** (narrowing a macaroon to apps or actions) is what would hold the build's push to one repository; its
  limits are not documented.

### Installation tooling

"We don't have a Terraform provider anymore, and that's intentional"
([automation without Terraform](https://docs.fly.io/blueprints/infra-automation-without-terraform)). The installation
model (N9, [ADR-0092](../decisions/0092-the-installation-is-a-model-each-provider-renders.md)) is applied as idempotent
calls: create what is absent (apps with `idempotency_key`, networks by name, the MPG cluster, the bucket, the
certificates), update what differs, refuse what exists otherwise. `platform plan` is that comparison without the
writes. Azure's namespace code is the pattern; Fly has no deployment stack to roll back a half-applied change, so every
step must be safe to repeat.

## Backups and point-in-time recovery

| What                           | Fly.io                                                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| PostgreSQL (MPG)               | PITR to about one minute ago within 10 days, not configurable; Developer plan daily backups only            |
| A restore                      | Creates a new cluster: Fabrika needs the repoint step AWS has ([runbook](../reference/restoring-on-aws.md)) |
| Before a destructive migration | `POST /v1/postgres/{id}/backups` from `backupBeforeMigrations` (N11); 409 while one runs                    |
| Files                          | Tigris snapshots and versioning on buckets created with snapshots; object lock                              |
| The backup view (`backups`)    | `GET /v1/postgres/{id}/backups`                                                                             |

Option B of the PostgreSQL decision replaces the first four rows with what Fabrika builds itself.

## What is clearly harder or impossible

- **`CREATEROLE` on MPG: impossible.** ADR-0017's role family cannot be made in a shared MPG cluster (above).
- **No build service.** Control owns a build VM, its image and its timeout, which on AWS and Azure the cloud owns.
- **Organization-wide registry access.** Holding a build's push to its own repository is unverified; without it, a
  build of one application can replace another's image.
- **Coarse identity.** No resource-level policy anywhere; separation comes from organizations and from the code.
- **No zero-downtime update.** Blue/green is Control's code, as is the rollback.
- **No templates, no stack rollback.** The installation is a reconciler of API calls.
- **An app never changes network**, so a namespace move is a new app.
- **Logs** have no REST endpoint; the build log goes through Tigris and service logs need Fly's internal log stream.
- **Data location and procurement.** Fly is a US company with EU regions; where MPG keeps its backups is not stated on
  the MPG pages read (a search result attributed "the nearest AWS S3 region" to Fly, unverified). The reason AWS and Azure came up (an operator's IT department that knows them) does not carry to Fly.

## Size of the provider

Measured at `d80021047`: `provider-azure` has about 4,200 lines of source and 3,200 of tests for steps 1 to 9 of its
checklist and a thin installation; `provider-aws` about 18,300 and 9,000, most of the difference its installation, its
secrets and the balancer. A Fly provider lands nearer Azure: its client is smaller (plain JSON with a bearer, no
SigV4, no long-running operations), while its build, activation gate and installation reconciler are code Azure gets
from the cloud. Control's composition root is between Azure's (about 107 lines) and AWS's (about 151).

The shared prerequisites N1 to N5 and N7 are in `main`, N9 is decided; N6 is not needed. In order:

| Step                                                                                                                                                                                        |    Parity | First usable |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------: | -----------: |
| 1. Package, codecs, `defineApp`, conformance over a fake Machines API                                                                                                                       |       3–4 |            3 |
| 2. Machines API client and fakes (apps, Machines, secrets, IPs, certificates, MPG), the bearer kept to its origin                                                                           |       1–2 |            1 |
| 3. Build: the S3 part writer to Tigris, the build Machine and its image, digest by tag, log relay                                                                                           |       5–8 |            5 |
| 4. Deploy: init Machines, blue/green with readiness, checkpoint, reconcile, cancel                                                                                                          |      7–11 |            7 |
| 5. Secrets and the managed environment                                                                                                                                                      |         1 |            1 |
| 6. PostgreSQL, option A: MPG per environment; the provider-made role mode (an ADR-0017 change), its `FABRIKA_*` variables and the framework floor; backup before migration, restore runbook |      7–11 |            7 |
| 7. Tigris: a bucket and, if Tigris allows, a key per environment                                                                                                                            |       1–2 |            1 |
| 8. Namespaces: a network each, the proxy app, certificates, IAM by Flycast, claims                                                                                                          |       5–8 |            4 |
| 9. Installation: the model as API calls, `plan`, install, deploy, upgrade, the organization and its tokens, the sidecar, the guide                                                          |     10–15 |            7 |
| 10. Backup view, logs                                                                                                                                                                       |       2–4 |            1 |
| 11. Live bring-up, `fly-platform.md`, an ADR                                                                                                                                                |      8–12 |            6 |
| **Fly.io package total (option A)**                                                                                                                                                         | **50–78** |     **≈ 43** |
| Option B in place of step 6: a PostgreSQL Machine, WAL archiving, restore, failover runbook (no framework change)                                                                           |     10–20 |           10 |
| **Fly.io package total (option B)**                                                                                                                                                         | **53–87** |     **≈ 46** |

## Running cost of one small installation

The workload of [the comparison](cloud-providers.md#running-cost-of-one-small-installation). List prices read on
2026-12-12, USD; Fly's Machine prices are for `iad`, and Frankfurt's are about 15 % higher (a 1 GB Machine is $6.70 in
`iad`, $7.73 in `fra`), which the figures include.

| Item                         | Configuration                                                                                  |    USD/month |
| ---------------------------- | ---------------------------------------------------------------------------------------------- | -----------: |
| Platform and proxy Machines  | IAM, Control, Operations, platform proxy, namespace proxy: `shared-cpu-1x` 512 MB              |         ≈ 21 |
| The application              | `shared-cpu-1x` 1 GB                                                                           |         7.73 |
| PostgreSQL for the platform  | MPG Basic, HA, PITR, about 10 GB                                                               |         ≈ 41 |
| The application's PostgreSQL | Option A: MPG Basic (≈ 41) or Developer (≈ 4, no PITR); option B: a Machine and a volume (≈ 6) |         4–41 |
| Tigris                       | 50 GB, operations                                                                              |          ≈ 2 |
| Addresses and certificates   | shared IPv4, IPv6, fewer than 10 hostnames                                                     |            0 |
| Outbound traffic             | 20 GB at $0.02                                                                                 |         0.40 |
| Builds                       | a performance Machine a few minutes per deploy                                                 |          ≈ 1 |
| **Total**                    |                                                                                                | **≈ 77–114** |

Below AWS (about $151) and Azure ($111 to $204), above Zerops single-node ($27), and the platform database is HA with
point-in-time recovery at that price. Support is extra ($29 Standard, $199 Premium a month).

## Open questions for the people who decide

1. **Which installation wants Fly, and why?** Cost, regions, or MPG's recovery window. The rule of
   [the comparison](cloud-providers.md#one-kubernetes-provider-instead) holds: no provider package before an
   installation commits to it.
2. **Application databases:** accept a provider-made role family on MPG (option A: an ADR-0017 change with weaker
   ledger protection, new `FABRIKA_*` variables in the platform protocol, a framework floor below which a Fly
   installation refuses an application, and $38 a month per application environment; and only if MPG is reachable
   from a namespace's network), have Fabrika operate PostgreSQL on Fly (option B), or reach a managed PostgreSQL outside
   Fly (option C)?
3. **Control running its own build VM** on Fly, with Fly's registry shared by the organization: acceptable once the
   push is held to one repository, or a reason to stop?
4. **Control's token:** one organization, with the namespaces reached privately and Control kept off the
   installation's own apps by its code (and attenuation, if Fly allows it), or a second organization for the
   namespaces, with every call from a namespace to the platform over public origins?
5. **Is Fly a cheaper tier beside Zerops** for operators who do not need AWS or Azure by name, or not worth a fourth
   cloud next to them?

The live checks the first test organization settles: whether an application on a custom network reaches an MPG cluster
(it decides between options A and B); a deploy token's registry push and its scope; whether a token can be attenuated
to exclude named apps; whether Fly Proxy
appends to a client's `X-Forwarded-For`; readiness on the private network (`.internal` or Flycast inside a network);
Tigris addressing and per-bucket keys; PostgreSQL 18 on MPG through the API; and what a Flycast address placed into
another network admits.

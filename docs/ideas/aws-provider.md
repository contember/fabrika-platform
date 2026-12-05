# An AWS provider

**Status of the idea.** First researched on 2026-11-11; re-checked on 2026-11-24 against the code at `11e8da5bf` and
the current AWS documentation and price list. Nothing deployed, no AWS account touched. Not decided. The prerequisites
every cloud shares, and how AWS compares with Azure and Google Cloud, are in [Fabrika on the big three clouds](cloud-providers.md); this page holds what is true of AWS.

## Why the question comes up

- Public-sector and healthcare operators often ask for AWS or Azure in an EU region. A procurement or IT department
  that has never heard of Zerops may refuse it.
- Zerops keeps hourly PostgreSQL backups for about two days, restore is a manual download and `pg_restore`, and object
  storage is not backed up at all ([zerops-platform.md](../reference/zerops-platform.md)). A typical service-level target of at most one hour of lost data
  and a restore within a few hours is hard to meet on that. RDS keeps point-in-time recovery for up to 35 days.

## The short answer

The provider contract was built for this: ADR-0011 says adding a cloud is one provider package and one composition
root, with no change to shared Control code, the contract or the database schema. The runtime half is already
portable: IAM, Control and Operations run on Bun over Postgres and S3 through `@fabrika/platform-node`, and an
application on the paved road runs the same Bun entrypoint it runs on Zerops. What an AWS provider has to write is the
part Zerops gives for free: a build pipeline, a private network, a balancer with TLS, and the installation's
infrastructure. Before the AWS package itself, about a dozen provider-neutral prerequisites have to land (source upload
in parts, a container image from the build recipe, TLS to the database, storage credentials that rotate, cron without a
crontab, an installation model); they are listed once in [the comparison](cloud-providers.md#the-shared-prerequisites).

The service choices of 2026-11-11 hold, with three changes: ECS now has **pause hooks** that can run a migration once
per deployment, ECS recommends **Service Connect** over plain Cloud Map, and a new **regional NAT gateway** exists. ECS
Express Mode, which AWS now points App Runner customers to, was evaluated and does not fit (below).

Effort: about 22–35 person-days of shared prerequisites, then about 39 for a first usable AWS provider and 51–78 for
parity with Zerops. A small installation costs about $151 a month on AWS against about $27 on Zerops.

## What changed since 2026-11-11

In the code:

- The source transport's destination is injected by the composition (`isUploadDestination`,
  `packages/control/src/github/source/transport.ts`), so the earlier "accepts only `prg1`" is out of date. What does
  not travel is the request: one streamed `PUT` without a length, which S3 refuses.
- `contractRecipe` (`@fabrika/app/build`) now also runs the application's own test script and a schema check on a
  throwaway PostgreSQL in the build; the check installs PostgreSQL with `sudo apk add`, which a Docker build does not
  have.
- The proxy's trusted proxy ranges are configurable (`FABRIKA_PROXY_TRUSTED_PROXIES`, `packages/proxy/src/generate-config.ts`).
- The CLI maps any `--provider=<id>` to `@fabrika/provider-<id>/installation` and `/cli`; nothing there names AWS.
- Control hands a provider without `dataOperations` a `backupBeforeMigrations` list; Zerops backs up before a
  migration that deletes data, and AWS would take an RDS snapshot there.
- A cron job may now reach the public web (`egress: 'public'`, ADR-0075); on AWS that needs outbound internet from the
  task, which the network design below gives.

In AWS:

- **ECS Express Mode** exists (below). **ECS lifecycle hooks**: native blue/green, linear and canary deployments with
  Lambda hooks and **pause hooks** that wait for `ContinueServiceDeployment`
  ([pause hooks](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/pause-lifecycle-hooks.html)).
- **Service Connect** is the recommended way to connect services
  ([interconnecting services](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/interconnecting-services.html)).
- **PostgreSQL 18** is on RDS since 2025-11-14, minor 18.6
  ([release calendar](https://docs.aws.amazon.com/AmazonRDS/latest/PostgreSQLReleaseNotes/postgresql-release-calendar.html)).
- **Aurora Serverless v2 scales to 0 ACU** with auto-pause
  ([auto-pause](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html)).
- **Regional NAT gateway**: one NAT for every zone, no public subnet
  ([regional NAT](https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateways-regional.html)).
- **CloudFormation**: 300,000 stacks per account by default, and stack refactoring moves resources between stacks
  ([quotas](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cloudformation-limits.html)).
- The **AWS European Sovereign Cloud** (Germany) is live and gaining services this month; no official service list on
  docs.aws.amazon.com was found.

## How AWS maps onto the provider contract

| Fabrika concept                           | Zerops today                                                 | AWS                                                                                            | Rejected                                          |
| ----------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Installation (one cloud, ADR-0011)        | One Zerops project for the platform                          | One VPC in one region (eu-central-1), two availability zones, one AWS account or a given one   | A multi-account landing zone (later)              |
| Long-running service                      | Zerops runtime service, `alpine/bun@1.3`                     | ECS service on Fargate (ARM64), one task definition per service                                | Express Mode, App Runner, EKS, one EC2 host       |
| Build (ADR-0003: no runner)               | Zerops build container, triggered over REST                  | CodeBuild, `NO_SOURCE` with an inline buildspec; image to ECR, deployed by digest              | Building in Control; CodePipeline                 |
| Source transport (ADR-0029)               | Control streams the GitHub tarball to the app version upload | The same stream as an S3 multipart upload; the build fetches it through a presigned GET        | One presigned PUT (needs a length)                |
| Deploy and activation                     | `build-and-deploy`, readiness check gates activation         | Register a task definition, update the service, health check gates, circuit breaker rolls back |                                                   |
| Migrations                                | `run.initCommands` on every container start                  | One `RunTask` per init command before the service update; later perhaps a pause hook           | An init container in every task                   |
| Run checkpoint and recovery (ADR-0044)    | `{ appVersionId, triggered }`                                | `{ buildId, taskDefinitionArn, deploymentArn }`, each recorded before the call that needs it   |                                                   |
| Secrets (ADR-0004)                        | Sensitive service variables                                  | One Secrets Manager secret per environment: a JSON version per run, named by key and version   | A parameter per secret and run (the first design) |
| Managed environment                       | Service variables plus literals in the descriptor            | Task definition `environment` and `secrets`, written per run                                   |                                                   |
| Deployment namespace (ADR-0014)           | One Zerops project with its own proxy                        | One CloudFormation stack: security groups, a Service Connect namespace, its proxy service      | Cloud Control API per resource                    |
| Private network trust (ADR-0022 rule 5)   | Everything in a project reaches every port                   | Security groups: only the namespace proxy's group reaches an application's port                | VPC Lattice ($0.0325 a service-hour)              |
| Public entry and TLS                      | Project L7 balancer, Zerops subdomain or custom domain       | One Application Load Balancer per installation, ACM certificates, host rules per proxy         | A balancer per namespace; Express's own ALB       |
| PostgreSQL                                | Managed `postgresql:single@18` / `ha@18` service             | RDS for PostgreSQL 18, `db.t4g.small` Single-AZ (Multi-AZ for HA), PITR up to 35 days          | Aurora (Serverless v2 or provisioned)             |
| Object storage                            | Zerops object storage (MinIO), static keys                   | S3, Block Public Access (default), SSE-S3 (default), versioning, task-role credentials         |                                                   |
| Outbound email (ADR-0019)                 | An adapter (Postmark, Resend, …) or Control's relay          | The same adapters unchanged, or the SES adapter on the task role (built)                       |                                                   |
| Cron (`run.crontab`)                      | Zerops crontab in the container                              | The serving process keeps cron wakes (shared prerequisite N7)                                  | EventBridge Scheduler per job (fallback)          |
| Service logs                              | Zerops project log service                                   | CloudWatch Logs (`awslogs`), retention set per log group                                       |                                                   |
| Installation tooling (ADR-0025, ADR-0027) | `platform install/deploy/upgrade --provider=zerops`          | The same commands, rendering one CloudFormation template and applying it by change set         | CDK, Terraform (a toolchain in Control)           |
| Sidecar pipeline credential               | A Zerops integration token in a GitHub Environment           | GitHub OIDC federation to an IAM role: no long-lived key anywhere                              | An access key in a GitHub secret                  |

## The service choices

### Compute: plain ECS on Fargate

- **ECS on Fargate (chosen).** No hosts to patch, per-second billing, one security group per task (`awsvpc`), a task
  IAM role per service, Service Connect for service-to-service names, a health-checked rolling deploy with automatic
  rollback (the circuit breaker), and init containers through `dependsOn` (`START`, `COMPLETE`, `SUCCESS`, `HEALTHY`;
  `SUCCESS` needs a non-essential container,
  [task definition parameters](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters.html)).
  Fargate runs ARM64 ([ARM64 on ECS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-arm64.html)).
  The provider stays an HTTP client like `provider-zerops` and needs no runner.
- **ECS Express Mode (rejected).** Given an image and two roles it creates a Fargate service with canary deploys and
  autoscaling, an ALB with an HTTPS listener and host rules, an ACM certificate, security groups and a log group, at no
  charge of its own; up to 25 services share one ALB per VPC
  ([how it works](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/express-service-work.html)). With
  private subnets it provisions an internal ALB and no public task address, so an Express service can be private, and
  it takes a custom task definition as it is, init containers included. It still does not fit Fabrika: the first Express
  service in a VPC fixes the balancer's scheme for the VPC, and every Express service is a host rule on that one shared
  balancer, whose security group admits HTTPS. Whatever reaches the balancer reaches every Express service in the VPC by
  its `Host` header, across namespaces, while ADR-0022 needs an application reachable only from its own namespace proxy,
  which plain ECS gives with a security group per proxy. The balancer configuration and the deployment strategy (canary)
  cannot be changed after creation, and custom domains are a manual listener change. It could front the platform proxy
  at most, and that saves one listener rule. Express services keep the full ECS feature set, so nothing here closes the
  door later.
- **App Runner (rejected).** Closed to new customers
  ([notice](https://docs.aws.amazon.com/apprunner/latest/dg/apprunner-availability-change.html)).
- **EKS (rejected for this provider).** $0.10 an hour per cluster before any workload, and a Kubernetes control plane to
  upgrade. If an operator mandates Kubernetes, the right answer is a Kubernetes provider shared by EKS, AKS and GKE
  ([the comparison](cloud-providers.md#one-kubernetes-provider-instead)), not an AWS-only one.
- **One EC2 host running every container.** The cheapest floor (about $71 a month with RDS beside it), but one machine
  to patch, no zone redundancy, and Fabrika would own the container runtime. Kept as a possible capacity provider for a
  "light" tier, not as the design.

### Build: CodeBuild and ECR

- **CodeBuild (chosen).** ARM build images (`amazonlinux-aarch64-standard`), the Docker daemon on by default outside a
  VPC, ARM small at $0.00385 a minute
  ([compute types](https://docs.aws.amazon.com/codebuild/latest/userguide/build-env-ref-compute-types.html)). Its S3
  source accepts only a ZIP file or a folder
  ([ProjectSource](https://docs.aws.amazon.com/codebuild/latest/APIReference/API_ProjectSource.html)), while Control
  produces a gzip tar. So the build starts with `sourceTypeOverride: NO_SOURCE` and an inline buildspec
  ([StartBuild](https://docs.aws.amazon.com/codebuild/latest/APIReference/API_StartBuild.html)) whose first command
  fetches the tarball through a short-lived presigned GET and unpacks it. Repacking as a ZIP is the alternative; it
  costs a second archive writer and gains nothing.
- The buildspec writes the `Dockerfile` rendered from `contractRecipe` (shared prerequisite N3), builds for
  `linux/arm64`, pushes to ECR and prints the digest; the source-map bearer is a build secret, never a build argument.
- **ECR** keeps the images, a lifecycle policy expires old ones, and the task definition names the digest, never a tag.
  ECR's pull-through cache can mirror the Bun base image, so a build does not depend on Docker Hub's rate limit.

### Migrations: one task per deploy, before the update

The deploy runs each init command of `containerImage` (the migrations, then the schema check) once, as a one-off task
of the application environment's init definition (`RunTask` with a command override), in order, and updates the
service only after every one exited 0 (`src/ecs-task.ts`). The init definition alone holds the provisioning credential
(`FABRIKA_APP_DATABASE_URL`); the server's holds the runtime role's URL (`FABRIKA_APP_RUNTIME_DATABASE_URL`, a parameter
the deploy writes), so no application process ever holds the credential that creates roles, which on Zerops only the
launcher of ADR-0017 keeps from it.

An init container in every task was the first idea, and was rejected: the schema check fails against a schema a newer
revision migrated, so a rollback, a replacement or a scale-out of the older revision could not start; and Fargate bounds
a container dependency's wait at 120 s, which a long migration would outrun.

ECS pause hooks may offer a later shape: at `PRE_SCALE_UP` the deployment waits until Control has run the migration
once as a `RunTask` and calls `ContinueServiceDeployment`; a hook waits up to 14 days
([pause hooks](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/pause-lifecycle-hooks.html)). The docs show
them with blue/green deployments; whether they work with a rolling update was not confirmed. Take it with the second
version, after a live check.

### PostgreSQL: RDS, not Aurora

- **RDS for PostgreSQL 18, `db.t4g.small` Single-AZ ($0.037 an hour), Multi-AZ for HA (chosen).** Automated backups
  with point-in-time recovery, retention 0–35 days
  ([backup retention](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.BackupRetention.html)).
  The master user holds `CREATEDB` and `CREATEROLE` and is a member of `rds_superuser`
  ([rds_superuser](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Appendix.PostgreSQL.CommonDBATasks.Roles.rds_superuser.html)),
  which is what `provisionPostgresRoles` needs. `rds.force_ssl` is on by default from PostgreSQL 15
  ([SSL](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html)); the URL says
  `sslmode=verify-full&sslrootcert=<global-bundle.pem>`, with the bundle from
  `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem` baked into the image (shared prerequisite N4).
- **Aurora Serverless v2 (rejected).** It now scales to 0 ACU after five idle minutes, but at $0.14 an ACU-hour it costs
  more than `db.t4g.small` once it is awake for about a quarter of the time, and an installation's services keep it
  awake (job leases, the Operations consumer). Aurora provisioned has no class as small as `t4g.small`.
- **`db.t4g.micro` ($0.019 an hour)** has 1 GB of memory and about 80 connections for three services and an
  application: too tight; `connection-capacity.ts` would have to budget against it.
- **One instance, many databases.** The cheap AWS shape is one instance per installation with a database per
  application (the shape of [A compact installation](compact-installation.md)); a `full` namespace gets its own instance.

### Files: S3

One private bucket per installation for platform data (run logs, Operations raw events and source maps) and one per
application environment. New buckets block public access and encrypt with SSE-S3 by default
([Block Public Access](https://docs.aws.amazon.com/AmazonS3/latest/userguide/access-control-block-public-access.html),
[default encryption](https://docs.aws.amazon.com/AmazonS3/latest/userguide/default-bucket-encryption.html)); the
provider adds versioning and a lifecycle rule that expires noncurrent versions after 30 days, which is the backup Zerops
does not have. S3 supports `If-None-Match` and `If-Match` on writes
([conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)). The task role's
credentials come from the container credentials endpoint and rotate, so the store needs the credential source of
shared prerequisite N5, and the application's storage must stop assuming `us-east-1` and path-style.

### Secrets: one Secrets Manager secret per application environment

Each application environment has one secret, `fabrika/apps/<app>/<env>`, holding its secrets and managed credentials as
one JSON object (`src/aws/secrets-manager.ts`, `src/control.ts`). Every run writes its **whole set** as a version of its
own, whose id is the run's id, and its task definition names each value by key and that version
(`arn:…:secret:fabrika/apps/<app>/<env>-AbCdEf:<KEY>::<run id>`), so ECS injects exactly the run's values at a task's
start; a changed secret takes effect on the next deploy, as on Zerops.

- **No read-modify-write.** A run never merges into an earlier version: Control hands a deploy every secret, so the run
  writes all of them. Two concurrent deploys each write their own version and each task definition reads its own, so
  neither writes over the other. The run's version written again under the run's id (the request token) with the same
  values, written in the keys' order, does nothing, its labels included, so the run puts its label back if a prune took
  it. A reconcile writes nothing.
- **What keeps a version.** Each run's version carries the label `fabrika-run-<run id>`. Secrets Manager removes
  unlabeled versions once a secret holds more than 100 (never one younger than 24 hours). Before a run writes its
  version it removes the labels of every earlier run but the newest `AWS_KEPT_SECRET_RUNS` (2) and the current
  version's, so runs that fail after asking for the update (they keep their label, since the update may still land) never
  fill the secret's 20 labels, whether or not anything has succeeded since. A successful run, or a run a reconcile or a
  cancel finds succeeded, removes those of every earlier run but the newest two, which a rollback may return to; a run
  that never asked for the update removes its own. An unlabeled version stays readable by its id until Secrets Manager
  removes it: a value an operator replaced can be read back, by the environment's execution role (ECS) and by an
  administrator, until then. No call deletes one version.
- **`AWSCURRENT`** marks the newest successful run's version, for an operator reading the console; no task reads by it. A
  successful run (its own deploy, or a reconcile or a cancel that finds it succeeded) moves it by compare-and-swap: the move names the version it read holding the label, and AWS refuses it
  when another deploy moved it meanwhile, so the run reads again (three times at most) and leaves it on a newer run's.
  UNVERIFIED until the live check: that `UpdateSecretVersionStage` refuses a `RemoveFromVersionId` that no longer holds
  the label.
- **Who reads.** The environment's execution role, granted `secretsmanager:GetSecretValue` on its own secret alone
  (`…:secret:fabrika/apps/<app>/<env>-??????`). The applications' ceiling allows that read on `…:secret:fabrika/apps/*`
  to an execution role alone (`aws:PrincipalArn` `role/fabrika/apps/*_execution`), as it allows a parameter's read only
  to an execution role (`…/env/*`) or a build role (`…/builds/*`, its source URL). Control creates the secret (holding
  `{}`), writes versions and moves labels, and is denied every direct read (`GetSecretValue`, `BatchGetSecretValue`),
  resource policies, replication, `UpdateSecret` and rotation outright, and passing an execution role to anything but
  ECS tasks. So a policy Control writes on a task or a build role, or a build whose buildspec Control names and whose
  log it reads, reaches no value. The path that stays: a container Control deploys with an environment's execution
  role receives that environment's values, as deploying an application does; Control is its deployer. And a role it
  names `…_execution` and lets another account take (the trust residual of Control's role, step 11) reads them too. The secret is Control's to create, not the environment stack's,
  because CloudFormation applies that stack with Control's credentials and may read a secret's value to apply it. It
  is untagged: Secrets Manager holds no tag write to the call that creates the secret, so Control's role is granted
  none. The default `aws/secretsmanager` key needs no `kms:Decrypt` grant; KMS separates no application from another,
  the role's resource scope does (ADR-0004's AWS invariant).
- **No value in a log.** A value travels only in `PutSecretValue`'s body, which CloudTrail does not record; no error,
  log line, checkpoint or answer of the provider holds one, and a refusal names a field or a size, never the text.
- **Cost and limits.** AWS publishes $0.40 a secret a month and $0.05 per 10,000 calls (not re-read against the price
  list for this change), so an environment costs about $0.40 a month: ECS reads once per task start, and a deploy makes
  about seven calls. One secret value holds at most 65,536 bytes of JSON (counted in UTF-8 bytes, never looser than
  AWS's bound), refused before it is sent. A secret holds
  at most 100 versions, and 20 labels across them; this design keeps about five (`AWSCURRENT`, `AWSPREVIOUS` and the
  kept runs' labels). Writes share 50 a second per region. AWS asks not to write a secret more than once every ten
  minutes sustained: deploys of one environment are far rarer, and an environment deployed more than 100 times within
  24 hours would be refused its next version.
- **The platform's own secrets stay in Parameter Store.** The install writes them once with the operator's credentials
  (`ssm.ts`'s `ssmPlatformSecrets`: the vault key, the database passwords, the generated keys), each read by one
  service's execution role through its own parameter, and several must never change once written (`putSecretOnce`).
  None is written per run, so the versioning that motivates one JSON secret buys nothing there, and one secret per
  service would cost money for no reader's benefit. A namespace proxy's per-member values stay there too, for now.

The Control vault's key-encryption key can live in KMS ($1 a month) and never leave it.

**An installation that already exists.** No installation runs application environments on AWS yet, but the move needs
no step of its own either way:

1. The upgrade changes Control's role (the new `fabrika-control-secrets` policy) and the applications' ceiling. The
   ceilings stack changes only with the operator's own credentials, so this upgrade is one the operator runs once
   themselves, as any ceilings change is.
2. Each environment moves at its next deploy. The stack update keeps the execution role's read of `<path>/env/*`
   beside the new secret grant, so a running revision, and a rollback to one, still reads the parameters an earlier
   release wrote.
3. That deploy writes the secret. Its prune counts the parameters' runs with the secret's, so the two newest earlier
   runs' parameters stay for a rollback and older ones go; two successful deploys after the upgrade leave none. The
   parameter grant can then go in a later release.

### Networking and TLS

- One VPC in two availability zones, one internet-facing ALB ($0.027 an hour plus $0.008 an LCU-hour), ACM
  certificates validated by DNS records the operator adds, host rules sending each host to the platform proxy or a
  namespace proxy. The ALB appends `X-Forwarded-For`, so Caddy's `trusted_proxies` is the ALB's own subnets, where
  no task runs (not the VPC's range, which would let a task inside it choose its address).
- Outbound internet (GitHub, ECR, the email provider, cron jobs with public egress): a public IPv4 address per task
  ($0.005 an hour each) with an ingress-free security group is cheaper than a NAT gateway ($0.052 an hour plus $0.052 a
  GB) up to about seven tasks; the regional NAT gateway is the answer for private subnets and for larger installations.
- Rule 5 of ADR-0022 (a namespace is one private network, the proxy secret authenticates the hop) maps onto security
  groups and becomes stronger: an application's port accepts connections only from its namespace proxy's group. The
  proxy reaches applications through Service Connect names.

### Infrastructure: CloudFormation

One template for the installation, applied by change set from `platform install` and `platform upgrade`; one stack per
namespace, which Control creates and updates over the CloudFormation API (ADR-0034). The stack's status is the
provisioning checkpoint, an update is reconcile, and the stack's resource list answers `claimedResources`. CDK and
Terraform would need a toolchain inside Control; the Cloud Control API has no stack-level rollback. Drift detection marks
the resource types it cannot check as `NOT_CHECKED`, so it is a report, not a gate.

### Email, cron, logs, identity

- **Email.** The existing adapters work unchanged (ADR-0019). The SES adapter (built, `@fabrika/email`'s `ses`: SES API
  v2 over HTTPS, signed by `@fabrika/aws-signing` with the task role or an IAM user's keys) needs a verified domain and
  production access (new accounts start in a sandbox of 200 messages a day,
  [production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)). The installation
  grants IAM's and Control's task roles `ses:SendEmail` on one identity (`--ses-identity`, `installation/mail.ts`).
  Bounces arrive as SNS or EventBridge events, which nothing reads yet (backlog 309).
- **Cron.** The serving process keeps cron wakes under the job leases (shared prerequisite N7). EventBridge Scheduler
  ($1.15 per million after 14 million free, 60-second precision, ECS `RunTask` as a target) is the fallback; it adds a
  role and a cold start per run.
- **Logs.** CloudWatch Logs ($0.63 a GB ingested, $0.0324 a GB-month stored) with a retention per log group; Control's
  run log relays the CodeBuild log and the ECS service events.
- **Identity.** The sidecar workflow assumes an IAM role through GitHub's OIDC provider
  ([OIDC providers](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_create_for-idp_oidc.html)). Control's
  task role may create and change only resources tagged as its namespaces, under a permissions boundary that keeps it
  off the installation's own resources: the AWS form of "reconcile refuses the installation's own project".

## Backups and point-in-time recovery

| What                           | AWS                                                                                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL                     | Automated backups, PITR to any second up to about five minutes ago, retention up to 35 days; free up to the provisioned storage, then $0.103 a GB-month |
| A restore                      | Creates a new instance, which takes the old one's identifier and so its endpoint: `platform restore` ([runbook](../reference/restoring-on-aws.md))      |
| Before a destructive migration | `CreateDBSnapshot` from the provider's `backupBeforeMigrations` (shared prerequisite N11)                                                               |
| Files                          | Bucket versioning with a 30-day noncurrent expiry; AWS Backup for longer retention or a copy to a second region                                         |
| The backup view (`backups`)    | `DescribeDBInstances` returns the retention and the latest restorable time                                                                              |

## The checklist

### A. Shared prerequisites

All of [the shared list](cloud-providers.md#the-shared-prerequisites) except N6 (the Azure blob store); N1 to N5 and N7
are in `main`. For AWS in particular: N2's part writer is an S3 multipart upload (parts of 5 MiB to 5 GiB, at most 10,000,
[quick facts](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html)); N3's image is `linux/arm64` with
the RDS bundle; N5's credential source reads the container credentials endpoint
(`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`).

### B. The AWS package, in order

1. **`packages/provider-aws/`**: `package.json` (`@fabrika/provider-aws`, private until it can deploy, then public),
   `CLAUDE.md`, the three `tsconfig` files and the root `tsconfig.json` reference; the subpath `.` first, `/cli` and
   `/installation` once they do something.
2. **`src/codecs.ts`**: the target envelope (account, region, cluster, service), the artifact (the contract only; no
   manifest file), the namespace target, and the run checkpoint `{ buildToken?, buildId?, taskDefinitionArn?,
   serviceUpdateRequested?, deploymentArn? }`: a caller-chosen value before each submitting call (ADR-0044), each
   parsed with a schema and under Control's 16 KiB.
3. **`src/authoring.ts`**: `defineApp({ id })` returning a config `authoredAppProvider` reads as `aws`.
4. **`src/aws/`**: the clients for ECS, CodeBuild, ECR, SSM, CloudFormation, RDS, CloudWatch Logs and S3, with fakes
   for tests, without the AWS SDK
   ([ADR-0081](../decisions/0081-the-aws-provider-calls-aws-without-the-sdk.md)): a SigV4 signer of its own pinned with
   known-answer tests, JSON clients for ECS, CodeBuild, ECR, SSM and Logs, `Bun.S3Client` for S3, and a strict
   minimal XML reader for CloudFormation and RDS.
5. **`src/aws/s3.ts`** (built): the S3 multipart part writer Control's source client takes (N2's `SourcePartWriter`)
   and the presigned GET the build reads. The bucket that holds the sources, with a lifecycle rule that expires them and
   aborts incomplete uploads, is the namespace stack's (step 10).
6. **`src/build.ts`** (built): `StartBuild` with `NO_SOURCE` and one constant inline buildspec (fetch, unpack, write
   the rendered `Dockerfile`, build, push under the run's tag), every value of a run a build variable. The deploy reads
   the digest from ECR by that tag, never from the log. The build log relay (`aws/logs.ts`) and `StopBuild` on cancel
   (`run-attempt.ts`) are step 8's.
7. **`src/ecs-task.ts`** (built): the service's definition, the server container alone (image by digest, port, health
   check on the contract's health endpoint, log configuration), and a one-off init definition for the init commands of
   `containerImage` (N3, built), which step 8 runs once per command (`RunTask` with a command override, in order) before
   the service update, never in every service task: the schema check would fail an older revision's tasks against a
   newer schema. The environment, and `secrets` by reference (an application's: one key of one version of its secret;
   a platform service's: a parameter's ARN), a framework credential never plain; the task and execution roles.
   Assembling the managed environment is the deploy step's (step 8). Both roles are the application environment's own and never the same role (ADR-0004's AWS
   invariant): the execution role may read only its own secret (`secretsmanager:GetSecretValue`, and the parameters an
   earlier release wrote under its path), write only its log group and pull only its repository, because with the
   AWS-managed keys that scope is the only boundary between two applications' secrets. Whoever provisions the roles (the namespace stack, step 10) creates them per application
   environment, never one shared execution role.
8. **`src/deploy.ts`** (built): the run's steps (repository, upload, build, register, the init tasks, update the
   service, wait for the deployment) over the shared run's `runDeploy` and `awaitSettlement`, each external id recorded in the checkpoint before the call that needs it; `succeeded` only when the
   deployment is `SUCCESSFUL`, `failed` when the circuit breaker rolled back. Read that verdict from the service
   deployment (`DescribeServiceDeployments` by the checkpoint's `deploymentArn`), not from `DescribeServices`: once a
   rollback finishes, ECS drops the replaced deployment from the service's `deployments`, so a run read there would look
   absent, not failed (unverified against an account). `describeService` stays for the events the run log relays. ECR's lifecycle rule
   (`keepNewestImages`) counts pushes, not deployments, so builds pushed after the running image can expire it, and ECS
   can then neither replace a task nor roll back to it: size `keep` against that, or give the deployed digest an extra
   tag a separate rule keeps. The presigned URL reaches the build as a SecureString the deploy writes before the start
   and deletes once the build ended, under a name that is a function of the run (its build token), so the build role
   needs `ssm:GetParameters` on the runs' path only and a start records the name alone. `StartBuild`'s idempotency
   token holds five minutes, and a repeat must send the identical body: a start whose answer was lost is settled by
   `findBuild` (the token travels as `FABRIKA_BUILD_TOKEN`), never by a blind repeat; a `findBuild` that answers `null`
   for a lost start fails the run.
   The candidate is `src/run-attempt.ts`, the shared run's `RunAttempt`. What the steps are handed (the rendered image,
   the task's environment and secrets, the clients, Control's source upload and the run's `startedAtMs`) is step 9's
   to assemble; its `reconcile` and `cancel` build the attempt with the run's source URL parameter, so a discard after
   a crash deletes it. A cancelled or abandoned run does not stop an init task that is running: the migration runs to
   its end under the application's migration lock, which a later deploy's migration waits for. Not yet
   relayed: the service's own events during the rollout (`describeService` reads them).
9. **`src/control.ts`** (built, first part): the `ControlProvider`'s `resolveSource`, `deploy`, `cancel` and
   `reconcile` (the last two through the shared run), and `validateAccess`, which refuses before publication a contract
   with a database, jobs or files; `deploy` refuses it again before any call, as it does a dev environment.
   - **Names.** The target holds only what the installation shares: account, region, cluster, sources bucket (until
     step 10 creates them). Those are Control's own configuration (`FABRIKA_AWS_ACCOUNT_ID`,
     `FABRIKA_AWS_REGION`, `FABRIKA_AWS_CLUSTER`, `FABRIKA_AWS_SOURCES_BUCKET`), never a
     registrant's: `normalizeRegistration` replaces a submitted target with them, and `validateAccess`, `deploy`,
     `cancel` and `reconcile` refuse a stored target that differs. Every resource of one environment is derived from its application id and
     environment (`awsEnvironmentResources`), never registered, so no registration can aim a deploy, which Control
     signs with its own role, at another environment's resources: the service `<app>_<env>`, the repository
     `fabrika/apps/<app>/<env>`, the parameter path and log group `/fabrika/apps/<app>/<env>`, the roles
     `role/fabrika/apps/<app>_<env>_task`, `…_execution` and `…_build`, the build project `fabrika_<app>_<env>` with
     its log group `…/build`, the stack `fabrika-app-<length of app>-<app>-<env>`. An id or name holds no `_`, `/` or `.`, so no two
     environments derive one name. In the shared bucket an environment's archives live under `sources/<app>/<env>/`;
     a build start overrides only the buildspec, its variables (the derived repository, the run's URL parameter under
     the environment's path) and the timeouts, never the project's role, image or source.
   - **Secrets.** The secrets and managed credentials are the run's own version of the environment's secret (see
     "Secrets: one Secrets Manager secret per application environment"), written before the steps, so no write touches
     a version a live revision reads. A run that did not ask for the update removes its own version's label, also when
     it throws or is cancelled (a `finally`, under its own bound), and a discard after a crash does too, finding the
     secret without creating it; one that asked keeps it, because the update may still land. A successful run moves
     `AWSCURRENT` onto its version and removes the labels of every earlier run but the newest `AWS_KEPT_SECRET_RUNS`
     (2), which a rollback's revision may read. Run ids are UUIDv7, whose text order is their time order. The
     parameters an earlier release wrote (`<path>/env/<runId>.<NAME>`) are pruned by the same rule, counted with the
     secret's runs.
   - **Limits.** Tasks get fixed sizes (`AWS_TASK_CPU`, `AWS_TASK_MEMORY`); the build has no SPA commands, no source
     maps and no runtime packages. The build's URL is signed with a fresh read of the container credentials, and a set
     that expires before it fails the run before the build.
   - **Not yet:** `secrets` (writing or deleting one secret between deploys), `declaredVariables`, `lockfileRefusal`, the `backupBeforeMigrations` snapshot. No `devSandboxes`,
     `dataOperations` or `authoring` in the first version.
10. **`src/environment-stack.ts`** (built, the template): each application environment's own stack,
    `awsEnvironmentStack`: its repository, its two log groups, its task role (no permission yet), its execution role
    (pull its images, write its log group, read its own secret, and the `env/` parameters an earlier release wrote) and
    its own build project with a build role
    (push to its repository, read its `builds/` parameters, write its build log group). Every trust policy names its
    service, the account (`aws:SourceAccount`) and who may take it (`aws:SourceArn`: the environment's own project for
    the build role, ECS in this account and region for the other two). Every role carries the installation's
    permissions boundary (`awsAppsPermissionsBoundary`, `policy/fabrika/fabrika-apps-boundary`), which step 11 requires
    on every role Control creates. The stack owns the repository with the lifecycle rule the deploy sends
    (`ecrLifecyclePolicy`). The deploy builds in the environment's project, so no application's build steps hold a
    role that reaches another environment.
    **Applying it** (built): `aws/cloudformation.ts` finds a stack by name through `ListStacks` (every status but
    deleted, never a `DescribeStacks` refusal), reads its template as sent (`GetTemplate`), creates one with
    `OnFailure=DELETE` (a failed create leaves no stack that blocks the next) and `CAPABILITY_NAMED_IAM`, and updates
    one. `ensureEnvironmentStack` runs in every non-dry deploy before anything of the run is written: it creates the
    stack when absent, updates it only when the template it holds differs (a no-op update is a `ValidationError` only
    its message names), waits while CloudFormation works (20 minutes at most), and refuses a create or an update of its
    own that failed, and a stack an operator must repair (`*_FAILED`, `ROLLBACK_COMPLETE`, an unexecuted change set).
    The stack is so always in place before the deploy's repository step, which still ensures the repository and sends
    its lifecycle rule: it finds the stack's repository with the same settings and writes the same rule, so the two
    never disagree. A repository a deploy created before this release would block the stack's create
    (`AlreadyExists`); no installation ran the AWS provider then.
    **The service** (built): the stack also holds the environment's security group, in the installation's VPC, with
    no ingress rule and all egress (the image pull, Parameter Store, the logs, whatever the application calls), and
    names its id as an output, which `ensureEnvironmentStack` reads by the stack's id (`DescribeStacks`) and answers.
    The ECS service itself is not in the stack: the deploy registers the revision it runs, and an
    `AWS::ECS::Service` would hold a task definition that the stack's next update could set back, and would need one
    before the first build. The deploy's `update` step reads the service and sends `CreateService` (Fargate, one task,
    the circuit breaker, no ECS Exec, tags propagated, the run's build token as its 36-character client token, a lost
    answer sent again under it) when there is none or ECS keeps it `INACTIVE`, and `UpdateService` otherwise; a
    `DRAINING` one fails the run before anything is asked. Both send the network (the installation's subnets, the
    stack's group, the public address setting), so a service converges on the installation's current subnets and
    public address setting. Not on another VPC: that replaces the group, whose old copy the running tasks hold, so
    CloudFormation's cleanup fails and the deploy waits on it; moving an installation to another VPC is an operator's
    step (move each service, then delete the old groups). The init
    tasks run in the same network, which exists before the service does, so the first run migrates before it creates
    the service. The installation's network is Control's configuration (`FABRIKA_AWS_VPC_ID`, `FABRIKA_AWS_SUBNETS`,
    `FABRIKA_AWS_TASK_PUBLIC_IP`), stored by no environment. Tearing an environment down (not built) deletes its
    service before its stack, whose security group the service's tasks hold. UNVERIFIED: that `CreateService` takes a
    name ECS keeps `INACTIVE`, and that its answer names `currentServiceDeployment`. The checkpoint marks a create
    (`serviceCreateRequested`), so a service ECS does not show yet after one is no verdict: a create whose answer never
    arrived waits for the run's deadline.

    **The namespace** (built, its stack; `src/namespace.ts`): every environment is placed in a namespace (Control
    requires one of a provider with namespaces). Its stack, `fabrika-ns-<length of id>-<id>-<env>`, holds the proxy's
    security group in the installation's VPC (admitting only the balancer's group; see "Behind the balancer" below) and a
    Service Connect HTTP namespace of the same name, and names both as outputs. Control creates it on
    `provision` and brings it to the template on `reconcile`, through the same apply as an environment's stack (a stack still moving when the wait ends is a retryable `awsStackPending`, which leaves the namespace provisioning for a later reconcile)
    (`src/stack.ts`). Every deploy reads the namespace stack's outputs first (a namespace without a serving stack is
    refused, naming the reconcile) and renders the environment's stack with one ingress rule: the proxy's group, TCP on
    the application's port, as a resource of its own, so a move to another namespace replaces the rule and never the
    group the tasks hold. The proxy secret still authenticates the hop (ADR-0022 rule 5): a group says which tasks may
    connect, not which request a proxy sent. The target is the installation's account and region, the derived stack
    name and the sizing; `normalize` refuses one that differs and writes it in its canonical form. Only `cheap` is offered; `full`
    comes with its database instance. Claims: a namespace claims its stack; an environment placed in one claims its
    stack, its service and its parameter path, and `claimedResources` reads each back (no stack, no service ECS shows
    active, no parameter under `env/`), so a later registration of the same coordinates never inherits an earlier one's
    secrets or images; fabrika deletes none of them (ADR-0034).
    **Service Connect** (built): every create and update publishes the service in its namespace's Service Connect
    namespace, its server port named `http` (no `appProtocol`, so proxied as TCP: an HTTP port would get a 15 s
    per-request timeout by default, which a long upload or download outlives), under the discovery name
    `e<length of app>-<app>-<env>` (a DNS label; the service's own name holds `_`), with a client alias of that name on
    the application's port. The proxy dials an application at `<discovery name>:3000`, through its group's
    ingress rule alone. Sent on every update, so a service moved to another namespace is published in the new one.
    **The proxy manifest** (built, `src/proxy-manifest.ts`): one contract entry per member with approved access
    (ADR-0050), its id the environment's IAM application id, routed on its domain (lower-cased; a routed member without
    one, two members on one host and a dev member are refused) to its derived upstream, never one a registration names,
    with `scheme: https` behind the balancer's TLS. `memberHosts` answers the same rule, so Control refuses two members on
    one host before any proxy is built. The proxy secret is not in the manifest: the proxy's task will hold it per
    application.
    UNVERIFIED: the configuration's fields and rules, and whether Control's role needs Cloud Map service calls
    (`servicediscovery:CreateService`, `GetService`) of its own when ECS publishes a service; and whether ECS leaves the
    Cloud Map service it created in the namespace when the ECS service goes, which would stop the namespace stack's
    delete (an `HttpNamespace` that still holds services): the namespace teardown, not built, deletes them first.
    **The proxy's build** (declared, `src/proxy-build.ts`; nothing starts it yet): the namespace stack holds the proxy's
    image repository (`fabrika/namespaces/<id>/<env>/proxy`, emptied when the stack is deleted, which CloudFormation
    otherwise refuses for a repository that holds images; its images are rebuilt from the pinned source), a CodeBuild
    project of the namespace's own
    (`fabrika_ns_<id>_<env>`, an x86 builder, because the proxy package builds its binary for `linux-x64-musl` only), its
    log group and its role (`role/fabrika/namespaces/<id>_<env>_proxy_build`, under the permissions boundary, taken only
    by that project, reaching only that repository, the namespace's `builds/` parameters and that log group). A
    namespace's names live under `fabrika/namespaces/`, apart from every application environment's, and its role and
    project names join more parts than an application's can, so no namespace and application derive one name; a
    namespace id or environment is one ECR takes as a segment (hyphens only between letters or digits), and the role
    name bound is the longest role a namespace will hold (`…_proxy_execution`). The build fetches the archive as an
    application's does (the namespace's pinned proxy commit plus the manifest at `proxy.manifest.json`, ADR-0045, so a
    running proxy never reads a manifest newer than its image), requires the manifest, and builds the commit's own
    recipe, `packages/proxy/Dockerfile`, for `linux/amd64`. The recipe is the commit's, not the provider's: a namespace
    keeps its pinned source through a Control upgrade, and only the commit knows how its own proxy is built.
    **The recipe** (built, `packages/proxy/Dockerfile`): what the proxy setup of `zerops.yaml` does, in three stages
    pinned by digest: Caddy v2.10.2 from its module, `generate-config.ts` over the manifest (the public listener on
    :8080, the health route alone on :8081, trusted proxy ranges as a build argument), the auth service compiled for
    `bun-linux-x64-musl`, and an Alpine runtime that runs `start.sh` as an unprivileged user. The build fails on an
    image whose binary cannot load its libraries or whose configuration Caddy refuses.
    **The pin** (built): a namespace's target holds its proxy source, `proxyRepository` (`<owner>/<name>`) and
    `proxyCommitSha`. A plan pins the installation's default (Control's `FABRIKA_AWS_PROXY_REPOSITORY` and
    `FABRIKA_AWS_PROXY_COMMIT_SHA`). Control normalizes only what a caller submits (a namespace created, adopted or
    planned), so `normalize` refuses a commit other than the default and any `proxyBuild*` field: a caller never picks
    the commit the enforcement point is built from (an older one, or one only a fork holds, which GitHub serves through
    the parent repository) nor a build. The lifecycle calls keep a stored pin as it is, never moving it to a newer
    default (ADR-0045). Every read refuses a pin of another repository than the installation's. Moving a pin is an
    operator's update, only to the default, not built.
    **The build's start** (built, `src/proxy-attempt.ts`; nothing calls it yet): the attempt's token and the manifest's
    sha256 are recorded in the target first; Control uploads the pinned commit with the manifest appended
    (`proxy.manifest.json`) under `sources/_namespaces/<id>/<env>/<token>.tar.gz` (a segment no application id can take) and answers the commit and the
    manifest's sha256, both checked; the presigned read goes into a SecureString under the namespace's `builds/`; the
    build starts under the token, and its id is recorded. A recorded attempt is found by its token before anything is
    sent again (only when no build carries it are the upload and the start repeated, under the same token); a changed
    manifest starts a new attempt. The archive holds the commit's tree at its root (Control's rewrite drops GitHub's
    top-level directory), so the buildspec unpacks it as it is, for an application's build as for the proxy's.
    **Following the build** (built, `followAwsProxyBuild`; nothing calls it yet): one read of the recorded build. Running,
    it is `pending`; succeeded, the image ECR holds under the attempt's tag (never a digest from the build's log) is
    recorded with the manifest it was built from (`proxyImageDigest`, `proxyImageManifestSha256`) and the attempt is
    cleared; failed, gone or without an image, the attempt is cleared and the failure is `awsProxyBuild`, not retryable as
    it is (a new start builds again). Either end deletes the attempt's URL parameter: Parameter Store keeps one until it
    is deleted. A replaced attempt's goes when the start replaces it, its token being recorded nowhere after. A
    namespace whose image is of the current manifest starts nothing, and `normalize` refuses a submitted image as it
    refuses a submitted build. The attempt and the image are keyed by the manifest alone because the pin is theirs:
    every move of a pin goes through `withProxyPin`, which drops both, so the moved pin's commit is built next.
    **The proxy's service** (built, `src/proxy-service.ts`; nothing calls it yet): the namespace stack holds the proxy's
    log group, a task role with no permission (the proxy calls no AWS API) and an execution role that pulls the
    namespace's proxy images, writes that log group and reads the namespace's `env/` parameters, both under the boundary.
    `ensureAwsProxyService` writes the IAM key and each routed member's proxy secret to SecureStrings under `env/`,
    registers the recorded image's task definition on X86_64 (the issuer plain, every secret by ARN, a health check on
    :8081), records the revision with its fingerprint (the sha256 of the image, the issuer and the secrets' names and
    values, so a rotated key or secret with the same image is a new revision whose tasks read it) before the call that
    sets the service to it, then creates the service `ns_<id>_<env>_proxy` (its token derived from the revision; an
    answer that is not an active service is refused) or updates it, as a Service Connect client of the namespace (no
    published name) in the installation's subnets behind the proxy's group, and records the update. A service of this
    fingerprint already updated is answered with no call; a draining one is refused, retryably. The service lives
    outside the stack and holds its group, roles and log group, so removing a namespace deletes the service first,
    then its `env/` parameters and task definition family, then the stack; the namespace's instructions say so.
    **Behind the balancer** (built): the namespace stack holds the proxy's target group (by IP, HTTP on :8080, healthy
    when :8081 answers `/healthz`, 30 s to drain), named by CloudFormation, as an output; the service is sent it with
    its create and every update to a new revision (a service already updated to its fingerprint gets no call, so a
    replaced group, which only a changed VPC causes, reaches it with the next revision). The proxy's group admits only
    the installation balancer's group, on :8080 and :8081, and its egress is TCP 443 anywhere (IAM, ECR, logs) and the
    applications' port in the VPC's range. Control reads the balancer's group and the range from
    `FABRIKA_AWS_BALANCER_SECURITY_GROUP` and `FABRIKA_AWS_VPC_CIDR` (the VPC's primary block, its network address; a
    secondary block is not covered), which the installation's stack will give. Caddy trusts the forwarding headers
    from the balancer's own subnets alone (`FABRIKA_AWS_BALANCER_SUBNET_CIDRS`, one to eight blocks inside the VPC's,
    none overlapping), so a request's client address is the caller's, not the balancer's: the ranges are a build
    argument of the proxy's image (`FABRIKA_PROXY_TRUSTED_PROXIES`, baked into `caddy.json`), recorded with the attempt
    and the image (`proxyBuildTrustedProxies`, `proxyImageTrustedProxies`), so an image of other ranges, or one built
    before this, is built again. Not the VPC's whole range: Caddy walks `X-Forwarded-For` from the right past every
    trusted address, so a task in a trusted range that connects to the balancer's private address with a forged header
    would have its own address (the balancer's last append) skipped and the forged one taken. Two things hold it, and
    step 11 must keep both:
    - **Nothing but the balancers' nodes (and a NAT gateway, if one is ever added) has an address in the balancer's
      subnets.** The installation creates its own VPC with the balancers' subnets apart from the tasks'
      (`FABRIKA_AWS_SUBNETS`), and its address plan refuses any overlap between the two (`installation/network.ts`).
      A NAT gateway may share them: what reaches the balancer through it comes from its public address, which is not
      trusted. The ranges are passed sorted, so the same subnets in another order rebuild no proxy.
    - **The balancer keeps `routing.http.xff_header_processing.mode` at `append`** (the default). With `preserve`, the
      caller's own header reaches the proxy unchanged and its forged entry is taken, from the internet too; `remove`
      is safe but makes every client the balancer.
      **The certificates** (built, `src/proxy-certificates.ts`, `src/aws/acm.ts`): every republish and reconcile first
      requests a public ACM certificate, validated by DNS, for each routed host that has none, and records it in the
      namespace target as ACM answers (its idempotency token derived from the namespace, the host and the certificate it
      replaces). It reads every recorded one again: its status and the `CNAME` the operator adds, which the namespace's
      presentation shows with "add it and keep it in place, and reconcile the namespace". Nothing waits for a certificate
      and nothing fails on one: validation waits on the operator's DNS, and a namespace that is not ready refuses
      deploys. One ACM no longer knows is requested anew; one that failed or timed out stays shown until the operator deletes it in
      ACM. The operator keeps the validation record in DNS: ACM's renewal uses it. Nothing tags or deletes a
      certificate: a departed host's entry is marked `departed` and shown to the operator to delete, and the pass after
      the delete forgets it. At most 25 entries per namespace, departed ones counted (a listener's certificate quota
      besides its default one; the quota is the installation's, shared by every namespace): a host over it gets none
      until a place is free, and the rest of the pass runs as ever.
      **The host rules** (built, `src/host-rules.ts`, `src/proxy-hosts.ts`, `src/aws/elb.ts`): a stack of the namespace's
      own, `fabrika-nh-<length of id>-<id>-<env>`, holds for each served host its certificate on the installation's HTTPS
      listener (`FABRIKA_AWS_BALANCER_LISTENER`) and a host-header rule forwarding to the namespace's target group; the
      rule is named by its host and the certificate by its ARN, so a priority chosen anew is an in-place update. Every
      republish and reconcile applies it after the certificates, and its failure (a rollback, a priority two namespaces
      chose at once, the listener's rule or certificate quota) is recorded (`proxyHostsFailure`) and shown, never thrown:
      the namespace's own stack, the proxy's build and rollout and deploys into it never wait on it. A served host is one
      whose certificate is issued and that is not one of the installation's own hosts (`FABRIKA_AWS_INSTALLATION_HOSTS`),
      and that no other rule of the listener matches (exact or by a wildcard) ahead of the namespace's own: a namespace
      without a rule of its own for the host defers to any matching rule, and one with its own rule defers only to a
      matching rule of a lower priority number, which the listener evaluates first. So a rule added later with a higher
      number (another namespace's, the operator's or the installation's) takes no host a namespace already routes, and
      shows no conflict, because the listener still serves the namespace's rule. The installation's own hosts are
      therefore protected by that list, not by their rules, and the installation's stack must write it (step 11). A rule
      is the namespace's own only when it names that host alone and forwards to the namespace's own target group. A host
      that conflicts is marked
      (`listenerConflict`) and shown. **First come keeps a host**: a namespace whose member names a host already routed
      never takes it over, whoever its rightful owner is. ACM reuses one validation record per domain in an account, so a
      second namespace gets an issued certificate for a host whose record is in DNS without touching DNS; that buys it no
      route, because the conflict check, not the certificate, decides. If the later namespace is the rightful owner, the
      operator resolves it: the conflict's instruction says to remove the domain from the environment (or the listener's
      rule) that holds it, then reconcile. Nothing in AWS can know which claim is right; an installation-wide check of a
      routed domain in Control, with the installation's own hosts reserved, would refuse the second claim at
      registration (a separate change across providers, not built). Two namespaces putting one host on in the same moment
      are settled by the listener's own order: the one whose rule the listener serves first (the lower priority number)
      keeps the host, whichever of them reconciles first, and the other drops it on its next pass. A priority is unique per listener: each host's
      is chosen against the rules as read, from a hash of the host to the next free one, and recorded with its
      certificate; one another rule has taken since is chosen anew. The listener's default action must be a fixed answer:
      one that forwards to the namespace's target group serves it nothing (`defaultForwards`). A departed host's rule and
      listener certificate leave the hosts stack; its certificate is the operator's to delete (above).
      **Republish** (built, `src/proxy-republish.ts`): the namespace capability's `republish` drives the proxy to the
      members, one resumable step per pass from what the target records: an image of the current manifest sets the
      service (settled); a build of it in flight is followed; otherwise a build of it starts, replacing an older
      attempt. `wait: 'started'` answers unsettled once a build is in flight; `'active'` polls it, bounded by
      `AWS_PROXY_WAIT_MS`. `reconcile`, after the stack, carries on proxy work in flight the same way and fails retryably
      (`awsProxyPending`) when the wait runs out; `provision` stays the stack's. Control's composition reads the proxies'
      IAM (`FABRIKA_AWS_PROXY_IAM_URL`, `FABRIKA_AWS_PROXY_IAM_KEY`, refused when malformed) and uploads the pinned
      platform commit with the manifest appended.
      **The rollout** (built, `followAwsProxyRollout`): read through the service's current service deployment and its
      revision, as an application's run reads its own, because ECS's reads lag an update. A republish settles only once
      that deployment is of the recorded revision and successful. Only then are the secrets under `env/` it no longer
      names deleted (a rollback would start an older revision, which reads them), after the members given are checked
      against the revision's fingerprint; a failed delete fails the pass retryably before `proxyServiceRolledOut` is
      recorded. A deployment in progress, or one not shown yet, polls within the same wait. One stopped or rolled back by
      the circuit breaker fails with `awsProxyRollout`, not retryable, because the same revision would fail again; a new
      image or secret is a new fingerprint and sets the service anew. A service that ECS answers missing before the
      rollout is recorded drops the update's mark, so the next pass creates it (or finds the create that landed). Once the
      rollout is recorded the service is not read again, so one deleted out of band after that is not created again.
      Not yet: relaying the build's log to an operator, and a needless build when an older manifest's build is in flight
      while the current one's image is recorded; then
      the balancer's host rules and certificates, and the database (one instance for `cheap` namespaces, a database per
      application; an instance per `full` namespace). Until the proxy runs, an application is reachable from nothing. CloudFormation answers a missing stack
      with `ValidationError`, which only its message tells apart from a malformed call, and the query client never reads
      a message: a stack's absence is decided from `ListStacks` (or a `DescribeStacks` by the stack's id, which keeps
      answering a deleted stack), never from that error.
11. **`src/installation/`**: the installation's CloudFormation stacks, `platform install`, `plan`, `deploy`, `upgrade`
    and `admin`, the GitHub OIDC role, Control's role with its permissions boundary, the sidecar workflow, and an
    operator guide. Decided (2026-11-26): the installation is built for AWS now, not from the neutral installation
    model (N9) first, and kept as data the model can absorb later; it creates its own VPC rather than adopting the
    operator's; and the platform's own hosts (IAM, Control with the console, Operations) get a balancer of their own, apart from the
    applications' (about $16 a month; ~27 with its hours, LCUs and two addresses, weighed again and kept in
    [ADR-0095](../decisions/0095-what-an-aws-installation-pays-for-at-rest.md)), so no grant of Control's role reaches a
    listener that routes them. An
    installation is one AWS account (the tags name no installation). Its stacks are under `fabrika-platform-`, which
    no grant of Control's role names, and the operator applies them with their own credentials. In order, each its
    own change:
    1. **The network** (built, `installation/network.ts`): one VPC of the operator's /16 (`10.80.0.0/16` by default)
       in two availability zones; the tasks' two /20s and the balancers' two /24s, all public through one internet
       gateway, no NAT gateway (every task gets a public address); Control's network variables from its outputs, which
       carry each subnet's range as AWS created it: no subnet named twice or as both kinds, no task's range over a
       balancer's, and the ranges the layout's, or nothing reaches Control. Any later subnet (the database's, an
       interface endpoint's) stays out of the balancers' subnets too. **Two such VPCs** (decided 2026-11-26): the
       applications' (`10.80.0.0/16`: every application's and namespace proxy's tasks, the applications' balancer) and
       the platform's (`10.81.0.0/16`: IAM's, Control's, Operations' and the platform proxy's tasks, the platform's
       balancer, the database), two stacks whose ranges share no address, with no route, peering or gateway between
       them. Control's role creates and updates the applications' services, and ECS joins a service to the target group
       it names with ECS's own role (`AmazonECSServiceRolePolicy` holds `elasticloadbalancing:RegisterTargets` on `*`; no
       ECS condition key names a target group). In one VPC an application's task could so join the platform proxy's
       target group and be sent IAM's requests; in its own VPC with no route the platform's group cannot reach such a
       target, no security group of the platform's VPC can be put on an application's task (that takes a security
       group VPC association, which Control's role cannot make), and the database is out of the applications'
       network. Control's network variables name the applications' VPC alone.
    2. **The balancers** (built, `installation/balancers.ts`): the applications' balancer and the platform's, both
       internet-facing in the balancers' subnets of their own side's VPC (the platform proxy's target group in the
       platform's), `xff_header_processing.mode` at `append` and invalid header fields
       dropped, HTTPS (TLS 1.3 and forward-secret 1.2) with a fixed 404 as the default action and HTTP redirected,
       their groups reaching only the tasks' subnets on the proxies' ports. The platform's listener has a rule per
       platform host (IAM, Control, Operations) to the platform proxy's target group, each with its certificate; the
       applications' listener has none of its own. Its default certificate is one of its own, for a host that is none
       of the platform's (a balancer serves its default to every client whose SNI matches no other, so a platform
       host's there would let a rule Control's role writes serve that host); that host joins the installation's own
       hosts, which no namespace takes. The four certificates are each of exactly its host, issued before the stack is
       applied (the commands' step below). Control's balancer variables come from its outputs.
    3. **Access** (built, `installation/access.ts`): the apps' permissions boundary (the union of what an
       environment's and a namespace proxy's roles are granted, which a test checks against the rendered stacks),
       Control's role under `/fabrika/platform/` with the grants below in five managed policies (IAM's bound is 6,144
       characters each), the applications' cluster `fabrika-apps` and the platform's own `fabrika-platform` (Control
       reaches only the first, so it can never update its own service or IAM's), and the sources bucket (private,
       TLS only, archives kept 7 days). Narrowed to what the code calls: no `DeleteStack`, no
       `DescribeStackEvents`. Added to the grants below: denies on any IAM action on `role/fabrika/platform/*` and on
       `iam:AttachRolePolicy`, and `ec2:CreateSecurityGroup` on the applications' VPC alone; `ecs:CreateService` and
       `ecs:UpdateService` held to the applications' task subnets (`ecs:subnet`, present on a create); the platform's
       task definition families (`fabrika_platform_*`, which no application or namespace family can take) denied to
       `RegisterTaskDefinition` and any service naming one, and `RegisterTaskDefinition` on `task-definition/*`, not
       `*`; the certificate broker; and the task runner (below): Control is denied `RunTask` and `StartTask` on `*`,
       and an init task is started by a function Control may only invoke. The remaining reach: a
       bounded role's trust policy is not held (no condition key reads one, and the stacks need `CreateRole` and
       `UpdateAssumeRolePolicy`), so a misused Control could write a bounded role another account may take; step 13
       adds IAM Access Analyzer's external access findings on `role/fabrika/apps/*` and `role/fabrika/namespaces/*` to
       detect one, and on `role/fabrika/platform/*` for one the sidecar workflow's role could write (the ceilings'
       remaining reach). The ECS service-linked role is ensured by the commands (a stack cannot create one that may already
       exist; built, `src/aws/iam.ts`: `GetRole`, and `CreateServiceLinkedRole` for `ecs.amazonaws.com` only when it is
       missing, after the confirmation and before any stack, the role's path checked to be ECS's own).
    4. **The database** (built, `installation/database.ts`): one RDS PostgreSQL 17 instance (`db.t4g.micro`, 20 GiB
       gp3 growing to 100, encrypted, seven days of backups with point-in-time recovery, deletion-protected, a final
       snapshot on delete) that IAM, Control and Operations share, each as a user of its own (`fabrika_iam`,
       `fabrika_control`, `fabrika_operations`) owning a database of the same name, `CONNECT` on it taken from everyone
       else: a misused Control reads none of IAM's or Operations' tables. The master user (`fabrika_admin`) is no
       service's; the operator's command runs the setup (`awsDatabaseSetupSteps`, idempotent: it creates what is
       missing and sets each password to its parameter's) as a one-off task in the platform's network on install and on
       every upgrade, before the services start. In the platform's VPC, in two private
       /24s of its own (`x.y.32.0`, `x.y.33.0`), apart from the tasks' and the balancers' subnets, with no route out, and
       no route to it from the applications' VPC. Reached on 5432
       from the clients' group alone, which the platform's services carry. Its passwords (the master's and one per
       service) are SecureStrings under `/fabrika/platform/database/`, which no grant of Control's role names; the
       instance reads the master's by a dynamic reference, and each service's execution role reads its own alone (the
       services' step). Zerops differs: there IAM and Control connect as the one user of the `db` service, and
       Operations has a database service of its own.
    5. **The platform's services**: Control, IAM, the console and the platform proxy on ECS, their images and
       variables. In the platform's VPC and cluster, under task definition families `fabrika_platform_*`, each
       service pinned to a revision ARN; the platform proxy's group admits only the platform balancer's group; no
       Service Connect namespace a service of Control's could join; no platform security group ever associated with the
       applications' VPC (a security group VPC association would let a task there carry it, through the task runner
       too). Their images first (built, `installation/images.ts`): no release publishes an image, so the
       operator's account builds them, as Zerops builds the platform from source. One CodeBuild project under the
       platform's names fetches the release commit by its full id, checks it is that commit, and builds either the
       services' image (`packages/provider-aws/platform.Dockerfile`, with an ignore file of its own that lets the
       console's sources in: IAM, Control with the console, Operations, each started by its task definition's command;
       tagged by the commit; CI's `platform-image` job builds it) or the platform proxy's (`packages/proxy/Dockerfile`
       with the platform's manifest, which the operator's command writes under `platform/` of the sources bucket and
       the build checks against its digest, and the platform VPC's balancer subnets as its trusted ranges; tagged by
       the commit and the manifest's digest). Both on x86, in immutable repositories under `fabrika/platform/`, out of
       Control's reach. The commit id is the one anchor: GitHub serves any commit of the repository's fork network by
       id, so the repository named proves nothing, and the command takes the commit from the installation's own pinned
       release in the operator's checkout, never from anything Control can write (perhaps also checking that the
       release's tag resolves to it). Then their foundation (built, `installation/runtime.ts`, the stack
       `fabrika-platform-runtime`, applied before the access stack):
       - **One identity per task.** Each task (IAM, Control, Operations, the platform proxy, the database setup) gets
         an execution role of its own. It pulls its own image, writes its own log group and reads its own parameters
         alone (`/fabrika/platform/<task>/*`, a service's database URL among them, which the command derives from the
         service's password). A secret two services share is written once per reader, under each one's path. The
         setup alone reads the database's path: the master's password and the services'.
       - **Task roles.** Control's is the access stack's. Operations' reaches its blob bucket alone. IAM's holds
         nothing but, with an SES identity, sending mail as it. The proxy and the setup take none.
       - **One security group per task, the rules exact.** The proxy admits the platform balancer's group alone and
         dials the three services. IAM admits the proxy, Control and Operations (their RPC). Control admits the proxy
         and IAM (the mail relay). Operations admits the proxy and Control (the catalog sync). Each group's default
         egress is replaced: what it calls, the database's subnets on 5432 and the internet on 443.
       - **The platform's own Service Connect namespace** (`fabrika-platform`), in which the services address each
         other as on Zerops (`iam:3000`). Control's role is denied `CreateService` and `UpdateService` naming it
         (`ecs:namespace`, by its ARN, which the access stack takes from this stack's outputs, or its name).
       - **Two private, TLS-only buckets**: Control's run logs (granted to Control's role) and Operations' blobs.

       Then the services themselves (built, `installation/services.ts`): the database setup's task in a stack of its
       own (`fabrika-platform-setup`), which the operator applies and runs, then the stack `fabrika-platform-services`,
       applied last. One stack could not hold both: the services' migrations would fail on users the setup has not
       made, the stack would roll back with the setup's definition, and an upgrade's setup could not precede its
       migrations.
       - **No value in the template.** Every variable a task reads is a SecureString under its own path, which the
         operator's command writes from `installation-init`'s `installationServiceEnvironment` and
         `deployedServiceEnvironment` and the AWS provider's own (the same names on every cloud), and which the task
         definition names as a secret. The template sets only fixed addresses: `PORT`, `http://iam:3000` and the like.
       - **Images by digest**, never a tag, which the lifecycle policy can free again.
       - **IAM, Control and Operations** each run their migrations, then their server, in one container, in the
         platform's cluster and task subnets, under their own group and the database's client group. They publish
         `iam`, `control` and `operations` in the platform's Service Connect namespace, with its per-request timeout
         (15 seconds by default for HTTP) turned off, as on Zerops, and an idle timeout of five minutes.
       - **Their scheduled jobs** run in a second container of the same task, once the server is healthy: IAM's prune
         daily, Control's maintenance every five minutes, Operations' every minute, as Zerops' crontab runs them. The
         jobs hold their own claims and locks, so a rolling deploy's two tasks are safe. An EventBridge schedule
         starting a task per run was the alternative, at about $9 a month for Operations' every minute.
       - **The platform proxy** is a Service Connect client behind the platform balancer's one target group. It routes
         the three hosts on one port, by host, as a namespace proxy does.
       - **The database setup** is a task definition and no service. The operator's command runs it in the platform's
         network, on install and on every upgrade before it applies the services' stack, with the master's password
         and the services' (`database-setup-main.ts`).
    6. **The commands**: `install`, `plan`, `deploy`, `upgrade`, `admin` and `guide`, the sidecar workflow and the
       GitHub OIDC role. First their common run (built, `installation/apply.ts`), which install and upgrade both make
       with the operator's credentials, every step idempotent so a run that stopped is resumed by running it again:
       - **The order:** the two networks, the balancers, the database's passwords, the database (waited for up to an
         hour), the foundation, access, the images' stack, the release's two images, the setup's stack, its task, each
         task's parameters, and the services last.
       - **The passwords are each written once** (`PutParameter` without `Overwrite`). The master's is what the
         instance was created with, so no later run replaces it.
       - **The setup's task is started by `RunTask` from the operator's credentials** (`aws/ecs.ts`'s
         `ecsPlatformTasks`), in the platform's cluster and task subnets, and awaited. A setup an earlier run left
         running is awaited first. A run whose setup exits other than 0 stops before any service moves (the stacks
         before it, access among them, and the images have moved by then). Control never builds that client, and its
         role is denied `RunTask`.
       - **The services' names connected.** A task resolves only the Service Connect endpoints that existed when its
         service deployed, and the three services dial each other. The proxy is created after them, and the run then
         redeploys once each platform service whose current deployment started before the three all existed, and
         awaits it. An upgrade redeploys none.
       - **The operator's Parameter Store calls** (`aws/ssm.ts`'s `ssmPlatformSecrets`) write once, replace and read
         back a parameter under `/fabrika/platform/`, and refuse any other. Control's client stays without a read.
       - **Each task's parameters** (built, `installation/parameters.ts`): `installation-init`'s names and values, the
         same as on every cloud, under each task's own path, and the AWS provider's beside them (Control's
         coordinates, the account's S3 signed with the task role, so no storage key is written). Generated secrets
         are written once, one value across their readers, and a run refuses to go on when two readers differ. How
         people sign in and the mail are the install's, written once, so an operator's change survives an upgrade.
         What a deploy derives is rewritten when it differs. The console's table digest and OAuth configuration come
         from the platform proxy's manifest, which the images' piece resolves.
       - **The platform proxy's manifest** (built, `installation/platform-manifest.ts`): the platform's three apps on
         the installation's hosts, from the template `@fabrika/platform-artifacts` renders into this package too (no
         provider bundle imports another's), dialled at their Service Connect names, OAuth under IAM's public origin.
         Its digest is part of the proxy image's tag; the console's table digest and the OAuth configuration go to the
         parameters in the same run.
       - **The release's two images** (built, `installation/images-build.ts`): an image its tag already holds is read,
         not built; the proxy's tag carries the manifest's digest and the trusted ranges', everything its build bakes
         in. Otherwise the proxy's manifest is written beside the release in the sources bucket and both builds start.
         A run that lost a build finds it by the image it builds and follows it. The tag is read after every build,
         whatever its status. Each start has a token of its own, so a start after a fast failure is a new build. At
         most two starts per image and run, and the first image to fail stops the other. The answer is each digest.
       - **`platform install` and `platform upgrade`** (built, `installation/index.ts`, `options.ts`, `run.ts`, and the
         operator's `guide.md`): the run over the operator's credentials from the standard variables, one
         confirmation, and the options both take (the account, region, ranges, hosts and certificates, the release's
         commit, the build's base image, MCP authoring), with how people sign in and the mail for an install alone.
         The services' stack tells them apart: an install refuses an account that has one (a second install would
         write over the operator's sign-in and make anew a key that was lost), an upgrade one that has none. The
         credentials' account (STS `GetCallerIdentity`) must be the one named, checked before anything else. An
         install records its choices (`installation/record.ts`, `/fabrika/platform/installation/record`); an upgrade
         takes every choice it does not name from that record, refuses a changed network range (CloudFormation would
         replace the VPC), host or environment name, and names a changed certificate or MCP switch before it asks.
       - **`platform admin`** (built, `installation/admin.ts`): once the hosts point at the platform balancer, it
         registers the console (its vocabulary and its return origin) and IAM's own vocabulary with IAM, and admits the
         first administrator through `installation-init`'s mechanics, as on Zerops. The hosts come from the record and
         IAM's provisioning key from the installation's Parameter Store, the account checked first; the key is never
         typed, printed or logged. `upgrade` registers both again after the services roll, since a release may change
         them. The console's schema is rendered into this package by `@fabrika/platform-artifacts`, as the manifest is.
         A lost record is written back by an upgrade that names every choice, its ranges, hosts and environment checked
         against what the installation holds.
       - **The certificates** (built, `installation/certificates.ts`, `acmPlatformCertificates` in `src/aws/acm.ts`):
         each of the four is one ACM issued (never imported or private) of exactly its host (no wildcard, no other
         name: `DescribeCertificate`'s `SubjectAlternativeNames` is the host alone), in the installation's account and region,
         and issued before any stack. A named one is read back and refused otherwise. An install takes, for a host it
         names none for, the account's certificate of exactly that host, issued before pending, the newest of each (`ListCertificates`, the operator's
         client alone), or asks and requests one validated by DNS under a token derived from the host; until every one
         is issued it prints the records and stops, and run again it finds them. A resumed install takes the record's.
         An upgrade requests none, and refuses one no longer issued until another is named.
       - **The ECS service-linked role** (built, `src/aws/iam.ts`, called from `run.ts`): ensured on install and
         upgrade alike, once agreed and before the first stack; read first, made only when missing, one another caller
         made meanwhile read again.
       - **The ceilings** (built, `installation/ceilings.ts`; decided 2026-11-27 with the deployer: the safeguards
         hold): a stack only the operator's own credentials change, applied first by install and every upgrade, holding
         the applications' ceiling (moved from the access stack, which an upgrade applies) and the platform's ceiling P.
         P is the permissions boundary of every platform role and of the deployer, and it propagates: a role written
         under it must carry P or the applications' ceiling. It allows everything but: a role write (create, inline or
         managed policy, boundary) without one of the two ceilings; removing a boundary; re-trusting or tagging a role
         outside `/fabrika/`; changing either ceiling, writing a policy outside `/fabrika/`; IAM on the deployer's role and
         GitHub's provider; anything but reads on the ceilings' and the deployer's stacks; IAM users, groups and
         long-lived credentials; identity providers (OIDC, SAML, Roles Anywhere, Identity Center, Cognito identity pools);
         passing a role outside `/fabrika/` or to any service but ECS tasks, CodeBuild and Lambda (never a stack's
         service role); `sts:AssumeRole`; the account and its organization. An upgrade the workflow runs whose release
         changes a ceiling stops at that stack and names the operator's own run.
         **The remaining reach**, which no IAM condition holds and the operator's guide states with the GitHub
         Environment's protection (its branch and a person approving each run) and a dedicated account: a role under
         `/fabrika/` created or re-trusted to someone outside, who gets P and no more; in an account shared with other
         workloads, their existing roles, whose code the deployer could change and run; and a role made by hand under
         `/fabrika/` without a ceiling.
       - **The deployer** (built, `installation/deployer.ts`, GitHub's provider in `src/aws/iam.ts`; decided
         2026-11-27: administrator access with safeguards): the role the sidecar workflow takes through GitHub's OIDC
         provider, trusted by exactly one repository's jobs in one GitHub Environment, compared by GitHub's numeric ids (`sub`
         `repository_owner_id:<id>:repository_id:<id>:environment:<name>`, the repository's claim customization `init`
         sets; `aud` `sts.amazonaws.com`), holding `AdministratorAccess` inside P. An upgrade's stacks create roles and
         policies, so a list of actions would buy brittleness and no safety; P is what holds. The provider is ensured
         beside the stack, never owned by it, and an existing one is never changed.
       - **`platform init` and the sidecar** (built, `installation/init.ts`, `sidecar.ts`, `templates/`): run once by
         the operator after `install`, each step asked first. In the named account holding an installation, its record
         and its ceilings, it creates or refreshes the private sidecar repository (the workflow, its README,
         `fabrika.ref`), customizes the repository's OIDC subject to its owner's and its own ids and the job's context,
         applies the deployer with those ids, and writes the GitHub Environment (named after the installation's
         environment) with four variables and no secret. It asks for a required reviewer on that Environment, with the
         command, and states the remaining reach. Every step of the workflow's job can request the OIDC token, so
         every action is pinned by commit, a value from the repository reaches a script only through `env:`, and the
         install runs no dependency's script (`--ignore-scripts`). It takes the role (`allowed-account-ids` set) and
         runs `platform upgrade --yes` at the tag's commit.

    Control's role is scoped by the prefixes step 9 derives its names under,
    so AWS refuses what the code would never ask, and an application's own roles cannot be named outside them:
    - ECS: `CreateService`, `UpdateService`, `DescribeServices`, the service deployment and revision reads,
      `DescribeTasks` on `service/<cluster>/*` and `task/<cluster>/*` (no `RunTask`: the task runner starts an init
      task), and `TagResource` only with the condition
      `ecs:CreateAction = CreateService` (the tags of a service it creates); `RegisterTaskDefinition` (no resource scope
      in ECS), with `iam:PassRole` only on `role/fabrika/apps/*` and the condition
      `iam:PassedToService = ecs-tasks.amazonaws.com`. `CreateService` passes no role: the account's ECS service-linked
      role, which the commands ensure (`run.ts`, `src/aws/iam.ts`), places the tasks.
    - ECR: the repository calls on `repository/fabrika/apps/*`.
    - SSM: `PutParameter`, `DeleteParameter`, `DescribeParameters` on `parameter/fabrika/apps/*` (a build's source URL,
      and pruning the secret parameters an earlier release wrote).
    - Secrets Manager (`fabrika-control-secrets`): `CreateSecret`, `DescribeSecret`, `PutSecretValue`,
      `ListSecretVersionIds`, `UpdateSecretVersionStage` on `secret:fabrika/apps/*`; and a deny of `GetSecretValue`,
      `BatchGetSecretValue`, `PutResourcePolicy`, `DeleteResourcePolicy`, `ReplicateSecretToRegion`, `UpdateSecret` and
      `RotateSecret` on every secret. No tag write: Secrets Manager holds none to the creating call. A deny of
      `iam:PassRole` on `role/fabrika/{apps,namespaces}/*_execution` to any service but `ecs-tasks.amazonaws.com`: an
      execution role, the one role the applications' ceiling lets read a value, never becomes a build's role.
    - CodeBuild: `StartBuild`, `BatchGetBuilds`, `StopBuild`, `ListBuildsForProject` on `project/fabrika_*`.
    - CloudWatch Logs: the reads on `log-group:/fabrika/apps/*` (the build log groups are below it).
    - S3: `PutObject`, the multipart calls and `GetObject` (the presigned read) on `<bucket>/sources/*`.
    - CloudFormation, for the environment and namespace stacks of step 10: `CreateStack`, `UpdateStack`, `GetTemplate`,
      `DescribeStacks`, `DescribeStackEvents` and `DeleteStack` on `stack/fabrika-app-*`, `stack/fabrika-ns-*` and `stack/fabrika-nh-*`, and
      `ListStacks` (which
      takes no resource). Without a service role CloudFormation creates, updates and reads back each resource with the
      caller's credentials, so applying the stack also needs, each on the step 9 prefix:
      - IAM on `role/fabrika/apps/*`: `iam:CreateRole`, `PutRolePolicy`, `DeleteRolePolicy`, `GetRolePolicy`,
        `UpdateAssumeRolePolicy`, `TagRole`, `UntagRole`, `GetRole`, `DeleteRole`;
      - CodeBuild on `project/fabrika_*`: `CreateProject`, `UpdateProject`, `DeleteProject`, `BatchGetProjects`;
      - ECR on `repository/fabrika/apps/*`: `CreateRepository`, `PutLifecyclePolicy`, `GetLifecyclePolicy`,
        `PutImageTagMutability`, `TagResource`, `UntagResource`, `DescribeRepositories`, `DeleteRepository`;
      - CloudWatch Logs on `log-group:/fabrika/apps/*`: `CreateLogGroup`, `PutRetentionPolicy`, `TagResource`,
        `UntagResource`, `DescribeLogGroups`, `DeleteLogGroup`;
      - `iam:PassRole` on `role/fabrika/apps/*` with `iam:PassedToService` also `codebuild.amazonaws.com`;
      - for a namespace's proxy build (step 10), the same grants on the namespace prefix: the IAM role writes above on
        `role/fabrika/namespaces/*` (with the same boundary condition), the ECR writes on
        `repository/fabrika/namespaces/*`, the log group writes on `log-group:/fabrika/namespaces/*`, and `iam:PassRole`
        on `role/fabrika/namespaces/*` with `iam:PassedToService = codebuild.amazonaws.com`; the project is already
        under `project/fabrika_*`. Running the build and the service adds `ssm:PutParameter`, `ssm:DeleteParameter` and
        `ssm:DescribeParameters` on `parameter/fabrika/namespaces/*`, and the log reads on
        `log-group:/fabrika/namespaces/*`. That grant covers every namespace: one namespace's calls stay on its own path
        because the code names it (`awsNamespaceResources`, a one-level listing of its `env/`), not because IAM scopes them.
        Following the rollout adds `ecs:DescribeServiceDeployments` and `ecs:DescribeServiceRevisions`, which the
        application runs already need. The proxy's service adds `iam:PassRole` on
        `role/fabrika/namespaces/*` with `iam:PassedToService = ecs-tasks.amazonaws.com` (its task definition names its two
        roles); its ECS calls are on `service/<cluster>/*` already. Its target group adds, for CloudFormation, on
        `targetgroup/*` (CloudFormation names the group, so no prefix scopes it): `elasticloadbalancing:CreateTargetGroup`
        only with the request tag `fabrika:namespace` (`Null` on `aws:RequestTag/fabrika:namespace` = `false`); `AddTags`
        only with `StringEquals` on `elasticloadbalancing:CreateAction` = `CreateTargetGroup` (never an `IfExists` form,
        which a call without the key would pass), so a tag is written only with a group Control creates and Control can
        never tag another group (one the installation's stack holds) into its reach, and no other statement of the role
        grants `AddTags` on `targetgroup/*`; `ModifyTargetGroup`, `ModifyTargetGroupAttributes` and `DeleteTargetGroup`
        only with the resource tag (`Null` on `aws:ResourceTag/fabrika:namespace` = `false`), as these calls carry no
        request tags; no `RemoveTags`, since a namespace's tags never change; and the `Describe*` reads, which take no
        resource. That freezes a target group's tags: a later release that changes them would fail the namespace stack's
        update on every existing installation, so such a change brings its own upgrade step (a grant, or a replaced
        group). UNVERIFIED: that CloudFormation sends a new target group's tags inside `CreateTargetGroup` rather than with
        a later `AddTags`; a later one would be denied, and the stack would fail closed. Its certificates add
        `acm:RequestCertificate` and `acm:DescribeCertificate`, and nothing else of ACM: no `AddTagsToCertificate`
        (ACM has no condition that holds a tag write to the request creating the certificate, so it would let Control
        tag any certificate of the account) and no `DeleteCertificate`. The certificates are requested untagged, and a
        departed host's is the operator's to delete, as the namespace's presentation says. The reach that remains:
        Control can request a public certificate for any host (it costs nothing and serves nothing until a rule names
        it) and read every certificate's status and validation record (public DNS), never delete or tag one. Its host
        rules add, on the installation's listener alone (`listener/app/<balancer>/<id>/<id>`, never `*`),
        `elasticloadbalancing:CreateRule`, `AddListenerCertificates` and `RemoveListenerCertificates`; on its rules
        (`listener-rule/app/<balancer>/<id>/<id>/*`) `ModifyRule`, `DeleteRule` and `SetRulePriorities` (a priority
        chosen anew is an in-place update); and `DescribeRules`, which, like every Elastic Load Balancing `Describe*`
        action, takes no resource-level permission and is granted on `*` (it is read-only). Decided (2026-11-26): the
        platform's hosts are on a balancer of their own, which no grant reaches, so `CreateRule`, `ModifyRule` and
        `DeleteRule` on the applications' listener reach only namespaces' routes (each namespace's own rules are its
        hosts stack's, and the conflict check keeps one namespace off another's host while Control is sound).
        CloudFormation also needs `stack/fabrika-nh-*` beside `stack/fabrika-ns-*` for the hosts stacks.

        **The platform's certificates and `AddListenerCertificates`: decided 2026-11-26, (b) the broker** (built,
        `installation/certificate-broker.ts`, its function and role in the access stack). Elastic Load
        Balancing scopes `AddListenerCertificates` by the listener alone: its condition keys are the resource tags,
        none names the certificate, and attaching one needs no ACM permission on it (the Service Authorization
        Reference for Elastic Load Balancing V2 and the `AddListenerCertificates` API reference, read 2026-11-26). So a
        Control role used against its code can attach the platform's own certificates (IAM's, Control's, Operations',
        which live in the same account) to the applications' listener, add a rule for a platform host there, and so
        serve that host under its real certificate from a namespace. It reaches nobody while the platform's DNS points
        at the platform's balancer: it needs a DNS change or a network path to the applications' balancer as well. The
        alternatives:
        - **(a) Accept it and record it.** No cost. A compromised Control plus a DNS change or an on-path position
          serves a platform host with a valid certificate.
        - **(b) A certificate broker (chosen).** Control's role loses `AddListenerCertificates` and
          `RemoveListenerCertificates`. A namespace's hosts stack attaches its certificates through a CloudFormation
          custom resource backed by one small Lambda function in the access stack, whose role alone holds those two
          actions on the applications' listener and `acm:DescribeCertificate`. It refuses any certificate whose
          names include an installation host (its own configuration, which Control cannot change: Control is denied
          every `lambda:` write on it and may only invoke it). With the default certificate already its own (step 2),
          a rule for a platform host on the applications' listener then fails TLS. Cost: a Lambda invoked per hosts
          stack change, nothing at rest; about a day's work with tests.
        - **(c) No ACM certificate for the platform's hosts.** The platform's balancer becomes a Network Load Balancer
          passing TLS through to the platform proxy, whose Caddy gets its certificates by ACME and keeps them in a
          bucket only the platform reaches. Nothing in ACM can be attached. Cost: the platform proxy holds TLS and its
          state, the client address needs the proxy protocol, a larger change of the proxy.
        - **(d) The platform's balancer and certificates in an account of their own.** The strongest separation, and
          the heaviest: a second account per installation, cross-account networking.
          As built: Control's role is denied both listener certificate actions on `*`, may invoke the broker and nothing
          more of it (a deny of every other action on its ARN), and a hosts stack names each certificate as a
          `Custom::FabrikaListenerCertificate` of the broker. The broker's configuration (the applications' listener, the
          installation's hosts) is its environment, written by the access stack; it attaches to that listener alone, and
          refuses a certificate one of whose names, exactly or by a wildcard, is an installation host;
      - **One-off tasks and `RunTask`: decided 2026-11-26, a task runner** (built, `installation/task-runner.ts`, its
        function and role in the access stack). `RunTask` takes no condition key on the subnets or the security groups
        (the service authorization reference lists `ecs:subnet` for `CreateService` and `UpdateService` alone, and no
        ECS key names a group), and ECS attaches a task's interface with its own role. A role holding `RunTask` could
        so start a task in the platform's network carrying any of the platform's groups (the database clients', the
        platform proxy's) and reach the platform's services past their proxy. It could not read the database's
        password (the roles Control may pass reach only the applications' parameters) nor take a platform role.
        Alternatives weighed:
        - **(a) The platform in a region of its own.** ECS places a task in its own region's subnets alone, and
          Control's role names only the applications' region. Rejected: the operator chooses two regions, and the
          proxies' calls to IAM cross them (10 to 25 ms within Europe).
        - **(b) One-off tasks as a service of one task.** Control loses `RunTask`, and `ecs:subnet` holds the service.
          Rejected: ECS restarts a task that exits, so the command would have to sleep after it and report its exit in
          its log, and a task that crashes still runs again.
        - **(c) Security groups and detection alone.** Rejected: whatever the platform's groups admit, `RunTask` may
          attach that group; an EventBridge rule that stops such a task acts after it starts (Fargate takes tens of
          seconds, delivery is not bounded).
        - **(d) A task runner (chosen).** Control's role is denied `RunTask` and `StartTask` on `*` and may invoke the
          runner and nothing more of it. The runner starts the task in the applications' cluster and task subnets of its
          own configuration, whatever the request names; a security group of the request is taken as it is, since EC2
          attaches to a network interface only groups of the interface's own VPC (or ones associated with it by a
          security group VPC association, which step 5 never makes for a platform group). It overrides one container's command alone (no role, no
          environment, no ECS Exec), refuses a platform task definition (its role is denied one too), passes only the
          applications' and namespaces' roles, and answers the task cut to what the deploy reads. The deploy's init step
          is unchanged but for the call (`ecsClient`'s `runTask` invokes the runner), its client token included;
      - EC2, for the environment's security group: `CreateSecurityGroup` on the installation's `vpc/<id>` and on
        `security-group/*` with `aws:RequestTag/fabrika:env` present; `CreateTags` only with
        `ec2:CreateAction = CreateSecurityGroup`, so Control can never tag an installation group into its reach;
        `AuthorizeSecurityGroupEgress`, `RevokeSecurityGroupEgress`, `AuthorizeSecurityGroupIngress`,
        `RevokeSecurityGroupIngress` and `DeleteSecurityGroup` on `security-group/*` with
        `aws:ResourceTag/fabrika:env` present; `DescribeSecurityGroups` (no resource scope). The installation's own
        groups (the database's, the balancer's, Control's) carry no `fabrika:env` tag. No IAM condition sees a rule's
        source, so an environment's group admitting more than its namespace proxy is a review matter: its tasks may
        have a public address. UNVERIFIED: both tag conditions assume CloudFormation tags the group in its create
        call (`TagSpecifications`); if it creates the group untagged and tags it afterwards, both refuse the stack's
        create. The live check of step 13 settles it before the policy is written. A namespace's proxy group carries
        `fabrika:env` too (the namespace's), so the same grants cover it, and an environment's `ProxyIngress` rule is
        an `AuthorizeSecurityGroupIngress` on the environment's own group;
      - Cloud Map, for a namespace's Service Connect namespace: `servicediscovery:CreateHttpNamespace` with
        `aws:RequestTag/fabrika:namespace` present (the tags travel in the create), and `GetNamespace`, `GetOperation`,
        `UpdateHttpNamespace`, `ListTagsForResource`, `UntagResource` and `DeleteNamespace` on `namespace/*` with
        `aws:ResourceTag/fabrika:namespace` present. A create with tags does need `TagResource` too (a live namespace
        stack's create was refused without it, 2026-12-02), and Cloud Map has no condition that holds a tag write to the
        create. So `TagResource` is granted only for a request that sets `fabrika:namespace` and arrives through
        CloudFormation (`aws:CalledVia`), never Control's own call: through a stack, a tag lands only on what the stack
        created, and Control is denied change sets, stack refactors and Cloud Control, the ways to adopt an existing
        resource into a stack. This replaces the fallback first planned here (create the namespace untagged and drop the
        update and delete grants): that left every namespace's Cloud Map namespace for the operator to delete by hand,
        while the held grant reaches no namespace a stack of Control's did not create. UNVERIFIED: which of these Cloud
        Map scopes by resource and which by tag only, that the handler's tag call carries `aws:CalledVia`, and that a
        template naming an existing namespace fails rather than adopting it; the live check of step 13 settles them.
      - **Tags and installations.** Every grant scoped by a resource tag holds only while Control can write that tag in
        the call that creates the resource and nowhere else: `ecs:CreateAction`, `ec2:CreateAction` and
        `elasticloadbalancing:CreateAction` hold the tag writes of ECS, EC2 and ELB to their creates, Cloud Map's is
        held to CloudFormation creating its own resources (above), and ACM gets no tag write at all. IAM, ECR, CloudWatch Logs, SSM, CodeBuild, S3 and CloudFormation are scoped by
        name prefix, never by tag. The tags name a namespace and an environment, not an installation, so two
        installations in one account would reach each other's tagged resources: an installation is one account, or its
        tags gain `fabrika:installation` and every tag condition a `StringEquals` on that installation's value;
    - **The boundary.** Role writes would let Control mint a role with any inline policy and run code under it. So
      `iam:CreateRole` and `iam:PutRolePolicy` are allowed only with the condition `iam:PermissionsBoundary` equal to
      `policy/fabrika/fabrika-apps-boundary`, which the installation stack creates and which allows only what an
      environment's roles and a namespace proxy's need (the ECR pull and push calls on `repository/fabrika/apps/*` and
      `repository/fabrika/namespaces/*`, the log writes on `log-group:/fabrika/apps/*` and
      `log-group:/fabrika/namespaces/*`, `ssm:GetParameters` on `parameter/fabrika/apps/*` and
      `parameter/fabrika/namespaces/*`, `ecr:GetAuthorizationToken`). A role's own inline policy narrows that to its
      environment's or its namespace's resources alone; the boundary is the ceiling no role Control creates can pass.
      Control's role is denied `iam:DeleteRolePermissionsBoundary` and `iam:PutRolePermissionsBoundary`, and every
      write to that policy (`iam:CreatePolicyVersion`, `iam:DeletePolicy`, `iam:SetDefaultPolicyVersion`). A
      CloudFormation service role that Control may only pass is the alternative, if the boundary proves too narrow.
      UNVERIFIED against an account, like everything here; the caller-credentials behaviour and the boundary
      conditions are AWS's documented model.

    An application's build steps run with its environment's build role (step 10), which reaches only that
    environment's repository, `builds/` parameters and build log group, so no build reaches another application's
    images or sources.
12. **`packages/control/src/aws/`** (built): the composition root over the neutral Bun host (`provider.ts`, the server,
    maintenance and migration entries), and `entrypoint-isolation.test.ts` extended to it. It reads
    `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` (set by ECS), `FABRIKA_AWS_BASE_IMAGE` (the pinned Bun image) and the
    four installation coordinates of step 9, the network of step 10 and the proxy source a namespace is pinned to
    (`FABRIKA_AWS_PROXY_REPOSITORY`, `FABRIKA_AWS_PROXY_COMMIT_SHA`), the proxies' IAM (`FABRIKA_AWS_PROXY_IAM_URL`,
    `FABRIKA_AWS_PROXY_IAM_KEY`), the log groups' retention (`FABRIKA_AWS_LOG_RETENTION_DAYS`), and
    reads repositories through the unbound GitHub source. Nothing runs it until step 11 defines Control's task.
13. **Tests**: the conformance suite over a fake AWS, renderer tests, and a live suite gated on
    `FABRIKA_LIVE_AWS_*` that creates and deletes a throwaway stack. The live check also settles: which actions
    CloudFormation calls with Control's credentials (a custom resource's invoke among them), the condition keys each
    service evaluates (`ecs:subnet`'s values, `ecs:task-definition`), whether ECS checks `iam:PassRole` on `RunTask` for
    the roles an existing task definition names (the task runner's role holds it on the applications' and namespaces'
    roles), that Lambda reports a thrown error's `name` as its `errorType`, which source ARN ECS sends when a task takes
    Control's role, and
    IAM Access Analyzer's external access findings on the bounded roles (`role/fabrika/apps/*`, `role/fabrika/namespaces/*`
    and `role/fabrika/platform/*`), and whether ECS accepts from Control's role a
    `serviceRegistries` entry naming a Cloud Map service of the platform's namespace and Service Connect's clients take
    such an instance (an accepted reach: no route joins the VPCs, so it could only make the platform's calls fail).
    For the platform's services: that Service Connect takes a per-request timeout of 0 as off (a request through the
    proxy outlasting 15 seconds), that the services image carries `wget` for the health checks, and that the
    setup stack, its task and then the services stack install in that order. For the commands: that the database's
    stack settles within the hour the run waits, and that `RunTask` from the operator's credentials places the setup
    in the platform's cluster and subnets as named, and that a fresh install's services reach each other through
    Service Connect after the run's one redeploy (and, without it, do not: what the redeploy rests on). For the
    certificates: that `DescribeCertificate` answers `SubjectAlternativeNames` and `Type` for every certificate, a
    fresh request included (the client refuses one without them), `ListCertificates`' summary fields (`Type`, `CreatedAt`, the alternative names) as the operator's
    client reads them, that a fresh request names its DNS record within the minute the run reads it again, and that a
    certificate requested again for a host whose record is already in DNS is issued without touching DNS. For the ECS
    service-linked role: IAM's `GetRole` and `CreateServiceLinkedRole` answers and error codes as the client reads them
    (signed for `us-east-1` at `iam.amazonaws.com`), and that a fresh account's first services stack places its tasks
    once the run made the role. For the deployer: that a GitHub Actions job in the Environment takes the role (the
    token's `sub` as the trust names it, and the session length granted), that a job of another repository, branch
    without the Environment or Environment is refused, and that the boundary refuses each of its denials (IAM Access
    Analyzer's policy checks and a refused call apiece) while an upgrade run through it completes. For `init`: that
    GitHub's `actions/oidc/customization/sub` takes the three claims and the token then carries
    `repository_owner_id:<id>:repository_id:<id>:environment:<name>`, and that the sidecar's first run completes
    (with `bun install --ignore-scripts`, which esbuild, sharp and workerd must survive). For an application's secret:
    that ECS on Fargate injects a `valueFrom` naming a JSON key and a version id; that `UpdateSecretVersionStage`
    refuses a `RemoveFromVersionId` that no longer holds the label, and with which code (the compare-and-swap of
    `AWSCURRENT` rests on it); that `PutSecretValue` under an existing version id with the same values does nothing;
    that Control's role creates and writes the secret and is refused `GetSecretValue`; and that an execution role
    granted `…:secret:<name>-??????` reads its own secret and not another's.
14. **Docs**: `docs/reference/aws-platform.md` for the facts a live account settles, an ADR for the provider's shape,
    `provider-bundles.md` and `installing-on-aws.md`.

## Effort

Person-days of one engineer working the way this repository is built (with agents), ±30 %. For calibration: the Zerops
provider is about 15,000 lines of source and 20,000 of tests, and its platform facts were each paid for with a live run.
AWS is better documented, so fewer facts need discovering, but it hands over less: the network, the balancer, TLS and the
build image are Fabrika's to declare.

| Part                                                                                                    |    Parity | First usable |
| ------------------------------------------------------------------------------------------------------- | --------: | -----------: |
| Shared prerequisites ([the comparison](cloud-providers.md#effort)), once for every cloud                |     22–35 |        20–33 |
| Provider skeleton, codecs, `defineApp`, conformance harness over a fake AWS                             |       3–4 |            3 |
| AWS client layer and fakes                                                                              |       4–6 |            4 |
| Build: multipart source, CodeBuild, ECR, source maps, log relay                                         |       4–6 |            4 |
| Deploy: task definitions, init task, rollout, rollback, checkpoint, reconcile, cancel                   |      6–10 |            6 |
| Secrets and the managed environment                                                                     |       2–3 |            2 |
| PostgreSQL on RDS: roles, connection budget, snapshot before migration, restore and repoint runbook     |       3–5 |            3 |
| Namespaces: presets, security groups, Service Connect, namespace proxy, ALB rules, certificates, claims |      8–12 |  4 (`cheap`) |
| Installation: CloudFormation, install/deploy/upgrade, least-privilege IAM, OIDC sidecar, guide          |     10–15 |            7 |
| Email (SES adapter), backup view, observability                                                         |       3–5 |            0 |
| Live bring-up on a real account, `aws-platform.md`, ADR                                                 |      8–12 |            6 |
| **AWS package total**                                                                                   | **51–78** |     **≈ 39** |

"First usable" is one installation running one application in a `cheap` namespace, with the ALB hosts, DNS and
certificates set by hand, mail through an existing adapter and no console form: about 20–33 days of shared
prerequisites (all but the console form, N10) plus about 39 of AWS, three to four calendar months for one person. The shared part is paid once:
the second cloud starts from it.

## Running cost of one small installation

List prices read on **2026-11-24** from the AWS Price List API (eu-central-1 offer files published 2026-11-06 to
2026-11-23), pay-as-you-go, no Savings Plans or reservations. A month is 730 hours. The workload is the one of
[the comparison](cloud-providers.md#running-cost-of-one-small-installation): IAM, Control, Operations, the platform proxy
and one namespace proxy at 0.25 vCPU and 0.5 GB, the application at 0.5 vCPU and 1 GB, all always on; PostgreSQL for the
platform, Operations and the application, each under 10 GB; 50 GB of files, 5,000 emails, 5 GB of logs, 20 GB out.

| Item                      | Configuration                                        | Unit price                       |       USD |
| ------------------------- | ---------------------------------------------------- | -------------------------------- | --------: |
| Fargate ARM               | 1.75 vCPU, 3.5 GB, always on                         | $0.03725/vCPU-h, $0.00409/GB-h   |     58.04 |
| Application Load Balancer | one, about 1 LCU                                     | $0.027/h, $0.008/LCU-h           |     25.55 |
| RDS for PostgreSQL        | `db.t4g.small` Single-AZ, 20 GB gp3, three databases | $0.037/h, $0.137/GB-month        |     29.75 |
| Public IPv4               | six task addresses and the ALB's two                 | $0.005/IP-h                      |     29.20 |
| CloudWatch Logs           | 5 GB ingested and stored                             | $0.63/GB, $0.0324/GB-month       |      3.31 |
| S3                        | 50 GB, ~100k PUT, ~1M GET                            | $0.0245/GB-month                 |      2.20 |
| KMS, ECR, Route 53, SES   | one key, 5 GB of images, one zone, 5,000 emails      | $1, $0.10/GB, $0.50, $0.10/1,000 |      2.50 |
| CodeBuild                 | 30 builds of 5 minutes, ARM small                    | $0.00385/min                     |      0.58 |
| Parameter Store           | standard parameters                                  | $0                               |         0 |
| Backups (PITR, 7–35 days) | free up to the provisioned storage                   | $0.103/GB-month beyond           |         0 |
| Outbound traffic          | 20 GB, inside the free 100 GB                        | $0.09/GB beyond                  |         0 |
| **Total**                 |                                                      |                                  | **≈ 151** |

The table predates the second balancer and the installation's trail. A test installation measured in December 2026,
with almost nothing running, cost about $100 a month in fixed costs alone (two balancers ~$39, ten addresses ~$36, a
`db.t4g.micro` ~$17, a second CloudTrail trail $6–10); without that second trail (`--cloudtrail=off` where the account has its own) it is about $92
([ADR-0095](../decisions/0095-what-an-aws-installation-pays-for-at-rest.md), which weighs the rest).

Against Zerops (about $27 single-node, $85–146 HA, 2026-11-11 figures) AWS is five to six times more for the small
shape; its fixed costs are the balancer and the public addresses or a NAT gateway. HA (Fargate doubled, a regional NAT
gateway, `db.t4g.medium` Multi-AZ) was about $365 on 2026-11-11 and was not re-priced. The single-EC2 shape stays the
honest cheap AWS answer at about $71.

## Risks

- **Cost of the floor.** An AWS installation has fixed monthly costs (balancer, database instance, addresses) that
  Zerops does not, and every extra database instance is a visible line.
- **One more provider to keep current.** Every change to the delivery path, the managed environment or the proxy is
  made and verified once more. A provider without a live installation is untested by definition
  (compare [`cloudflare-platform.md`](../reference/cloudflare-platform.md)).
- **IAM is a security boundary Fabrika has not owned before.** Control's role must create namespaces and must not touch
  the platform. A mistake there is worse than on Zerops, where the token's reach is one project.
- **No faithful local emulator.** Tests run against fakes; the facts come from a live account, which costs money while
  it runs.
- **Slower feedback.** A stack update, an image build and a rollout each take minutes; the MCP authoring loop (dev
  sandboxes on Zerops Box) has no AWS counterpart in this plan.
- **Requirements beyond the region**: the operator's own account, a landing zone, private connectivity, or the
  European Sovereign Cloud. "Install into the operator's account" is a supported shape (ADR-0025); each of the others
  is extra work.

## Open questions before any code

- Do pause hooks work with an ECS rolling update, or only with blue/green?
- How long do ECS task-role credentials live, and does `Bun.S3Client` take a refreshed set without being rebuilt?
- Does `provisionPostgresRoles` run unchanged as the RDS master user? (Expected yes; first live check.)
- Will the first AWS installation live in the operator's own account? That decides whether `platform install`
  creates the VPC or adopts one.
- Which services does the European Sovereign Cloud offer today? No official list was found.

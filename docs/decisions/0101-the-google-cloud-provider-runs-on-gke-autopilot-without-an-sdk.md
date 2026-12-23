---
id: 0101
title: The Google Cloud provider runs on GKE Autopilot and calls Google and Kubernetes without an SDK
status: proposed
date: 2026-12-22
---

# 0101: The Google Cloud provider runs on GKE Autopilot and calls Google and Kubernetes without an SDK

## Context

`@fabrika/provider-gcp` ([the Google Cloud idea](../ideas/gcp-provider.md)) is the third cloud provider after AWS (ECS on
Fargate, [ADR-0081](0081-the-aws-provider-calls-aws-without-the-sdk.md)) and Azure (Container Apps,
[ADR-0096](0096-the-azure-provider-calls-azure-without-the-sdk.md)). On AWS and Azure the provider runs an application
on the cloud's serverless container service. Google Cloud's equivalent is Cloud Run, and it is the one choice here that
does not follow the siblings, so the reasons are recorded.

What Fabrika asks of the compute, on every cloud:

- **Always-on services that work in the background.** Control, Operations' consumer and every application with jobs
  keep timers and leases between requests (ADR-0044, ADR-0080). A service that is billed or throttled per request does
  not run them.
- **One migration run per deploy, before the new version serves.** The migration runs once with the new image, and a
  failed one leaves the serving version alone.
- **Only the namespace proxy reaches an application** (ADR-0022: the proxy is the only enforcement point; an
  application is never publicly routed, and a credentialed row is served only under the endpoint id the proxy sets).
  The network is what keeps a caller in the same installation from sending that header itself.
- **Small, cheap services.** An installation is six containers before its first application.

Cloud Run on these points, from Google's documentation read in November 2026 (none checked against a project):

- Background work needs instance-based billing, which takes at least 1 vCPU per instance. Below 1 vCPU an instance is
  billed per request with concurrency 1.
- There is no init container. A migration is a Cloud Run job, which takes no image of its own per execution, so Control
  would patch the job before each run.
- An internal-ingress service admits any internal source of the project. Keeping it to one caller takes
  `roles/run.invoker` and a Google ID token on every request. Caddy, which is the proxy, does not mint those, so the
  proxy would need a sidecar or a plugin of ours.
- Custom domain mapping is in preview and not offered in `europe-west3`, so a load balancer is needed anyway. This
  point does not separate the two: Autopilot needs a load balancer for the installation's domains too.

GKE Autopilot on the same points: pods from 0.25 vCPU (lower with bursting), billed per second on what they request;
Jobs; NetworkPolicy enforced by default (Dataplane V2); Workload Identity always on; the cluster fee is covered by a
monthly credit for one Autopilot or zonal cluster per billing account. The same six services cost about $70 a month in
compute on Autopilot and about $300 on Cloud Run with every service billed instance-based; the two proxies keep no
timers and could bill per request, which brings Cloud Run nearer $200 plus their request time. **All three figures are
estimates at US list prices** from Google's pricing pages
([the running cost](../ideas/gcp-provider.md#running-cost-of-one-small-installation)); prices in `europe-west3` were
not read and are higher.

Autopilot brings Kubernetes, which Fabrika has not driven before: a rollout does not roll back by itself, and RBAC,
NetworkPolicy and the Gateway API are new ways to be wrong. AWS and Azure would reuse the same code for an operator who
mandates Kubernetes ([one Kubernetes provider](../ideas/cloud-providers.md#one-kubernetes-provider-instead)), which is
a reason to keep that code apart from Google's.

A provider package is installed by every application on its cloud, because it carries `defineApp`, and by Control's
composition, so what it depends on is what every such install pulls. Google's APIs are JSON over HTTPS with a bearer
token. On GKE, a workload's token comes from the node's metadata server with one `GET`, as Workload Identity Federation
for GKE hands it to the pod's Kubernetes service account. The Kubernetes API is JSON over HTTPS too, with the pod's
projected service account token and the cluster's CA from files the kubelet mounts.

## Decision

We will build the Google Cloud provider on GKE Autopilot, with code of our own for both Google and Kubernetes:

1. **GKE Autopilot is the compute.** One Google Cloud project and one regional Autopilot cluster per installation. A
   Fabrika namespace (ADR-0014) is a Kubernetes namespace with a default-deny NetworkPolicy; an application's pods admit
   traffic only from their namespace proxy's pods, on the application's port. An application environment is a
   Deployment behind a ClusterIP Service. Its pods run under a service account of their own namespace that holds no
   RBAC binding and no Google role but, with files, the one on their bucket, with `automountServiceAccountToken: false`; no Google role is ever granted to a
   principal set that takes in a namespace's service accounts. Its migration is a Job with the new image, run to completion before the
   Deployment changes; a failed Job fails the run and changes nothing that serves. The Deployment rolls with
   `maxUnavailable: 0` and the contract's health endpoint as its readiness probe. A rollout that fails (past its
   progress deadline, or a pod that never gets ready) is reverted by Control, which writes the previous pod template
   back, because Kubernetes does not roll back by itself. The one change to that template is the generation of its jobs'
   schedule, raised above the failed version's (ADR-0080). Cancellation never implies a revert (ADR-0044).
2. **The Kubernetes half is a neutral package**, `@fabrika/kubernetes`, private while only this provider uses it: the
   client over the in-cluster service account (the projected token read again before each request, because the kubelet
   rotates it; the cluster's CA; no kubeconfig), the renderers of what Fabrika writes (Namespace, Deployment, Service,
   Job, Secret, NetworkPolicy, HTTPRoute), the rollout's reading and its revert, and a fake API server at the HTTP level
   for tests. It knows nothing of Google, so an EKS or AKS provider can reuse it. No `@kubernetes/client-node`.
3. **Google's APIs over REST, without an SDK.** A token source of our own reads Control's token from the GKE metadata
   server (`Metadata-Flavor: Google`, plain `http:` to the metadata server's fixed address only) and holds it until
   shortly before it expires. Control's Google roles are granted to its Kubernetes service account as a Workload
   Identity principal: no Google service account key exists anywhere. A small transport carries each call: one request
   under one deadline, the bearer only to Google's own API origins, no redirect followed, the answer read with a strict
   schema. Service clients sit on it for Cloud Build, Artifact Registry, Cloud Storage, Cloud SQL Admin and, for the
   installation, Certificate Manager. A long-running operation is followed by reading the resource it changes, never by
   fetching a URL an answer names. No `googleapis`, `@google-cloud/*` or `google-auth-library`.
4. **The build is Cloud Build's, the images Artifact Registry's.** Control streams the commit's archive into a Cloud
   Storage resumable upload session it opens with its own token, then `builds.create` builds the rendered `Dockerfile`
   from that object (pinned by its generation) for `linux/amd64` and pushes to the installation's Artifact Registry
   repository. The build is tagged with the run's token, recorded before the call, so a successor finds a build whose
   answer was lost. The Deployment and the migration Job run the image by its digest.
5. **An application's secrets are a Kubernetes Secret in its namespace**, written by Control per run and read as the
   container's environment, so a changed secret takes effect with the next rollout. The provisioning credential is in a
   Secret only the migration Job mounts.
6. **The installation is an OpenTofu module** with the Google provider, which the operator applies with their own sign-in
   (ADR-0092). It holds the project's services, the network, the cluster, Cloud SQL, the buckets, the Artifact Registry
   repository, Control's roles, and the account of the sidecar's workflow with its rights. That workflow only upgrades the
   platform (ADR-0025) and signs in through Workload Identity Federation for GitHub; `platform init` admits its one
   repository, whose id exists only once the repository does. Control creates a namespace's own resources through the
   Kubernetes and Cloud SQL APIs (ADR-0034).
7. **A namespace has a Cloud SQL instance of its own**, shared by its applications and made when the first of them needs a
   database (ADR-0014). One instance for several namespaces was rejected: an application's roles are named by its id and
   belong to the whole server (ADR-0017), so the same application in two namespaces would contend for them. The
   provisioning credential is the instance's `postgres` user, whose password Control derives from the installation's
   database key and stores nowhere. Control creates an instance and never changes or deletes one.
8. **Control works only in the namespaces it made.** In the whole cluster it may create namespaces and bind one role to
   itself in them; its rights to Secrets, workloads and routes come from that binding, one namespace at a time. RBAC
   cannot limit a right to create by name, so a `ValidatingAdmissionPolicy` holds Control's namespaces and bindings to the
   names of application namespaces and the bindings to Control itself. One ClusterRole over every namespace was rejected:
   it is simpler, but Control could then read the platform's own Secrets, IAM's signing keys among them, and start a pod
   beside the cluster's own.

Every client follows the repository's rules for a credentialed request: `redirect: 'manual'`, a 3xx is not ok, and no
error carries a request, a token, an upload session's URL or an answer's message. Every Google and Kubernetes fact the
code relies on and no live project has confirmed is marked `UNVERIFIED:` beside it, and the provider's reference page
(`docs/reference/gcp-platform.md`) lists them.

## Consequences

- The provider and the Kubernetes package add no dependency beyond the workspace and `zod`; an application on Google
  Cloud installs no SDK.
- Kubernetes code is ours to keep correct: rollout reading, the revert, RBAC for Control and the NetworkPolicy that
  carries ADR-0022's network rule. The fake API server has to be faithful where the deploy decides by it (a
  Deployment's `observedGeneration` and conditions, a Job's conditions, `409` and `404` answers, `resourceVersion`
  conflicts), and the first live installation checks it.
- The token source and the in-cluster client are security-critical code we own: one reads a bearer that changes the
  installation's Google resources, the other one that changes its cluster. Both are small, and a change to either is
  reviewed as one.
- Autopilot upgrades the cluster on its own schedule, steered by a maintenance window and exclusions. An upgrade evicts
  pods, so a one-replica service restarts briefly; a run in flight is settled by the lease's next owner (ADR-0044).
- Each namespace with a database pays for an instance: about $51 a month at the US list price, an estimate. The
  europe-west3 price is higher and was not verified.
- The database key cannot be replaced while an instance made with it lives, and an application of one namespace can open a
  connection to another's instance: the password and TLS stop it, not the network.
- Cloud SQL Enterprise keeps point-in-time recovery for at most 7 days, against 35 on the smallest RDS and Azure
  servers; 35 days takes Enterprise Plus at a higher floor. The reference page says so.
- The cluster credit covers one cluster per billing account: a second installation on the same billing account pays the
  cluster fee (about $73 a month, an estimate).
- Each Google call is written and tested by hand, and what an SDK gives for free (waiting for an operation, retries,
  pagination) is ours where it is needed. An API version is part of each path (`v1`, `v2`), a pin somebody moves.
- The object store is a native one over Cloud Storage's XML API (`GoogleBlobStore` in `@fabrika/platform-node`), for the
  platform's own objects and applications' files. It asks for the pod's own short-lived token, so no HMAC key exists: such a
  key lasts until somebody deletes it, and an organization policy can forbid it. A key is taken once by Cloud Storage's own
  condition on the object's generation; when a resumable upload checks it is not documented: a live check.
- Each environment with files has a bucket of its own, and its server a Kubernetes service account whose one Google role
  is on that bucket. Control may make and list the project's buckets, and write the policy only of those whose name
  begins as an application's does. Such a right could open those buckets to anybody, so Control holds the applications'
  files as it already holds their secrets.
- No installation changes: both packages are private and build nothing an existing installation runs.

## Alternatives considered

- **Cloud Run.** The closest match to the AWS and Azure providers and the quickest to build: a service, a job for the
  migration, Cloud Build. Rejected for three of the points in the context: about three to four times the compute cost
  for an installation's always-on services (estimates at US list prices: $200 to $300 against $70 a month), no
  run-to-completion step before a revision, and a private service that every internal caller of the project reaches
  unless the proxy mints Google ID tokens. Both need a load balancer for custom domains; Cloud Run's own domain mapping,
  a preview not offered in the installation's region, would not save it. Its newer features (sidecars with a start
  order, volume mounts, Direct VPC egress) change none of these.
- **GKE Standard or Compute Engine.** Nodes to size, patch and pay for when idle, for nothing Fabrika needs.
- **The Kubernetes code inside the provider.** Quicker to start, but an EKS or AKS provider would copy it, and the
  boundary between "what Kubernetes does" and "what Google does" would blur in the tests too.
- **Google's SDKs** (`google-auth-library` and the `@google-cloud/*` clients, or `googleapis`). They handle tokens,
  operations and pagination, and would save a few days. `googleapis` alone is one of npm's largest packages, and the auth
  library brings its own HTTP stack into every application's install for one `GET` the metadata server answers. They
  would be the one SDK among providers that call their clouds over plain HTTP, against ADR-0081's reasons.
- **`@kubernetes/client-node`.** A large generated client with its own HTTP stack, for a dozen calls on seven kinds.
- **A Google service account key for Control.** A long-lived secret to store and rotate, which an organization policy
  often forbids; Workload Identity gives Control a short-lived token without one.
- **Secret Manager with the CSI driver for application secrets.** A second store and a volume mount Fabrika does not
  need; Kubernetes Secrets in the application's namespace are read the way Zerops' variables are.
- **Deployment Manager, Infrastructure Manager or Config Connector for the installation.** Deployment Manager is being
  shut down (2027-06-30); Infrastructure Manager runs an old free Terraform or a paid newer one; Config Connector puts
  the installation's infrastructure inside the cluster it creates. OpenTofu matches the AWS provider's module.
